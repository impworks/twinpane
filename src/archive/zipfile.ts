// ZIP reader and writer without external dependencies.
//
// Reading: stored / Deflate (and Zstandard if the Node version has it), Zip64, split archives
// (name.z01, name.z02, ..., name.zip), traditional PKWARE encryption and WinZip AES.
// Writing: stored / Deflate, WinZip AES-256 (AE-2), Zip64, split archives. Unchanged entries of
// the archive being rewritten are copied raw, so they are neither recompressed nor decrypted.

import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as zlib from 'zlib';
import type { ArchiveItem, ArchiveReader, CompressionLevel, EntryWriteOptions, WriteItem } from './types';
import { MIN_VOLUME_SIZE, PasswordRequiredError } from './types';

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_LOCATOR64 = 0x07064b50;
const SIG_DESCRIPTOR = 0x08074b50;
/** First bytes of the first volume of a split archive. */
const SIG_SPLIT = 0x08074b50;
/** Replaces SIG_SPLIT if a split archive turned out to fit into one volume. */
const SIG_SINGLE_SEGMENT = 0x30304b50;

const FLAG_ENCRYPTED = 0x1;
const FLAG_DESCRIPTOR = 0x8;
const FLAG_STRONG_ENCRYPTION = 0x40;
const FLAG_UTF8 = 0x800;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const METHOD_ZSTD = 93;
const METHOD_AES = 99;

const EXTRA_ZIP64 = 0x0001;
const EXTRA_NTFS = 0x000a;
const EXTRA_TIME = 0x5455;
const EXTRA_UNICODE_PATH = 0x7075;
const EXTRA_AES = 0x9901;

const MAX16 = 0xffff;
const MAX32 = 0xffffffff;
/** "Made by" version 6.3, host MS-DOS / Windows. */
const MADE_BY = 63;
const ATTR_DIRECTORY = 0x10;

const METHOD_NAMES: Record<number, string> = {
    1: 'Shrink',
    6: 'Implode',
    9: 'Deflate64',
    12: 'BZip2',
    14: 'LZMA',
    95: 'XZ',
    96: 'JPEG',
    97: 'WavPack',
    98: 'PPMd',
};

const LEVELS: Record<CompressionLevel, number> = { store: 0, fastest: 1, normal: 6, best: 9 };

// ------------------------------------------------------------------- CRC-32

const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        t[n] = c >>> 0;
    }
    return t;
})();

export function crc32(data: Uint8Array, crc = 0): number {
    let c = ~crc >>> 0;
    for (let i = 0; i < data.length; i++) {
        c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
    }
    return ~c >>> 0;
}

const crcByte = (c: number, b: number) => (CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)) >>> 0;

// --------------------------------------------------------------- encryption

/** Traditional PKWARE encryption ("ZipCrypto"). Only used for reading, it is not secure. */
function zipCryptoDecrypt(data: Buffer, password: string, check: number): Buffer {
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
    if (data.length < 12) {
        throw new Error('Encrypted entry is too short.');
    }
    const out = Buffer.allocUnsafe(data.length);
    for (let i = 0; i < data.length; i++) {
        const t = (k2 | 2) & 0xffff;
        const p = data[i] ^ (((t * (t ^ 1)) >>> 8) & 0xff);
        out[i] = p;
        update(p);
    }
    if (out[11] !== check) {
        throw new PasswordRequiredError(true);
    }
    return out.subarray(12);
}

const AES_KEY_LENGTHS = [0, 16, 24, 32];

interface AesKeys {
    enc: Buffer;
    mac: Buffer;
    verifier: Buffer;
}

function aesKeys(password: string, salt: Buffer, keyLen: number): AesKeys {
    const dk = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, 1000, 2 * keyLen + 2, 'sha1');
    return { enc: dk.subarray(0, keyLen), mac: dk.subarray(keyLen, 2 * keyLen), verifier: dk.subarray(2 * keyLen) };
}

/** AES in CTR mode with the little-endian counter (starting at 1) WinZip uses. */
function aesCtr(data: Buffer, key: Buffer): Buffer {
    const out = Buffer.allocUnsafe(data.length);
    const chunk = 64 * 1024;
    let block = 1;
    for (let pos = 0; pos < data.length; pos += chunk) {
        const len = Math.min(chunk, data.length - pos);
        const blocks = Math.ceil(len / 16);
        const counters = Buffer.alloc(blocks * 16);
        for (let i = 0; i < blocks; i++, block++) {
            counters.writeUInt32LE(block % 0x100000000, i * 16);
            counters.writeUInt32LE(Math.floor(block / 0x100000000), i * 16 + 4);
        }
        const cipher = crypto.createCipheriv(`aes-${key.length * 8}-ecb`, key, null);
        cipher.setAutoPadding(false);
        const stream = cipher.update(counters);
        for (let i = 0; i < len; i++) {
            out[pos + i] = data[pos + i] ^ stream[i];
        }
    }
    return out;
}

