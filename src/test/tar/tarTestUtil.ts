// Helpers for the TAR tests: write items, hand-built TAR headers and 7-Zip calls.
import { execFile } from 'child_process';
import * as fsp from 'fs/promises';
import * as path from 'path';
import type { CompressionLevel, WriteItem } from '../../archive/types';
import { TarArchive, TarCompression, TarEntry } from '../../archive/tarfile';

export const BLOCK = 512;
export const RECORD = 20 * BLOCK;

export const MTIME = Date.UTC(2024, 0, 15, 12, 30, 45);

export function newItem(p: string, data: string | Buffer, mtime = MTIME, compression: CompressionLevel = 'normal'): WriteItem {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    return { kind: 'new', path: p, mtime, data: async () => buf, options: { compression, encrypt: false } };
}

export function dirItem(p: string, mtime = MTIME): WriteItem {
    return { kind: 'dir', path: p, mtime };
}

export function keepItem(p: string, item: TarEntry): WriteItem {
    return { kind: 'keep', path: p, item };
}

export function find(a: TarArchive, p: string): TarEntry {
    const e = a.items.find(i => i.path === p);
    if (!e) {
        throw new Error(`"${p}" not in archive: ${a.items.map(i => i.path).join(', ')}`);
    }
    return e;
}

/** Opens, reads every file and disposes; returns path -> content (folders map to null). */
export async function readAll(file: string, compression: TarCompression): Promise<Map<string, Buffer | null>> {
    const a = await TarArchive.open(file, compression);
    try {
        const out = new Map<string, Buffer | null>();
        for (const e of a.items) {
            out.set(e.path, e.dir ? null : await a.read(e));
        }
        return out;
    } finally {
        await a.dispose();
    }
}

// ------------------------------------------------------------ raw headers

export interface RawHeader {
    name: string;
    /** Single character type flag; "" writes a NUL (old V7 regular file). */
    type?: string;
    size?: number;
    mtime?: number;
    mode?: number;
    linkname?: string;
    /** "ustar" (POSIX, default), "gnu" or "v7" (no magic). */
    magic?: 'ustar' | 'gnu' | 'v7';
    prefix?: string;
    /** Raw bytes written into offset 345..499 (e.g. GNU atime fields). */
    rawAt345?: Buffer;
    checksum?: 'unsigned' | 'signed' | 'bad';
    /** Overrides the text of numeric fields (written verbatim). */
    sizeField?: string;
    modeField?: string;
    /** Base-256 (GNU) encoding of size / mtime. */
    sizeBase256?: number;
    mtimeBase256?: number;
    /** Checksum written as "%6o" with leading spaces instead of leading zeros. */
    checksumLeadingSpaces?: boolean;
    /** Encoding of name / linkname bytes. */
    nameBytes?: Buffer;
}

function oct(b: Buffer, v: number, at: number, len: number) {
    b.write(v.toString(8).padStart(len - 1, '0') + '\0', at, len, 'latin1');
}

function base256(b: Buffer, v: number, at: number, len: number) {
    b.fill(0, at, at + len);
    let x = v;
    for (let i = at + len - 1; i > at; i--) {
        b[i] = x % 256;
        x = Math.floor(x / 256);
    }
    b[at] = 0x80;
}

