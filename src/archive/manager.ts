import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ArchiveRegistry } from '../archives';
import { Cancelled } from '../util';
import {
    ArchiveFormat,
    ArchiveItem,
    ArchiveReader,
    CompressionLevel,
    EncryptionMode,
    EntryWriteOptions,
    PasswordRequiredError,
    WriteItem,
} from './types';
import { ARCHIVE_SCHEME, archiveUri, innerParts, parseArchiveUri } from './uri';

/** Settings for the entries added by an operation (from the "Add files" / "Create archive" dialogs). */
export interface ArchiveWriteSettings {
    compression: CompressionLevel;
    encryption: EncryptionMode;
    password?: string;
    /** Only used when an archive is created. */
    volumeSize?: number;
}

/** What the dialogs need to know about an archive. */
export interface ArchiveInfo {
    readonly file: vscode.Uri;
    readonly format: ArchiveFormat;
    /** Some entries are encrypted. */
    readonly encrypted: boolean;
    readonly headerEncrypted: boolean;
    /** The password entered in this session, if any. */
    readonly password: string | undefined;
}

/** Asks for the password of `file`; undefined means cancelled. */
export type PasswordPrompt = (file: vscode.Uri, wrong: boolean) => Promise<string | undefined>;

type Progress = vscode.Progress<{ message?: string; increment?: number }>;

interface Node {
    dir: boolean;
    size: number;
    mtime: number;
    encrypted: boolean;
    children?: Map<string, Node>;
    /** Unchanged content stored in the archive file. */
    item?: ArchiveItem;
    /** New content, in memory or spilled to a temporary file. */
    data?: Buffer;
    temp?: string;
    options?: EntryWriteOptions;
}

/** New content above this size is kept in a temporary file until the archive is written. */
const SPILL_SIZE = 4 * 1024 * 1024;
/** How long a loaded archive is trusted before its file is checked for outside changes. */
const RECHECK_MS = 1000;

const dirNode = (mtime: number): Node => ({ dir: true, size: 0, mtime, encrypted: false, children: new Map() });

class Model implements ArchiveInfo {
    root: Node = dirNode(0);
    reader: ArchiveReader | undefined;
    stamp = '';
    checkedAt = 0;
    /** Has changes that are not written yet. */
    dirty = false;
    /** Created by this session and never written. */
    fresh = false;
    password: string | undefined;
    headerPassword: string | undefined;
    /** The user cancelled a password prompt that was not caused by an explicit action. */
    declined = false;
    volumeSize: number | undefined;
    /** Settings of the running batch for new entries. */
    settings: ArchiveWriteSettings | undefined;
    readonly changed = new Set<string>();

    constructor(
        readonly file: vscode.Uri,
        readonly format: ArchiveFormat,
    ) {}

    get encrypted(): boolean {
        return !!this.reader?.items.some(i => i.encrypted);
    }

    get headerEncrypted(): boolean {
        return !!this.reader?.headerEncrypted;
    }
}

/** Why archives of `format` cannot be changed. */
export function readOnlyMessage(format: ArchiveFormat): string {
    return format.writeUnavailable ?? `${format.label} archives cannot be changed.`;
}

function fileKey(file: vscode.Uri): string {
    return process.platform === 'linux' ? file.fsPath : file.fsPath.toLowerCase();
}

function buildTree(items: readonly ArchiveItem[], mtime: number): Node {
    const root = dirNode(mtime);
    const ensureDir = (parent: Node, name: string): Node => {
        let n = parent.children!.get(name);
        if (!n || !n.dir) {
            n = dirNode(mtime);
            parent.children!.set(name, n);
        }
        return n;
    };
    for (const item of items) {
        const parts = innerParts(item.path);
        if (!parts.length) {
            continue;
        }
        let cur = root;
        for (const part of parts.slice(0, -1)) {
            cur = ensureDir(cur, part);
        }
        const name = parts[parts.length - 1];
        if (item.dir) {
            ensureDir(cur, name).mtime = item.mtime;
        } else {
            cur.children!.set(name, { dir: false, size: item.size, mtime: item.mtime, encrypted: item.encrypted, item });
        }
    }
    return root;
}

function cloneNode(n: Node): Node {
    const c: Node = { ...n };
    if (n.children) {
        c.children = new Map([...n.children].map(([k, v]) => [k, cloneNode(v)]));
    }
    return c;
}

