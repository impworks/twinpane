// SFTP over SSH with the ssh2 library: connecting (authentication, host key check) and the
// file operations as promises. Whole files are read and written with several requests in
// flight, as single requests would be bound by the round trip time.

import * as crypto from 'crypto';
import { Client, SFTPWrapper, Stats } from 'ssh2';

/** Size of one read / write request; ssh2 splits it further if the server needs that. */
const CHUNK = 64 * 1024;
/** Requests in flight while reading or writing a file. */
const PARALLEL = 16;

/** SFTP status codes (draft-ietf-secsh-filexfer-02). */
export const SFTP_NO_SUCH_FILE = 2;
export const SFTP_PERMISSION_DENIED = 3;

export interface SshConnectOptions {
    host: string;
    port: number;
    username: string;
    password?: string;
    privateKey?: Buffer;
    passphrase?: string;
    /**
     * Whether the server's key is trusted. Refusing ends the attempt with HostKeyRejected;
     * the caller asks the user then and connects again, as a dialog during the handshake
     * would run into the connection timeout.
     */
    acceptHostKey(key: HostKeyInfo): boolean;
    timeoutMs?: number;
}

export interface HostKeyInfo {
    /** "SHA256:..." as shown by OpenSSH. */
    fingerprint: string;
    /** e.g. "ssh-ed25519". */
    algorithm: string;
}

/** The server did not accept the user name and password or key. */
export class AuthenticationError extends Error {}

/** The host key is not (or no longer) the trusted one. */
export class HostKeyRejected extends Error {
    constructor(readonly key: HostKeyInfo) {
        super(`The host key ${key.fingerprint} is not trusted.`);
    }
}

/** Fingerprint and type of a public key blob as sent by the server. */
export function describeHostKey(key: Buffer): HostKeyInfo {
    const fingerprint = 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
    let algorithm = 'unknown';
    if (key.length >= 4) {
        const len = key.readUInt32BE(0);
        if (len > 0 && len < 64 && key.length >= 4 + len) {
            algorithm = key.subarray(4, 4 + len).toString('latin1');
        }
    }
    return { fingerprint, algorithm };
}

type Cb<T> = (err: Error | undefined | null, value: T) => void;

/** Progress and cancellation of a file transfer. */
export interface TransferWatch {
    /** Bytes transferred since the last call. */
    onBytes(n: number): void;
    /** Throws if the transfer is to stop (e.g. cancelled by the user). */
    check(): void;
}

export class SftpSession {
    private closed = false;
    private readonly closeListeners: (() => void)[] = [];

    private constructor(
        private readonly client: Client,
        private readonly sftp: SFTPWrapper,
    ) {
        const onClose = () => {
            if (!this.closed) {
                this.closed = true;
                this.closeListeners.forEach(l => l());
            }
        };
        client.on('close', onClose);
        client.on('end', onClose);
        // Errors after the connection was established end it; the next operation reconnects
        client.on('error', onClose);
        sftp.on('close', onClose);
    }

