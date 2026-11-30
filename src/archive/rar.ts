// RAR archives. With the RAR console program (rar.exe from WinRAR) they are read and written;
// with only 7-Zip they are read-only; with neither they cannot be opened.

import * as vscode from 'vscode';
import { ExternalTools, RunResult, runTool } from '../tools';
import { CliArchiver, CliPasswords, errorText, parseLocalTime, updateArchive } from './cli';
import { NO_PASSWORD, SevenZipArchive } from './sevenzip';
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

const RAR_HINT =
    'make sure rar (from WinRAR) is in your PATH environment variable, or select it in the Twin Pane settings (F9), Integrations tab.';
const OPEN_HINT =
    'To open RAR archives, make sure rar (from WinRAR) or 7z (7-Zip) is in your PATH environment variable, or select one of them in the Twin Pane settings (F9), Integrations tab.';

/** RAR on Windows writes UTF-16 to pipes with -scur; elsewhere output is UTF-8. */
const CHARSET = WIN ? ['-scur'] : [];

const LEVEL: Record<CompressionLevel, number> = { store: 0, fastest: 1, normal: 3, best: 5 };

const EXIT_MESSAGES: Record<number, string> = {
    2: 'a fatal error occurred.',
    3: 'the archive is damaged (CRC error).',
    4: 'the archive is locked.',
    5: 'cannot write to the disk.',
    6: 'cannot open a file.',
    7: 'wrong command line.',
    8: 'not enough memory.',
    9: 'cannot create a file.',
    10: 'no files matching the given names.',
    11: 'wrong password.',
    255: 'cancelled.',
};

/** Output of RAR: UTF-16 with or without byte order mark (Windows, -scur), or UTF-8. */
function decode(b: Buffer): string {
    if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) {
        return b.subarray(2).toString('utf16le');
    }
    let zeros = 0;
    const n = Math.min(b.length, 400);
    for (let i = 1; i < n; i += 2) {
        if (b[i] === 0) {
            zeros++;
        }
    }
    return n > 4 && zeros > n / 4 ? b.toString('utf16le') : b.toString('utf8');
}