/**
 * Generic archive support: keeps the content of each opened archive as a tree in memory,
 * applies changes to that tree, and writes the archive once at the end of an operation
 * (`batch`) through its ArchiveFormat. Single changes outside a batch (an editor saving a
 * file) are written immediately.
 *
 * Also serves the archive:// scheme to VS Code (ArchiveFileSystemProvider), so editors can
 * open files inside archives and every workspace.fs based code path works.
 */
export class ArchiveManager {
    private readonly models = new Map<string, Model>();
    private depth = 0;
    private deferred: (() => Promise<void>)[] = [];
    private tempDir: string | undefined;
    private readonly changeEmitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
    readonly onDidChangeFile = this.changeEmitter.event;
    /** Set by the panel to show its own password dialog. */
    passwordPrompt: PasswordPrompt | undefined;

    constructor(readonly formats: ArchiveRegistry) {}

    dispose(): void {
        this.changeEmitter.dispose();
        for (const m of this.models.values()) {
            void m.reader?.dispose?.().catch(() => undefined);
        }
        if (this.tempDir) {
            void fsp.rm(this.tempDir, { recursive: true, force: true }).catch(() => undefined);
        }
    }

    // ----------------------------------------------------------- archives

    /**
     * Opens (or returns the already opened) archive. Asks for the password if the file list
     * is encrypted. `explicit`: the user asked for this, so a previous "Cancel" is not reused.
     */
    async open(file: vscode.Uri, explicit = true): Promise<ArchiveInfo> {
        return this.model(file, explicit);
    }

    /** Starts a new, empty archive at `file`, replacing the file if it exists, when written. */
    create(file: vscode.Uri, format: ArchiveFormat): ArchiveInfo {
        const m = new Model(file, format);
        m.root = dirNode(Date.now());
        m.fresh = true;
        m.dirty = true;
        this.models.set(fileKey(file), m);
        return m;
    }

    /** Uses `password` for the archive if it opens its encrypted entries. */
    async tryPassword(file: vscode.Uri, password: string): Promise<boolean> {
        const m = await this.model(file, true);
        if (m.password !== undefined) {
            return m.password === password;
        }
        const probe = this.probeItem(m);
        if (!probe || !m.reader) {
            return false;
        }
        try {
            await m.reader.read(probe, password);
            m.password = password;
            m.declined = false;
            return true;
        } catch (e) {
            if (e instanceof PasswordRequiredError) {
                return false;
            }
            throw e;
        }
    }

    private async model(file: vscode.Uri, explicit: boolean): Promise<Model> {
        if (file.scheme !== 'file') {
            throw new Error('Only archives on the local file system can be opened.');
        }
        const key = fileKey(file);
        let m = this.models.get(key);
        if (m && (m.dirty || Date.now() - m.checkedAt < RECHECK_MS)) {
            if (explicit) {
                m.declined = false;
            }
            return m;
        }
        let st;
        try {
            st = await fsp.stat(file.fsPath);
        } catch {
            this.models.delete(key);
            throw vscode.FileSystemError.FileNotFound(file);
        }
        if (!m) {
            const format = this.formats.find(file);
            if (!format) {
                throw new Error(`"${path.basename(file.fsPath)}" is not a supported archive.`);
            }
            m = new Model(file, format);
        }
        if (explicit) {
            m.declined = false;
        }
        if (m.stamp !== `${st.mtimeMs}:${st.size}`) {
            try {
                await this.load(m);
            } catch (e) {
                // Keep the (unloaded) model so a cancelled prompt is remembered by `declined`;
                // its empty stamp makes the next access load it again.
                if (e instanceof Cancelled && !this.models.has(key)) {
                    this.models.set(key, m);
                }
                throw e;
            }
            this.models.set(key, m);
        }
        m.checkedAt = Date.now();
        return m;
    }

    /** (Re)reads the entry list from the file. */
    private async load(m: Model): Promise<void> {
        const previous = m.reader;
        let entered: string | undefined;
        for (;;) {
            try {
                m.reader = await m.format.open(m.file, m.headerPassword);
                await previous?.dispose?.().catch(() => undefined);
                break;
            } catch (e) {
                if (!(e instanceof PasswordRequiredError)) {
                    throw e;
                }
                entered = await this.ask(m, e.wrong);
                m.headerPassword = entered;
            }
        }
        // Only a header password that worked is a good guess for the entries
        if (entered !== undefined) {
            m.password ??= entered;
        }
        const st = await fsp.stat(m.file.fsPath);
        m.stamp = `${st.mtimeMs}:${st.size}`;
        m.checkedAt = Date.now();
        m.root = buildTree(m.reader.items, st.mtimeMs);
        m.volumeSize = m.reader.volumeSize;
        m.fresh = false;
        m.dirty = false;
    }

