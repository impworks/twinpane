import * as vscode from 'vscode';
import * as crypto from 'crypto';
import { queueStateWrite } from '../util';
import { setRemoteNames } from './uri';

/** Kinds of servers. */
export type ConnectionType = 'ssh' | 'ftp';

export const CONNECTION_TYPES: Record<ConnectionType, { label: string; defaultPort: number }> = {
    ssh: { label: 'SSH (SFTP)', defaultPort: 22 },
    ftp: { label: 'FTP / FTPS', defaultPort: 21 },
};

export type AuthMethod = 'password' | 'key';

/** FTP: no encryption, TLS after AUTH TLS on the normal port, or TLS from the start. */
export type FtpEncryption = 'none' | 'explicit' | 'implicit';

/** Port of FTP with implicit TLS (FTPS). */
export const FTPS_IMPLICIT_PORT = 990;

/** FTP: use MLSD for listings if the server offers it, always, or never (LIST). */
export type FtpMlsd = 'auto' | 'on' | 'off';

/** Encodings of file names on FTP servers (iconv-lite names) and how they are shown. */
export const FTP_ENCODINGS: { value: string; label: string }[] = [
    { value: 'utf8', label: 'UTF-8' },
    { value: 'win1251', label: 'Windows-1251 (Cyrillic)' },
    { value: 'win1252', label: 'Windows-1252 (Western)' },
    { value: 'cp866', label: 'CP866 (DOS Cyrillic)' },
    { value: 'cp437', label: 'CP437 (DOS US)' },
    { value: 'latin1', label: 'ISO-8859-1 (Latin-1)' },
];

/** A named connection, created in the settings (F9, "Servers"). */
export interface Connection {
    /** Lower-case hex; the authority of the connection's URIs (see remote/uri.ts). */
    readonly id: string;
    name: string;
    type: ConnectionType;
    host: string;
    port: number;
    user: string;
    auth: AuthMethod;
    /** Private key file, for auth "key". */
    keyFile?: string;
    /**
     * The password (auth "password") or the passphrase of the key (auth "key") is kept in
     * VS Code's secret storage. Otherwise it is asked for once per session.
     */
    savePassword: boolean;
    /**
     * SSH: fingerprint of the trusted host key ("SHA256:..."), stored on the first connection.
     * FTPS: fingerprint of a certificate the user trusted although it could not be verified.
     */
    hostKey?: string;
    /** FTP: encryption; default "none". */
    ftpEncryption?: FtpEncryption;
    /** FTP: directory listing command; default "auto". */
    mlsd?: FtpMlsd;
    /** FTP: encoding of file names (see FTP_ENCODINGS); default "utf8". */
    encoding?: string;
}

const STATE_KEY = 'twinPane.connections';
const secretKey = (id: string) => `twinPane.connection.${id}`;

/** Characters that would make "name:/path" ambiguous. */
const NAME_FORBIDDEN = /[:/\\]/;

/**
 * Connections are stored in globalState (this computer, not synced); passwords and
 * passphrases in the secret storage, which uses the keychain of the operating system.
 * The list in memory is the current one: VS Code echoes globalState writes back with some
 * delay, so reading it right after a change could return an older state.
 */
export class ConnectionStore {
    private readonly changeEmitter = new vscode.EventEmitter<string>();
    /** Fires with the id of a connection that was changed or removed. */
    readonly onDidChange = this.changeEmitter.event;
    private conns: Connection[];

    constructor(private readonly context: vscode.ExtensionContext) {
        const stored = context.globalState.get<Connection[]>(STATE_KEY) ?? [];
        this.conns = Array.isArray(stored) ? stored.filter(c => c && typeof c.id === 'string' && typeof c.name === 'string') : [];
        this.publishNames();
    }

    dispose(): void {
        this.changeEmitter.dispose();
    }

    static newId(): string {
        return crypto.randomBytes(8).toString('hex');
    }

    list(): Connection[] {
        return [...this.conns].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
    }

    private async write(conns: Connection[]): Promise<void> {
        this.conns = conns;
        this.publishNames();
        await queueStateWrite(this.context.globalState, STATE_KEY, () => this.conns);
    }

    get(id: string): Connection | undefined {
        return this.list().find(c => c.id === id);
    }

    /** Why `name` cannot be used for a connection, or undefined. */
    nameProblem(name: string, exceptId?: string): string | undefined {
        const n = name.trim();
        if (n.length < 2) {
            return 'The name must have at least two characters.';
        }
        if (NAME_FORBIDDEN.test(n)) {
            return 'The name cannot contain ":", "/" or "\\".';
        }
        if (this.list().some(c => c.id !== exceptId && c.name.toLowerCase() === n.toLowerCase())) {
            return `A connection named "${n}" already exists.`;
        }
        return undefined;
    }

    /**
     * Adds or replaces a connection. `secret`: a string is stored, null removes the stored one,
     * undefined keeps it. Nothing is kept when the connection does not save its password.
     */
    async save(conn: Connection, secret?: string | null): Promise<void> {
        await this.write([...this.conns.filter(c => c.id !== conn.id), { ...conn }]);
        if (!conn.savePassword || secret === null) {
            await this.context.secrets.delete(secretKey(conn.id));
        } else if (secret !== undefined) {
            await this.context.secrets.store(secretKey(conn.id), secret);
        }
        this.changeEmitter.fire(conn.id);
    }

    async remove(id: string): Promise<void> {
        await this.write(this.conns.filter(c => c.id !== id));
        await this.context.secrets.delete(secretKey(id));
        this.changeEmitter.fire(id);
    }

    /** Remembers the trusted host key without counting as a change (no reconnect). */
    async setHostKey(id: string, hostKey: string): Promise<void> {
        if (this.get(id)) {
            await this.write(this.conns.map(c => (c.id === id ? { ...c, hostKey } : c)));
        }
    }

    /** Stores a password entered when connecting, without counting as a change (no reconnect). */
    async setSecret(id: string, secret: string): Promise<void> {
        if (this.get(id)?.savePassword) {
            await this.context.secrets.store(secretKey(id), secret);
        }
    }

    async getSecret(id: string): Promise<string | undefined> {
        return this.context.secrets.get(secretKey(id));
    }

    async hasSecret(id: string): Promise<boolean> {
        return (await this.getSecret(id)) !== undefined;
    }

    private publishNames(): void {
        setRemoteNames(this.list().map(c => [c.id, c.name]));
    }
}
