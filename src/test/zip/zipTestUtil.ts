// Helpers for the ZIP tests: write items, run 7-Zip, craft raw ZIP archives byte by byte.
import * as assert from 'assert';
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import type { ArchiveItem, CompressionLevel, WriteItem } from '../../archive/types';
import { crc32, writeZip, ZipArchive, ZipEntry, ZipWriteOptions } from '../../archive/zipfile';
import { findSevenZip } from '../helpers';

export const SEVEN_ZIP = findSevenZip();

/** A fixed mtime (local time, even seconds) so DOS and Unix times agree. */
export const MTIME = new Date(2024, 4, 17, 13, 45, 30).getTime();

export function fileItem(
    p: string,
    data: Buffer | string,
    opts: { compression?: CompressionLevel; encrypt?: boolean; password?: string; mtime?: number } = {},
): WriteItem {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    return {
        kind: 'new',
        path: p,
        mtime: opts.mtime ?? MTIME,
        data: async () => buf,
        options: { compression: opts.compression ?? 'normal', encrypt: opts.encrypt ?? false, password: opts.password },
    };
}

export function dirItem(p: string, mtime = MTIME): WriteItem {
    return { kind: 'dir', path: p, mtime };
}

export function keepItem(item: ArchiveItem, newPath?: string): WriteItem {
    return { kind: 'keep', path: newPath ?? item.path, item };
}

export async function writeAndOpen(file: string, items: WriteItem[], opts: ZipWriteOptions = {}, source?: ZipArchive): Promise<ZipArchive> {
    await writeZip(file, items, source, opts);
    return ZipArchive.open(file);
}

export function entry(zip: ZipArchive, p: string): ZipEntry {
    const e = zip.items.find(i => i.path === p);
    assert.ok(e, `entry "${p}" not found in ${zip.items.map(i => i.path).join(', ')}`);
    return e;
}

/** Deterministic pseudo random bytes (incompressible). */
export function randomData(len: number, seed = 1): Buffer {
    const out = Buffer.alloc(len);
    let pos = 0;
    let counter = 0;
    while (pos < len) {
        const h = crypto.createHash('sha256').update(`${seed}:${counter++}`).digest();
        pos += h.copy(out, pos, 0, Math.min(h.length, len - pos));
    }
    return out;
}

/** Highly compressible text. */
export function textData(lines: number): Buffer {
    let s = '';
    for (let i = 0; i < lines; i++) {
        s += `line ${i} of some repetitive text for the deflate tests\n`;
    }
    return Buffer.from(s, 'utf8');
}

export interface RunResult {
    code: number;
    stdout: string;
    stderr: string;
}

/** Runs 7-Zip with the given arguments (never throws on a non-zero exit code). */
export function run7z(args: string[], cwd?: string): Promise<RunResult> {
    if (!SEVEN_ZIP) {
        throw new Error('7-Zip not installed');
    }
    return new Promise(resolve => {
        cp.execFile(SEVEN_ZIP, args, { cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
            const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : -1) : 0;
            resolve({ code, stdout: String(stdout), stderr: String(stderr) });
        });
    });
}

/** Runs 7-Zip and fails the test if it does not succeed. */
export async function must7z(args: string[], cwd?: string): Promise<string> {
    const r = await run7z(args, cwd);
    assert.strictEqual(r.code, 0, `7z ${args.join(' ')} failed (${r.code}):\n${r.stdout}\n${r.stderr}`);
    return r.stdout;
}

/** Files in a folder whose names contain ".tmp" (left-over temporaries of writeZip). */
export async function tempFiles(dir: string): Promise<string[]> {
    return (await fsp.readdir(dir)).filter(n => n.includes('.tmp'));
}

export async function listDir(dir: string): Promise<string[]> {
    return (await fsp.readdir(dir)).sort();
}

// ------------------------------------------------------------------ raw crafting

export interface CraftEntry {
    /** Raw name bytes (string = UTF-8). */
    name: Buffer | string;
    /** Bytes stored after the local header. */
    payload: Buffer;
    method?: number;
    flags?: number;
    crc?: number;
    size?: number;
    compressedSize?: number;
    dosTime?: number;
    dosDate?: number;
    /** Extra field bytes of the central record (and the local header unless localExtra is set). */
    extra?: Buffer;
    localExtra?: Buffer;
    externalAttr?: number;
    versionMadeBy?: number;
    /** Overrides of the values stored in the central record (e.g. 0xffffffff for Zip64). */
    cdSize?: number;
    cdCompressedSize?: number;
    cdOffset?: number;
    /** Bytes written after the payload (e.g. a data descriptor). */
    trailer?: Buffer;
    /** Replace the local header signature (for damaged archive tests). */
    badLocalSignature?: boolean;
}