function aesDecrypt(data: Buffer, password: string, strength: number): Buffer {
    const keyLen = AES_KEY_LENGTHS[strength];
    if (!keyLen) {
        throw new Error(`Unsupported AES strength ${strength}.`);
    }
    const saltLen = keyLen / 2;
    if (data.length < saltLen + 2 + 10) {
        throw new Error('Encrypted entry is too short.');
    }
    const keys = aesKeys(password, data.subarray(0, saltLen), keyLen);
    if (!keys.verifier.equals(data.subarray(saltLen, saltLen + 2))) {
        throw new PasswordRequiredError(true);
    }
    const body = data.subarray(saltLen + 2, data.length - 10);
    const mac = crypto.createHmac('sha1', keys.mac).update(body).digest().subarray(0, 10);
    if (!mac.equals(data.subarray(data.length - 10))) {
        // The 2-byte verifier lets 1 of 65536 wrong passwords through
        throw new PasswordRequiredError(true);
    }
    return aesCtr(body, keys.enc);
}

/** WinZip AES-256 encryption: salt, password verifier, data, authentication code. */
function aesEncrypt(data: Buffer, password: string): Buffer {
    const salt = crypto.randomBytes(16);
    const keys = aesKeys(password, salt, 32);
    const body = aesCtr(data, keys.enc);
    const mac = crypto.createHmac('sha1', keys.mac).update(body).digest().subarray(0, 10);
    return Buffer.concat([salt, keys.verifier, body, mac]);
}

// ------------------------------------------------------------------ helpers

const CP437_HIGH =
    'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';

/** Names without the UTF-8 flag use the DOS code page 437. */
function decodeCp437(b: Buffer): string {
    let s = '';
    for (const c of b) {
        s += c < 0x80 ? String.fromCharCode(c) : CP437_HIGH[c - 0x80];
    }
    return s;
}

function fromDosTime(date: number, time: number): number {
    if (!date) {
        return 0;
    }
    return new Date(
        ((date >> 9) & 0x7f) + 1980,
        ((date >> 5) & 0xf) - 1,
        date & 0x1f,
        (time >> 11) & 0x1f,
        (time >> 5) & 0x3f,
        (time & 0x1f) * 2,
    ).getTime();
}

function toDosTime(ms: number): { date: number; time: number } {
    let d = new Date(ms);
    if (isNaN(d.getTime()) || d.getFullYear() < 1980) {
        d = new Date(1980, 0, 1);
    } else if (d.getFullYear() > 2107) {
        d = new Date(2107, 11, 31, 23, 59, 58);
    }
    return {
        date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
        time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    };
}

function readU64(b: Buffer, at: number): number {
    return b.readUInt32LE(at) + b.readUInt32LE(at + 4) * 0x100000000;
}

function writeU64(b: Buffer, value: number, at: number): void {
    b.writeUInt32LE(value % 0x100000000, at);
    b.writeUInt32LE(Math.floor(value / 0x100000000), at + 4);
}

function extraField(id: number, data: Buffer): Buffer {
    const h = Buffer.alloc(4);
    h.writeUInt16LE(id, 0);
    h.writeUInt16LE(data.length, 2);
    return Buffer.concat([h, data]);
}

function parseExtra(extra: Buffer): Map<number, Buffer> {
    const fields = new Map<number, Buffer>();
    for (let p = 0; p + 4 <= extra.length; ) {
        const id = extra.readUInt16LE(p);
        const len = extra.readUInt16LE(p + 2);
        fields.set(id, extra.subarray(p + 4, Math.min(extra.length, p + 4 + len)));
        p += 4 + len;
    }
    return fields;
}

/** Normalized path inside the archive: "/" separators, no "", "." or ".." segments. */
function normalizeName(name: string): string {
    return name
        .replace(/\\/g, '/')
        .split('/')
        .filter(s => s && s !== '.' && s !== '..')
        .join('/');
}

/** "C:/x/name.zip" -> "C:/x/name.z01" for volume 0. */
function volumePath(file: string, disk: number): string {
    const ext = path.extname(file);
    const stem = ext ? file.slice(0, -ext.length) : file;
    return `${stem}.z${String(disk + 1).padStart(2, '0')}`;
}

async function exists(p: string): Promise<boolean> {
    try {
        await fsp.access(p);
        return true;
    } catch {
        return false;
    }
}

// ------------------------------------------------------------------ volumes

/** Random access to a set of volumes as if they were one file. */
class Volumes {
    /** Pending opens are stored too, so concurrent reads share one handle per volume. */
    private readonly handles = new Map<number, Promise<fsp.FileHandle>>();
    readonly starts: number[] = [];
    readonly total: number;

    constructor(
        readonly paths: string[],
        readonly sizes: number[],
    ) {
        let pos = 0;
        for (const s of sizes) {
            this.starts.push(pos);
            pos += s;
        }
        this.total = pos;
    }

    static async open(paths: string[]): Promise<Volumes> {
        const sizes: number[] = [];
        for (const p of paths) {
            try {
                sizes.push((await fsp.stat(p)).size);
            } catch {
                throw new Error(`Volume "${p}" is missing.`);
            }
        }
        return new Volumes(paths, sizes);
    }