    private async ask(m: Model, wrong: boolean): Promise<string> {
        if (m.declined && !wrong) {
            throw new Cancelled();
        }
        const pw = this.passwordPrompt
            ? await this.passwordPrompt(m.file, wrong)
            : await vscode.window.showInputBox({
                  title: `Password for ${path.basename(m.file.fsPath)}`,
                  prompt: wrong ? 'Wrong password, try again' : undefined,
                  password: true,
                  ignoreFocusOut: true,
              });
        if (pw === undefined) {
            m.declined = true;
            throw new Cancelled();
        }
        m.declined = false;
        return pw;
    }

    /** The smallest encrypted file, to check a password with. */
    private probeItem(m: Model): ArchiveItem | undefined {
        let best: ArchiveItem | undefined;
        for (const i of m.reader?.items ?? []) {
            if (i.encrypted && !i.dir && (!best || i.size < best.size)) {
                best = i;
            }
        }
        return best;
    }

    /** Changing an archive with encrypted entries requires its password. */
    private async ensurePassword(m: Model): Promise<void> {
        const probe = this.probeItem(m);
        if (m.password !== undefined || !probe || !m.reader) {
            return;
        }
        for (let wrong = false; ; wrong = true) {
            const pw = await this.ask(m, wrong);
            try {
                await m.reader.read(probe, pw);
                m.password = pw;
                return;
            } catch (e) {
                if (!(e instanceof PasswordRequiredError)) {
                    throw e;
                }
            }
        }
    }

    // ------------------------------------------------------------- batches

    /**
     * Runs `fn` with all archive changes kept in memory, then writes each changed archive once.
     * Archives listed in `targets` use the given settings for new entries. Things registered
     * with `afterCommit` (deleting the sources of a move) run only after everything was written.
     * Changes made before a failure or cancellation are written as well, like a copy that
     * stops half-way.
     */
    async batch<T>(
        fn: () => Promise<T>,
        opts: { targets?: { file: vscode.Uri; settings: ArchiveWriteSettings }[]; progress?: Progress } = {},
    ): Promise<T> {
        if (this.depth > 0) {
            return fn();
        }
        this.depth++;
        const targets: Model[] = [];
        try {
            for (const t of opts.targets ?? []) {
                const m = await this.model(t.file, true);
                m.settings = t.settings;
                if (t.settings.volumeSize !== undefined && m.fresh) {
                    m.volumeSize = t.settings.volumeSize;
                }
                targets.push(m);
            }
            let result: T | undefined;
            let failure: { error: unknown } | undefined;
            try {
                result = await fn();
            } catch (error) {
                failure = { error };
            }
            for (const m of targets) {
                // Nothing was added to a new archive: do not create an empty one
                if (failure && m.fresh && !m.root.children?.size) {
                    this.models.delete(fileKey(m.file));
                }
            }
            await this.commitAll(opts.progress);
            const deferred = this.deferred;
            this.deferred = [];
            for (const action of deferred) {
                await action();
            }
            await this.commitAll(opts.progress);
            if (failure) {
                throw failure.error;
            }
            return result as T;
        } finally {
            this.depth--;
            this.deferred = [];
            for (const m of targets) {
                m.settings = undefined;
            }
        }
    }

    /** Runs `action` after the current batch was written successfully, or now outside a batch. */
    async afterCommit(action: () => Promise<void>): Promise<void> {
        if (this.depth > 0) {
            this.deferred.push(action);
        } else {
            await action();
        }
    }

    private async commitAll(progress?: Progress): Promise<void> {
        for (const m of [...this.models.values()]) {
            if (m.dirty) {
                await this.commit(m, progress);
            }
        }
    }

    private async autoCommit(m: Model): Promise<void> {
        if (this.depth === 0) {
            await this.commit(m);
        }
    }

