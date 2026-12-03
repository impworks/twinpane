import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as fsp from 'fs/promises';
import * as path from 'path';

/*
 * File attributes and times of local files. The platform specific parts are behind
 * AttributeProvider; the dialog only shows what the provider of the current OS declares.
 */

export type AttrId = 'readonly' | 'archive' | 'hidden' | 'system' | 'compressed' | 'encrypted';
export type TimeId = 'creation' | 'access' | 'write';

export interface AttrDef {
    id: AttrId;
    label: string;
    /** False: shown, but cannot be changed. */
    editable: boolean;
    /** Tooltip, e.g. why it cannot be changed. */
    title?: string;
}

export interface TimeDef {
    id: TimeId;
    label: string;
    editable: boolean;
    title?: string;
}

/** Attributes and times of one file or folder; missing values are unknown. */
export interface ItemProps {
    path: string;
    dir: boolean;
    attrs: Partial<Record<AttrId, boolean>>;
    /** Milliseconds since 1970 (UTC). */
    times: Partial<Record<TimeId, number>>;
    /** The item could not be read. */
    error?: string;
}

/** Values to set; missing values stay as they are on each item. */
export interface PropsChange {
    attrs: Partial<Record<AttrId, boolean>>;
    times: Partial<Record<TimeId, number>>;
    /** Also change everything inside the given folders (symbolic links are not followed). */
    recursive: boolean;
}

export interface WriteResult {
    /** Number of items changed without error. */
    changed: number;
    errors: string[];
}

export interface AttributeProvider {
    readonly attributes: readonly AttrDef[];
    readonly times: readonly TimeDef[];
    /**
     * Names in a local folder that are hidden by an attribute (not by a dot prefix), or
     * undefined if the platform has no such attribute or they could not be read.
     */
    hiddenNames(dir: string): Promise<Set<string> | undefined>;
    read(paths: string[]): Promise<ItemProps[]>;
    /**
     * Attributes of local items and everything inside them (links are not entered), by
     * lower-case full path; empty if the platform has none. Items that cannot be read are
     * missing.
     */
    readTree(paths: string[], token?: vscode.CancellationToken): Promise<Map<string, Partial<Record<AttrId, boolean>>>>;
    write(paths: string[], change: PropsChange, token?: vscode.CancellationToken): Promise<WriteResult>;
}

let provider: AttributeProvider | undefined;

export function attributeProvider(): AttributeProvider {
    provider ??= process.platform === 'win32' ? new WindowsAttributes() : new PosixAttributes();
    return provider;
}

// ------------------------------------------------------------------ Windows

/** Bits of FileAttributes (System.IO / Win32). */
const WIN_BITS: Record<AttrId, number> = {
    readonly: 0x1,
    hidden: 0x2,
    system: 0x4,
    archive: 0x20,
    compressed: 0x800,
    encrypted: 0x4000,
};

/** The listing must not wait long for the attributes; without them it shows dot files only. */
const DIR_TIMEOUT_MS = 3000;
/** Separates the outputs of the chained dir commands; ":" cannot be part of a file name. */
const DIR_SEPARATOR = ':::';

/**
 * Reading for folder listings uses "dir" (fast, ~40 ms). The dialog reads and writes through
 * one PowerShell call each (~1 s), as only .NET exposes compression, encryption and all times.
 */
class WindowsAttributes implements AttributeProvider {
    readonly attributes: readonly AttrDef[] = [
        { id: 'readonly', label: 'Read-only', editable: true },
        { id: 'archive', label: 'Archive', editable: true },
        { id: 'hidden', label: 'Hidden', editable: true },
        { id: 'system', label: 'System', editable: true },
        { id: 'compressed', label: 'Compressed', editable: true, title: 'NTFS compression' },
        {
            id: 'encrypted',
            label: 'Encrypted',
            editable: false,
            title: 'Shown only. Encryption (EFS) is tied to your certificate; change it in the Explorer properties.',
        },
    ];
    readonly times: readonly TimeDef[] = [
        { id: 'creation', label: 'Created', editable: true },
        { id: 'write', label: 'Modified', editable: true },
        { id: 'access', label: 'Accessed', editable: true },
    ];

