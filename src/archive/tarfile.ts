// TAR reader and writer without external dependencies: ustar, PAX extended headers and GNU
// long names, optionally compressed as a whole with gzip or Zstandard.
//
// A compressed TAR cannot be read at random positions, so listing streams through it once
// and the first read of a file unpacks it into a temporary .tar, which later reads and
// rewrites use directly.

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import * as zlib from 'zlib';
import type { ArchiveItem, ArchiveReader, CompressionLevel, WriteItem } from './types';

export type TarCompression = 'none' | 'gzip' | 'zstd';

const BLOCK = 512;
/** Archives are padded to a multiple of 20 blocks, like GNU tar does. */
const RECORD = 20 * BLOCK;
const MAX_OCTAL_11 = 0o77777777777;
const CHUNK = 1024 * 1024;

type ZstdZlib = typeof zlib & {
    createZstdCompress?(o?: { params?: Record<number, number> }): Transform;
    createZstdDecompress?(): Transform;
};
const zz = zlib as ZstdZlib;

/** Zstandard is only in newer Node versions. */
export function isCompressionAvailable(c: TarCompression): boolean {
    return c !== 'zstd' || (typeof zz.createZstdCompress === 'function' && typeof zz.createZstdDecompress === 'function');
}

function decompressor(c: TarCompression): Transform | undefined {
    if (c === 'gzip') {
        return zlib.createGunzip();
    }
    if (c === 'zstd') {
        return zz.createZstdDecompress!();
    }
    return undefined;
}

function compressor(c: TarCompression, level: CompressionLevel | undefined): Transform | undefined {
    const l = level ?? 'normal';
    if (c === 'gzip') {
        return zlib.createGzip({ level: { store: 0, fastest: 1, normal: 6, best: 9 }[l] });
    }
    if (c === 'zstd') {
        const key = (zlib.constants as unknown as Record<string, number>).ZSTD_c_compressionLevel ?? 100;
        return zz.createZstdCompress!({ params: { [key]: { store: 1, fastest: 1, normal: 3, best: 19 }[l] } });
    }
    return undefined;
}

// ------------------------------------------------------------------ sources

/** Sequential access to the uncompressed TAR stream. */
interface ByteSource {
    readonly pos: number;
    /** Exactly `n` bytes, fewer at the end, or undefined at the end. */
    read(n: number): Promise<Buffer | undefined>;
    skip(n: number): Promise<void>;
    close(): Promise<void>;
}

/** Uncompressed TAR file: skipping file data just moves the position. */
class FileSource implements ByteSource {
    pos = 0;

    private constructor(
        private readonly h: fsp.FileHandle,
        private readonly size: number,
    ) {}

    static async open(file: string): Promise<FileSource> {
        const h = await fsp.open(file, 'r');
        return new FileSource(h, (await h.stat()).size);
    }

    async read(n: number): Promise<Buffer | undefined> {
        if (this.pos >= this.size) {
            return undefined;
        }
        const len = Math.min(n, this.size - this.pos);
        const b = Buffer.allocUnsafe(len);
        let done = 0;
        while (done < len) {
            const { bytesRead } = await this.h.read(b, done, len - done, this.pos + done);
            if (!bytesRead) {
                break;
            }
            done += bytesRead;
        }
        this.pos += done;
        return b.subarray(0, done);
    }

    async skip(n: number): Promise<void> {
        this.pos += n;
    }

    close(): Promise<void> {
        return this.h.close();
    }
}

/** Decompressed stream. */
class StreamSource implements ByteSource {
    pos = 0;
    private readonly chunks: Buffer[] = [];
    private buffered = 0;
    private done = false;
    private readonly it: AsyncIterator<Buffer>;

    constructor(private readonly stream: Readable) {
        this.it = stream[Symbol.asyncIterator]();
    }

    private async fill(n: number): Promise<void> {
        while (this.buffered < n && !this.done) {
            const r = await this.it.next();
            if (r.done) {
                this.done = true;
            } else {
                this.chunks.push(r.value);
                this.buffered += r.value.length;
            }
        }
    }