    /** Connects and opens the SFTP subsystem. */
    static connect(o: SshConnectOptions): Promise<SftpSession> {
        return new Promise((resolve, reject) => {
            const client = new Client();
            let hostKeyProblem: Error | undefined;
            let settled = false;
            const fail = (e: Error) => {
                if (!settled) {
                    settled = true;
                    client.end();
                    reject(e);
                }
            };
            client.on('ready', () => {
                client.sftp((err, sftp) => {
                    if (err) {
                        fail(new Error(`The server does not provide SFTP: ${err.message}`));
                        return;
                    }
                    settled = true;
                    resolve(new SftpSession(client, sftp));
                });
            });
            client.on('error', (e: Error & { level?: string }) => {
                if (hostKeyProblem) {
                    fail(hostKeyProblem);
                } else if (e.level === 'client-authentication') {
                    fail(new AuthenticationError('Authentication failed: the server did not accept the user name and password or key.'));
                } else if (e.level === 'client-timeout') {
                    fail(new Error(`No answer from ${o.host}:${o.port} (timed out).`));
                } else {
                    fail(e);
                }
            });
            client.on('close', () => fail(hostKeyProblem ?? new Error('The connection was closed by the server.')));
            if (o.password !== undefined) {
                // Servers that only offer "keyboard-interactive" ask for the password this way
                client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) =>
                    finish(prompts.map(() => o.password ?? '')),
                );
            }
            client.connect({
                host: o.host,
                port: o.port,
                username: o.username,
                password: o.password,
                privateKey: o.privateKey,
                passphrase: o.passphrase,
                tryKeyboard: o.password !== undefined,
                readyTimeout: o.timeoutMs ?? 20000,
                keepaliveInterval: 15000,
                keepaliveCountMax: 3,
                hostVerifier: (key: Buffer): boolean => {
                    const info = describeHostKey(key);
                    if (o.acceptHostKey(info)) {
                        return true;
                    }
                    hostKeyProblem = new HostKeyRejected(info);
                    return false;
                },
            });
        });
    }

    get alive(): boolean {
        return !this.closed;
    }

    onClose(listener: () => void): void {
        this.closeListeners.push(listener);
    }

    close(): void {
        this.closed = true;
        this.client.end();
    }

    private call<T>(fn: (cb: Cb<T>) => void): Promise<T> {
        if (this.closed) {
            return Promise.reject(new Error('The connection was closed.'));
        }
        return new Promise((resolve, reject) => fn((err, value) => (err ? reject(err) : resolve(value))));
    }

    stat(p: string): Promise<Stats> {
        return this.call(cb => this.sftp.stat(p, cb));
    }

    lstat(p: string): Promise<Stats> {
        return this.call(cb => this.sftp.lstat(p, cb));
    }

    readdir(p: string): Promise<{ filename: string; attrs: Stats }[]> {
        return this.call(cb => this.sftp.readdir(p, cb));
    }

    realpath(p: string): Promise<string> {
        return this.call(cb => this.sftp.realpath(p, cb));
    }

    mkdir(p: string): Promise<void> {
        return this.call<void>(cb => this.sftp.mkdir(p, err => cb(err, undefined)));
    }

    rmdir(p: string): Promise<void> {
        return this.call<void>(cb => this.sftp.rmdir(p, err => cb(err, undefined)));
    }

    unlink(p: string): Promise<void> {
        return this.call<void>(cb => this.sftp.unlink(p, err => cb(err, undefined)));
    }

    /** Plain SFTP rename fails if the target exists. */
    rename(from: string, to: string): Promise<void> {
        return this.call<void>(cb => this.sftp.rename(from, to, err => cb(err, undefined)));
    }

    /** Modification time in milliseconds; SFTP keeps whole seconds. */
    setMtime(p: string, mtimeMs: number): Promise<void> {
        const t = Math.floor(mtimeMs / 1000);
        return this.call<void>(cb => this.sftp.utimes(p, t, t, err => cb(err, undefined)));
    }

    async readFile(p: string, watch?: TransferWatch): Promise<Buffer> {
        const handle = await this.call<Buffer>(cb => this.sftp.open(p, 'r', cb));
        try {
            const size = (await this.call<Stats>(cb => this.sftp.fstat(handle, cb))).size ?? 0;
            const buf = Buffer.allocUnsafe(size);
            let next = 0;
            let end = size;
            const worker = async () => {
                while (next < size) {
                    watch?.check();
                    const pos = next;
                    const len = Math.min(CHUNK, size - pos);
                    next += len;
                    for (let got = 0; got < len; ) {
                        const n = await this.read(handle, buf, pos + got, len - got, pos + got);
                        if (n === 0) {
                            end = Math.min(end, pos + got); // shrunk since fstat
                            break;
                        }
                        got += n;
                        watch?.onBytes(n);
                    }
                }
            };
            await Promise.all(Array.from({ length: PARALLEL }, worker));
            const parts = [buf.subarray(0, end)];
            if (end === size) {
                // Grown since fstat, or no size reported (e.g. files in /proc): read up to the end
                for (let pos = size; ; ) {
                    watch?.check();
                    const chunk = Buffer.allocUnsafe(CHUNK);
                    const n = await this.read(handle, chunk, 0, CHUNK, pos);
                    if (n === 0) {
                        break;
                    }
                    parts.push(chunk.subarray(0, n));
                    pos += n;
                    watch?.onBytes(n);
                }
            }
            return parts.length === 1 ? parts[0] : Buffer.concat(parts);
        } finally {
            await this.call<void>(cb => this.sftp.close(handle, err => cb(err, undefined))).catch(() => undefined);
        }
    }

    /** Reads `len` bytes at file position `pos` into buf at `offset`; 0 at the end of the file. */
    private read(handle: Buffer, buf: Buffer, offset: number, len: number, pos: number): Promise<number> {
        return this.call<number>(cb => this.sftp.read(handle, buf, offset, len, pos, (err, n) => cb(err, n ?? 0)));
    }

    /** Creates or replaces the file; an existing file keeps its permissions. */
    async writeFile(p: string, data: Uint8Array, watch?: TransferWatch): Promise<void> {
        const handle = await this.call<Buffer>(cb => this.sftp.open(p, 'w', cb));
        let handleClosed = false;
        try {
            const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
            let next = 0;
            const worker = async () => {
                while (next < buf.length) {
                    watch?.check();
                    const pos = next;
                    const len = Math.min(CHUNK, buf.length - pos);
                    next += len;
                    await this.call<void>(cb => this.sftp.write(handle, buf, pos, len, pos, err => cb(err, undefined)));
                    watch?.onBytes(len);
                }
            };
            await Promise.all(Array.from({ length: PARALLEL }, worker));
            handleClosed = true;
            // Some servers report write errors (e.g. disk full) only on close
            await this.call<void>(cb => this.sftp.close(handle, err => cb(err, undefined)));
        } finally {
            if (!handleClosed) {
                await this.call<void>(cb => this.sftp.close(handle, err => cb(err, undefined))).catch(() => undefined);
            }
        }
    }
}