    /** Absolute position of an offset within a volume. */
    abs(disk: number, offset: number): number {
        if (disk >= this.paths.length) {
            throw new Error(`The archive refers to volume ${disk + 1}, but has only ${this.paths.length}.`);
        }
        return this.starts[disk] + offset;
    }

    async read(pos: number, len: number): Promise<Buffer> {
        const out = Buffer.allocUnsafe(len);
        let done = 0;
        while (done < len) {
            let i = this.starts.length - 1;
            while (i > 0 && this.starts[i] > pos) {
                i--;
            }
            const inVolume = pos - this.starts[i];
            if (pos < 0 || inVolume >= this.sizes[i]) {
                throw new Error('Unexpected end of archive.');
            }
            let pending = this.handles.get(i);
            if (!pending) {
                pending = fsp.open(this.paths[i], 'r');
                this.handles.set(i, pending);
                const opening = pending;
                opening.catch(() => {
                    if (this.handles.get(i) === opening) {
                        this.handles.delete(i);
                    }
                });
            }
            const h = await pending;
            const n = Math.min(len - done, this.sizes[i] - inVolume);
            const { bytesRead } = await h.read(out, done, n, inVolume);
            if (bytesRead <= 0) {
                throw new Error('Unexpected end of archive.');
            }
            done += bytesRead;
            pos += bytesRead;
        }
        return out;
    }

    async close(): Promise<void> {
        const hs = [...this.handles.values()];
        this.handles.clear();
        await Promise.all(hs.map(p => p.then(h => h.close()).catch(() => undefined)));
    }
}

// ------------------------------------------------------------------- reader

export interface ZipEntry extends ArchiveItem {
    readonly flags: number;
    readonly method: number;
    readonly dosTime: number;
    readonly dosDate: number;
    readonly crc: number;
    readonly compressedSize: number;
    readonly disk: number;
    readonly offset: number;
    readonly versionMadeBy: number;
    readonly externalAttr: number;
    readonly aes?: { version: number; strength: number; method: number; field: Buffer };
}

export class ZipArchive implements ArchiveReader {
    private vols: Promise<Volumes> | undefined;
    private users = 0;

    private constructor(
        readonly file: string,
        private readonly paths: string[],
        readonly items: ZipEntry[],
        /** Added to all offsets (data prepended to the archive, e.g. a self-extractor). */
        private readonly shift: number,
        readonly volumeSize: number | undefined,
        readonly comment: string | undefined,
    ) {}

    static async open(file: string): Promise<ZipArchive> {
        const st = await fsp.stat(file);
        const last = await Volumes.open([file]);
        try {
            const tailLen = Math.min(st.size, 22 + MAX16 + 20);
            const tail = await last.read(st.size - tailLen, tailLen);
            let e = -1;
            for (let i = tail.length - 22; i >= 0; i--) {
                if (tail.readUInt32LE(i) === SIG_EOCD && i + 22 + tail.readUInt16LE(i + 20) <= tail.length) {
                    e = i;
                    break;
                }
            }
            if (e < 0) {
                throw new Error('Not a ZIP archive (end of central directory not found).');
            }
            const eocdPos = st.size - tailLen + e;
            let thisDisk = tail.readUInt16LE(e + 4);
            let cdDisk = tail.readUInt16LE(e + 6);
            let count = tail.readUInt16LE(e + 10);
            let cdSize = tail.readUInt32LE(e + 12);
            let cdOffset = tail.readUInt32LE(e + 16);
            const commentLen = tail.readUInt16LE(e + 20);
            const comment = commentLen ? tail.subarray(e + 22, e + 22 + commentLen).toString('utf8') : undefined;
            let disks = thisDisk + 1;
            let cdEnd = eocdPos;

            if (e >= 20 && tail.readUInt32LE(e - 20) === SIG_LOCATOR64) {
                const loc = tail.subarray(e - 20, e);
                const z64Disk = loc.readUInt32LE(4);
                const z64Offset = readU64(loc, 8);
                disks = loc.readUInt32LE(16);
                if (z64Disk === disks - 1) {
                    // The record is on the last volume; in a single file with data in front of
                    // the archive, it is found right before the locator instead
                    let guess = z64Offset;
                    let rec = z64Offset + 56 <= st.size ? await last.read(z64Offset, 56) : Buffer.alloc(56);
                    if (rec.readUInt32LE(0) !== SIG_EOCD64 && disks === 1 && eocdPos >= 76) {
                        guess = eocdPos - 20 - 56;
                        rec = await last.read(guess, 56);
                    }
                    if (rec.readUInt32LE(0) === SIG_EOCD64) {
                        thisDisk = rec.readUInt32LE(16);
                        cdDisk = rec.readUInt32LE(20);
                        count = readU64(rec, 32);
                        cdSize = readU64(rec, 40);
                        cdOffset = readU64(rec, 48);
                        cdEnd = guess;
                    }
                }
            }

            const paths = disks > 1 ? [...Array.from({ length: disks - 1 }, (_, i) => volumePath(file, i)), file] : [file];
            const vols = disks > 1 ? await Volumes.open(paths) : last;
            try {
                // Single file: tolerate data in front of the archive (self-extracting archives)
                const shift = disks === 1 ? Math.max(0, cdEnd - (cdOffset + cdSize)) : 0;
                const cd = await vols.read(vols.abs(cdDisk, cdOffset) + shift, cdSize);
                const items = parseCentralDirectory(cd, count);
                return new ZipArchive(file, paths, items, shift, disks > 1 ? vols.sizes[0] : undefined, comment);
            } finally {
                if (vols !== last) {
                    await vols.close();
                }
            }
        } finally {
            await last.close();
        }
    }

