import * as vscode from 'vscode';
import * as u from './uriUtil';
import { fsExtension, isDirStat, isRemote, largeFileLimit, readBytes, tryStat } from './fsx';
import { Cancelled } from './util';
import { sameRemote } from './remote/uri';
import * as fsp from 'fs/promises';
import * as path from 'path';
import type { Stats } from 'fs';
import type { ArchiveManager } from './archive/manager';
import { isArchiveUri, parseArchiveUri } from './archive/uri';

type Progress = vscode.Progress<{ message?: string; increment?: number }>;

/** What to do when a target file already exists. */
export type ConflictStrategy = 'ask' | 'skip' | 'overwrite' | 'overwriteNewer' | 'rename';
export type ConflictAction = 'overwrite' | 'skip' | 'rename';

export interface ConflictInfo {
    src: vscode.Uri;
    dest: vscode.Uri;
    srcStat: vscode.FileStat;
    destStat: vscode.FileStat;
}

export interface ConflictAnswer {
    action: ConflictAction;
    /** Use the same action for all remaining conflicts. */
    all: boolean;
}

export interface TransferOptions {
    strategy: ConflictStrategy;
    /** Called for strategy "ask"; undefined cancels the whole operation. */
    ask(conflict: ConflictInfo): Promise<ConflictAnswer | undefined>;
    /** Needed when archives are involved; the transfer should run inside archives.batch(). */
    archives?: ArchiveManager;
    /**
     * Called before a file above largeFileLimit() goes to or from a remote server; undefined
     * cancels the whole operation. Without it, large files are transferred without asking.
     */
    confirmLarge?(file: vscode.Uri, size: number): Promise<LargeFileAnswer | undefined>;
}

export interface LargeFileAnswer {
    action: 'transfer' | 'skip';
    /** Use the same action for all remaining large files. */
    all: boolean;
}

export interface TransferResult {
    done: number;
    skipped: number;
}

/** "name (1).ext", "name (2).ext", ... - the first one that does not exist yet. */
async function freeName(dest: vscode.Uri, isDir: boolean): Promise<vscode.Uri> {
    const parent = u.parentOf(dest);
    if (!parent) {
        throw new Error(`Cannot rename "${u.displayPath(dest)}".`);
    }
    const name = u.basename(dest);
    const dot = isDir ? -1 : name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    for (let i = 1; ; i++) {
        const candidate = vscode.Uri.joinPath(parent, `${stem} (${i})${ext}`);
        if (!(await tryStat(candidate))) {
            return candidate;
        }
    }
}

// --------------------------------------------------- archive-aware helpers

function sameArchive(a: vscode.Uri, b: vscode.Uri): boolean {
    const pa = parseArchiveUri(a);
    const pb = parseArchiveUri(b);
    return !!pa && !!pb && u.isSame(pa.file, pb.file);
}

function needArchives(archives: ArchiveManager | undefined): ArchiveManager {
    if (!archives) {
        throw new Error('Archive support is not available for this operation.');
    }
    return archives;
}

/** Writes a file and keeps its modification time (workspace.fs.copy would not). */
async function writeWithTime(uri: vscode.Uri, data: Uint8Array, mtime: number, archives?: ArchiveManager): Promise<void> {
    if (isArchiveUri(uri)) {
        await needArchives(archives).writeFile(uri, data, { create: true, overwrite: true }, mtime);
    } else if (uri.scheme === 'file') {
        await fsp.writeFile(uri.fsPath, data);
        await fsp.utimes(uri.fsPath, new Date(), new Date(mtime)).catch(() => undefined);
    } else if (fsExtension(uri)) {
        const ext = fsExtension(uri)!;
        await ext.provider.writeFile(uri, data, { create: true, overwrite: true });
        await ext.setMtime(uri, mtime).catch(() => undefined);
    } else {
        await vscode.workspace.fs.writeFile(uri, data);
    }
}

/**
 * workspace.fs.copy keeps the modification times of files on Windows (CopyFileW), but not
 * on Linux and macOS, and nowhere for folders. So they are copied from the source tree
 * afterwards; folders after their content, as creating the content changes them. Symbolic
 * links are neither followed nor changed. Errors are ignored, like in writeWithTime.
 */
async function copyTimes(src: string, dest: string): Promise<void> {
    const st = await fsp.lstat(src).catch(() => undefined);
    if (!st || st.isSymbolicLink()) {
        return;
    }
    if (st.isDirectory()) {
        const names = await fsp.readdir(src).catch(() => [] as string[]);
        for (const name of names) {
            await copyTimes(path.join(src, name), path.join(dest, name));
        }
    }
    await fsp.utimes(dest, st.atime, st.mtime).catch(() => undefined);
}

