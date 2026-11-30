// External programs the extension can use (7-Zip, RAR): finding them, checking that they are
// what they claim to be, and running them without a console window.

import * as vscode from 'vscode';
import { ChildProcessByStdio, spawn } from 'child_process';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import type { Readable } from 'stream';

export type ToolId = 'sevenZip' | 'rar';

interface ToolDef {
    /** Shown in the settings dialog and messages. */
    readonly name: string;
    /** Setting under "twinPane.integrations" with the path chosen by the user. */
    readonly setting: string;
    /** Program names searched in PATH, in order of preference (without the Windows .exe extension). */
    readonly candidates: string[];
    /** What the program is expected to be, for "not supported" messages. */
    readonly expected: string;
    /** Reads the version from the output of the program run without arguments. */
    identify(output: string): { version: string; note?: string } | { problem: string } | undefined;
}

export const TOOLS: Record<ToolId, ToolDef> = {
    sevenZip: {
        name: '7-Zip',
        setting: 'sevenZipPath',
        candidates: ['7z', '7zz', '7za'],
        expected: 'the 7z executable',
        identify(output) {
            // "7-Zip 23.01 (x64)", "7-Zip (a) 23.01", "7-Zip (z) 24.08", p7zip: "7-Zip [64] 16.02"
            const m = /^\s*7-Zip\s+(?:\((\w)\)\s+)?(?:\[\d+\]\s+)?(\d+\.\d+)/m.exec(output);
            if (!m) {
                return undefined;
            }
            const note =
                m[1] === 'a'
                    ? 'Standalone version (7za): some formats, e.g. RAR, are not supported.'
                    : m[1] === 'r'
                      ? 'Reduced version (7zr): only 7z archives are supported.'
                      : undefined;
            return { version: m[2], note };
        },
    },
    rar: {
        name: 'RAR',
        setting: 'rarPath',
        candidates: ['rar'],
        expected: 'the rar executable',
        identify(output) {
            if (/^\s*UNRAR\s+\d/m.test(output)) {
                return { problem: 'This is UnRAR, which can only extract. Select the rar executable instead.' };
            }
            const m = /^\s*RAR\s+(\d+\.\d+)/m.exec(output);
            return m ? { version: m[1] } : undefined;
        },
    },
};

export interface ToolStatus {
    readonly id: ToolId;
    /** "invalid": a program was chosen in the settings, but it cannot be used. */
    readonly state: 'found' | 'missing' | 'invalid';
    /** The program that is used (found) or was rejected (invalid). */
    readonly path?: string;
    readonly version?: string;
    /** The path comes from the settings rather than from PATH. */
    readonly configured: boolean;
    /** One line for the settings dialog. */
    readonly message: string;
    /** Extra remark, e.g. limitations of the found version. */
    readonly note?: string;
}

export interface RunResult {
    code: number;
    stdout: Buffer;
    stderr: Buffer;
}

/** The program could not be started or did not finish in time. */
export class ToolRunError extends Error {}

/**
 * Runs a console program without a console window and without a shell, so arguments are
 * passed as they are. stdin is closed: a program asking for input gets end of file.
 */
export function runTool(
    exe: string,
    args: string[],
    opts: { cwd?: string; timeoutMs?: number; stdoutFile?: string } = {},
): Promise<RunResult> {
    return new Promise((resolve, reject) => {
        let child: ChildProcessByStdio<null, Readable, Readable>;
        try {
            child = spawn(exe, args, { cwd: opts.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) {
            // Some failures throw instead of emitting 'error', e.g. EFTYPE for a file that is not a program
            reject(new ToolRunError(`Cannot run ${exe}: ${e instanceof Error ? e.message : String(e)}`));
            return;
        }
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        let timer: NodeJS.Timeout | undefined;
        let fileDone: Promise<void> = Promise.resolve();
        if (opts.stdoutFile) {
            const file = fs.createWriteStream(opts.stdoutFile);
            child.stdout.pipe(file);
            fileDone = new Promise((ok, fail) => {
                file.on('finish', ok);
                file.on('error', e => {
                    // pipe() stops on errors; keep reading, so the program cannot block on a full pipe
                    child.stdout.resume();
                    fail(e);
                });
            });
            // Handled in 'close'; this only keeps an early failure from counting as unhandled
            fileDone.catch(() => undefined);
        } else {
            child.stdout.on('data', (b: Buffer) => out.push(b));
        }
        child.stderr.on('data', (b: Buffer) => err.push(b));
        if (opts.timeoutMs) {
            timer = setTimeout(() => {
                child.kill();
                reject(new ToolRunError(`${path.basename(exe)} did not finish within ${opts.timeoutMs! / 1000} seconds.`));
            }, opts.timeoutMs);
        }
        child.on('error', e => {
            clearTimeout(timer);
            reject(new ToolRunError(`Cannot run ${exe}: ${e.message}`));
        });
        child.on('close', code => {
            clearTimeout(timer);
            fileDone.then(
                () => resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }),
                reject,
            );
        });
    });
}

/** Looks for `name` in the folders of PATH. */
async function findInPath(name: string): Promise<string | undefined> {
    const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
    const file = process.platform === 'win32' ? name + '.exe' : name;
    for (const dir of dirs) {
        const p = path.join(dir.replace(/^"(.*)"$/, '$1'), file);
        try {
            const st = await fsp.stat(p);
            if (st.isFile()) {
                if (process.platform !== 'win32') {
                    await fsp.access(p, fs.constants.X_OK);
                }
                return p;
            }
        } catch {
            // not in this folder
        }
    }
    return undefined;
}

