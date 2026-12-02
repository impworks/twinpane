import * as vscode from 'vscode';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { attributeProvider } from './attributes';

/** One row of a pane listing. */
export interface Entry {
    name: string;
    dir: boolean;
    size?: number;
    mtime?: number;
    link?: boolean;
    /** Dot file / dot folder, or hidden / system attribute (Windows). */
    hidden?: boolean;
    /** CSS class suffix of the file icon, filled in by the panel. */
    icon?: string;
}

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/**
 * What an own FileSystemProvider (remote servers) offers beyond vscode.FileSystemProvider.
 * Its methods are called directly instead of through vscode.workspace.fs, which saves the
 * round trip through the main process and keeps the original error classes (e.g. Cancelled).
 */
export interface FsExtension {
    readonly provider: vscode.FileSystemProvider;
    /** Listing with sizes and times from one request, instead of a stat call per entry. */
    readEntries(dir: vscode.Uri): Promise<Entry[]>;
    /** Sets the modification time (ms) of a file. */
    setMtime(uri: vscode.Uri, mtime: number): Promise<void>;
    /** File contents go over the network: large files are confirmed first (see largeFileLimit). */
    readonly remote: boolean;
    /** readFile with progress (bytes received) and cancellation. */
    readFileWatched?(uri: vscode.Uri, watch: TransferWatch): Promise<Uint8Array>;
    /** writeFile (create or overwrite) with progress (bytes sent) and cancellation. */
    writeFileWatched?(uri: vscode.Uri, data: Uint8Array, watch: TransferWatch): Promise<void>;
}

/** Progress and cancellation of a file transfer. */
export interface TransferWatch {
    /** Bytes transferred since the last call. */
    onBytes(n: number): void;
    /** Throws Cancelled if the transfer is to stop. */
    check(): void;
}

const extensions = new Map<string, FsExtension>();

export function registerFsExtension(scheme: string, ext: FsExtension): vscode.Disposable {
    extensions.set(scheme, ext);
    return new vscode.Disposable(() => extensions.delete(scheme));
}

export function fsExtension(uri: vscode.Uri): FsExtension | undefined {
    return extensions.get(uri.scheme);
}

/** The file is on a remote server (or another source reached over the network). */
export function isRemote(uri: vscode.Uri): boolean {
    return !!fsExtension(uri)?.remote;
}

/**
 * Files above this size (bytes) are confirmed before they are downloaded implicitly, e.g. to
 * be opened (not when copied or moved); 0: never.
 */
export function largeFileLimit(): number {
    const v = vscode.workspace.getConfiguration('twinPane.remote').get<number>('confirmFilesLargerThan', 1024 * 1024);
    return typeof v === 'number' && v > 0 ? v : 0;
}

/**
 * Lists a folder. Local folders use Node fs directly (much faster for large folders),
 * everything else goes through vscode.workspace.fs so any FileSystemProvider works.
 */
export async function readEntries(dir: vscode.Uri): Promise<Entry[]> {
    const ext = fsExtension(dir);
    const entries = dir.scheme === 'file' ? await readLocal(dir.fsPath) : ext ? await ext.readEntries(dir) : await readVirtual(dir);
    return entries.sort((a, b) => (a.dir === b.dir ? collator.compare(a.name, b.name) : a.dir ? -1 : 1));
}

async function readLocal(dir: string): Promise<Entry[]> {
    // Read in parallel with the listing; on failure only dot files count as hidden
    const [dirents, hiddenNames] = await Promise.all([
        fsp.readdir(dir, { withFileTypes: true }),
        attributeProvider()
            .hiddenNames(dir)
            .catch(() => undefined),
    ]);
    return Promise.all(
        dirents.map(async d => {
            const full = path.join(dir, d.name);
            let st: import('fs').Stats | undefined;
            try {
                st = await fsp.stat(full);
            } catch {
                // Broken link, locked system file, access denied - show it anyway
            }
            const isDir = st ? st.isDirectory() : d.isDirectory() || d.isSymbolicLink();
            return {
                name: d.name,
                dir: isDir,
                size: isDir ? undefined : st?.size,
                mtime: st?.mtimeMs,
                link: d.isSymbolicLink(),
                hidden: d.name.startsWith('.') || !!hiddenNames?.has(d.name),
            };
        }),
    );
}