    /** Keeps the volumes open while `fn` runs (nested calls share them). */
    async use<T>(fn: (v: Volumes) => Promise<T>): Promise<T> {
        // Count the user and share the pending open so concurrent callers use one Volumes
        this.users++;
        let vols: Volumes | undefined;
        try {
            if (!this.vols) {
                const opening = Volumes.open(this.paths);
                this.vols = opening;
                opening.catch(() => {
                    if (this.vols === opening) {
                        this.vols = undefined;
                    }
                });
            }
            vols = await this.vols;
            return await fn(vols);
        } finally {
            if (--this.users === 0) {
                const pending = this.vols;
                this.vols = undefined;
                await (vols ?? (await pending?.catch(() => undefined)))?.close();
            }
        }
    }

    /** Absolute position of the entry's data (after its local header). */
    async dataStart(v: Volumes, e: ZipEntry): Promise<number> {
        const pos = v.abs(e.disk, e.offset) + this.shift;
        const h = await v.read(pos, 30);
        if (h.readUInt32LE(0) !== SIG_LOCAL) {
            throw new Error(`"${e.path}": local header not found, the archive is damaged.`);
        }
        return pos + 30 + h.readUInt16LE(26) + h.readUInt16LE(28);
    }

    async read(item: ArchiveItem, password: string | undefined): Promise<Buffer> {
        const e = item as ZipEntry;
        if (e.dir) {
            return Buffer.alloc(0);
        }
        if (e.flags & FLAG_STRONG_ENCRYPTION) {
            throw new Error(`"${e.path}" uses PKWARE strong encryption, which is not supported.`);
        }
        let data = await this.use(async v => v.read(await this.dataStart(v, e), e.compressedSize));
        let method = e.method;
        if (e.encrypted) {
            if (password === undefined) {
                throw new PasswordRequiredError(false);
            }
            if (e.aes) {
                data = aesDecrypt(data, password, e.aes.strength);
                method = e.aes.method;
            } else {
                const check = e.flags & FLAG_DESCRIPTOR ? (e.dosTime >> 8) & 0xff : e.crc >>> 24;
                data = zipCryptoDecrypt(data, password, check);
            }
        }
        let out: Buffer;
        try {
            out = decompress(method, data);
        } catch (err) {
            if (e.encrypted && !e.aes) {
                // The check byte lets 1 of 256 wrong passwords through
                throw new PasswordRequiredError(true);
            }
            throw new Error(`"${e.path}": ${err instanceof Error ? err.message : err}`);
        }
        const crcStored = !(e.aes && e.aes.version === 2);
        if (crcStored && crc32(out) !== e.crc) {
            if (e.encrypted && !e.aes) {
                throw new PasswordRequiredError(true);
            }
            throw new Error(`"${e.path}": CRC error, the archive is damaged.`);
        }
        return out;
    }
}

function decompress(method: number, data: Buffer): Buffer {
    switch (method) {
        case METHOD_STORE:
            return data;
        case METHOD_DEFLATE:
            return zlib.inflateRawSync(data);
        case METHOD_ZSTD: {
            const zstd = (zlib as unknown as { zstdDecompressSync?: (b: Buffer) => Buffer }).zstdDecompressSync;
            if (zstd) {
                return zstd(data);
            }
            break;
        }
    }
    throw new Error(`compression method ${METHOD_NAMES[method] ?? method} is not supported.`);
}