    /** Writes the archive from the tree. On failure the changes are dropped. */
    private async commit(m: Model, progress?: Progress): Promise<void> {
        if (!m.format.write) {
            throw new Error(readOnlyMessage(m.format));
        }
        progress?.report({ message: `Writing ${path.basename(m.file.fsPath)}` });
        const items: WriteItem[] = [];
        const temps: string[] = [];
        const walk = (node: Node, prefix: string) => {
            for (const [name, child] of node.children ?? []) {
                const p = prefix + name;
                if (child.dir) {
                    items.push({ kind: 'dir', path: p, mtime: child.mtime });
                    walk(child, p + '/');
                } else if (child.item) {
                    items.push({ kind: 'keep', path: p, item: child.item });
                } else {
                    const { data, temp } = child;
                    if (temp) {
                        temps.push(temp);
                    }
                    items.push({
                        kind: 'new',
                        path: p,
                        mtime: child.mtime,
                        data: async () => data ?? (temp ? await fsp.readFile(temp) : Buffer.alloc(0)),
                        options: child.options ?? { compression: 'normal', encrypt: false },
                    });
                }
            }
        };
        walk(m.root, '');

        const header =
            m.settings?.encryption === 'filesAndHeader' ? m.settings.password : m.headerEncrypted ? m.headerPassword : undefined;
        const changed = [...m.changed];
        m.changed.clear();
        try {
            await m.format.write(m.file, items, m.fresh ? undefined : m.reader, {
                volumeSize: m.volumeSize,
                headerPassword: header,
                sourcePassword: m.password,
                comment: m.fresh ? undefined : m.reader?.comment,
                compression: m.settings?.compression,
            });
        } catch (e) {
            // Show what is really in the archive again
            m.dirty = false;
            if (m.fresh) {
                this.models.delete(fileKey(m.file));
            } else {
                m.stamp = '';
                await this.load(m).catch(() => this.models.delete(fileKey(m.file)));
            }
            throw e;
        } finally {
            await Promise.all(temps.map(t => fsp.rm(t, { force: true }).catch(() => undefined)));
        }
        if (header) {
            m.headerPassword = header;
        }
        await this.load(m);
        this.changeEmitter.fire([
            { type: vscode.FileChangeType.Changed, uri: archiveUri(m.file) },
            ...changed.map(u => ({ type: vscode.FileChangeType.Changed, uri: vscode.Uri.parse(u) })),
        ]);
    }

    // ------------------------------------------------------------ entries

    private async locate(uri: vscode.Uri, explicit: boolean): Promise<{ m: Model; parts: string[]; node: Node | undefined }> {
        const a = parseArchiveUri(uri);
        if (!a) {
            throw vscode.FileSystemError.FileNotFound(uri);
        }
        const m = await this.model(a.file, explicit);
        const parts = innerParts(a.path);
        let node: Node | undefined = m.root;
        for (const p of parts) {
            node = node?.children?.get(p);
        }
        return { m, parts, node };
    }

    /** Finds or creates the folder `parts` of the tree. */
    private mkdirs(m: Model, parts: string[], uri: vscode.Uri): Node {
        let cur = m.root;
        for (const p of parts) {
            let next = cur.children!.get(p);
            if (!next) {
                next = dirNode(Date.now());
                cur.children!.set(p, next);
            } else if (!next.dir) {
                throw vscode.FileSystemError.FileNotADirectory(uri);
            }
            cur = next;
        }
        return cur;
    }

    private parentOf(m: Model, parts: string[]): Node | undefined {
        let node: Node | undefined = m.root;
        for (const p of parts.slice(0, -1)) {
            node = node?.children?.get(p);
        }
        return node?.dir ? node : undefined;
    }

    private async startChange(m: Model): Promise<void> {
        if (!m.format.write) {
            throw new Error(readOnlyMessage(m.format));
        }
        await this.ensurePassword(m);
    }

    private touch(m: Model, uri: vscode.Uri): void {
        m.dirty = true;
        m.changed.add(uri.toString());
    }

    /** Settings for a new entry: those of the batch, or like the entry it replaces. */
    private entryOptions(m: Model, replaced: Node | undefined): EntryWriteOptions {
        const s = m.settings;
        if (s) {
            const encrypt = s.encryption !== 'none' && !!s.password;
            return { compression: s.compression, encrypt, password: encrypt ? s.password : undefined };
        }
        const encrypt = (replaced ? replaced.encrypted : m.encrypted) && m.password !== undefined;
        return { compression: 'normal', encrypt, password: encrypt ? m.password : undefined };
    }

    async stat(uri: vscode.Uri, explicit = true): Promise<vscode.FileStat> {
        const { m, node } = await this.locate(uri, explicit);
        if (!node) {
            throw vscode.FileSystemError.FileNotFound(uri);
        }
        return {
            type: node.dir ? vscode.FileType.Directory : vscode.FileType.File,
            ctime: node.mtime,
            mtime: node.mtime,
            size: node.dir ? 0 : node.size,
            permissions: m.format.write ? undefined : vscode.FilePermission.Readonly,
        };
    }