async function readVirtual(dir: vscode.Uri): Promise<Entry[]> {
    const items = await vscode.workspace.fs.readDirectory(dir);
    return Promise.all(
        items.map(async ([name, type]) => {
            let st: vscode.FileStat | undefined;
            try {
                st = await vscode.workspace.fs.stat(vscode.Uri.joinPath(dir, name));
            } catch {
                // ignore
            }
            const isDir = (type & vscode.FileType.Directory) !== 0;
            return {
                name,
                dir: isDir,
                size: isDir ? undefined : st?.size,
                mtime: st?.mtime,
                link: (type & vscode.FileType.SymbolicLink) !== 0,
                hidden: name.startsWith('.'),
            };
        }),
    );
}

export interface DirItem {
    name: string;
    dir: boolean;
    link: boolean;
}

/** Light-weight listing without stat calls (used by search). */
export async function listDir(dir: vscode.Uri): Promise<DirItem[]> {
    if (dir.scheme === 'file') {
        const dirents = await fsp.readdir(dir.fsPath, { withFileTypes: true });
        return dirents.map(d => ({ name: d.name, dir: d.isDirectory(), link: d.isSymbolicLink() }));
    }
    const ext = fsExtension(dir);
    const items = ext ? await ext.provider.readDirectory(dir) : await vscode.workspace.fs.readDirectory(dir);
    return items.map(([name, type]) => ({
        name,
        dir: (type & vscode.FileType.Directory) !== 0,
        link: (type & vscode.FileType.SymbolicLink) !== 0,
    }));
}

export async function fileSize(uri: vscode.Uri): Promise<number> {
    if (uri.scheme === 'file') {
        return (await fsp.stat(uri.fsPath)).size;
    }
    const ext = fsExtension(uri);
    return (await (ext ? ext.provider.stat(uri) : vscode.workspace.fs.stat(uri))).size;
}

export async function readBytes(uri: vscode.Uri, watch?: TransferWatch): Promise<Buffer> {
    if (uri.scheme === 'file') {
        return fsp.readFile(uri.fsPath);
    }
    const ext = fsExtension(uri);
    const bytes = ext
        ? watch && ext.readFileWatched
            ? await ext.readFileWatched(uri, watch)
            : await ext.provider.readFile(uri)
        : await vscode.workspace.fs.readFile(uri);
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export async function tryStat(uri: vscode.Uri): Promise<vscode.FileStat | undefined> {
    try {
        return await anyFs.stat(uri);
    } catch {
        return undefined;
    }
}

/**
 * vscode.workspace.fs for the operations of the panes, except that an own provider
 * (FsExtension) is called directly: its errors keep their classes (e.g. Cancelled), and a
 * server that cannot be reached asks whether to retry, which calls through VS Code do not
 * (see RemoteManager.register).
 */
export const anyFs = {
    async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
        const ext = fsExtension(uri);
        return ext ? ext.provider.stat(uri) : vscode.workspace.fs.stat(uri);
    },
    async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
        const ext = fsExtension(uri);
        return ext ? ext.provider.readDirectory(uri) : vscode.workspace.fs.readDirectory(uri);
    },
    async createDirectory(uri: vscode.Uri): Promise<void> {
        const ext = fsExtension(uri);
        return ext ? ext.provider.createDirectory(uri) : vscode.workspace.fs.createDirectory(uri);
    },
    /** Creates or replaces the file. */
    async writeFile(uri: vscode.Uri, data: Uint8Array): Promise<void> {
        const ext = fsExtension(uri);
        return ext ? ext.provider.writeFile(uri, data, { create: true, overwrite: true }) : vscode.workspace.fs.writeFile(uri, data);
    },
    /** `useTrash` only applies to providers without an FsExtension. */
    async delete(uri: vscode.Uri, options: { recursive: boolean; useTrash: boolean }): Promise<void> {
        const ext = fsExtension(uri);
        return ext ? ext.provider.delete(uri, { recursive: options.recursive }) : vscode.workspace.fs.delete(uri, options);
    },
    async rename(from: vscode.Uri, to: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
        const ext = fsExtension(from);
        return ext && fsExtension(to) === ext ? ext.provider.rename(from, to, options) : vscode.workspace.fs.rename(from, to, options);
    },
    async copy(from: vscode.Uri, to: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
        const ext = fsExtension(from);
        return ext?.provider.copy && fsExtension(to) === ext ? ext.provider.copy(from, to, options) : vscode.workspace.fs.copy(from, to, options);
    },
};

export function isDirStat(st: vscode.FileStat): boolean {
    return (st.type & vscode.FileType.Directory) !== 0;
}
