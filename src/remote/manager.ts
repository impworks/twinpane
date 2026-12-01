// Remote servers as a file system: one session per connection, opened on first use and
// reused until it drops or the connection is changed. Serves the twinpane-remote:// scheme
// to VS Code (editor tabs), and is used directly by the panes (see FsExtension in fsx.ts).

import * as vscode from 'vscode';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { utils } from 'ssh2';
import type { Entry, FsExtension, TransferWatch } from '../fsx';
import { Cancelled, errorMessage } from '../util';
import { Connection, ConnectionStore } from './connections';
import { AuthenticationError, HostKeyInfo, HostKeyRejected, SFTP_NO_SUCH_FILE, SFTP_PERMISSION_DENIED, SftpSession } from './sftp';
import { REMOTE_SCHEME, remoteId, remoteUri } from './uri';

/** Questions asked while connecting; the panel shows its own dialogs (see FileManagerPanel). */
export interface RemotePrompts {
    /** Password or key passphrase; undefined cancels. `wrong`: the previous one was rejected. */
    secret(conn: Connection, what: 'password' | 'passphrase', wrong: boolean): Promise<string | undefined>;
    /** Trust this host key? `known`: the previously trusted key, if it changed. */
    hostKey(conn: Connection, key: HostKeyInfo, known: string | undefined): Promise<boolean>;
}

/** Without a panel: VS Code's own input box and message dialog. */
const fallbackPrompts: RemotePrompts = {
    async secret(conn, what, wrong) {
        return vscode.window.showInputBox({
            title: `${conn.name}: ${what === 'password' ? `password of ${conn.user}@${conn.host}` : 'passphrase of the private key'}`,
            prompt: wrong ? `Wrong ${what}, please try again.` : undefined,
            password: true,
            ignoreFocusOut: true,
        });
    },
    async hostKey(conn, key, known) {
        const trust = 'Trust and connect';
        const answer = await vscode.window.showWarningMessage(
            known
                ? `The host key of ${conn.host} has changed! Someone could be intercepting the connection. New ${key.algorithm} key: ${key.fingerprint}`
                : `The authenticity of ${conn.host} cannot be established. ${key.algorithm} key fingerprint: ${key.fingerprint}`,
            { modal: true },
            trust,
        );
        return answer === trust;
    },
};

function expandHome(p: string): string {
    return p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? path.join(os.homedir(), p.slice(1)) : p;
}

export type KeyCheck = 'ok' | 'needed' | 'wrong';

/** Whether the private key can be used with `passphrase`; throws if it is no usable key. */
function checkKey(data: Buffer, file: string, passphrase: string | undefined): KeyCheck {
    const parsed = utils.parseKey(data, passphrase);
    if (!(parsed instanceof Error)) {
        return 'ok';
    }
    if (passphrase === undefined && /passphrase/i.test(parsed.message)) {
        return 'needed';
    }
    if (passphrase !== undefined && passphrase !== '') {
        return 'wrong';
    }
    throw new Error(`Cannot use the private key "${file}": ${parsed.message}`);
}

/**
 * Checks a private key file, e.g. when a connection is saved: "needed" if it has a passphrase
 * and none is given, "wrong" if the given one does not open it. Throws if it is no usable key.
 */
export async function checkKeyFile(file: string, passphrase: string | undefined): Promise<KeyCheck> {
    const full = expandHome(file);
    let data: Buffer;
    try {
        data = await fsp.readFile(full);
    } catch (e) {
        throw new Error(`Cannot read the private key "${full}": ${errorMessage(e)}`);
    }
    return checkKey(data, full, passphrase || undefined);
}

/** SFTP status errors as the FileSystemErrors VS Code expects. */
function fsError(e: unknown, uri: vscode.Uri): Error {
    const code = (e as { code?: unknown }).code;
    if (code === SFTP_NO_SUCH_FILE) {
        return vscode.FileSystemError.FileNotFound(uri);
    }
    if (code === SFTP_PERMISSION_DENIED) {
        return vscode.FileSystemError.NoPermissions(uri);
    }
    return e instanceof Error ? e : new Error(String(e));
}

function fileType(st: { isDirectory(): boolean; isSymbolicLink(): boolean }, link: boolean): vscode.FileType {
    return (st.isDirectory() ? vscode.FileType.Directory : vscode.FileType.File) | (link ? vscode.FileType.SymbolicLink : 0);
}

