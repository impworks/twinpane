// Archive formats handled by the 7-Zip console program (7z.exe), found by ExternalTools:
// 7z (read and write), compressed TARs that Node cannot unpack, and many read-only formats.

import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ExternalTools, RunResult, runTool } from '../tools';
import { CliArchiver, CliPasswords, errorText, parseLocalTime, updateArchive } from './cli';
import { TarArchive } from './tarfile';
import {
    ArchiveCapabilities,
    ArchiveFormat,
    ArchiveItem,
    ArchiveReader,
    ArchiveWriteOptions,
    CompressionLevel,
    PasswordRequiredError,
    WriteItem,
} from './types';

const WIN = process.platform === 'win32';

/**
 * Passed when no password is known: 7-Zip would otherwise ask for one on the console when
 * the file list is encrypted. Random, so it cannot be anybody's real password.
 */
export const NO_PASSWORD = 'no-password-' + crypto.randomBytes(12).toString('hex');

export const SEVEN_ZIP_HINT =
    'make sure 7z (7-Zip) is in your PATH environment variable, or select it in the Twin Pane settings (F9), Integrations tab.';

/** UTF-8 console output (Windows) and list files. */
const CHARSET = WIN ? ['-sccUTF-8', '-scsUTF-8'] : ['-scsUTF-8'];
/** No progress or file names on stdout; errors still go to stderr. */
const QUIET = ['-bso0', '-bsp0'];

const MX: Record<CompressionLevel, number> = { store: 0, fastest: 1, normal: 5, best: 9 };

/**
 * Runs 7-Zip. Exit code 1 is a warning ("data after the end of the archive" when listing),
 * accepted only where `warningsOk`.
 */
async function run7z(
    exe: string,
    args: string[],
    opts: { cwd?: string; stdoutFile?: string; password?: string; binary?: boolean; warningsOk?: boolean; encrypted?: boolean } = {},
): Promise<RunResult> {
    const r = await runTool(exe, args, { cwd: opts.cwd, stdoutFile: opts.stdoutFile });
    if (r.code === 0 || (r.code === 1 && opts.warningsOk)) {
        return r;
    }
    const stdout = opts.binary || opts.stdoutFile ? '' : r.stdout.toString('utf8');
    const text = errorText(r.stderr.toString('utf8'), stdout);
    // Without -p, 7-Zip asks for the password of an encrypted file list (and gets end of file)
    if (/enter password/i.test(stdout + r.stderr.toString('utf8'))) {
        throw new PasswordRequiredError(false);
    }
    // A wrong password shows as "Wrong password?", or just as damaged data / headers
    if (/wrong password|cannot open encrypted archive/i.test(text) || (opts.encrypted && /data error|crc failed|headers error/i.test(text))) {
        throw new PasswordRequiredError(opts.password !== undefined);
    }
    throw new Error(`7-Zip: ${text.replace(/^ERROR:\s*/i, '') || `failed with exit code ${r.code}.`}`);
}

/** Runs `fn` with a temporary list file holding `lines` (avoids command line limits and "-" names). */
async function withListFile<T>(lines: string[], fn: (arg: string) => Promise<T>): Promise<T> {
    const file = path.join(os.tmpdir(), `twin-pane-${crypto.randomBytes(6).toString('hex')}.lst`);
    await fsp.writeFile(file, lines.join('\n') + '\n', 'utf8');
    try {
        return await fn('@' + file);
    } finally {
        await fsp.rm(file, { force: true }).catch(() => undefined);
    }
}