    private take(n: number, keep: boolean): Buffer | undefined {
        const parts: Buffer[] = [];
        let left = n;
        while (left > 0 && this.chunks.length) {
            const c = this.chunks[0];
            if (c.length <= left) {
                this.chunks.shift();
                if (keep) {
                    parts.push(c);
                }
                left -= c.length;
            } else {
                if (keep) {
                    parts.push(c.subarray(0, left));
                }
                this.chunks[0] = c.subarray(left);
                left = 0;
            }
        }
        const got = n - left;
        this.buffered -= got;
        this.pos += got;
        return keep ? Buffer.concat(parts) : undefined;
    }

    async read(n: number): Promise<Buffer | undefined> {
        await this.fill(n);
        if (this.buffered === 0) {
            return undefined;
        }
        return this.take(n, true);
    }

    async skip(n: number): Promise<void> {
        while (n > 0) {
            await this.fill(Math.min(n, CHUNK));
            if (this.buffered === 0) {
                return;
            }
            const step = Math.min(n, this.buffered);
            this.take(step, false);
            n -= step;
        }
    }

    async close(): Promise<void> {
        this.stream.destroy();
    }
}

function openStream(file: string, compression: TarCompression): ByteSource | Promise<ByteSource> {
    const d = decompressor(compression);
    if (!d) {
        return FileSource.open(file);
    }
    const input = fs.createReadStream(file);
    input.on('error', e => d.destroy(e));
    d.on('close', () => input.destroy());
    return new StreamSource(input.pipe(d));
}

// ------------------------------------------------------------------- reader

export interface TarEntry extends ArchiveItem {
    /** Type flag: "0" file, "1" hard link, "2" symbolic link, "5" folder. */
    readonly type: string;
    readonly mode: number;
    readonly linkname: string;
    /** Position of the data in the uncompressed TAR stream. */
    readonly offset: number;
}

const padded = (n: number) => Math.ceil(n / BLOCK) * BLOCK;

function cString(b: Buffer, at: number, len: number): string {
    const s = b.subarray(at, at + len);
    const end = s.indexOf(0);
    return (end < 0 ? s : s.subarray(0, end)).toString('utf8');
}

/** Octal, or GNU base-256 for large values (high bit set). */
function parseNumber(b: Buffer, at: number, len: number): number {
    if (b[at] & 0x80) {
        let v = b[at] & 0x7f;
        for (let i = 1; i < len; i++) {
            v = v * 256 + b[at + i];
        }
        return v;
    }
    const s = b
        .subarray(at, at + len)
        .toString('latin1')
        // Leading spaces/NULs are padding; the number ends at the next space or NUL
        .replace(/^[\0 ]+/, '')
        .replace(/[\0 ].*$/s, '');
    return s ? parseInt(s, 8) || 0 : 0;
}

function checksumOk(h: Buffer): boolean {
    const stored = parseNumber(h, 148, 8);
    let unsigned = 0;
    let signed = 0;
    for (let i = 0; i < BLOCK; i++) {
        const c = i >= 148 && i < 156 ? 0x20 : h[i];
        unsigned += c;
        signed += c > 127 ? c - 256 : c;
    }
    return stored === unsigned || stored === signed;
}

function parsePax(data: Buffer): Record<string, string> {
    const r: Record<string, string> = {};
    let p = 0;
    while (p < data.length) {
        const sp = data.indexOf(0x20, p);
        if (sp < 0) {
            break;
        }
        const len = parseInt(data.subarray(p, sp).toString('latin1'), 10);
        if (!len || p + len > data.length) {
            break;
        }
        const rec = data.subarray(sp + 1, p + len - 1).toString('utf8');
        const eq = rec.indexOf('=');
        if (eq > 0) {
            r[rec.slice(0, eq)] = rec.slice(eq + 1);
        }
        p += len;
    }
    return r;
}

/** "/" separators, no "", "." or ".." segments. */
function normalizeName(name: string): string {
    return name
        .replace(/\\/g, '/')
        .split('/')
        .filter(s => s && s !== '.' && s !== '..')
        .join('/');
}

/** Types without data blocks: links, devices, FIFOs, folders. */
const NO_DATA = new Set(['1', '2', '3', '4', '5', '6']);
/** Types shown in the listing; devices and FIFOs are skipped. */
const LISTED = new Set(['0', '7', '1', '2', '5']);