export class RemoteManager implements vscode.FileSystemProvider, FsExtension {
    readonly remote = true;
    private readonly sessions = new Map<string, Promise<SftpSession>>();
    /** Passwords and passphrases entered in this session (not saved ones). */
    private readonly entered = new Map<string, string>();
    /**
     * The last failed connection attempt (cancelled prompt, server not reachable). It is
     * reported again without a new attempt until the user does something (see allowRetry), so
     * an operation that touches many paths does not ask or wait again for each of them.
     */
    private readonly failures = new Map<string, Error>();
    private readonly changeEmitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
    readonly onDidChangeFile = this.changeEmitter.event;
    /** Set by the panel to show its own dialogs. */
    prompts: RemotePrompts | undefined;
    private readonly disposables: vscode.Disposable[] = [];

    constructor(readonly store: ConnectionStore) {
        this.disposables.push(store.onDidChange(id => this.disconnect(id)));
    }

    get provider(): vscode.FileSystemProvider {
        return this;
    }

    dispose(): void {
        this.disposables.forEach(d => d.dispose());
        this.changeEmitter.dispose();
        for (const id of [...this.sessions.keys()]) {
            this.disconnect(id);
        }
    }

    /** Closes the session of a connection; the next access connects again. */
    disconnect(id: string): void {
        const s = this.sessions.get(id);
        this.sessions.delete(id);
        this.entered.delete(id);
        this.failures.delete(id);
        void s?.then(x => x.close(), () => undefined);
    }

    /** A user action: failed connections may be tried again. */
    allowRetry(): void {
        this.failures.clear();
    }

    isConnected(id: string): boolean {
        return this.sessions.has(id) && !this.failures.has(id);
    }

    /** Connecting needs no question: connected, or the password is saved or not needed. */
    async canConnectQuietly(id: string): Promise<boolean> {
        const conn = this.store.get(id);
        if (!conn || !conn.hostKey) {
            return false;
        }
        if (this.sessions.has(id) || this.entered.has(id)) {
            return true;
        }
        if (conn.savePassword && (await this.store.hasSecret(id))) {
            return true;
        }
        if (conn.auth === 'key' && conn.keyFile) {
            try {
                const file = expandHome(conn.keyFile);
                return checkKey(await fsp.readFile(file), file, undefined) === 'ok';
            } catch {
                return false;
            }
        }
        return false;
    }

    /** The home folder of the connection (where the server puts a new session). */
    async home(id: string): Promise<vscode.Uri> {
        const s = await this.session(id);
        return remoteUri(id, await s.realpath('.'));
    }

    /** Connects with a fresh session and closes it again; returns the home folder. */
    async test(id: string): Promise<string> {
        const conn = this.store.get(id);
        if (!conn) {
            throw new Error('The connection does not exist anymore.');
        }
        const s = await this.connect(conn);
        try {
            return await s.realpath('.');
        } finally {
            s.close();
        }
    }

    /**
     * Like `test`, for the values of the connection dialog before they are saved: nothing is
     * stored. `secret`: the password or passphrase to try first (asked for if it is missing
     * or wrong). `onHostKey` gets a host key the user trusted on the way, also if the test
     * fails later, so it can be saved with the connection. Returns the home folder.
     */
    async testDraft(conn: Connection, secret: string | undefined, onHostKey: (fingerprint: string) => void): Promise<string> {
        const s = await this.connect({ ...conn }, { secret, onHostKey });
        try {
            return await s.realpath('.');
        } finally {
            s.close();
        }
    }