    async readDirectory(uri: vscode.Uri, explicit = true): Promise<[string, vscode.FileType][]> {
        const { node } = await this.locate(uri, explicit);
        if (!node) {
            throw vscode.FileSystemError.FileNotFound(uri);
        }
        if (!node.dir) {
            throw vscode.FileSystemError.FileNotADirectory(uri);
        }
        return [...node.children!].map(([name, n]) => [name, n.dir ? vscode.FileType.Directory : vscode.FileType.File]);
    }

    /** Asks for the password if the entry is encrypted and the password is not known yet. */
    async readFile(uri: vscode.Uri, explicit = true): Promise<Buffer> {
        const { m, node } = await this.locate(uri, explicit);
        if (!node) {
            throw vscode.FileSystemError.FileNotFound(uri);
        }
        if (node.dir) {
            throw vscode.FileSystemError.FileIsADirectory(uri);
        }
        if (node.data) {
            return node.data;
        }
        if (node.temp) {
            return fsp.readFile(node.temp);
        }
        const item = node.item!;
        if (!item.encrypted) {
            return m.reader!.read(item, undefined);
        }
        let password = m.password;
        for (let wrong = false; ; wrong = true) {
            password ??= await this.ask(m, wrong);
            try {
                const data = await m.reader!.read(item, password);
                m.password = password;
                return data;
            } catch (e) {
                if (!(e instanceof PasswordRequiredError)) {
                    throw e;
                }
                if (m.password === password) {
                    m.password = undefined; // entries may have different passwords
                }
                password = undefined;
            }
        }
    }

    async writeFile(
        uri: vscode.Uri,
        content: Uint8Array,
        options: { create: boolean; overwrite: boolean },
        mtime = Date.now(),
    ): Promise<void> {
        const { m, parts, node } = await this.locate(uri, true);
        if (!parts.length) {
            throw vscode.FileSystemError.FileIsADirectory(uri);
        }
        if (node?.dir) {
            throw vscode.FileSystemError.FileIsADirectory(uri);
        }
        if (node && !options.overwrite) {
            throw vscode.FileSystemError.FileExists(uri);
        }
        if (!node && !options.create) {
            throw vscode.FileSystemError.FileNotFound(uri);
        }
        await this.startChange(m);
        const opts = this.entryOptions(m, node);
        const entry: Node = { dir: false, size: content.length, mtime, encrypted: opts.encrypt, options: opts };
        const data = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
        if (data.length > SPILL_SIZE) {
            entry.temp = await this.spill(data);
        } else {
            entry.data = Buffer.from(data); // the caller may reuse its buffer
        }
        this.mkdirs(m, parts.slice(0, -1), uri).children!.set(parts[parts.length - 1], entry);
        this.touch(m, uri);
        await this.autoCommit(m);
    }

    private async spill(data: Buffer): Promise<string> {
        this.tempDir ??= await fsp.mkdtemp(path.join(os.tmpdir(), 'twin-pane-'));
        const p = path.join(this.tempDir, crypto.randomBytes(8).toString('hex'));
        await fsp.writeFile(p, data);
        return p;
    }

    /** Creates the folder and missing parents; an existing folder is fine. */
    async createDirectory(uri: vscode.Uri): Promise<void> {
        const { m, parts, node } = await this.locate(uri, true);
        if (node) {
            if (!node.dir) {
                throw vscode.FileSystemError.FileExists(uri);
            }
            return;
        }
        await this.startChange(m);
        this.mkdirs(m, parts, uri);
        this.touch(m, uri);
        await this.autoCommit(m);
    }