async function parseEntries(src: ByteSource): Promise<TarEntry[]> {
    const items: TarEntry[] = [];
    const global: Record<string, string> = {};
    let pax: Record<string, string> = {};
    let longName: string | undefined;
    let longLink: string | undefined;
    let first = true;

    const readData = async (size: number) => {
        const d = (await src.read(size)) ?? Buffer.alloc(0);
        await src.skip(padded(size) - size);
        return d;
    };

    for (;;) {
        const h = await src.read(BLOCK);
        if (first && h && h.length > 0 && h.length < BLOCK) {
            throw new Error('Not a TAR archive.');
        }
        if (!h || h.length < BLOCK || h.every(b => b === 0)) {
            break;
        }
        if (!checksumOk(h)) {
            throw new Error(first ? 'Not a TAR archive.' : 'The TAR archive is damaged (wrong header checksum).');
        }
        first = false;
        const type = h[156] === 0 ? '0' : String.fromCharCode(h[156]);
        let size = parseNumber(h, 124, 12);

        if (type === 'x' || type === 'g') {
            const attrs = parsePax(await readData(size));
            if (type === 'x') {
                pax = attrs;
            } else {
                Object.assign(global, attrs);
            }
            continue;
        }
        if (type === 'L' || type === 'K') {
            const s = cString(await readData(size), 0, size);
            if (type === 'L') {
                longName = s;
            } else {
                longLink = s;
            }
            continue;
        }

        const attrs = { ...global, ...pax };
        let name = cString(h, 0, 100);
        // POSIX ustar has a name prefix; GNU tar uses that space for other fields
        if (h.toString('latin1', 257, 263) === 'ustar\0') {
            const prefix = cString(h, 345, 155);
            if (prefix) {
                name = `${prefix}/${name}`;
            }
        }
        name = attrs.path ?? longName ?? name;
        const linkname = attrs.linkpath ?? longLink ?? cString(h, 157, 100);
        if (attrs.size !== undefined) {
            size = Number(attrs.size) || 0;
        }
        const mtime = attrs.mtime !== undefined ? parseFloat(attrs.mtime) * 1000 : parseNumber(h, 136, 12) * 1000;
        pax = {};
        longName = undefined;
        longLink = undefined;

        const hasData = !NO_DATA.has(type);
        const offset = src.pos;
        const p = normalizeName(name);
        if (p && LISTED.has(type)) {
            const dir = type === '5' || (type === '0' && name.endsWith('/'));
            items.push({
                path: p,
                dir,
                size: hasData && !dir ? size : 0,
                mtime,
                encrypted: false,
                type: dir ? '5' : type,
                mode: parseNumber(h, 100, 8),
                linkname,
                offset,
            });
        }
        if (hasData) {
            await src.skip(padded(size));
        }
    }
    return items;
}

export class TarArchive implements ArchiveReader {
    private plainFile: Promise<string> | undefined;
    private tempFile: string | undefined;

    private constructor(
        readonly file: string,
        readonly compression: TarCompression,
        readonly items: TarEntry[],
    ) {}

    static async open(file: string, compression: TarCompression): Promise<TarArchive> {
        const src = await openStream(file, compression);
        try {
            return new TarArchive(file, compression, await parseEntries(src));
        } catch (e) {
            if (e instanceof Error && /incorrect header check|unknown compression|Unknown frame/i.test(e.message)) {
                throw new Error(`Not a ${compression === 'gzip' ? 'gzip' : 'Zstandard'} compressed file.`);
            }
            throw e;
        } finally {
            await src.close();
        }
    }

    /** Uncompressed TAR to read from at random positions. */
    plain(): Promise<string> {
        if (this.compression === 'none') {
            return Promise.resolve(this.file);
        }
        this.plainFile ??= (async () => {
            const dir = path.join(os.tmpdir(), 'twin-pane-tar');
            await fsp.mkdir(dir, { recursive: true });
            const tmp = path.join(dir, crypto.randomBytes(8).toString('hex') + '.tar');
            this.tempFile = tmp;
            try {
                await pipeline(fs.createReadStream(this.file), decompressor(this.compression)!, fs.createWriteStream(tmp));
            } catch (e) {
                // Do not leave the partial copy behind; a retry uses a new file
                if (this.tempFile === tmp) {
                    this.tempFile = undefined;
                }
                await fsp.rm(tmp, { force: true });
                throw e;
            }
            return tmp;
        })();
        this.plainFile.catch(() => (this.plainFile = undefined));
        return this.plainFile;
    }