export function rawHeader(h: RawHeader): Buffer {
    const b = Buffer.alloc(BLOCK);
    if (h.nameBytes) {
        h.nameBytes.copy(b, 0, 0, Math.min(100, h.nameBytes.length));
    } else {
        b.write(h.name, 0, 100, 'utf8');
    }
    if (h.modeField !== undefined) {
        b.write(h.modeField, 100, 8, 'latin1');
    } else {
        oct(b, h.mode ?? 0o644, 100, 8);
    }
    oct(b, 0, 108, 8);
    oct(b, 0, 116, 8);
    if (h.sizeBase256 !== undefined) {
        base256(b, h.sizeBase256, 124, 12);
    } else if (h.sizeField !== undefined) {
        b.write(h.sizeField, 124, 12, 'latin1');
    } else {
        oct(b, h.size ?? 0, 124, 12);
    }
    if (h.mtimeBase256 !== undefined) {
        base256(b, h.mtimeBase256, 136, 12);
    } else {
        oct(b, h.mtime ?? MTIME / 1000, 136, 12);
    }
    b.fill(0x20, 148, 156);
    const type = h.type ?? '0';
    b[156] = type === '' ? 0 : type.charCodeAt(0);
    b.write(h.linkname ?? '', 157, 100, 'utf8');
    const magic = h.magic ?? 'ustar';
    if (magic === 'ustar') {
        b.write('ustar\0', 257, 6, 'latin1');
        b.write('00', 263, 2, 'latin1');
    } else if (magic === 'gnu') {
        b.write('ustar  \0', 257, 8, 'latin1');
    }
    if (h.prefix) {
        b.write(h.prefix, 345, 155, 'utf8');
    }
    if (h.rawAt345) {
        h.rawAt345.copy(b, 345);
    }
    let unsigned = 0;
    let signed = 0;
    for (const c of b) {
        unsigned += c;
        signed += c > 127 ? c - 256 : c;
    }
    const mode = h.checksum ?? 'unsigned';
    const sum = mode === 'signed' ? signed : mode === 'bad' ? unsigned + 1 : unsigned;
    if (h.checksumLeadingSpaces) {
        b.write(sum.toString(8).padStart(6, ' ') + '\0 ', 148, 8, 'latin1');
    } else {
        b.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'latin1');
    }
    return b;
}

/** Header plus data padded to whole blocks. */
export function rawEntry(h: RawHeader, data: Buffer = Buffer.alloc(0)): Buffer {
    const head = rawHeader({ size: data.length, ...h });
    const pad = Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK);
    return Buffer.concat([head, data, pad]);
}

export function paxData(rec: Record<string, string>): Buffer {
    let s = '';
    for (const [k, v] of Object.entries(rec)) {
        const rest = ` ${k}=${v}\n`;
        const restLen = Buffer.byteLength(rest);
        let len = restLen + 1;
        while (String(len).length + restLen !== len) {
            len = String(len).length + restLen;
        }
        s += len + rest;
    }
    return Buffer.from(s, 'utf8');
}

/** Entries followed by the two zero blocks. */
export function rawArchive(...entries: Buffer[]): Buffer {
    return Buffer.concat([...entries, Buffer.alloc(2 * BLOCK)]);
}

export async function writeRaw(dir: string, name: string, data: Buffer): Promise<string> {
    const f = path.join(dir, name);
    await fsp.writeFile(f, data);
    return f;
}

// ------------------------------------------------------------------ 7-Zip

export function run(exe: string, args: string[], cwd?: string): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise(resolve => {
        execFile(exe, args, { cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
            const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : -1) : 0;
            resolve({ code, stdout: String(stdout), stderr: String(stderr) });
        });
    });
}

/** Paths and sizes from "7z l -slt", "/" separated; folders get a trailing "/". */
export async function sevenZipList(exe: string, archive: string, extraArgs: string[] = []): Promise<Map<string, number>> {
    const r = await run(exe, ['l', '-slt', '-sccUTF-8', ...extraArgs, archive]);
    if (r.code !== 0) {
        throw new Error(`7z l failed (${r.code}): ${r.stdout}\n${r.stderr}`);
    }
    const out = new Map<string, number>();
    const blocks = r.stdout.split('----------').slice(1).join('\n').split(/\r?\n\r?\n/);
    for (const b of blocks) {
        const p = /^Path = (.*)$/m.exec(b);
        if (!p) {
            continue;
        }
        const folder = /^Folder = \+$/m.test(b);
        const size = Number(/^Size = (\d*)$/m.exec(b)?.[1] || 0);
        out.set(p[1].replace(/\\/g, '/') + (folder ? '/' : ''), size);
    }
    return out;
}