    hiddenNames(dir: string): Promise<Set<string> | undefined> {
        return new Promise(resolve => {
            // The folder is passed in a variable: "%" or "&" in a quoted path would still be interpreted
            const child = cp.spawn(
                'cmd.exe',
                ['/d', '/u', '/c', `dir /a:h /b "%TP_DIR%" & echo ${DIR_SEPARATOR} & dir /a:s /b "%TP_DIR%"`],
                {
                    env: { ...process.env, TP_DIR: dir },
                    windowsVerbatimArguments: true,
                    windowsHide: true,
                    stdio: ['ignore', 'pipe', 'ignore'],
                },
            );
            const chunks: Buffer[] = [];
            const timer = setTimeout(() => {
                child.kill();
                resolve(undefined);
            }, DIR_TIMEOUT_MS);
            child.stdout.on('data', (c: Buffer) => chunks.push(c));
            child.on('error', () => {
                clearTimeout(timer);
                resolve(undefined);
            });
            child.on('close', () => {
                clearTimeout(timer);
                // "/u" makes the output of internal commands UTF-16, so any name survives
                const text = Buffer.concat(chunks).toString('utf16le');
                if (!text.includes(DIR_SEPARATOR)) {
                    resolve(undefined);
                    return;
                }
                // Hidden or system: both are hidden by file managers like Far
                const names = text
                    .split(/\r?\n/)
                    .map(l => l.replace(/\r$/, ''))
                    .filter(l => l && l.trim() !== DIR_SEPARATOR);
                resolve(new Set(names));
            });
        });
    }

    async read(paths: string[]): Promise<ItemProps[]> {
        const out = await runPowerShell<RawItem[]>(READ_SCRIPT, { paths });
        return out.map(r => {
            if (r.error !== undefined) {
                return { path: r.path, dir: false, attrs: {}, times: {}, error: r.error };
            }
            const attrs: Partial<Record<AttrId, boolean>> = {};
            for (const [id, bit] of Object.entries(WIN_BITS) as [AttrId, number][]) {
                attrs[id] = (r.attrs! & bit) !== 0;
            }
            return { path: r.path, dir: r.dir!, attrs, times: { creation: r.creation, access: r.access, write: r.write } };
        });
    }

    async readTree(paths: string[], token?: vscode.CancellationToken): Promise<Map<string, Partial<Record<AttrId, boolean>>>> {
        const out = new Map<string, Partial<Record<AttrId, boolean>>>();
        if (!paths.length) {
            return out;
        }
        const roots = await runPowerShell<{ path: string; text: string }[]>(READ_TREE_SCRIPT, { paths }, token);
        for (const root of roots) {
            // One line per item: attributes, tab, path relative to the root (empty for the root)
            for (const line of root.text.split('\n')) {
                const tab = line.indexOf('\t');
                if (tab < 0) {
                    continue;
                }
                const bits = Number(line.slice(0, tab));
                const rel = line.slice(tab + 1);
                const attrs: Partial<Record<AttrId, boolean>> = {};
                for (const [id, bit] of Object.entries(WIN_BITS) as [AttrId, number][]) {
                    attrs[id] = (bits & bit) !== 0;
                }
                out.set((rel ? path.join(root.path, rel) : root.path).toLowerCase(), attrs);
            }
        }
        return out;
    }

    async write(paths: string[], change: PropsChange, token?: vscode.CancellationToken): Promise<WriteResult> {
        let set = 0;
        let clear = 0;
        for (const id of ['readonly', 'archive', 'hidden', 'system'] as const) {
            const v = change.attrs[id];
            if (v === true) {
                set |= WIN_BITS[id];
            } else if (v === false) {
                clear |= WIN_BITS[id];
            }
        }
        return runPowerShell<WriteResult>(
            WRITE_SCRIPT,
            {
                paths,
                set,
                clear,
                compress: change.attrs.compressed ?? null,
                creation: change.times.creation ?? null,
                access: change.times.access ?? null,
                write: change.times.write ?? null,
                recursive: change.recursive,
            },
            token,
        );
    }
}

interface RawItem {
    path: string;
    dir?: boolean;
    attrs?: number;
    creation?: number;
    access?: number;
    write?: number;
    error?: string;
}

const POWERSHELL = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

/**
 * Runs a script with Windows PowerShell (always installed, unlike pwsh). The request goes in as
 * base64 JSON on stdin and the answer comes back the same way, which avoids any code page issue.
 */