/** Parses the output of "7z l -slt": one "Key = value" block per entry after the "----------" line. */
function parseList(text: string, archive: string): ArchiveItem[] {
    const start = text.search(/^-{10,}\s*$/m);
    if (start < 0) {
        return [];
    }
    const items: ArchiveItem[] = [];
    for (const block of text.slice(start).replace(/^-+\s*/, '').split(/\r?\n\s*\r?\n/)) {
        const rec: Record<string, string> = {};
        for (const line of block.split(/\r?\n/)) {
            const m = /^([^=]+?) =\s?(.*)$/.exec(line);
            if (m) {
                rec[m[1]] = m[2];
            }
        }
        // Blocks without any entry property (e.g. warnings after the list) are no entries
        if (!('Path' in rec) && !('Size' in rec)) {
            continue;
        }
        // Compressed single files without a stored name (GZIP), or without a Path line at all
        // (BZIP2, XZ), are named after the archive
        let p = rec.Path || path.parse(archive).name;
        if (WIN) {
            p = p.replace(/\\/g, '/');
        }
        const attrs = rec.Attributes ?? '';
        const dir =
            rec.Folder === '+' ||
            /^[A-Z_.]*D/.test(attrs.split(' ')[0]) || // Windows attributes: "D", "D...."
            /(^|\s)d[r-][w-]/.test(attrs); // Unix mode: "drwxr-xr-x"
        items.push({
            path: p.replace(/^\/+|\/+$/g, ''),
            dir,
            size: dir ? 0 : Number(rec.Size) || 0,
            mtime: parseLocalTime(rec.Modified),
            encrypted: rec.Encrypted === '+',
        });
    }
    return items.filter(i => i.path);
}

/**
 * Lists the archive. Without a password 7-Zip asks for one if the file list is encrypted,
 * which tells reliably that it is; a password is only passed once that happened.
 */
async function list7z(exe: string, file: string, password: string | undefined): Promise<ArchiveItem[]> {
    const pw = password !== undefined ? [`-p${password}`] : [];
    const r = await run7z(exe, ['l', '-slt', ...CHARSET, ...pw, '-y', '--', file], {
        password,
        warningsOk: true,
        encrypted: password !== undefined,
    });
    return parseList(r.stdout.toString('utf8'), file);
}

/** An archive read through 7-Zip. */
export class SevenZipArchive implements ArchiveReader {
    private constructor(
        private readonly exe: string,
        readonly file: string,
        readonly items: ArchiveItem[],
        readonly headerEncrypted: boolean,
    ) {}

    /** Throws PasswordRequiredError if the file list is encrypted and `password` does not open it. */
    static async open(exe: string, file: string, password: string | undefined): Promise<SevenZipArchive> {
        const items = await list7z(exe, file, password);
        // The manager only passes a password after opening without one failed
        return new SevenZipArchive(exe, file, items, password !== undefined);
    }

    async read(item: ArchiveItem, password: string | undefined): Promise<Buffer> {
        if (item.dir) {
            return Buffer.alloc(0);
        }
        if (item.encrypted && password === undefined) {
            throw new PasswordRequiredError(false);
        }
        const r = await run7z(
            this.exe,
            ['e', '-so', '-r-', '-spd', ...CHARSET, `-p${password ?? NO_PASSWORD}`, '-y', '--', this.file, item.path],
            { password, binary: true, encrypted: item.encrypted || this.headerEncrypted },
        );
        return r.stdout;
    }
}

/** 7-Zip commands for writing 7z archives (see updateArchive). */
function sevenZipArchiver(exe: string): CliArchiver {
    const pw = (p: CliPasswords) => `-p${p.header ?? p.source ?? NO_PASSWORD}`;
    return {
        label: '7-Zip',
        extension: '.7z',
        async delete(archive, paths, p) {
            await withListFile(paths, l => run7z(exe, ['d', '-t7z', '-spd', '-r-', ...CHARSET, pw(p), '-y', ...QUIET, archive, l]));
        },
        async rename(archive, pairs, p) {
            await withListFile(pairs.flat(), l => run7z(exe, ['rn', '-t7z', '-spd', ...CHARSET, pw(p), '-y', ...QUIET, archive, l]));
        },
        async add(archive, cwd, paths, o) {
            const enc =
                o.headerPassword !== undefined
                    ? [`-p${o.headerPassword}`, '-mhe=on']
                    : o.password !== undefined
                      ? [`-p${o.password}`]
                      : [];
            await withListFile(paths, l =>
                run7z(exe, ['a', '-t7z', '-spd', ...CHARSET, `-mx${MX[o.compression]}`, ...enc, '-y', ...QUIET, archive, l], { cwd }),
            );
        },
        async listFiles(archive, p) {
            return (await list7z(exe, archive, p.header)).filter(i => !i.dir).map(i => i.path);
        },
    };
}

