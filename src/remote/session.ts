// What RemoteManager needs from a connection to a server, independent of the protocol
// (SFTP in sftp.ts, FTP in ftp.ts), and the errors the sessions report.

/** File information as the sessions report it. */
export interface RemoteStats {
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
    size: number;
    /** Modification time in seconds since 1970. */
    mtime: number;
}

/** Progress and cancellation of a file transfer. */
export interface TransferWatch {
    /** Bytes transferred since the last call. */
    onBytes(n: number): void;
    /** Throws if the transfer is to stop (e.g. cancelled by the user). */
    check(): void;
}

export interface RemoteSession {
    readonly alive: boolean;
    onClose(listener: () => void): void;
    close(): void;
    /** Follows links. */
    stat(p: string): Promise<RemoteStats>;
    /** Does not follow links. */
    lstat(p: string): Promise<RemoteStats>;
    readdir(p: string): Promise<{ filename: string; attrs: RemoteStats }[]>;
    /** Only "." (the home folder) is needed. */
    realpath(p: string): Promise<string>;
    mkdir(p: string): Promise<void>;
    rmdir(p: string): Promise<void>;
    unlink(p: string): Promise<void>;
    /** Fails if the target exists (on most servers). */
    rename(from: string, to: string): Promise<void>;
    /** Modification time in milliseconds. */
    setMtime(p: string, mtimeMs: number): Promise<void>;
    readFile(p: string, watch?: TransferWatch): Promise<Buffer>;
    /** Creates or replaces the file. */
    writeFile(p: string, data: Uint8Array, watch?: TransferWatch): Promise<void>;
}

/** An error the file system provider reports as the matching FileSystemError. */
export class RemoteError extends Error {
    constructor(
        readonly kind: 'notFound' | 'denied',
        message: string,
    ) {
        super(message);
    }
}

/** The server's identity: an SSH host key or the TLS certificate of an FTPS server. */
export interface HostKeyInfo {
    kind: 'key' | 'certificate';
    /** SSH: "SHA256:..." as shown by OpenSSH. Certificates: SHA-256 as colon separated hex. */
    fingerprint: string;
    /** SSH: e.g. "ssh-ed25519". Certificates: "TLS certificate". */
    algorithm: string;
    /** More to show, e.g. subject and issuer of a certificate. */
    details?: [string, string][];
}

/** The server did not accept the user name and password or key. */
export class AuthenticationError extends Error {}

/** The host key or certificate is not (or no longer) the trusted one. */
export class HostKeyRejected extends Error {
    constructor(readonly key: HostKeyInfo) {
        super(`The ${key.kind === 'certificate' ? 'certificate' : 'host key'} ${key.fingerprint} is not trusted.`);
    }
}