export interface CraftOptions {
    comment?: Buffer;
    /** Data in front of the archive (like a self-extractor). */
    prefix?: Buffer;
    /** Add a Zip64 end record and locator, and mark the classic end record fields as "see Zip64". */
    zip64End?: boolean;
    /** Value stored as the entry count of the end record (default: the real count). */
    countOverride?: number;
    /** Overrides of the end record fields. */
    thisDisk?: number;
    cdDisk?: number;
    /** Junk appended after the end record. */
    trailing?: Buffer;
}

export function ext(id: number, data: Buffer): Buffer {
    const h = Buffer.alloc(4);
    h.writeUInt16LE(id, 0);
    h.writeUInt16LE(data.length, 2);
    return Buffer.concat([h, data]);
}

function u64(v: number): Buffer {
    const b = Buffer.alloc(8);
    b.writeUInt32LE(v % 0x100000000, 0);
    b.writeUInt32LE(Math.floor(v / 0x100000000), 4);
    return b;
}

/** Builds a complete ZIP archive (offsets relative to the archive start, without the prefix). */
export function craftZip(entries: CraftEntry[], opts: CraftOptions = {}): Buffer {
    const parts: Buffer[] = [];
    const central: Buffer[] = [];
    let pos = 0;
    for (const e of entries) {
        const name = typeof e.name === 'string' ? Buffer.from(e.name, 'utf8') : e.name;
        const method = e.method ?? 0;
        const crc = e.crc ?? crc32(e.payload);
        const size = e.size ?? e.payload.length;
        const csize = e.compressedSize ?? e.payload.length;
        const extra = e.extra ?? Buffer.alloc(0);
        const localExtra = e.localExtra ?? extra;
        const h = Buffer.alloc(30);
        h.writeUInt32LE(e.badLocalSignature ? 0x01020304 : 0x04034b50, 0);
        h.writeUInt16LE(20, 4);
        h.writeUInt16LE(e.flags ?? 0, 6);
        h.writeUInt16LE(method, 8);
        h.writeUInt16LE(e.dosTime ?? 0, 10);
        h.writeUInt16LE(e.dosDate ?? 0x5821, 12);
        h.writeUInt32LE(crc, 14);
        h.writeUInt32LE(csize % 0x100000000, 18);
        h.writeUInt32LE(size % 0x100000000, 22);
        h.writeUInt16LE(name.length, 26);
        h.writeUInt16LE(localExtra.length, 28);
        const offset = pos;
        const local = Buffer.concat([h, name, localExtra, e.payload, e.trailer ?? Buffer.alloc(0)]);
        parts.push(local);
        pos += local.length;

        const c = Buffer.alloc(46);
        c.writeUInt32LE(0x02014b50, 0);
        c.writeUInt16LE(e.versionMadeBy ?? 20, 4);
        c.writeUInt16LE(20, 6);
        c.writeUInt16LE(e.flags ?? 0, 8);
        c.writeUInt16LE(method, 10);
        c.writeUInt16LE(e.dosTime ?? 0, 12);
        c.writeUInt16LE(e.dosDate ?? 0x5821, 14);
        c.writeUInt32LE(crc, 16);
        c.writeUInt32LE(e.cdCompressedSize ?? csize, 20);
        c.writeUInt32LE(e.cdSize ?? size, 24);
        c.writeUInt16LE(name.length, 28);
        c.writeUInt16LE(extra.length, 30);
        c.writeUInt16LE(0, 32);
        c.writeUInt16LE(0, 34);
        c.writeUInt16LE(0, 36);
        c.writeUInt32LE((e.externalAttr ?? 0) >>> 0, 38);
        c.writeUInt32LE(e.cdOffset ?? offset, 42);
        central.push(Buffer.concat([c, name, extra]));
    }
    const cd = Buffer.concat(central);
    const cdOffset = pos;
    const comment = opts.comment ?? Buffer.alloc(0);
    const count = opts.countOverride ?? entries.length;
    const tail: Buffer[] = [];
    if (opts.zip64End) {
        const z = Buffer.alloc(56);
        z.writeUInt32LE(0x06064b50, 0);
        z.set(u64(44), 4);
        z.writeUInt16LE(45, 12);
        z.writeUInt16LE(45, 14);
        z.writeUInt32LE(0, 16);
        z.writeUInt32LE(0, 20);
        z.set(u64(count), 24);
        z.set(u64(count), 32);
        z.set(u64(cd.length), 40);
        z.set(u64(cdOffset), 48);
        const loc = Buffer.alloc(20);
        loc.writeUInt32LE(0x07064b50, 0);
        loc.writeUInt32LE(0, 4);
        loc.set(u64(cdOffset + cd.length), 8);
        loc.writeUInt32LE(1, 16);
        tail.push(z, loc);
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(opts.thisDisk ?? 0, 4);
    end.writeUInt16LE(opts.cdDisk ?? 0, 6);
    end.writeUInt16LE(opts.zip64End ? 0xffff : count, 8);
    end.writeUInt16LE(opts.zip64End ? 0xffff : count, 10);
    end.writeUInt32LE(opts.zip64End ? 0xffffffff : cd.length, 12);
    end.writeUInt32LE(opts.zip64End ? 0xffffffff : cdOffset, 16);
    end.writeUInt16LE(comment.length, 20);
    tail.push(end, comment);
    return Buffer.concat([opts.prefix ?? Buffer.alloc(0), ...parts, cd, ...tail, opts.trailing ?? Buffer.alloc(0)]);
}

/** Position of the end of central directory record in a ZIP file buffer. */
export function eocdPos(b: Buffer): number {
    const i = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    assert.ok(i >= 0, 'no end record');
    return i;
}

/** Positions of all central directory records of a single-file archive written without a prefix. */
export function centralPositions(b: Buffer): number[] {
    const e = eocdPos(b);
    const cdOffset = b.readUInt32LE(e + 16);
    const cdSize = b.readUInt32LE(e + 12);
    const out: number[] = [];
    for (let p = cdOffset; p < cdOffset + cdSize; ) {
        assert.strictEqual(b.readUInt32LE(p), 0x02014b50);
        out.push(p);
        p += 46 + b.readUInt16LE(p + 28) + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
    }
    return out;
}

/** Offset of an extra field's data inside a central record, or -1. */
export function findExtra(b: Buffer, central: number, id: number): number {
    const nameLen = b.readUInt16LE(central + 28);
    const extraLen = b.readUInt16LE(central + 30);
    let p = central + 46 + nameLen;
    const end = p + extraLen;
    while (p + 4 <= end) {
        if (b.readUInt16LE(p) === id) {
            return p + 4;
        }
        p += 4 + b.readUInt16LE(p + 2);
    }
    return -1;
}

// ------------------------------------------------------------------ traditional encryption

/** Encrypts like PKZIP 2.0 ("ZipCrypto"); `check` becomes the last byte of the 12-byte header. */
export function zipCryptoEncrypt(plain: Buffer, password: string, check: number, seed = 7): Buffer {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[n] = c >>> 0;
    }
    const crcByte = (c: number, b: number) => (table[(c ^ b) & 0xff] ^ (c >>> 8)) >>> 0;
    let k0 = 0x12345678;
    let k1 = 0x23456789;
    let k2 = 0x34567890;
    const update = (b: number) => {
        k0 = crcByte(k0, b);
        k1 = (Math.imul((k1 + (k0 & 0xff)) >>> 0, 134775813) + 1) >>> 0;
        k2 = crcByte(k2, k1 >>> 24);
    };
    for (const b of Buffer.from(password, 'utf8')) {
        update(b);
    }
    const header = randomData(12, seed);
    header[11] = check;
    const input = Buffer.concat([header, plain]);
    const out = Buffer.alloc(input.length);
    for (let i = 0; i < input.length; i++) {
        const t = (k2 | 2) & 0xffff;
        out[i] = input[i] ^ (((t * (t ^ 1)) >>> 8) & 0xff);
        update(input[i]);
    }
    return out;
}