/** Reads a file; for archives this may ask for the password. */
export async function readAny(uri: vscode.Uri, archives?: ArchiveManager): Promise<Buffer> {
    return isArchiveUri(uri) ? needArchives(archives).readFile(uri) : readBytes(uri);
}

export async function createDirectoryAny(uri: vscode.Uri, archives?: ArchiveManager): Promise<void> {
    if (isArchiveUri(uri)) {
        await needArchives(archives).createDirectory(uri);
    } else {
        await vscode.workspace.fs.createDirectory(uri);
    }
}

export async function writeFileAny(uri: vscode.Uri, data: Uint8Array, archives?: ArchiveManager): Promise<void> {
    if (isArchiveUri(uri)) {
        await needArchives(archives).writeFile(uri, data, { create: true, overwrite: true });
    } else {
        await vscode.workspace.fs.writeFile(uri, data);
    }
}

async function deleteAny(uri: vscode.Uri, recursive: boolean, archives?: ArchiveManager): Promise<void> {
    if (isArchiveUri(uri)) {
        await needArchives(archives).delete(uri, { recursive });
    } else {
        await vscode.workspace.fs.delete(uri, { recursive, useTrash: false });
    }
}

/** State of one copyTree run. */
interface TreeCopy {
    archives: ArchiveManager | undefined;
    token: vscode.CancellationToken;
    /** Whether a file of this size may be copied; false skips it. */
    allow(file: vscode.Uri, size: number): Promise<boolean>;
    /** Sources copied completely, children before their folder. */
    copied: vscode.Uri[];
    skipped: number;
}

/**
 * Copy where an archive or a remote server is involved. Between archives the archive
 * manager copies itself; otherwise the tree is walked and modification times are kept.
 */
async function copyTree(src: vscode.Uri, dest: vscode.Uri, overwrite: boolean, t: TreeCopy): Promise<void> {
    if (isArchiveUri(src) && isArchiveUri(dest)) {
        await needArchives(t.archives).copy(src, dest, { overwrite });
        t.copied.push(src);
        return;
    }
    const st = await vscode.workspace.fs.stat(src);
    const isDir = isDirStat(st);
    // Before the target is replaced, so a skipped file leaves it as it is
    if (!isDir && !(await t.allow(src, st.size))) {
        t.skipped++;
        return;
    }
    if (overwrite && (await tryStat(dest))) {
        await deleteAny(dest, true, t.archives);
    }
    if (isDir) {
        await createDirectoryAny(dest, t.archives);
        const before = t.skipped;
        for (const [name] of await vscode.workspace.fs.readDirectory(src)) {
            if (t.token.isCancellationRequested) {
                throw new Cancelled();
            }
            await copyTree(vscode.Uri.joinPath(src, name), vscode.Uri.joinPath(dest, name), false, t);
        }
        if (t.skipped === before) {
            t.copied.push(src);
        }
    } else {
        await writeWithTime(dest, await readAny(src, t.archives), st.mtime, t.archives);
        t.copied.push(src);
    }
}

/**
 * Copies or moves items. Works across schemes (e.g. file: <-> zip:) because it only
 * uses vscode.workspace.fs. Existing folders are merged; existing files are handled
 * according to `options.strategy`.
 *
 * @param intoDir true: each source goes into `target` under its own name;
 *                false: the single source is copied/moved to exactly `target` (rename).
 */