// ----------------------------------------------------------------- formats

const ALL_LEVELS: CompressionLevel[] = ['store', 'fastest', 'normal', 'best'];

/** 7z archives: read and written with 7-Zip. */
export class SevenZipFormat implements ArchiveFormat {
    readonly id = '7z';
    readonly label = '7Z';
    readonly extension = '.7z';
    readonly capabilities: ArchiveCapabilities = {
        compression: ALL_LEVELS,
        encryption: ['none', 'files', 'filesAndHeader'],
        volumes: false,
        encryptionMethod: 'AES-256',
    };

    constructor(private readonly tools: ExternalTools) {}

    canOpen(file: vscode.Uri): boolean {
        return /\.7z$/i.test(file.path);
    }

    async open(file: vscode.Uri, password: string | undefined): Promise<ArchiveReader> {
        const exe = await this.tools.resolve('sevenZip');
        if (!exe) {
            throw new Error(`To open 7Z archives, ${SEVEN_ZIP_HINT}`);
        }
        return SevenZipArchive.open(exe, file.fsPath, password);
    }

    get write(): ArchiveFormat['write'] {
        return this.tools.available('sevenZip') ? this.writeArchive : undefined;
    }

    get writeUnavailable(): string | undefined {
        return this.tools.available('sevenZip') ? undefined : `To create and change 7Z archives, ${SEVEN_ZIP_HINT}`;
    }

    private readonly writeArchive = async (
        file: vscode.Uri,
        items: WriteItem[],
        source: ArchiveReader | undefined,
        options: ArchiveWriteOptions,
    ): Promise<void> => {
        const exe = await this.tools.resolve('sevenZip');
        if (!exe) {
            throw new Error(`To create and change 7Z archives, ${SEVEN_ZIP_HINT}`);
        }
        await updateArchive(sevenZipArchiver(exe), file.fsPath, items, source, options);
    };
}

interface ReadOnlyType {
    id: string;
    label: string;
    pattern: RegExp;
}

/** Formats 7-Zip reads but the extension does not write. */
const READ_ONLY_TYPES: ReadOnlyType[] = [
    { id: 'cab', label: 'CAB', pattern: /\.cab$/i },
    { id: 'iso', label: 'ISO', pattern: /\.iso$/i },
    { id: 'wim', label: 'WIM', pattern: /\.(wim|swm|esd)$/i },
    { id: 'arj', label: 'ARJ', pattern: /\.arj$/i },
    { id: 'lzh', label: 'LZH', pattern: /\.(lzh|lha)$/i },
    { id: 'cpio', label: 'CPIO', pattern: /\.cpio$/i },
    { id: 'rpm', label: 'RPM', pattern: /\.rpm$/i },
    { id: 'deb', label: 'DEB', pattern: /\.deb$/i },
    { id: 'dmg', label: 'DMG', pattern: /\.dmg$/i },
    { id: 'vhd', label: 'VHD', pattern: /\.(vhd|vhdx)$/i },
    { id: 'msi', label: 'MSI', pattern: /\.msi$/i },
    { id: 'chm', label: 'CHM', pattern: /\.chm$/i },
    { id: 'xar', label: 'XAR', pattern: /\.xar$/i },
    { id: 'squashfs', label: 'SquashFS', pattern: /\.squashfs$/i },
    // Single compressed files; .tar.gz and friends are matched by TAR formats registered earlier
    { id: 'gz', label: 'GZIP', pattern: /\.gz$/i },
    { id: 'bz2', label: 'BZIP2', pattern: /\.bz2$/i },
    { id: 'xz', label: 'XZ', pattern: /\.xz$/i },
    { id: 'lzma', label: 'LZMA', pattern: /\.lzma$/i },
    { id: 'z', label: 'Z', pattern: /\.z$/i },
];