/** The 12th decrypted header byte a password produces for an encrypted payload. */
export function zipCryptoCheckByte(encrypted: Buffer, password: string): number {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[n] = c >>> 0;
    }
    const crcByte = (c: number, b: number) => (table[(c ^ b) & 0xff] ^ (c >>> 8)) >>> 0;
    let k0 = 0x12345678;
    let k1 = 0x23456789;
    let k2 = 0x34567890;
    const update = (b: number) => {
        k0 = crcByte(k0, b);
        k1 = (Math.imul((k1 + (k0 & 0xff)) >>> 0, 134775813) + 1) >>> 0;
        k2 = crcByte(k2, k1 >>> 24);
    };
    for (const b of Buffer.from(password, 'utf8')) {
        update(b);
    }
    let p = 0;
    for (let i = 0; i < 12; i++) {
        const t = (k2 | 2) & 0xffff;
        p = encrypted[i] ^ (((t * (t ^ 1)) >>> 8) & 0xff);
        update(p);
    }
    return p;
}

/** A wrong password that passes the one-byte check of a ZipCrypto payload. */
export function collidingPassword(encrypted: Buffer, check: number, exclude: string): string {
    for (let i = 0; i < 100000; i++) {
        const pw = `wrong${i}`;
        if (pw !== exclude && zipCryptoCheckByte(encrypted, pw) === check) {
            return pw;
        }
    }
    throw new Error('no colliding password found');
}