function parseCentralDirectory(cd: Buffer, count: number): ZipEntry[] {
    const items: ZipEntry[] = [];
    let p = 0;
    // `count` may be wrong in old or broken archives; the signatures decide
    while (p + 46 <= cd.length && cd.readUInt32LE(p) === SIG_CENTRAL) {
        const flags = cd.readUInt16LE(p + 8);
        const nameLen = cd.readUInt16LE(p + 28);
        const extraLen = cd.readUInt16LE(p + 30);
        const commentLen = cd.readUInt16LE(p + 32);
        const rawName = cd.subarray(p + 46, p + 46 + nameLen);
        const extra = parseExtra(cd.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen));
        let size = cd.readUInt32LE(p + 24);
        let compressedSize = cd.readUInt32LE(p + 20);
        let offset = cd.readUInt32LE(p + 42);
        let disk = cd.readUInt16LE(p + 34);

        const z64 = extra.get(EXTRA_ZIP64);
        if (z64) {
            let q = 0;
            const next64 = () => {
                const v = q + 8 <= z64.length ? readU64(z64, q) : 0;
                q += 8;
                return v;
            };
            if (size === MAX32) {
                size = next64();
            }
            if (compressedSize === MAX32) {
                compressedSize = next64();
            }
            if (offset === MAX32) {
                offset = next64();
            }
            if (disk === MAX16 && q + 4 <= z64.length) {
                disk = z64.readUInt32LE(q);
            }
        }

        let name = flags & FLAG_UTF8 ? rawName.toString('utf8') : decodeCp437(rawName);
        const unicode = extra.get(EXTRA_UNICODE_PATH);
        if (unicode && unicode.length > 5 && unicode[0] === 1 && unicode.readUInt32LE(1) === crc32(rawName)) {
            name = unicode.subarray(5).toString('utf8');
        }

        const dosTime = cd.readUInt16LE(p + 12);
        const dosDate = cd.readUInt16LE(p + 14);
        let mtime = fromDosTime(dosDate, dosTime);
        const ntfs = extra.get(EXTRA_NTFS);
        const ext = extra.get(EXTRA_TIME);
        if (ntfs && ntfs.length >= 32 && ntfs.readUInt16LE(4) === 1 && ntfs.readUInt16LE(6) >= 24) {
            mtime = readU64(ntfs, 8) / 10000 - 11644473600000;
        } else if (ext && ext.length >= 5 && ext[0] & 1 && ext.readUInt32LE(1) < 0x7fffffff) {
            // 0x7fffffff is a value saturated by a writer (2038 overflow), the DOS date is better
            mtime = ext.readUInt32LE(1) * 1000;
        }

        const method = cd.readUInt16LE(p + 10);
        const aesField = extra.get(EXTRA_AES);
        const aes =
            method === METHOD_AES && aesField && aesField.length >= 7
                ? { version: aesField.readUInt16LE(0), strength: aesField[4], method: aesField.readUInt16LE(5), field: aesField }
                : undefined;
        const externalAttr = cd.readUInt32LE(p + 38);
        const dir = /[\\/]$/.test(name) || (!!(externalAttr & ATTR_DIRECTORY) && size === 0 && compressedSize === 0);
        const normalized = normalizeName(name);
        if (normalized) {
            items.push({
                path: normalized,
                dir,
                size,
                mtime,
                encrypted: !!(flags & FLAG_ENCRYPTED),
                flags,
                method,
                dosTime,
                dosDate,
                crc: cd.readUInt32LE(p + 16),
                compressedSize,
                disk,
                offset,
                versionMadeBy: cd.readUInt16LE(p + 4),
                externalAttr,
                aes,
            });
        }
        p += 46 + nameLen + extraLen + commentLen;
    }
    if (items.length === 0 && count > 0) {
        throw new Error('The central directory of the archive is damaged.');
    }
    return items;
}

// ------------------------------------------------------------------- writer

/** Writes sequentially into one file or into volumes of a fixed size. */
class VolumeWriter {
    readonly temps: string[] = [];
    private handle: fsp.FileHandle | undefined;
    disk = -1;
    pos = 0;

    constructor(
        private readonly tempBase: string,
        private readonly volumeSize: number | undefined,
    ) {}

    private async next(): Promise<void> {
        await this.handle?.close();
        this.handle = undefined;
        this.disk++;
        const p = `${this.tempBase}.${this.disk}`;
        this.temps.push(p);
        this.handle = await fsp.open(p, 'w');
        this.pos = 0;
    }

    async start(): Promise<void> {
        await this.next();
        if (this.volumeSize) {
            const sig = Buffer.alloc(4);
            sig.writeUInt32LE(SIG_SPLIT, 0);
            await this.raw(sig);
        }
    }

    private async raw(b: Buffer): Promise<void> {
        let done = 0;
        while (done < b.length) {
            const { bytesWritten } = await this.handle!.write(b, done, b.length - done, this.pos);
            done += bytesWritten;
            this.pos += bytesWritten;
        }
    }

    /** Moves to the next volume unless `len` bytes still fit; returns where they will go. */
    async reserve(len: number): Promise<{ disk: number; offset: number }> {
        if (this.volumeSize) {
            if (len > this.volumeSize) {
                throw new Error('The volume size is too small for the archive headers.');
            }
            if (this.pos + len > this.volumeSize) {
                await this.next();
            }
        }
        return { disk: this.disk, offset: this.pos };
    }

    /** A header: never split between volumes. */
    async header(b: Buffer): Promise<{ disk: number; offset: number }> {
        const at = await this.reserve(b.length);
        await this.raw(b);
        return at;
    }