    async delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
        const { m, parts, node } = await this.locate(uri, true);
        if (!node) {
            throw vscode.FileSystemError.FileNotFound(uri);
        }
        if (!parts.length) {
            throw vscode.FileSystemError.NoPermissions('The root of an archive cannot be deleted.');
        }
        if (node.dir && node.children!.size && !options.recursive) {
            throw new Error(`"${parts.join('/')}" is not empty.`);
        }
        await this.startChange(m);
        this.parentOf(m, parts)!.children!.delete(parts[parts.length - 1]);
        this.touch(m, uri);
        await this.autoCommit(m);
    }

    /**
     * Copies inside an archive or between archives. Unchanged entries copied inside the same
     * archive are not recompressed.
     */
    async copy(source: vscode.Uri, target: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
        await this.transferNode(source, target, options.overwrite, false);
    }

    async rename(source: vscode.Uri, target: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
        await this.transferNode(source, target, options.overwrite, true);
    }

    private async transferNode(source: vscode.Uri, target: vscode.Uri, overwrite: boolean, move: boolean): Promise<void> {
        const src = await this.locate(source, true);
        const dst = await this.locate(target, true);
        if (!src.node) {
            throw vscode.FileSystemError.FileNotFound(source);
        }
        if (!dst.parts.length) {
            throw vscode.FileSystemError.FileExists(target);
        }
        if (dst.node && !overwrite) {
            throw vscode.FileSystemError.FileExists(target);
        }
        const same = src.m === dst.m;
        if (same && dst.parts.length > src.parts.length && src.parts.every((p, i) => dst.parts[i] === p)) {
            throw new Error('Cannot move or copy a folder into itself.');
        }
        await this.startChange(dst.m);
        if (move) {
            await this.startChange(src.m);
        }
        const node = same ? cloneNode(src.node) : await this.importNode(src.m, src.node, source, dst.m);
        // Check the target parent before the source is removed (mkdirs throws on a file)
        const parent = this.mkdirs(dst.m, dst.parts.slice(0, -1), target);
        if (move && same) {
            this.parentOf(src.m, src.parts)!.children!.delete(src.parts[src.parts.length - 1]);
        }
        parent.children!.set(dst.parts[dst.parts.length - 1], node);
        this.touch(dst.m, target);
        // Outside a batch the target is written first, so a failed write keeps the source
        await this.autoCommit(dst.m);
        if (move && !same) {
            this.parentOf(src.m, src.parts)!.children!.delete(src.parts[src.parts.length - 1]);
            this.touch(src.m, source);
            await this.autoCommit(src.m);
        }
    }

    /** Copy of a subtree of another archive: file contents are read and added as new entries. */
    private async importNode(from: Model, node: Node, uri: vscode.Uri, to: Model): Promise<Node> {
        if (node.dir) {
            const copy = dirNode(node.mtime);
            for (const [name, child] of node.children!) {
                copy.children!.set(name, await this.importNode(from, child, vscode.Uri.joinPath(uri, name), to));
            }
            return copy;
        }
        const data = await this.readFile(uri);
        const opts = this.entryOptions(to, undefined);
        const n: Node = { dir: false, size: data.length, mtime: node.mtime, encrypted: opts.encrypt, options: opts };
        if (data.length > SPILL_SIZE) {
            n.temp = await this.spill(data);
        } else {
            n.data = data;
        }
        return n;
    }
}

/** archive:// for VS Code: editors, workspace.fs. Prompts stay quiet after a cancelled prompt. */
export class ArchiveFileSystemProvider implements vscode.FileSystemProvider {
    readonly onDidChangeFile: vscode.Event<vscode.FileChangeEvent[]>;

    constructor(private readonly archives: ArchiveManager) {
        this.onDidChangeFile = archives.onDidChangeFile;
    }

    static register(archives: ArchiveManager): vscode.Disposable {
        return vscode.workspace.registerFileSystemProvider(ARCHIVE_SCHEME, new ArchiveFileSystemProvider(archives), {
            isCaseSensitive: true,
        });
    }

    private async guard<T>(fn: () => Promise<T>): Promise<T> {
        try {
            return await fn();
        } catch (e) {
            if (e instanceof Cancelled) {
                throw vscode.FileSystemError.NoPermissions('No password was entered.');
            }
            throw e;
        }
    }

    watch(): vscode.Disposable {
        return new vscode.Disposable(() => undefined);
    }

    stat(uri: vscode.Uri): Promise<vscode.FileStat> {
        return this.guard(() => this.archives.stat(uri, false));
    }

    readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
        return this.guard(() => this.archives.readDirectory(uri, false));
    }

    readFile(uri: vscode.Uri): Promise<Uint8Array> {
        return this.guard(() => this.archives.readFile(uri, false));
    }

    writeFile(uri: vscode.Uri, content: Uint8Array, options: { create: boolean; overwrite: boolean }): Promise<void> {
        return this.guard(() => this.archives.writeFile(uri, content, options));
    }

    createDirectory(uri: vscode.Uri): Promise<void> {
        return this.guard(() => this.archives.createDirectory(uri));
    }

    delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
        return this.guard(() => this.archives.delete(uri, options));
    }

    rename(oldUri: vscode.Uri, newUri: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
        return this.guard(() => this.archives.rename(oldUri, newUri, options));
    }

    copy(source: vscode.Uri, destination: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
        return this.guard(() => this.archives.copy(source, destination, options));
    }
}