    private async session(id: string): Promise<SftpSession> {
        const failure = this.failures.get(id);
        if (failure) {
            throw failure;
        }
        const existing = this.sessions.get(id);
        if (existing) {
            const s = await existing.catch(() => undefined);
            if (s?.alive) {
                return s;
            }
            if (this.sessions.get(id) !== existing) {
                return this.session(id); // someone else reconnected meanwhile
            }
            this.sessions.delete(id);
        }
        const conn = this.store.get(id);
        if (!conn) {
            throw vscode.FileSystemError.Unavailable('This server connection was deleted.');
        }
        const p = Promise.resolve(
            vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Connecting to ${conn.name}` }, () =>
                this.connect(conn),
            ),
        );
        this.sessions.set(id, p);
        try {
            const s = await p;
            s.onClose(() => {
                if (this.sessions.get(id) === p) {
                    this.sessions.delete(id);
                }
            });
            return s;
        } catch (e) {
            if (this.sessions.get(id) === p) {
                this.sessions.delete(id);
                this.failures.set(id, e instanceof Error ? e : new Error(String(e)));
            }
            throw e;
        }
    }

    /**
     * Opens a session, asking for the password / passphrase and the host key as needed. With
     * `draft` (see testDraft), nothing is read from or written to the store; a newly trusted
     * host key is reported to `onHostKey`.
     */
    private async connect(
        conn: Connection,
        draft?: { secret: string | undefined; onHostKey: (fingerprint: string) => void },
    ): Promise<SftpSession> {
        const prompts = this.prompts ?? fallbackPrompts;
        let secret = draft
            ? draft.secret
            : (this.entered.get(conn.id) ?? (conn.savePassword ? await this.store.getSecret(conn.id) : undefined));
        let asked = false;
        let wrong = false;
        let trusted = draft ? conn.hostKey : (this.store.get(conn.id)?.hostKey ?? conn.hostKey);
        const ask = async (what: 'password' | 'passphrase') => {
            const answer = await prompts.secret(conn, what, wrong);
            if (answer === undefined) {
                throw new Cancelled();
            }
            asked = true;
            return answer;
        };

        let keyData: Buffer | undefined;
        let keyFile = '';
        if (conn.auth === 'key') {
            if (!conn.keyFile) {
                throw new Error(`No private key file is set for "${conn.name}".`);
            }
            keyFile = expandHome(conn.keyFile);
            try {
                keyData = await fsp.readFile(keyFile);
            } catch (e) {
                throw new Error(`Cannot read the private key "${keyFile}": ${errorMessage(e)}`);
            }
        }

        for (;;) {
            if (keyData) {
                // An empty saved passphrase means none
                const check = checkKey(keyData, keyFile, secret || undefined);
                if (check !== 'ok') {
                    wrong = check === 'wrong';
                    secret = await ask('passphrase');
                    continue;
                }
            } else if (secret === undefined) {
                secret = await ask('password');
            }
            try {
                const session = await SftpSession.connect({
                    host: conn.host,
                    port: conn.port,
                    username: conn.user,
                    password: keyData ? undefined : secret,
                    privateKey: keyData,
                    passphrase: keyData ? secret || undefined : undefined,
                    acceptHostKey: key => key.fingerprint === trusted,
                });
                if (asked && secret !== undefined && !draft) {
                    this.entered.set(conn.id, secret);
                    await this.store.setSecret(conn.id, secret);
                }
                return session;
            } catch (e) {
                if (e instanceof HostKeyRejected) {
                    if (!(await prompts.hostKey(conn, e.key, trusted))) {
                        throw new Cancelled();
                    }
                    trusted = e.key.fingerprint;
                    if (draft) {
                        draft.onHostKey(trusted);
                    } else {
                        await this.store.setHostKey(conn.id, trusted);
                    }
                    continue;
                }
                if (e instanceof AuthenticationError && !keyData) {
                    wrong = true;
                    secret = undefined;
                    continue;
                }
                if (e instanceof AuthenticationError) {
                    throw new AuthenticationError(`The server did not accept the key "${keyFile}" for user "${conn.user}".`);
                }
                throw e;
            }
        }
    }

    private async op<T>(uri: vscode.Uri, fn: (s: SftpSession, p: string) => Promise<T>): Promise<T> {
        const id = remoteId(uri);
        if (!id) {
            throw vscode.FileSystemError.FileNotFound(uri);
        }
        const s = await this.session(id);
        try {
            return await fn(s, uri.path || '/');
        } catch (e) {
            throw fsError(e, uri);
        }
    }

    // ------------------------------------------------------- FsExtension

    async readEntries(dir: vscode.Uri): Promise<Entry[]> {
        return this.op(dir, async (s, p) => {
            const list = (await s.readdir(p)).filter(i => i.filename !== '.' && i.filename !== '..');
            return Promise.all(
                list.map(async ({ filename, attrs }) => {
                    const link = attrs.isSymbolicLink();
                    // Links are shown as what they point to; broken ones as files
                    const st = link ? await s.stat(path.posix.join(p, filename)).catch(() => attrs) : attrs;
                    const dir = st.isDirectory();
                    return {
                        name: filename,
                        dir,
                        size: dir ? undefined : st.size,
                        mtime: st.mtime * 1000,
                        link,
                        hidden: filename.startsWith('.'),
                    };
                }),
            );
        });
    }

    async setMtime(uri: vscode.Uri, mtime: number): Promise<void> {
        await this.op(uri, (s, p) => s.setMtime(p, mtime));
    }

    // ------------------------------------------------ FileSystemProvider

    watch(): vscode.Disposable {
        // No change notifications over SFTP; the panes refresh after their own operations
        return new vscode.Disposable(() => undefined);
    }

    async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
        return this.op(uri, async (s, p) => {
            const l = await s.lstat(p);
            const link = l.isSymbolicLink();
            const st = link ? await s.stat(p).catch(() => l) : l;
            return { type: fileType(st, link), ctime: st.mtime * 1000, mtime: st.mtime * 1000, size: st.size };
        });
    }

    async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
        return (await this.readEntries(uri)).map(e => [
            e.name,
            (e.dir ? vscode.FileType.Directory : vscode.FileType.File) | (e.link ? vscode.FileType.SymbolicLink : 0),
        ]);
    }

    async createDirectory(uri: vscode.Uri): Promise<void> {
        await this.op(uri, async (s, p) => {
            try {
                await s.mkdir(p);
            } catch (e) {
                // SFTP reports an existing folder only as a general failure
                if (await s.lstat(p).catch(() => undefined)) {
                    throw vscode.FileSystemError.FileExists(uri);
                }
                throw e;
            }
        });
        this.changeEmitter.fire([{ type: vscode.FileChangeType.Created, uri }]);
    }

    async readFile(uri: vscode.Uri): Promise<Uint8Array> {
        return this.op(uri, (s, p) => s.readFile(p));
    }

    async readFileWatched(uri: vscode.Uri, watch: TransferWatch): Promise<Uint8Array> {
        return this.op(uri, (s, p) => s.readFile(p, watch));
    }

    async writeFileWatched(uri: vscode.Uri, data: Uint8Array, watch: TransferWatch): Promise<void> {
        await this.writeFile(uri, data, { create: true, overwrite: true }, watch);
    }

    async writeFile(
        uri: vscode.Uri,
        content: Uint8Array,
        options: { create: boolean; overwrite: boolean },
        watch?: TransferWatch,
    ): Promise<void> {
        let created = false;
        await this.op(uri, async (s, p) => {
            const st = await s.stat(p).catch(() => undefined);
            if (st?.isDirectory()) {
                throw vscode.FileSystemError.FileIsADirectory(uri);
            }
            if (st && !options.overwrite) {
                throw vscode.FileSystemError.FileExists(uri);
            }
            if (!st && !options.create) {
                throw vscode.FileSystemError.FileNotFound(uri);
            }
            created = !st;
            await s.writeFile(p, content, watch);
        });
        this.changeEmitter.fire([{ type: created ? vscode.FileChangeType.Created : vscode.FileChangeType.Changed, uri }]);
    }

    async delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
        await this.op(uri, (s, p) => this.remove(s, p, options.recursive));
        this.changeEmitter.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
    }

    /** SFTP has no recursive delete. Links are removed, never followed. */
    private async remove(s: SftpSession, p: string, recursive: boolean): Promise<void> {
        const st = await s.lstat(p);
        if (!st.isDirectory()) {
            await s.unlink(p);
            return;
        }
        if (recursive) {
            for (const item of await s.readdir(p)) {
                if (item.filename !== '.' && item.filename !== '..') {
                    await this.remove(s, path.posix.join(p, item.filename), true);
                }
            }
        }
        await s.rmdir(p);
    }

    async rename(oldUri: vscode.Uri, newUri: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
        if (remoteId(oldUri) !== remoteId(newUri)) {
            throw vscode.FileSystemError.NoPermissions('Cannot move between two servers directly.');
        }
        await this.op(oldUri, async (s, from) => {
            const to = newUri.path;
            // On a case-insensitive server the "existing" target of a case-only rename is the item itself
            const caseOnly = from.toLowerCase() === to.toLowerCase();
            if (!caseOnly && (await s.lstat(to).catch(() => undefined))) {
                if (!options.overwrite) {
                    throw vscode.FileSystemError.FileExists(newUri);
                }
                await this.remove(s, to, true);
            }
            await s.rename(from, to);
        });
        this.changeEmitter.fire([
            { type: vscode.FileChangeType.Deleted, uri: oldUri },
            { type: vscode.FileChangeType.Created, uri: newUri },
        ]);
    }

    static register(manager: RemoteManager): vscode.Disposable {
        return vscode.workspace.registerFileSystemProvider(REMOTE_SCHEME, manager, { isCaseSensitive: true });
    }
}