    /** Entry data: may continue on the next volume. */
    async data(b: Buffer): Promise<void> {
        let done = 0;
        while (done < b.length) {
            if (this.volumeSize && this.pos >= this.volumeSize) {
                await this.next();
            }
            const room = this.volumeSize ? this.volumeSize - this.pos : b.length - done;
            const n = Math.min(room, b.length - done);
            await this.raw(b.subarray(done, done + n));
            done += n;
        }
    }

    async finish(): Promise<string[]> {
        if (this.volumeSize && this.temps.length === 1) {
            const sig = Buffer.alloc(4);
            sig.writeUInt32LE(SIG_SINGLE_SEGMENT, 0);
            await this.handle!.write(sig, 0, 4, 0);
        }
        await this.handle?.close();
        this.handle = undefined;
        return this.temps;
    }

    async abort(): Promise<void> {
        await this.handle?.close().catch(() => undefined);
        this.handle = undefined;
        await Promise.all(this.temps.map(t => fsp.rm(t, { force: true }).catch(() => undefined)));
    }
}

interface CentralRecord {
    versionMadeBy: number;
    versionNeeded: number;
    flags: number;
    method: number;
    dosTime: number;
    dosDate: number;
    crc: number;
    compressedSize: number;
    size: number;
    name: Buffer;
    /** Extra fields except Zip64, which is added when the record is built. */
    extra: Buffer;
    externalAttr: number;
    disk: number;
    offset: number;
}

function timeExtra(mtime: number): Buffer {
    // The field holds a signed 32-bit Unix time; outside 1970-2038 omit it and let readers
    // use the DOS date (which reaches 2107) instead of a saturated value.
    const secs = Math.floor(mtime / 1000);
    if (!(secs >= 0 && secs < 0x7fffffff)) {
        return Buffer.alloc(0);
    }
    const d = Buffer.alloc(5);
    d[0] = 1;
    d.writeUInt32LE(secs, 1);
    return extraField(EXTRA_TIME, d);
}

function aesExtra(method: number): Buffer {
    const d = Buffer.alloc(7);
    d.writeUInt16LE(2, 0); // AE-2: no CRC stored
    d.write('AE', 2, 'latin1');
    d[4] = 3; // AES-256
    d.writeUInt16LE(method, 5);
    return extraField(EXTRA_AES, d);
}

function localHeader(r: CentralRecord, zip64: boolean): Buffer {
    const z64 = zip64 ? Buffer.alloc(16) : undefined;
    if (z64) {
        writeU64(z64, r.flags & FLAG_DESCRIPTOR ? 0 : r.size, 0);
        writeU64(z64, r.flags & FLAG_DESCRIPTOR ? 0 : r.compressedSize, 8);
    }
    const extra = z64 ? Buffer.concat([extraField(EXTRA_ZIP64, z64), r.extra]) : r.extra;
    const h = Buffer.alloc(30);
    h.writeUInt32LE(SIG_LOCAL, 0);
    h.writeUInt16LE(zip64 ? Math.max(45, r.versionNeeded) : r.versionNeeded, 4);
    h.writeUInt16LE(r.flags, 6);
    h.writeUInt16LE(r.method, 8);
    h.writeUInt16LE(r.dosTime, 10);
    h.writeUInt16LE(r.dosDate, 12);
    const descriptor = (r.flags & FLAG_DESCRIPTOR) !== 0;
    h.writeUInt32LE(descriptor ? 0 : r.crc, 14);
    h.writeUInt32LE(zip64 ? MAX32 : descriptor ? 0 : r.compressedSize, 18);
    h.writeUInt32LE(zip64 ? MAX32 : descriptor ? 0 : r.size, 22);
    h.writeUInt16LE(r.name.length, 26);
    h.writeUInt16LE(extra.length, 28);
    return Buffer.concat([h, r.name, extra]);
}

function centralHeader(r: CentralRecord): Buffer {
    const fields: number[] = [];
    if (r.size >= MAX32) {
        fields.push(r.size);
    }
    if (r.compressedSize >= MAX32) {
        fields.push(r.compressedSize);
    }
    if (r.offset >= MAX32) {
        fields.push(r.offset);
    }
    let z64 = Buffer.alloc(fields.length * 8);
    fields.forEach((v, i) => writeU64(z64, v, i * 8));
    if (r.disk >= MAX16) {
        const d = Buffer.alloc(4);
        d.writeUInt32LE(r.disk, 0);
        z64 = Buffer.concat([z64, d]);
    }
    const extra = z64.length ? Buffer.concat([extraField(EXTRA_ZIP64, z64), r.extra]) : r.extra;
    const h = Buffer.alloc(46);
    h.writeUInt32LE(SIG_CENTRAL, 0);
    h.writeUInt16LE(r.versionMadeBy, 4);
    h.writeUInt16LE(z64.length ? Math.max(45, r.versionNeeded) : r.versionNeeded, 6);
    h.writeUInt16LE(r.flags, 8);
    h.writeUInt16LE(r.method, 10);
    h.writeUInt16LE(r.dosTime, 12);
    h.writeUInt16LE(r.dosDate, 14);
    h.writeUInt32LE(r.crc, 16);
    h.writeUInt32LE(Math.min(r.compressedSize, MAX32), 20);
    h.writeUInt32LE(Math.min(r.size, MAX32), 24);
    h.writeUInt16LE(r.name.length, 28);
    h.writeUInt16LE(extra.length, 30);
    h.writeUInt16LE(0, 32);
    h.writeUInt16LE(Math.min(r.disk, MAX16), 34);
    h.writeUInt16LE(0, 36);
    h.writeUInt32LE(r.externalAttr >>> 0, 38);
    h.writeUInt32LE(Math.min(r.offset, MAX32), 42);
    return Buffer.concat([h, r.name, extra]);
}