export async function transfer(
    kind: 'copy' | 'move',
    sources: vscode.Uri[],
    target: vscode.Uri,
    intoDir: boolean,
    options: TransferOptions,
    progress: Progress,
    token: vscode.CancellationToken,
): Promise<TransferResult> {
    const fs = vscode.workspace.fs;
    const result: TransferResult = { done: 0, skipped: 0 };
    let strategy = options.strategy;

    const decide = async (conflict: ConflictInfo): Promise<ConflictAction> => {
        switch (strategy) {
            case 'skip':
            case 'overwrite':
            case 'rename':
                return strategy;
            case 'overwriteNewer':
                return conflict.srcStat.mtime > conflict.destStat.mtime ? 'overwrite' : 'skip';
        }
        const answer = await options.ask(conflict);
        if (!answer) {
            throw new Cancelled();
        }
        if (answer.all) {
            strategy = answer.action;
        }
        return answer.action;
    };

    const limit = largeFileLimit();
    let largeAll: LargeFileAnswer['action'] | undefined;
    const allowLarge = async (file: vscode.Uri, size: number, remote: boolean): Promise<boolean> => {
        if (!remote || !limit || size <= limit || !options.confirmLarge) {
            return true;
        }
        if (largeAll) {
            return largeAll === 'transfer';
        }
        const answer = await options.confirmLarge(file, size);
        if (!answer) {
            throw new Cancelled();
        }
        if (answer.all) {
            largeAll = answer.action;
        }
        return answer.action === 'transfer';
    };

    const one = async (src: vscode.Uri, dest: vscode.Uri): Promise<void> => {
        if (token.isCancellationRequested) {
            throw new Cancelled();
        }
        const remote = isRemote(src) || isRemote(dest);
        // Walked file by file, keeping times (workspace.fs.copy would not, between schemes);
        // only a move on the same server is a plain rename
        const viaTree = isArchiveUri(src) || isArchiveUri(dest) || (remote && !(kind === 'move' && sameRemote(src, dest)));
        if (u.isSame(src, dest)) {
            if (kind === 'move' && src.path !== dest.path) {
                // Case-only rename on a case-insensitive file system
                await fs.rename(src, dest, { overwrite: false });
                result.done++;
                return;
            }
            throw new Error(`Cannot ${kind} "${u.displayPath(src)}" onto itself.`);
        }
        const srcStat = await fs.stat(src);
        const srcIsDir = isDirStat(srcStat);
        if (srcIsDir && u.isInside(dest, src)) {
            throw new Error(`Cannot ${kind} "${u.displayPath(src)}" into its own subfolder.`);
        }
        progress.report({ message: u.displayPath(src) });

        let destStat = await tryStat(dest);
        if (destStat) {
            if (srcIsDir && isDirStat(destStat)) {
                for (const [name] of await fs.readDirectory(src)) {
                    await one(vscode.Uri.joinPath(src, name), vscode.Uri.joinPath(dest, name));
                }
                if (kind === 'move') {
                    const removeIfEmpty = async () => {
                        try {
                            await deleteAny(src, false, options.archives);
                        } catch {
                            // Not empty because some children were skipped - keep it
                        }
                    };
                    // Children moved out of / into an archive are deleted after it was written
                    await (viaTree && options.archives ? options.archives.afterCommit(removeIfEmpty) : removeIfEmpty());
                }
                return;
            }
            const action = await decide({ src, dest, srcStat, destStat });
            if (action === 'skip') {
                result.skipped++;
                return;
            }
            if (action === 'rename') {
                dest = await freeName(dest, srcIsDir);
                destStat = undefined;
            }
        }
        const overwrite = !!destStat;
        if (!viaTree) {
            await (kind === 'copy' ? fs.copy(src, dest, { overwrite }) : fs.rename(src, dest, { overwrite }));
            if (kind === 'copy' && src.scheme === 'file' && dest.scheme === 'file') {
                await copyTimes(src.fsPath, dest.fsPath);
            }
        } else if (kind === 'move' && sameArchive(src, dest)) {
            await needArchives(options.archives).rename(src, dest, { overwrite });
        } else {
            const tree: TreeCopy = {
                archives: options.archives,
                token,
                allow: (file, size) => allowLarge(file, size, remote),
                copied: [],
                skipped: 0,
            };
            await copyTree(src, dest, overwrite, tree);
            result.skipped += tree.skipped;
            if (!tree.copied.length) {
                return; // a single file that was skipped
            }
            if (kind === 'move') {
                // Skipped files stay, and so do the folders containing them
                const removeSources = tree.skipped
                    ? async () => {
                          for (const uri of tree.copied) {
                              await deleteAny(uri, false, options.archives);
                          }
                      }
                    : () => deleteAny(src, true, options.archives);
                // Only after the target archive was written, so a failure cannot lose data
                await (options.archives ? options.archives.afterCommit(removeSources) : removeSources());
            }
        }
        result.done++;
    };

    const step = 100 / Math.max(1, sources.length);
    for (const src of sources) {
        const dest = intoDir ? vscode.Uri.joinPath(target, u.basename(src)) : target;
        await one(src, dest);
        progress.report({ increment: step });
    }
    return result;
}

export async function deleteItems(
    uris: vscode.Uri[],
    useTrash: boolean,
    progress: Progress,
    token: vscode.CancellationToken,
    archives?: ArchiveManager,
): Promise<void> {
    const step = 100 / Math.max(1, uris.length);
    for (const uri of uris) {
        if (token.isCancellationRequested) {
            throw new Cancelled();
        }
        progress.report({ message: u.displayPath(uri) });
        if (isArchiveUri(uri)) {
            await deleteAny(uri, true, archives);
        } else {
            await vscode.workspace.fs.delete(uri, { recursive: true, useTrash });
        }
        progress.report({ increment: step });
    }
}

// ------------------------------------------------------------------- links