    async read(item: ArchiveItem): Promise<Buffer> {
        const e = this.resolve(item as TarEntry);
        if (e.dir || e.type === '2' || !e.size) {
            return Buffer.alloc(0);
        }
        const h = await fsp.open(await this.plain(), 'r');
        try {
            const b = Buffer.allocUnsafe(e.size);
            let done = 0;
            while (done < e.size) {
                const { bytesRead } = await h.read(b, done, e.size - done, e.offset + done);
                if (!bytesRead) {
                    throw new Error(`"${e.path}": unexpected end of the TAR archive.`);
                }
                done += bytesRead;
            }
            return b;
        } finally {
            await h.close();
        }
    }

    /** A hard link stands for the content of an earlier entry. */
    resolve(e: TarEntry): TarEntry {
        if (e.type !== '1') {
            return e;
        }
        const target = normalizeName(e.linkname);
        const idx = this.items.indexOf(e);
        for (let i = (idx < 0 ? this.items.length : idx) - 1; i >= 0; i--) {
            const t = this.items[i];
            if (t.path === target && t.type !== '1') {
                return t;
            }
        }
        throw new Error(`"${e.path}" is a hard link to "${e.linkname}", which is not in the archive.`);
    }

    async dispose(): Promise<void> {
        const tmp = this.tempFile;
        this.plainFile = undefined;
        this.tempFile = undefined;
        if (tmp) {
            await fsp.rm(tmp, { force: true });
        }
    }
}

// ------------------------------------------------------------------- writer

interface HeaderFields {
    name: string;
    type: string;
    mode: number;
    size: number;
    mtime: number;
    linkname?: string;
}

const isAscii = (s: string) => /^[\x20-\x7e]*$/.test(s);

function octal(b: Buffer, value: number, at: number, len: number): void {
    b.write(Math.max(0, Math.floor(value)).toString(8).padStart(len - 1, '0') + '\0', at, len, 'latin1');
}

function paxRecord(key: string, value: string): string {
    const rest = ` ${key}=${value}\n`;
    const restLen = Buffer.byteLength(rest, 'utf8');
    let len = restLen + 1;
    while (String(len).length + restLen !== len) {
        len = String(len).length + restLen;
    }
    return `${len}${rest}`;
}

/** Splits a long ASCII name into ustar prefix (<= 155) and name (<= 100). */
function splitName(name: string): [string, string] | undefined {
    if (name.length <= 100) {
        return ['', name];
    }
    for (let i = name.indexOf('/'); i >= 0 && i <= 155; i = name.indexOf('/', i + 1)) {
        if (name.length - i - 1 <= 100 && name.length - i - 1 > 0) {
            return [name.slice(0, i), name.slice(i + 1)];
        }
    }
    return undefined;
}

function ustarBlock(f: HeaderFields, prefix: string, name: string, linkname: string): Buffer {
    const b = Buffer.alloc(BLOCK);
    b.write(name, 0, 100, 'utf8');
    octal(b, f.mode, 100, 8);
    octal(b, 0, 108, 8);
    octal(b, 0, 116, 8);
    octal(b, Math.min(f.size, MAX_OCTAL_11), 124, 12);
    octal(b, Math.min(Math.max(0, f.mtime / 1000), MAX_OCTAL_11), 136, 12);
    b.fill(0x20, 148, 156);
    b.write(f.type, 156, 1, 'latin1');
    b.write(linkname, 157, 100, 'utf8');
    b.write('ustar\0', 257, 6, 'latin1');
    b.write('00', 263, 2, 'latin1');
    b.write(prefix, 345, 155, 'utf8');
    let sum = 0;
    for (const c of b) {
        sum += c;
    }
    b.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'latin1');
    return b;
}