/** A format 7-Zip can read; changing such archives is not supported. */
export class SevenZipReadOnlyFormat implements ArchiveFormat {
    readonly id: string;
    readonly label: string;
    readonly extension: string;
    readonly capabilities: ArchiveCapabilities = { compression: [], encryption: ['none'], volumes: false };

    static all(tools: ExternalTools): SevenZipReadOnlyFormat[] {
        return READ_ONLY_TYPES.map(t => new SevenZipReadOnlyFormat(t, tools));
    }

    private constructor(
        private readonly type: ReadOnlyType,
        private readonly tools: ExternalTools,
    ) {
        this.id = type.id;
        this.label = type.label;
        this.extension = '.' + type.id;
    }

    canOpen(file: vscode.Uri): boolean {
        return this.type.pattern.test(file.path);
    }

    async open(file: vscode.Uri, password: string | undefined): Promise<ArchiveReader> {
        const exe = await this.tools.resolve('sevenZip');
        if (!exe) {
            throw new Error(`To open ${this.label} files, ${SEVEN_ZIP_HINT}`);
        }
        return SevenZipArchive.open(exe, file.fsPath, password);
    }
}

/** A TAR inside a compression Node cannot unpack: 7-Zip unpacks it to a temporary .tar. */
class UnpackedTar implements ArchiveReader {
    private constructor(
        private readonly tar: TarArchive,
        private readonly temp: string,
    ) {}

    static async open(exe: string, file: string): Promise<UnpackedTar> {
        const dir = path.join(os.tmpdir(), 'twin-pane-tar');
        await fsp.mkdir(dir, { recursive: true });
        const temp = path.join(dir, crypto.randomBytes(8).toString('hex') + '.tar');
        try {
            await run7z(exe, ['e', '-so', ...CHARSET, `-p${NO_PASSWORD}`, '-y', '--', file], { stdoutFile: temp });
            return new UnpackedTar(await TarArchive.open(temp, 'none'), temp);
        } catch (e) {
            await fsp.rm(temp, { force: true }).catch(() => undefined);
            throw e;
        }
    }

    get items(): readonly ArchiveItem[] {
        return this.tar.items;
    }

    read(item: ArchiveItem): Promise<Buffer> {
        return this.tar.read(item);
    }

    async dispose(): Promise<void> {
        await this.tar.dispose();
        await fsp.rm(this.temp, { force: true });
    }
}

const COMPRESSED_TARS: ReadOnlyType[] = [
    { id: 'tbz2', label: 'TAR.BZ2', pattern: /\.(tar\.bz2|tbz2?|tb2)$/i },
    { id: 'txz', label: 'TAR.XZ', pattern: /\.(tar\.xz|txz)$/i },
    { id: 'tlz', label: 'TAR.LZMA', pattern: /\.(tar\.lzma|tlz)$/i },
    { id: 'taz', label: 'TAR.Z', pattern: /\.(tar\.z|taz)$/i },
];

/** TAR compressed with bzip2, xz, ...: unpacked with 7-Zip, read-only. */
export class SevenZipTarFormat implements ArchiveFormat {
    readonly id: string;
    readonly label: string;
    readonly extension: string;
    readonly capabilities: ArchiveCapabilities = { compression: [], encryption: ['none'], volumes: false };

    static all(tools: ExternalTools): SevenZipTarFormat[] {
        return COMPRESSED_TARS.map(t => new SevenZipTarFormat(t, tools));
    }

    private constructor(
        private readonly type: ReadOnlyType,
        private readonly tools: ExternalTools,
    ) {
        this.id = type.id;
        this.label = type.label;
        this.extension = '.' + type.label.toLowerCase();
    }

    canOpen(file: vscode.Uri): boolean {
        return this.type.pattern.test(file.path);
    }

    async open(file: vscode.Uri): Promise<ArchiveReader> {
        const exe = await this.tools.resolve('sevenZip');
        if (!exe) {
            throw new Error(`To open ${this.label} archives, ${SEVEN_ZIP_HINT}`);
        }
        return UnpackedTar.open(exe, file.fsPath);
    }
}
