// FTP and FTPS with the basic-ftp library: connecting (login, TLS certificate check, settings)
// and the file operations of a RemoteSession.
//
// FTP runs one command at a time per connection. File transfers use a second connection,
// opened when needed, so the panes can still list folders while files are copied. Servers that
// allow only one connection per user get everything on the first one.
//
// File names in other encodings than UTF-8: the control connection is read and written as
// latin1 (one char per byte, unchanged), and names are converted with iconv-lite.

import * as path from 'path';
import { Readable, Writable } from 'stream';
import { ConnectionOptions, TLSSocket } from 'tls';
import { Client, FileInfo, FTPError } from 'basic-ftp';
import * as iconv from 'iconv-lite';
import type { FtpEncryption, FtpMlsd } from './connections';
import { AuthenticationError, HostKeyInfo, HostKeyRejected, RemoteError, RemoteSession, RemoteStats, TransferWatch } from './session';

/** Size of the pieces an upload is sent in (progress, cancellation). */
const CHUNK = 64 * 1024;
/** NOOP on an idle connection, so the server does not close it. */
const KEEPALIVE_MS = 30000;
/** The transfer connection is closed when it was not used for this long. */
const TRANSFER_IDLE_MS = 30000;
/** Listings are reused for stat calls this long (e.g. while deleting a tree). */
const LIST_CACHE_MS = 3000;

export interface FtpConnectOptions {
    host: string;
    port: number;
    user: string;
    password: string;
    encryption: FtpEncryption;
    mlsd: FtpMlsd;
    /** iconv-lite name of the file name encoding; "utf8" if empty. */
    encoding: string;
    /**
     * Whether a certificate that cannot be verified (self-signed, other host name, expired)
     * is trusted. Refusing ends the attempt with HostKeyRejected, before the password is sent.
     */
    acceptCertificate(cert: HostKeyInfo): boolean;
    timeoutMs?: number;
}

// --------------------------------------------------------------- encodings

/** Converts names between JavaScript strings and the strings on the control connection. */
export interface NameCodec {
    /** Encoding of the control connection for basic-ftp. */
    readonly socketEncoding: 'utf8' | 'latin1';
    encode(name: string): string;
    decode(raw: string): string;
}

const UTF8_CODEC: NameCodec = { socketEncoding: 'utf8', encode: s => s, decode: s => s };

export function isUtf8(encoding: string | undefined): boolean {
    return !encoding || /^utf-?8$/i.test(encoding);
}

/** The codec for `encoding` (an iconv-lite name). */
export function nameCodec(encoding: string | undefined): NameCodec {
    if (isUtf8(encoding)) {
        return UTF8_CODEC;
    }
    const enc = encoding as string;
    if (!iconv.encodingExists(enc)) {
        throw new Error(`Unknown file name encoding "${enc}".`);
    }
    return {
        socketEncoding: 'latin1',
        encode: s => iconv.encode(s, enc).toString('latin1'),
        decode: s => iconv.decode(Buffer.from(s, 'latin1'), enc),
    };
}

// ---------------------------------------------------------------- listings

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * Modification time of a LIST line (Unix or DOS style) in seconds; 0 if it cannot be read.
 * LIST shows the server's local time without a time zone; it is taken as local time here, so
 * the time shown is the one the server shows. Without a year (Unix, the last six months),
 * the year is the one that does not put the date in the future.
 */