function encodeName(p: string, dir: boolean): { name: Buffer; utf8: number } {
    const s = dir ? p + '/' : p;
    // eslint-disable-next-line no-control-regex
    return { name: Buffer.from(s, 'utf8'), utf8: /^[\x20-\x7e]*$/.test(s) ? 0 : FLAG_UTF8 };
}

/** Compresses (and encrypts) a new entry. */
function packNew(data: Buffer, options: EntryWriteOptions): { payload: Buffer; method: number; crc: number; extra: Buffer[]; flags: number; versionNeeded: number } {
    const crc = crc32(data);
    let method = METHOD_STORE;
    let payload = data;
    if (options.compression !== 'store' && data.length > 0) {
        const packed = zlib.deflateRawSync(data, { level: LEVELS[options.compression] });
        if (packed.length < data.length) {
            payload = packed;
            method = METHOD_DEFLATE;
        }
    }
    if (options.encrypt) {
        if (!options.password) {
            throw new Error('A password is required for encryption.');
        }
        return {
            payload: aesEncrypt(payload, options.password),
            method: METHOD_AES,
            crc: 0,
            extra: [aesExtra(method)],
            flags: FLAG_ENCRYPTED,
            versionNeeded: 51,
        };
    }
    return { payload, method, crc, extra: [], flags: 0, versionNeeded: method === METHOD_DEFLATE ? 20 : 10 };
}

export interface ZipWriteOptions {
    volumeSize?: number;
    comment?: string;
}

/**
 * Writes a complete archive to temporary files next to `target`, then replaces `target`
 * (and its volumes, if split). "keep" items must come from `source`.
 */