/** Archive paths as RAR expects them on the command line. */
const native = (p: string) => (WIN ? p.replace(/\//g, '\\') : p);

async function runRar(
    exe: string,
    args: string[],
    opts: { cwd?: string; password?: string; binary?: boolean; okCodes?: number[]; encrypted?: boolean } = {},
): Promise<RunResult> {
    const r = await runTool(exe, args, { cwd: opts.cwd });
    if (r.code === 0 || r.code === 1 || opts.okCodes?.includes(r.code)) {
        return r;
    }
    const text = errorText(decode(r.stderr), opts.binary ? '' : decode(r.stdout));
    // RAR 5+ reports a wrong password as 11; older versions as a CRC error of encrypted data
    if (r.code === 11 || (r.code === 3 && opts.encrypted) || /password is incorrect|incorrect password|wrong password/i.test(text)) {
        throw new PasswordRequiredError(opts.password !== undefined);
    }
    throw new Error(`RAR: ${text || EXIT_MESSAGES[r.code] || `failed with exit code ${r.code}.`}`);
}

/** Splits arguments into chunks that stay well below the Windows command line limit. */
function chunks<T>(items: T[], size: (t: T) => number, max = 24000): T[][] {
    const out: T[][] = [];
    let cur: T[] = [];
    let len = 0;
    for (const it of items) {
        const n = size(it) + 3;
        if (cur.length && len + n > max) {
            out.push(cur);
            cur = [];
            len = 0;
        }
        cur.push(it);
        len += n;
    }
    if (cur.length) {
        out.push(cur);
    }
    return out;
}

/** Parses "rar lt": blocks of "Key: value" lines, one per entry, starting with "Name:". */
function parseList(text: string): ArchiveItem[] {
    const items: ArchiveItem[] = [];
    for (const block of text.split(/\r?\n\s*\r?\n/)) {
        const rec: Record<string, string> = {};
        let encrypted = false;
        for (const line of block.split(/\r?\n/)) {
            const m = /^\s*([A-Za-z][A-Za-z0-9 ]*?):\s?(.*)$/.exec(line);
            if (!m) {
                continue;
            }
            rec[m[1]] = m[2];
            if (m[1] !== 'Name' && /encrypt/i.test(line)) {
                encrypted = true;
            }
        }
        if (!('Name' in rec) || /service/i.test(rec.Type ?? '')) {
            continue;
        }
        const dir = /directory|folder/i.test(rec.Type ?? '');
        const p = (WIN ? rec.Name.replace(/\\/g, '/') : rec.Name).replace(/^\/+|\/+$/g, '');
        if (!p) {
            continue;
        }
        items.push({
            path: p,
            dir,
            size: dir ? 0 : Number(rec.Size) || 0,
            mtime: parseLocalTime(rec.mtime ?? rec.Modified),
            encrypted: encrypted && !dir,
        });
    }
    return items;
}

async function listRar(exe: string, file: string, password: string | undefined): Promise<ArchiveItem[]> {
    const r = await runRar(exe, ['lt', ...CHARSET, `-p${password ?? NO_PASSWORD}`, '-y', '--', file], { password });
    return parseList(decode(r.stdout));
}

/** A RAR archive read with the RAR console program. */
export class RarArchive implements ArchiveReader {
    private constructor(
        private readonly exe: string,
        readonly file: string,
        readonly items: ArchiveItem[],
        readonly headerEncrypted: boolean,
    ) {}

    static async open(exe: string, file: string, password: string | undefined): Promise<RarArchive> {
        // The manager only passes a password after opening without one failed
        return new RarArchive(exe, file, await listRar(exe, file, password), password !== undefined);
    }

    async read(item: ArchiveItem, password: string | undefined): Promise<Buffer> {
        if (item.dir) {
            return Buffer.alloc(0);
        }
        if (item.encrypted && password === undefined) {
            throw new PasswordRequiredError(false);
        }
        // -inul: no messages at all, so stdout is only the file content
        const r = await runRar(
            this.exe,
            ['p', '-inul', password !== undefined ? `-p${password}` : '-p-', '-y', '--', this.file, native(item.path)],
            { password, binary: true, encrypted: item.encrypted },
        );
        return r.stdout;
    }
}

/** RAR commands for updateArchive. */
function rarArchiver(exe: string): CliArchiver {
    const pw = (p: CliPasswords) => (p.header !== undefined ? [`-hp${p.header}`] : p.source !== undefined ? [`-p${p.source}`] : ['-p-']);
    return {
        label: 'RAR',
        extension: '.rar',
        async delete(archive, paths, p) {
            for (const part of chunks(paths, s => s.length)) {
                await runRar(exe, ['d', '-idq', ...pw(p), '-y', '--', archive, ...part.map(native)], { okCodes: [10] });
            }
        },
        async rename(archive, pairs, p) {
            for (const part of chunks(pairs, ([a, b]) => a.length + b.length)) {
                await runRar(exe, ['rn', '-idq', ...pw(p), '-y', '--', archive, ...part.flat().map(native)]);
            }
        },
        async add(archive, cwd, paths, o) {
            const enc =
                o.headerPassword !== undefined ? [`-hp${o.headerPassword}`] : o.password !== undefined ? [`-p${o.password}`] : ['-p-'];
            for (const part of chunks(paths, s => s.length)) {
                await runRar(exe, ['a', '-idq', `-m${LEVEL[o.compression]}`, ...enc, '-y', '--', archive, ...part.map(native)], { cwd });
            }
        },
        async listFiles(archive, p) {
            return (await listRar(exe, archive, p.header)).filter(i => !i.dir).map(i => i.path);
        },
    };
}

/** RAR: rar.exe for everything if found, otherwise 7-Zip for reading. */
export class RarFormat implements ArchiveFormat {
    readonly id = 'rar';
    readonly label = 'RAR';
    readonly extension = '.rar';
    readonly capabilities: ArchiveCapabilities = {
        compression: ['store', 'fastest', 'normal', 'best'],
        encryption: ['none', 'files', 'filesAndHeader'],
        volumes: false,
        encryptionMethod: 'AES-256',
    };

    constructor(private readonly tools: ExternalTools) {}

    canOpen(file: vscode.Uri): boolean {
        return /\.rar$/i.test(file.path);
    }

    async open(file: vscode.Uri, password: string | undefined): Promise<ArchiveReader> {
        const rar = await this.tools.resolve('rar');
        if (rar) {
            return RarArchive.open(rar, file.fsPath, password);
        }
        const sevenZip = await this.tools.resolve('sevenZip');
        if (sevenZip) {
            return SevenZipArchive.open(sevenZip, file.fsPath, password);
        }
        throw new Error(OPEN_HINT);
    }

    get write(): ArchiveFormat['write'] {
        return this.tools.available('rar') ? this.writeArchive : undefined;
    }

    get writeUnavailable(): string | undefined {
        if (this.tools.available('rar')) {
            return undefined;
        }
        return this.tools.available('sevenZip')
            ? `RAR archives are opened with 7-Zip, which cannot change them. To create and change RAR archives, ${RAR_HINT}`
            : `To create and change RAR archives, ${RAR_HINT}`;
    }

    private readonly writeArchive = async (
        file: vscode.Uri,
        items: WriteItem[],
        source: ArchiveReader | undefined,
        options: ArchiveWriteOptions,
    ): Promise<void> => {
        const exe = await this.tools.resolve('rar');
        if (!exe) {
            throw new Error(`To create and change RAR archives, ${RAR_HINT}`);
        }
        await updateArchive(rarArchiver(exe), file.fsPath, items, source, options);
    };
}