/** ustar header, preceded by a PAX header for what ustar cannot hold. */
function header(f: HeaderFields): Buffer {
    const records: string[] = [];
    let split = isAscii(f.name) ? splitName(f.name) : undefined;
    if (!split) {
        records.push(paxRecord('path', f.name));
        split = ['', f.name.replace(/[^\x20-\x7e]/g, '_').slice(-100)];
    }
    let linkname = f.linkname ?? '';
    if (linkname && (!isAscii(linkname) || linkname.length > 100)) {
        records.push(paxRecord('linkpath', linkname));
        linkname = linkname.replace(/[^\x20-\x7e]/g, '_').slice(0, 100);
    }
    if (f.size > MAX_OCTAL_11) {
        records.push(paxRecord('size', String(f.size)));
    }
    if (f.mtime < 0 || f.mtime / 1000 > MAX_OCTAL_11) {
        records.push(paxRecord('mtime', String(f.mtime / 1000)));
    }
    const main = ustarBlock(f, split[0], split[1], linkname);
    if (!records.length) {
        return main;
    }
    const data = Buffer.from(records.join(''), 'utf8');
    const paxName = ('PaxHeader/' + path.posix.basename(f.name.replace(/\/$/, ''))).replace(/[^\x20-\x7e]/g, '_').slice(0, 100);
    const paxHeader = ustarBlock({ name: paxName, type: 'x', mode: 0o644, size: data.length, mtime: f.mtime }, '', paxName, '');
    return Buffer.concat([paxHeader, data, Buffer.alloc(padded(data.length) - data.length), main]);
}

export interface TarWriteOptions {
    compression: TarCompression;
    level?: CompressionLevel;
}

/** Writes a complete archive to a temporary file next to `target`, then replaces `target`. */
export async function writeTar(target: string, items: WriteItem[], source: TarArchive | undefined, opts: TarWriteOptions): Promise<void> {
    const needsSource = items.some(i => i.kind === 'keep');
    if (needsSource && !source) {
        throw new Error('The archive being written has no source for its unchanged entries.');
    }
    const plain = needsSource ? await source!.plain() : undefined;
    const handle = plain ? await fsp.open(plain, 'r') : undefined;

    async function* body(): AsyncGenerator<Buffer> {
        let total = 0;
        const emit = (b: Buffer) => {
            total += b.length;
            return b;
        };
        const pad = (n: number) => emit(Buffer.alloc(padded(n) - n));
        for (const it of items) {
            if (it.kind === 'dir') {
                yield emit(header({ name: it.path + '/', type: '5', mode: 0o755, size: 0, mtime: it.mtime }));
            } else if (it.kind === 'new') {
                const data = await it.data();
                yield emit(header({ name: it.path, type: '0', mode: 0o644, size: data.length, mtime: it.mtime }));
                yield emit(data);
                yield pad(data.length);
            } else {
                const e = it.item as TarEntry;
                if (e.type === '2') {
                    yield emit(header({ name: it.path, type: '2', mode: e.mode, size: 0, mtime: e.mtime, linkname: e.linkname }));
                    continue;
                }
                // Hard links are stored as copies: their target may have been renamed or deleted
                const data = source!.resolve(e);
                yield emit(header({ name: it.path, type: '0', mode: e.mode || 0o644, size: data.size, mtime: e.mtime }));
                for (let done = 0; done < data.size; ) {
                    const n = Math.min(CHUNK, data.size - done);
                    const b = Buffer.allocUnsafe(n);
                    const { bytesRead } = await handle!.read(b, 0, n, data.offset + done);
                    if (!bytesRead) {
                        throw new Error(`"${e.path}": unexpected end of the TAR archive.`);
                    }
                    done += bytesRead;
                    yield emit(b.subarray(0, bytesRead));
                }
                yield pad(data.size);
            }
        }
        // Two empty blocks end the archive, then padding to a full record
        const end = total + 2 * BLOCK;
        yield emit(Buffer.alloc(Math.ceil(end / RECORD) * RECORD - total));
    }

    const tmp = `${target}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
        const c = compressor(opts.compression, opts.level);
        const input = Readable.from(body());
        await (c ? pipeline(input, c, fs.createWriteStream(tmp)) : pipeline(input, fs.createWriteStream(tmp)));
    } catch (e) {
        await fsp.rm(tmp, { force: true }).catch(() => undefined);
        throw e;
    } finally {
        await handle?.close();
    }
    await fsp.rename(tmp, target);
}