export async function writeZip(target: string, items: WriteItem[], source: ZipArchive | undefined, opts: ZipWriteOptions): Promise<void> {
    if (opts.volumeSize !== undefined && opts.volumeSize < MIN_VOLUME_SIZE) {
        throw new Error(`The volume size must be at least ${MIN_VOLUME_SIZE / 1024} KB.`);
    }
    const tempBase = `${target}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const out = new VolumeWriter(tempBase, opts.volumeSize);
    const records: CentralRecord[] = [];

    const body = async (v: Volumes | undefined) => {
        await out.start();
        for (const it of items) {
            if (it.kind === 'dir') {
                const { name, utf8 } = encodeName(it.path, true);
                const t = toDosTime(it.mtime);
                const r: CentralRecord = {
                    versionMadeBy: MADE_BY,
                    versionNeeded: 20,
                    flags: utf8,
                    method: METHOD_STORE,
                    dosTime: t.time,
                    dosDate: t.date,
                    crc: 0,
                    compressedSize: 0,
                    size: 0,
                    name,
                    extra: timeExtra(it.mtime),
                    externalAttr: ATTR_DIRECTORY,
                    disk: 0,
                    offset: 0,
                };
                const at = await out.header(localHeader(r, false));
                records.push({ ...r, ...at });
            } else if (it.kind === 'new') {
                const data = await it.data();
                const packed = packNew(data, it.options);
                const { name, utf8 } = encodeName(it.path, false);
                const t = toDosTime(it.mtime);
                const r: CentralRecord = {
                    versionMadeBy: MADE_BY,
                    versionNeeded: packed.versionNeeded,
                    flags: packed.flags | utf8,
                    method: packed.method,
                    dosTime: t.time,
                    dosDate: t.date,
                    crc: packed.crc,
                    compressedSize: packed.payload.length,
                    size: data.length,
                    name,
                    extra: Buffer.concat([timeExtra(it.mtime), ...packed.extra]),
                    externalAttr: 0x20, // archive bit, like Windows
                    disk: 0,
                    offset: 0,
                };
                const zip64 = r.size >= MAX32 || r.compressedSize >= MAX32;
                const at = await out.header(localHeader(r, zip64));
                await out.data(packed.payload);
                records.push({ ...r, ...at });
            } else {
                const e = it.item as ZipEntry;
                if (!source || !v) {
                    throw new Error(`"${e.path}" does not belong to the archive being written.`);
                }
                const { name, utf8 } = encodeName(it.path, e.dir);
                // Traditional encryption checks a byte of the time instead of the CRC when the
                // sizes follow the data, so only those entries keep their data descriptor
                const keepDescriptor = e.encrypted && !e.aes && (e.flags & FLAG_DESCRIPTOR) !== 0;
                const flags = ((e.flags & ~FLAG_UTF8 & ~FLAG_DESCRIPTOR) | utf8 | (keepDescriptor ? FLAG_DESCRIPTOR : 0)) & 0xffff;
                const r: CentralRecord = {
                    versionMadeBy: e.versionMadeBy,
                    versionNeeded: e.aes ? 51 : e.method === METHOD_DEFLATE ? 20 : 10,
                    flags,
                    method: e.method,
                    dosTime: e.dosTime,
                    dosDate: e.dosDate,
                    crc: e.crc,
                    compressedSize: e.compressedSize,
                    size: e.size,
                    name,
                    extra: Buffer.concat([timeExtra(e.mtime), ...(e.aes ? [extraField(EXTRA_AES, e.aes.field)] : [])]),
                    externalAttr: e.externalAttr,
                    disk: 0,
                    offset: 0,
                };
                const zip64 = r.size >= MAX32 || r.compressedSize >= MAX32;
                const at = await out.header(localHeader(r, zip64));
                const start = await source.dataStart(v, e);
                const chunk = 1024 * 1024;
                for (let done = 0; done < e.compressedSize; ) {
                    const n = Math.min(chunk, e.compressedSize - done);
                    await out.data(await v.read(start + done, n));
                    done += n;
                }
                if (keepDescriptor) {
                    const d = Buffer.alloc(zip64 ? 24 : 16);
                    d.writeUInt32LE(SIG_DESCRIPTOR, 0);
                    d.writeUInt32LE(r.crc, 4);
                    if (zip64) {
                        writeU64(d, r.compressedSize, 8);
                        writeU64(d, r.size, 16);
                    } else {
                        d.writeUInt32LE(r.compressedSize, 8);
                        d.writeUInt32LE(r.size, 12);
                    }
                    await out.data(d);
                }
                records.push({ ...r, ...at });
            }
        }

        // Central directory
        let cdStart: { disk: number; offset: number } | undefined;
        let cdSize = 0;
        const cdDisks: number[] = [];
        for (const r of records) {
            const h = centralHeader(r);
            const at = await out.header(h);
            cdStart ??= at;
            cdDisks.push(at.disk);
            cdSize += h.length;
        }

        const comment = Buffer.from(opts.comment ?? '', 'utf8').subarray(0, MAX16);
        const at = await out.reserve(56 + 20 + 22 + comment.length);
        cdStart ??= at;
        // Central directory records on the volume that also holds the end records
        const onLastDisk = cdDisks.filter(d => d === at.disk).length;
        const needZip64 =
            records.length >= MAX16 || cdSize >= MAX32 || cdStart.offset >= MAX32 || at.disk >= MAX16 || cdStart.disk >= MAX16;

        const parts: Buffer[] = [];
        if (needZip64) {
            const z = Buffer.alloc(56);
            z.writeUInt32LE(SIG_EOCD64, 0);
            writeU64(z, 44, 4);
            z.writeUInt16LE(MADE_BY, 12);
            z.writeUInt16LE(45, 14);
            z.writeUInt32LE(at.disk, 16);
            z.writeUInt32LE(cdStart.disk, 20);
            writeU64(z, onLastDisk, 24);
            writeU64(z, records.length, 32);
            writeU64(z, cdSize, 40);
            writeU64(z, cdStart.offset, 48);
            const loc = Buffer.alloc(20);
            loc.writeUInt32LE(SIG_LOCATOR64, 0);
            loc.writeUInt32LE(at.disk, 4);
            writeU64(loc, at.offset, 8);
            loc.writeUInt32LE(at.disk + 1, 16);
            parts.push(z, loc);
        }
        const end = Buffer.alloc(22);
        end.writeUInt32LE(SIG_EOCD, 0);
        end.writeUInt16LE(Math.min(at.disk, MAX16), 4);
        end.writeUInt16LE(Math.min(cdStart.disk, MAX16), 6);
        end.writeUInt16LE(Math.min(onLastDisk, MAX16), 8);
        end.writeUInt16LE(Math.min(records.length, MAX16), 10);
        end.writeUInt32LE(Math.min(cdSize, MAX32), 12);
        end.writeUInt32LE(Math.min(cdStart.offset, MAX32), 16);
        end.writeUInt16LE(comment.length, 20);
        parts.push(end, comment);
        await out.header(Buffer.concat(parts));
    };

    let temps: string[];
    try {
        if (source) {
            await source.use(v => body(v));
        } else {
            await body(undefined);
        }
        temps = await out.finish();
    } catch (e) {
        await out.abort();
        throw e;
    }

    // Replace the old archive and its volumes
    const finals = temps.map((_, i) => (i === temps.length - 1 ? target : volumePath(target, i)));
    for (let i = temps.length - 1; await exists(volumePath(target, i)); i++) {
        await fsp.rm(volumePath(target, i), { force: true });
    }
    for (let i = 0; i < temps.length; i++) {
        await fsp.rename(temps[i], finals[i]);
    }
}