function runPowerShell<T>(script: string, request: unknown, token?: vscode.CancellationToken): Promise<T> {
    const prolog = [
        `$ErrorActionPreference = 'Stop'`,
        `$req = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json`,
        `function Out-Result($value) { [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $value -Depth 4 -Compress)))) }`,
        `function ConvertTo-Ms([DateTime]$d) { [DateTimeOffset]::new($d.ToUniversalTime()).ToUnixTimeMilliseconds() }`,
        `function ConvertFrom-Ms($ms) { [DateTimeOffset]::FromUnixTimeMilliseconds([long]$ms).UtcDateTime }`,
        // .NET exceptions arrive wrapped in "Exception calling ... with n argument(s)"
        `function Get-ErrorText($err) { $e = $err.Exception; if ($e.InnerException) { $e = $e.InnerException }; $e.Message }`,
    ].join('\n');
    const encoded = Buffer.from(`${prolog}\n${script}`, 'utf16le').toString('base64');
    return new Promise((resolve, reject) => {
        const child = cp.spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
            windowsHide: true,
        });
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        child.stdout.on('data', (c: Buffer) => out.push(c));
        child.stderr.on('data', (c: Buffer) => err.push(c));
        const cancel = token?.onCancellationRequested(() => child.kill());
        child.on('error', e => {
            cancel?.dispose();
            reject(new Error(`Cannot run PowerShell: ${e.message}`));
        });
        child.on('close', code => {
            cancel?.dispose();
            if (token?.isCancellationRequested) {
                reject(new vscode.CancellationError());
                return;
            }
            const text = Buffer.concat(out).toString().trim();
            try {
                if (code !== 0 || !text) {
                    throw new Error();
                }
                resolve(JSON.parse(Buffer.from(text, 'base64').toString('utf8')) as T);
            } catch {
                const message = Buffer.concat(err).toString().trim().split(/\r?\n/)[0];
                reject(new Error(`PowerShell failed${message ? `: ${message}` : ` (exit code ${code})`}`));
            }
        });
        child.stdin.end(Buffer.from(JSON.stringify(request)).toString('base64'));
    });
}

const READ_SCRIPT = `
$result = foreach ($p in $req.paths) {
    try {
        $attrs = [IO.File]::GetAttributes($p)
        $dir = ($attrs -band [IO.FileAttributes]::Directory) -ne 0
        $info = if ($dir) { [IO.DirectoryInfo]::new($p) } else { [IO.FileInfo]::new($p) }
        @{ path = $p; dir = $dir; attrs = [int]$attrs
           creation = ConvertTo-Ms $info.CreationTimeUtc; access = ConvertTo-Ms $info.LastAccessTimeUtc
           write = ConvertTo-Ms $info.LastWriteTimeUtc }
    } catch {
        @{ path = $p; error = Get-ErrorText $_ }
    }
}
Out-Result @($result)
`;

// Lines of text instead of JSON objects: ConvertTo-Json is slow for large trees
const READ_TREE_SCRIPT = `
$result = foreach ($root in $req.paths) {
    $sb = [Text.StringBuilder]::new()
    try {
        $a = [int][IO.File]::GetAttributes($root)
        $null = $sb.Append($a).Append("\`t").Append("\`n")
        # Directory, but not a link or junction
        if (($a -band 0x10) -and -not ($a -band 0x400)) {
            $stack = [Collections.Generic.Stack[object]]::new()
            $stack.Push(@([IO.DirectoryInfo]::new($root), ''))
            while ($stack.Count) {
                $top = $stack.Pop()
                try { $children = $top[0].GetFileSystemInfos() } catch { continue }
                foreach ($c in $children) {
                    $rel = if ($top[1]) { $top[1] + '\\' + $c.Name } else { $c.Name }
                    $ca = [int]$c.Attributes
                    $null = $sb.Append($ca).Append("\`t").Append($rel).Append("\`n")
                    if (($ca -band 0x10) -and -not ($ca -band 0x400)) { $stack.Push(@($c, $rel)) }
                }
            }
        }
    } catch {}
    @{ path = $root; text = $sb.ToString() }
}
Out-Result @($result)
`;