export type LinkType = 'hardlink' | 'junction' | 'symlink';

export const LINK_TYPE_LABELS: Record<LinkType, string> = {
    hardlink: 'Hard link',
    junction: 'Directory junction',
    symlink: 'Symbolic link',
};

/** Link types of this platform; directory junctions exist only on Windows. */
export const LINK_TYPES: readonly LinkType[] =
    process.platform === 'win32' ? ['hardlink', 'junction', 'symlink'] : ['hardlink', 'symlink'];

function toFileStat(st: Stats): vscode.FileStat {
    let type = st.isDirectory() ? vscode.FileType.Directory : vscode.FileType.File;
    if (st.isSymbolicLink()) {
        type |= vscode.FileType.SymbolicLink;
    }
    return { type, ctime: st.ctimeMs, mtime: st.mtimeMs, size: st.size };
}

/** Returns why `type` cannot be used for this item, or undefined if it can. */
export function linkTypeProblem(type: LinkType, isDir: boolean): string | undefined {
    if (type === 'hardlink' && isDir) {
        return 'Hard links can only be created for files.';
    }
    if (type === 'junction' && !isDir) {
        return 'Directory junctions can only be created for folders.';
    }
    if (!LINK_TYPES.includes(type)) {
        // Node would silently create a symbolic link instead
        return `${LINK_TYPE_LABELS[type]}s are not available on this system.`;
    }
    return undefined;
}

/**
 * Creates links to `sources` (local files only). Same target rules as transfer():
 * intoDir true puts each link into `target` under the source's name, false creates
 * the single link exactly at `target`. Existing targets are handled like copy conflicts.
 */
export async function createLinks(
    type: LinkType,
    sources: vscode.Uri[],
    target: vscode.Uri,
    intoDir: boolean,
    ask: TransferOptions['ask'],
    progress: Progress,
    token: vscode.CancellationToken,
): Promise<TransferResult> {
    const result: TransferResult = { done: 0, skipped: 0 };
    let remembered: ConflictAction | undefined;
    const step = 100 / Math.max(1, sources.length);

    for (const src of sources) {
        if (token.isCancellationRequested) {
            throw new Cancelled();
        }
        let dest = intoDir ? vscode.Uri.joinPath(target, u.basename(src)) : target;
        if (src.scheme !== 'file' || dest.scheme !== 'file') {
            throw new Error('Links can only be created on the local file system.');
        }
        const srcStat = await fsp.stat(src.fsPath);
        const problem = linkTypeProblem(type, srcStat.isDirectory());
        if (problem) {
            throw new Error(`"${u.displayPath(src)}": ${problem}`);
        }
        progress.report({ message: u.displayPath(dest) });

        const existing = await fsp.lstat(dest.fsPath).catch(() => undefined);
        if (existing) {
            if (u.isSame(src, dest)) {
                throw new Error(`Cannot link "${u.displayPath(src)}" onto itself.`);
            }
            let action = remembered;
            if (!action) {
                const answer = await ask({ src, dest, srcStat: toFileStat(srcStat), destStat: toFileStat(existing) });
                if (!answer) {
                    throw new Cancelled();
                }
                action = answer.action;
                if (answer.all) {
                    remembered = action;
                }
            }
            if (action === 'skip') {
                result.skipped++;
                progress.report({ increment: step });
                continue;
            }
            if (action === 'rename') {
                dest = await freeName(dest, srcStat.isDirectory());
            } else if (existing.isDirectory() && !existing.isSymbolicLink()) {
                // Replacing a real folder would mean deleting its contents
                throw new Error(`"${u.displayPath(dest)}" is a folder and will not be replaced by a link.`);
            } else {
                await fsp.unlink(dest.fsPath); // also removes junctions and directory symlinks
            }
        }

        try {
            if (type === 'hardlink') {
                await fsp.link(src.fsPath, dest.fsPath);
            } else if (type === 'junction') {
                await fsp.symlink(src.fsPath, dest.fsPath, 'junction');
            } else {
                await fsp.symlink(src.fsPath, dest.fsPath, srcStat.isDirectory() ? 'dir' : 'file');
            }
        } catch (e) {
            const code = (e as NodeJS.ErrnoException).code;
            if (code === 'EPERM' && type === 'symlink' && process.platform === 'win32') {
                throw new Error(
                    'Windows refused to create the symbolic link. Enable Developer Mode or run VS Code as ' +
                        'administrator, or use a directory junction / hard link instead.',
                );
            }
            if (code === 'EXDEV') {
                throw new Error('Hard links can only be created on the same file system (drive) as the file.');
            }
            throw e;
        }
        result.done++;
        progress.report({ increment: step });
    }
    return result;
}