const CONFIG = 'twinPane.integrations';

/**
 * Status of the external programs. The status is cached until the settings change or a
 * check is forced (the settings dialog and the "Create archive" dialog force one, so a
 * program installed in the meantime is picked up).
 */
export class ExternalTools implements vscode.Disposable {
    private readonly statuses = new Map<ToolId, ToolStatus>();
    private readonly pending = new Map<ToolId, Promise<ToolStatus>>();
    private readonly emitter = new vscode.EventEmitter<ToolId>();
    private readonly listener: vscode.Disposable;
    /** Fires when the status of a program was checked again. */
    readonly onDidChange = this.emitter.event;

    constructor() {
        this.listener = vscode.workspace.onDidChangeConfiguration(e => {
            for (const id of Object.keys(TOOLS) as ToolId[]) {
                if (e.affectsConfiguration(`${CONFIG}.${TOOLS[id].setting}`)) {
                    void this.check(id, true);
                }
            }
        });
        for (const id of Object.keys(TOOLS) as ToolId[]) {
            void this.check(id);
        }
    }

    dispose(): void {
        this.listener.dispose();
        this.emitter.dispose();
    }

    /** The last known status; undefined before the first check finished. */
    current(id: ToolId): ToolStatus | undefined {
        return this.statuses.get(id);
    }

    /** The program to run, if it was found. */
    available(id: ToolId): string | undefined {
        const s = this.statuses.get(id);
        return s?.state === 'found' ? s.path : undefined;
    }

    /** Checks the program, or returns the cached status unless `force`. */
    check(id: ToolId, force = false): Promise<ToolStatus> {
        const cached = this.statuses.get(id);
        if (cached && !force) {
            return Promise.resolve(cached);
        }
        let p = this.pending.get(id);
        if (!p || force) {
            p = this.detect(id).then(s => {
                if (this.pending.get(id) === p) {
                    this.pending.delete(id);
                    this.statuses.set(id, s);
                    this.emitter.fire(id);
                }
                return s;
            });
            this.pending.set(id, p);
        }
        return p;
    }

    checkAll(force = false): Promise<ToolStatus[]> {
        return Promise.all((Object.keys(TOOLS) as ToolId[]).map(id => this.check(id, force)));
    }

    /**
     * The program to run: from the cache, or checked again if it was not found before
     * (it may have been installed since).
     */
    async resolve(id: ToolId): Promise<string | undefined> {
        let s = await this.check(id);
        // A program chosen in the settings that does not work is not retried on every use
        if (s.state === 'missing') {
            s = await this.check(id, true);
        }
        return s.state === 'found' ? s.path : undefined;
    }

    /** The path chosen in the settings; empty means "search PATH". */
    configuredPath(id: ToolId): string {
        return vscode.workspace.getConfiguration(CONFIG).get<string>(TOOLS[id].setting, '').trim();
    }

    /** Stores the chosen program (undefined: search PATH again) and checks it. */
    async configure(id: ToolId, exe: string | undefined): Promise<ToolStatus> {
        await vscode.workspace.getConfiguration(CONFIG).update(TOOLS[id].setting, exe || undefined, vscode.ConfigurationTarget.Global);
        return this.check(id, true);
    }

    private async detect(id: ToolId): Promise<ToolStatus> {
        const def = TOOLS[id];
        const configured = this.configuredPath(id);
        if (configured) {
            const exe = path.resolve(configured.replace(/^"(.*)"$/, '$1'));
            try {
                if (!(await fsp.stat(exe)).isFile()) {
                    throw new Error();
                }
            } catch {
                return { id, state: 'invalid', path: exe, configured: true, message: 'The selected file does not exist.' };
            }
            return this.verify(id, exe, true);
        }
        for (const name of def.candidates) {
            const exe = await findInPath(name);
            if (exe) {
                const s = await this.verify(id, exe, false);
                if (s.state === 'found') {
                    return s;
                }
            }
        }
        const names = def.candidates.map(c => (process.platform === 'win32' ? c + '.exe' : c)).join(', ');
        return { id, state: 'missing', configured: false, message: `Not found in PATH (looked for ${names}).` };
    }

    /** Runs the program without arguments: both print their name and version first. */
    private async verify(id: ToolId, exe: string, configured: boolean): Promise<ToolStatus> {
        const def = TOOLS[id];
        let output = '';
        try {
            const r = await runTool(exe, [], { timeoutMs: 5000 });
            output = r.stdout.toString('utf8') + '\n' + r.stderr.toString('utf8');
        } catch (e) {
            return {
                id,
                state: 'invalid',
                path: exe,
                configured,
                message: `Not supported: this is not ${def.expected}.`,
                note: e instanceof Error ? e.message : undefined,
            };
        }
        const info = def.identify(output);
        if (!info) {
            return { id, state: 'invalid', path: exe, configured, message: `Not supported: this is not ${def.expected}.` };
        }
        if ('problem' in info) {
            return { id, state: 'invalid', path: exe, configured, message: `Not supported. ${info.problem}` };
        }
        return {
            id,
            state: 'found',
            path: exe,
            version: info.version,
            configured,
            message: `${def.name} ${info.version} found${configured ? '' : ' in PATH'}.`,
            note: info.note,
        };
    }
}