export function parseListDate(raw: string, now = new Date()): number {
    const s = raw.trim().replace(/\s+/g, ' ');
    const month = (m: string) => MONTHS.indexOf(m.slice(0, 3).toLowerCase());
    const make = (y: number, mo: number, d: number, h = 0, mi = 0) => {
        const t = new Date(y, mo, d, h, mi).getTime();
        return Number.isNaN(t) ? 0 : Math.floor(t / 1000);
    };
    // "Jan 12 10:30", "Jan 12 2024", "12 Jan 10:30", "12 Jan 2024"
    let m = /^(?:([A-Za-z]{3,})\.? (\d{1,2})|(\d{1,2})\.? ([A-Za-z]{3,})\.?) (?:(\d{1,2}):(\d{2})|(\d{4}))$/.exec(s);
    if (m) {
        const mo = month(m[1] ?? m[4]);
        const d = Number(m[2] ?? m[3]);
        if (mo < 0) {
            return 0;
        }
        if (m[7]) {
            return make(Number(m[7]), mo, d);
        }
        const h = Number(m[5]);
        const mi = Number(m[6]);
        const thisYear = make(now.getFullYear(), mo, d, h, mi);
        // A day ahead at most: the server's clock or time zone may differ
        return thisYear * 1000 > now.getTime() + 86400000 ? make(now.getFullYear() - 1, mo, d, h, mi) : thisYear;
    }
    // "2024-01-12 10:30"
    m = /^(\d{4})-(\d{2})-(\d{2}) (\d{1,2}):(\d{2})$/.exec(s);
    if (m) {
        return make(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
    }
    // DOS / IIS: "01-12-24 10:30AM", "01-12-2024 22:30"
    m = /^(\d{2})-(\d{2})-(\d{2}|\d{4}) (\d{1,2}):(\d{2}) ?([AP]M)?$/i.exec(s);
    if (m) {
        let y = Number(m[3]);
        if (m[3].length === 2) {
            y += y < 70 ? 2000 : 1900;
        }
        let h = Number(m[4]);
        if (m[6]) {
            h = (h % 12) + (m[6].toUpperCase() === 'PM' ? 12 : 0);
        }
        return make(y, Number(m[1]) - 1, Number(m[2]), h, Number(m[5]));
    }
    return 0;
}

/** "YYYYMMDDHHMMSS[.sss]" (UTC) of MLSD / MLST / MDTM in seconds; 0 if not valid. */
export function parseFactTime(s: string): number {
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(s.trim());
    if (!m) {
        return 0;
    }
    const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    return Number.isNaN(t) ? 0 : Math.floor(t / 1000);
}

function stats(kind: 'file' | 'dir' | 'link', size: number, mtime: number): RemoteStats {
    return {
        isDirectory: () => kind === 'dir',
        isSymbolicLink: () => kind === 'link',
        size: kind === 'dir' ? 0 : size,
        mtime,
    };
}

function infoStats(i: FileInfo): RemoteStats {
    const mtime = i.modifiedAt && !Number.isNaN(i.modifiedAt.getTime()) ? Math.floor(i.modifiedAt.getTime() / 1000) : parseListDate(i.rawModifiedAt ?? '');
    return stats(i.isSymbolicLink ? 'link' : i.isDirectory ? 'dir' : 'file', i.size >= 0 ? i.size : 0, mtime);
}

/** The facts line of an MLST answer ("type=file;size=5;modify=...; /path") as stats. */
export function parseMlst(message: string): RemoteStats | undefined {
    for (const line of message.split(/\r?\n/)) {
        const m = /^\s*((?:[^=; ]+=[^;]*;)+) /.exec(line);
        if (!m) {
            continue;
        }
        const facts = new Map<string, string>();
        for (const fact of m[1].split(';')) {
            const eq = fact.indexOf('=');
            if (eq > 0) {
                facts.set(fact.slice(0, eq).toLowerCase(), fact.slice(eq + 1));
            }
        }
        const type = (facts.get('type') ?? 'file').toLowerCase();
        const kind = type === 'dir' || type === 'cdir' || type === 'pdir' ? 'dir' : type.startsWith('os.unix=slink') || type === 'os.unix=symlink' ? 'link' : 'file';
        const size = Number(facts.get('size') ?? facts.get('sizd') ?? 0);
        return stats(kind, Number.isFinite(size) ? size : 0, parseFactTime(facts.get('modify') ?? ''));
    }
    return undefined;
}

// --------------------------------------------------------------- connecting

/** Why a certificate could not be verified, from the OpenSSL / Node error code. */
function certProblem(code: string): string {
    if (/SELF_SIGNED/.test(code)) {
        return 'self-signed';
    }
    if (/ALTNAME|HOSTNAME|IP_ADDRESS/.test(code)) {
        return 'issued for a different host name';
    }
    if (/EXPIRED/.test(code)) {
        return 'expired';
    }
    if (/NOT_YET_VALID/.test(code)) {
        return 'not valid yet';
    }
    if (/ISSUER|LEAF_SIGNATURE|UNTRUSTED/.test(code)) {
        return 'issued by an authority that is not trusted';
    }
    return code;
}

function certName(name: Record<string, string | string[]> | undefined): string {
    if (!name) {
        return '';
    }
    const v = name.CN ?? name.O ?? Object.values(name)[0];
    return Array.isArray(v) ? v.join(', ') : (v ?? '');
}

/** Checks the TLS certificate of the control connection; returns the fingerprint if it was accepted by the user. */
function checkCertificate(client: Client, o: FtpConnectOptions): string | undefined {
    const socket = client.ftp.socket;
    if (!(socket instanceof TLSSocket)) {
        throw new Error('The connection is not encrypted.');
    }
    if (socket.authorized) {
        return undefined;
    }
    const cert = socket.getPeerCertificate();
    const problem = String((socket.authorizationError as unknown) ?? 'unknown');
    const subject = certName(cert.subject as unknown as Record<string, string>);
    const issuer = certName(cert.issuer as unknown as Record<string, string>);
    // Node reports a self-signed certificate as one with an unknown issuer, depending on its extensions
    const selfSigned = subject !== '' && subject === issuer && /ISSUER|LEAF_SIGNATURE|SELF_SIGNED/.test(problem);
    const info: HostKeyInfo = {
        kind: 'certificate',
        fingerprint: cert.fingerprint256 ?? '',
        algorithm: 'TLS certificate',
        details: [
            ['Problem', selfSigned ? 'self-signed' : certProblem(problem)],
            ['Issued to', subject],
            ['Issued by', issuer],
            ['Valid until', cert.valid_to ?? ''],
        ],
    };
    if (!info.fingerprint || !o.acceptCertificate(info)) {
        throw new HostKeyRejected(info);
    }
    return info.fingerprint;
}

/** A clearer message for errors of the connection itself. */
function connectError(e: unknown, o: FtpConnectOptions): Error {
    if (e instanceof AuthenticationError || e instanceof HostKeyRejected) {
        return e;
    }
    const msg = e instanceof Error ? e.message : String(e);
    if (/timeout/i.test(msg)) {
        return new Error(`No answer from ${o.host}:${o.port} (timed out).`);
    }
    return e instanceof Error ? e : new Error(msg);
}

/** The answer of PWD as an absolute path with "/" (some Windows servers answer "\home"). */
export function homePath(pwd: string): string {
    const p = pwd.includes('/') ? pwd : pwd.replace(/\\/g, '/');
    return path.posix.normalize(p.startsWith('/') ? p : '/' + p);
}

interface Opened {
    client: Client;
    features: Map<string, string>;
    home: string;
    /** Fingerprint of a certificate the user accepted. */
    certificate?: string;
}

async function openClient(o: FtpConnectOptions, codec: NameCodec): Promise<Opened> {
    const client = new Client(o.timeoutMs ?? 20000);
    client.ftp.encoding = codec.socketEncoding;
    // The certificate is checked after the handshake (checkCertificate), to ask the user
    const tlsOptions: ConnectionOptions = { host: o.host, rejectUnauthorized: false };
    try {
        let certificate: string | undefined;
        if (o.encryption === 'implicit') {
            await client.connectImplicitTLS(o.host, o.port, tlsOptions);
        } else {
            await client.connect(o.host, o.port);
        }
        if (o.encryption === 'explicit') {
            try {
                await client.useTLS(tlsOptions);
            } catch (e) {
                if (e instanceof FTPError) {
                    throw new Error(`The server does not support FTPS with explicit encryption (AUTH TLS): ${e.message}`);
                }
                throw e;
            }
        }
        if (o.encryption !== 'none') {
            certificate = checkCertificate(client, o);
        }
        if (codec.socketEncoding === 'utf8') {
            // Before the login for non-ASCII user names; some servers only accept it after
            await client.sendIgnoringError('OPTS UTF8 ON');
        }
        try {
            await client.login(codec.encode(o.user), codec.encode(o.password));
        } catch (e) {
            if (e instanceof FTPError && e.code === 530) {
                throw new AuthenticationError(`Authentication failed: ${e.message.replace(/^530[ -]/, '')}`);
            }
            throw e;
        }
        // As basic-ftp's useDefaultSettings, without forcing UTF-8 and with the MLSD choice
        const features = await client.features();
        const hasMlst = features.has('MLST');
        await client.send('TYPE I');
        await client.sendIgnoringError('STRU F');
        if (codec.socketEncoding === 'utf8') {
            await client.sendIgnoringError('OPTS UTF8 ON');
        }
        client.availableListCommands = o.mlsd === 'on' ? ['MLSD'] : o.mlsd === 'auto' && hasMlst ? ['MLSD', 'LIST -a', 'LIST'] : ['LIST -a', 'LIST'];
        if (o.mlsd !== 'off' && hasMlst) {
            await client.sendIgnoringError('OPTS MLST type;size;modify;');
        }
        if (client.ftp.hasTLS) {
            await client.sendIgnoringError('PBSZ 0');
            await client.sendIgnoringError('PROT P');
        }
        return { client, features, home: homePath(codec.decode(await client.pwd())), certificate };
    } catch (e) {
        client.close();
        throw connectError(e, o);
    }
}

// ------------------------------------------------------------------ session

/** A connection with its commands run one after the other. */
class Channel {
    private tail: Promise<unknown> = Promise.resolve();
    /** Commands queued or running. */
    pending = 0;

    constructor(readonly client: Client) {}

    run<T>(fn: (c: Client) => Promise<T>): Promise<T> {
        this.pending++;
        const p = this.tail.then(() => fn(this.client)).finally(() => this.pending--);
        this.tail = p.catch(() => undefined);
        return p;
    }
}

const NOT_FOUND = /no such|not found|not exist|n't exist|cannot find|can't find|could not find|unavailable/i;
const DENIED = /permission|denied|not allowed|access/i;

/** FTP errors that mean "not found" or "no permission" as RemoteError. */
function ftpError(e: unknown): Error {
    if (e instanceof FTPError && e.code >= 500) {
        if (NOT_FOUND.test(e.message)) {
            return new RemoteError('notFound', e.message);
        }
        if (DENIED.test(e.message)) {
            return new RemoteError('denied', e.message);
        }
    }
    return e instanceof Error ? e : new Error(String(e));
}

export class FtpSession implements RemoteSession {
    private closed = false;
    private readonly closeListeners: (() => void)[] = [];
    private readonly main: Channel;
    /** The connection for file transfers; null: the server allows only one, transfers use `main`. */
    private transfer: Promise<Channel> | null | undefined;
    private transferTimer: NodeJS.Timeout | undefined;
    private readonly keepalive: NodeJS.Timeout;
    private readonly listCache = new Map<string, { at: number; list: { filename: string; attrs: RemoteStats }[] }>();
    private readonly home: string;
    private readonly features: Map<string, string>;
    private readonly certificate: string | undefined;

    private constructor(
        private readonly o: FtpConnectOptions,
        private readonly codec: NameCodec,
        opened: Opened,
    ) {
        this.main = new Channel(opened.client);
        this.home = opened.home;
        this.features = opened.features;
        this.certificate = opened.certificate;
        // basic-ftp has no event for a closed connection; its control socket has. On "end" basic-ftp
        // removes all listeners of the socket, so "close" alone is not enough.
        const socket = opened.client.ftp.socket;
        const lost = () => setImmediate(() => this.checkAlive());
        socket.once('end', lost);
        socket.once('close', lost);
        this.keepalive = setInterval(() => {
            if (!this.alive) {
                return;
            }
            if (this.main.pending === 0) {
                void this.main.run(c => c.send('NOOP')).catch(() => this.checkAlive());
            }
        }, KEEPALIVE_MS);
        this.keepalive.unref?.();
    }

    static async connect(o: FtpConnectOptions): Promise<FtpSession> {
        const codec = nameCodec(o.encoding);
        return new FtpSession(o, codec, await openClient(o, codec));
    }

    get alive(): boolean {
        this.checkAlive();
        return !this.closed;
    }

    /** basic-ftp has no close event: a closed main connection is noticed here. */
    private checkAlive(): void {
        if (!this.closed && this.main.client.closed) {
            this.close();
        }
    }

    onClose(listener: () => void): void {
        this.closeListeners.push(listener);
    }

    close(): void {
        if (this.closed) {
            return;
        }
        this.closed = true;
        clearInterval(this.keepalive);
        clearTimeout(this.transferTimer);
        this.main.client.close();
        void this.transfer?.then(t => t !== this.main && t.client.close(), () => undefined);
        this.closeListeners.forEach(l => l());
    }

    private get useMlst(): boolean {
        return this.o.mlsd !== 'off' && this.features.has('MLST');
    }

    /** A path as sent to the server. */
    private enc(p: string): string {
        if (/[\r\n]/.test(p)) {
            throw new Error('Names with line breaks cannot be used over FTP.');
        }
        return this.codec.encode(p);
    }

    /** Runs commands on the main connection. */
    private async run<T>(fn: (c: Client) => Promise<T>): Promise<T> {
        if (!this.alive) {
            throw new Error('The connection was closed.');
        }
        try {
            return await this.main.run(fn);
        } catch (e) {
            this.checkAlive();
            throw ftpError(e);
        }
    }

    /** A change on the server: cached listings are outdated. */
    private changed<T>(p: Promise<T>): Promise<T> {
        this.listCache.clear();
        return p.finally(() => this.listCache.clear());
    }

    // ----------------------------------------------------------- listing

    private async list(dir: string): Promise<{ filename: string; attrs: RemoteStats }[]> {
        // Changing into the folder works for names that LIST would take as options or patterns
        const infos = await this.run(async c => {
            await c.cd(this.enc(dir));
            return c.list();
        });
        const list = infos
            .filter(i => i.name !== '.' && i.name !== '..')
            .map(i => ({ filename: this.codec.decode(i.name), attrs: infoStats(i) }));
        if (this.listCache.size > 50) {
            this.listCache.clear();
        }
        this.listCache.set(dir, { at: Date.now(), list });
        return list;
    }

    readdir(p: string): Promise<{ filename: string; attrs: RemoteStats }[]> {
        return this.list(p);
    }

    private async cachedList(dir: string): Promise<{ filename: string; attrs: RemoteStats }[]> {
        const cached = this.listCache.get(dir);
        return cached && Date.now() - cached.at < LIST_CACHE_MS ? cached.list : this.list(dir);
    }

    stat(p: string): Promise<RemoteStats> {
        return this.statOf(p, true);
    }

    lstat(p: string): Promise<RemoteStats> {
        return this.statOf(p, false);
    }

    private async statOf(p: string, follow: boolean): Promise<RemoteStats> {
        const norm = path.posix.normalize(p || '/');
        if (norm === '/') {
            return stats('dir', 0, 0);
        }
        if (this.useMlst) {
            const r = await this.run(c => c.sendIgnoringError(`MLST ${this.enc(norm)}`));
            if (r.code < 400) {
                const st = parseMlst(r.message);
                if (st && !(follow && st.isSymbolicLink())) {
                    return st;
                }
            } else if (r.code === 550) {
                throw new RemoteError('notFound', `"${norm}" does not exist.`);
            }
        }
        // From the listing of the parent folder
        const parent = path.posix.dirname(norm);
        const name = path.posix.basename(norm);
        const entry = (await this.cachedList(parent).catch(() => undefined))?.find(e => e.filename === name)?.attrs;
        if (entry && !(follow && entry.isSymbolicLink())) {
            return entry;
        }
        // A link, or not listed (e.g. the parent folder cannot be read): a folder if it can be entered
        if ((await this.run(c => c.sendIgnoringError(`CWD ${this.enc(norm)}`))).code < 400) {
            return stats('dir', 0, entry?.mtime ?? 0);
        }
        if (entry) {
            return stats('file', entry.size, entry.mtime);
        }
        const size = await this.run(c => c.sendIgnoringError(`SIZE ${this.enc(norm)}`));
        if (size.code === 213) {
            const mdtm = await this.run(c => c.sendIgnoringError(`MDTM ${this.enc(norm)}`));
            return stats('file', parseInt(size.message.slice(4), 10) || 0, mdtm.code === 213 ? parseFactTime(mdtm.message.slice(4)) : 0);
        }
        throw new RemoteError('notFound', `"${norm}" does not exist.`);
    }

    async realpath(p: string): Promise<string> {
        return p === '.' || p === '' ? this.home : path.posix.normalize(p);
    }

    // ----------------------------------------------------------- changes

    mkdir(p: string): Promise<void> {
        return this.changed(this.run(async c => void (await c.send(`MKD ${this.enc(p)}`))));
    }

    rmdir(p: string): Promise<void> {
        return this.changed(this.run(async c => void (await c.send(`RMD ${this.enc(p)}`))));
    }

    unlink(p: string): Promise<void> {
        return this.changed(this.run(async c => void (await c.remove(this.enc(p)))));
    }

    rename(from: string, to: string): Promise<void> {
        return this.changed(this.run(async c => void (await c.rename(this.enc(from), this.enc(to)))));
    }

    /** With MFMT if the server has it; otherwise the time stays the one of the upload. */
    async setMtime(p: string, mtimeMs: number): Promise<void> {
        if (!this.features.has('MFMT')) {
            return;
        }
        const d = new Date(mtimeMs);
        const two = (n: number) => String(n).padStart(2, '0');
        const stamp = `${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}`;
        // Not all servers allow it for all files; the file itself was transferred
        await this.changed(this.run(c => c.sendIgnoringError(`MFMT ${stamp} ${this.enc(p)}`)));
    }

    // --------------------------------------------------------- transfers

    /** The connection for transfers, opened on first use. */
    private transferChannel(): Promise<Channel> {
        if (this.transfer === null) {
            return Promise.resolve(this.main);
        }
        if (!this.transfer) {
            const o = { ...this.o, acceptCertificate: (cert: HostKeyInfo) => cert.fingerprint === this.certificate };
            this.transfer = openClient(o, this.codec).then(
                opened => new Channel(opened.client),
                () => {
                    // e.g. only one connection per user: everything on the main one
                    this.transfer = null;
                    return this.main;
                },
            );
        }
        return this.transfer;
    }

    private async runTransfer<T>(fn: (c: Client) => Promise<T>): Promise<T> {
        if (!this.alive) {
            throw new Error('The connection was closed.');
        }
        clearTimeout(this.transferTimer);
        let ch = await this.transferChannel();
        if (ch !== this.main && ch.client.closed) {
            // Closed by a cancelled transfer or by the server: a new one
            this.transfer = undefined;
            ch = await this.transferChannel();
        }
        try {
            return await ch.run(fn);
        } catch (e) {
            this.checkAlive();
            throw ftpError(e);
        } finally {
            if (ch !== this.main) {
                this.transferTimer = setTimeout(() => {
                    if (ch.pending === 0 && this.transfer) {
                        this.transfer = undefined;
                        ch.client.close();
                    }
                }, TRANSFER_IDLE_MS);
                this.transferTimer.unref?.();
            }
        }
    }

    async readFile(p: string, watch?: TransferWatch): Promise<Buffer> {
        watch?.check();
        const remote = this.enc(p);
        let stopped: unknown;
        const chunks: Buffer[] = [];
        const sink = new Writable({
            write(chunk: Buffer, _enc, cb) {
                try {
                    watch?.check();
                } catch (e) {
                    // Ends the transfer by closing its connection (FTP's ABOR is not reliable)
                    stopped = e;
                    cb(e as Error);
                    return;
                }
                chunks.push(chunk);
                watch?.onBytes(chunk.length);
                cb();
            },
        });
        try {
            await this.runTransfer(c => c.downloadTo(sink, remote));
        } catch (e) {
            throw stopped ?? e;
        }
        return Buffer.concat(chunks);
    }

    async writeFile(p: string, data: Uint8Array, watch?: TransferWatch): Promise<void> {
        watch?.check();
        const remote = this.enc(p);
        const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
        let stopped: unknown;
        function* pieces(): Generator<Buffer> {
            for (let pos = 0; pos < buf.length; pos += CHUNK) {
                try {
                    watch?.check();
                } catch (e) {
                    stopped = e;
                    throw e;
                }
                const piece = buf.subarray(pos, pos + CHUNK);
                yield piece;
                watch?.onBytes(piece.length);
            }
        }
        try {
            await this.changed(this.runTransfer(c => c.uploadFrom(Readable.from(pieces(), { objectMode: false }), remote)));
        } catch (e) {
            throw stopped ?? e;
        }
    }
}