// Attributes that SetAttributes accepts; compressed / encrypted need their own APIs
const WRITE_SCRIPT = `
$settable = 0x1 -bor 0x2 -bor 0x4 -bor 0x20 -bor 0x100 -bor 0x1000 -bor 0x2000
$errors = [Collections.Generic.List[string]]::new()
$changed = 0
function Update-Entry([IO.FileSystemInfo]$info) {
    try {
        $info.Refresh()
        $old = [int]$info.Attributes
        $new = (($old -band $settable) -band (-bnot [int]$req.clear)) -bor [int]$req.set
        # Read-only blocks changing the times (and the compression of folders)
        if ($old -band 1) { $info.Attributes = $old -band (-bnot 1) -band $settable }
        try {
            if ($null -ne $req.creation) { $info.CreationTimeUtc = ConvertFrom-Ms $req.creation }
            if ($null -ne $req.write) { $info.LastWriteTimeUtc = ConvertFrom-Ms $req.write }
            if ($null -ne $req.access) { $info.LastAccessTimeUtc = ConvertFrom-Ms $req.access }
            $compressed = ($old -band 0x800) -ne 0
            if ($null -ne $req.compress -and $req.compress -ne $compressed) {
                $flag = if ($req.compress) { '/c' } else { '/u' }
                $null = & compact.exe $flag /q /a $info.FullName 2>&1
                if ($LASTEXITCODE -ne 0) { throw "compact.exe failed (exit code $LASTEXITCODE)" }
            }
        } finally {
            $info.Attributes = if ($new -eq 0) { [IO.FileAttributes]::Normal } else { $new }
        }
        $script:changed++
    } catch {
        $errors.Add("$($info.FullName): $(Get-ErrorText $_)")
    }
}
function Update-Tree([IO.DirectoryInfo]$dir) {
    try { $children = $dir.GetFileSystemInfos() } catch { $errors.Add("$($dir.FullName): $(Get-ErrorText $_)"); return }
    foreach ($c in $children) {
        # Links and junctions are changed themselves, but not entered
        if ($c -is [IO.DirectoryInfo] -and -not ($c.Attributes -band [IO.FileAttributes]::ReparsePoint)) { Update-Tree $c }
        Update-Entry $c
    }
}
foreach ($p in $req.paths) {
    try {
        $isDir = ([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::Directory) -ne 0
    } catch {
        $errors.Add("$($p): $(Get-ErrorText $_)"); continue
    }
    if ($isDir) {
        $d = [IO.DirectoryInfo]::new($p)
        if ($req.recursive -and -not ($d.Attributes -band [IO.FileAttributes]::ReparsePoint)) { Update-Tree $d }
        Update-Entry $d
    } else {
        Update-Entry ([IO.FileInfo]::new($p))
    }
}
Out-Result @{ changed = $changed; errors = @($errors) }
`;

// -------------------------------------------------------------- Linux, macOS

/**
 * Linux and macOS have no hidden / read-only attributes in the Windows sense: hidden means a
 * dot prefix, and permissions are a separate topic. Node can set the access and modification
 * times; the creation time can only be read (and is not known on every file system).
 */
class PosixAttributes implements AttributeProvider {
    readonly attributes: readonly AttrDef[] = [];
    readonly times: readonly TimeDef[] = [
        { id: 'creation', label: 'Created', editable: false, title: 'Cannot be changed on this system' },
        { id: 'write', label: 'Modified', editable: true },
        { id: 'access', label: 'Accessed', editable: true },
    ];

    async hiddenNames(): Promise<Set<string> | undefined> {
        return undefined;
    }

    async read(paths: string[]): Promise<ItemProps[]> {
        return Promise.all(
            paths.map(async (p): Promise<ItemProps> => {
                try {
                    const st = await fsp.stat(p);
                    return {
                        path: p,
                        dir: st.isDirectory(),
                        attrs: {},
                        // 0 means the file system does not record it
                        times: { creation: st.birthtimeMs || undefined, access: st.atimeMs, write: st.mtimeMs },
                    };
                } catch (e) {
                    return { path: p, dir: false, attrs: {}, times: {}, error: e instanceof Error ? e.message : String(e) };
                }
            }),
        );
    }

    async readTree(): Promise<Map<string, Partial<Record<AttrId, boolean>>>> {
        return new Map();
    }

    async write(paths: string[], change: PropsChange, token?: vscode.CancellationToken): Promise<WriteResult> {
        const result: WriteResult = { changed: 0, errors: [] };
        const { access, write } = change.times;
        if (access === undefined && write === undefined) {
            return result;
        }
        const apply = async (p: string, link: boolean) => {
            try {
                const st = link ? await fsp.lstat(p) : await fsp.stat(p);
                const a = new Date(access ?? st.atimeMs);
                const m = new Date(write ?? st.mtimeMs);
                await (link ? fsp.lutimes(p, a, m) : fsp.utimes(p, a, m));
                result.changed++;
            } catch (e) {
                result.errors.push(`${p}: ${e instanceof Error ? e.message : e}`);
            }
        };
        const walk = async (dir: string) => {
            let children: import('fs').Dirent[];
            try {
                children = await fsp.readdir(dir, { withFileTypes: true });
            } catch (e) {
                result.errors.push(`${dir}: ${e instanceof Error ? e.message : e}`);
                return;
            }
            for (const c of children) {
                if (token?.isCancellationRequested) {
                    throw new vscode.CancellationError();
                }
                const full = path.join(dir, c.name);
                // Symbolic links are changed themselves, but not followed
                if (c.isDirectory()) {
                    await walk(full);
                }
                await apply(full, c.isSymbolicLink());
            }
        };
        for (const p of paths) {
            if (change.recursive && (await fsp.lstat(p).catch(() => undefined))?.isDirectory()) {
                await walk(p);
            }
            await apply(p, false);
        }
        return result;
    }
}
