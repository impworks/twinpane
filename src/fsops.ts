import * as vscode from 'vscode';
import * as u from './uriUtil';
import { anyFs, fsExtension, isDirStat, isRemote, listDir, readBytes, TransferWatch, tryStat } from './fsx';
import { attributeProvider, AttrId } from './attributes';
import type { ItemInfo, ItemMatcher } from './filters';
import { Cancelled } from './util';
import { sameRemote } from './remote/uri';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import type { Stats } from 'fs';
import type { ArchiveManager } from './archive/manager';
import { isArchiveUri, parseArchiveUri } from './archive/uri';
import type { OpProgress } from './tasks';

type Progress = OpProgress;

/** Local files from this size on are copied as a stream (progress, cancellation), smaller ones natively. */
const STREAM_FROM = 4 * 1024 * 1024;

const ignore = () => undefined;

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
    /** Only the matching items are copied or moved (see planFiltered). */
    filter?: ItemMatcher;
}

export interface TransferResult {
    done: number;
    skipped: number;
    /** With a filter: whether anything matched it. */
    matched?: boolean;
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
async function writeWithTime(
    uri: vscode.Uri,
    data: Uint8Array,
    mtime: number,
    archives?: ArchiveManager,
    watch?: TransferWatch,
): Promise<void> {
    if (isArchiveUri(uri)) {
        await needArchives(archives).writeFile(uri, data, { create: true, overwrite: true }, mtime);
    } else if (uri.scheme === 'file') {
        await fsp.writeFile(uri.fsPath, data);
        await fsp.utimes(uri.fsPath, new Date(), new Date(mtime)).catch(ignore);
    } else if (fsExtension(uri)) {
        const ext = fsExtension(uri)!;
        if (watch && ext.writeFileWatched) {
            await ext.writeFileWatched(uri, data, watch);
        } else {
            await ext.provider.writeFile(uri, data, { create: true, overwrite: true });
        }
        await ext.setMtime(uri, mtime).catch(ignore);
    } else {
        await anyFs.writeFile(uri, data);
    }
}

/**
 * Reads a file; for archives this may ask for the password. `watch` reports the bytes
 * received from a server and stops the download when cancelled.
 */
export async function readAny(uri: vscode.Uri, archives?: ArchiveManager, watch?: TransferWatch): Promise<Buffer> {
    return isArchiveUri(uri) ? needArchives(archives).readFile(uri) : readBytes(uri, watch);
}

/**
 * Bytes of file data in `uris` and everything inside them; links are not followed on the
 * local file system. Items that cannot be read count as empty.
 */
export async function measure(uris: vscode.Uri[], token: vscode.CancellationToken): Promise<number> {
    let total = 0;
    const walk = async (uri: vscode.Uri): Promise<void> => {
        if (token.isCancellationRequested) {
            throw new Cancelled();
        }
        if (uri.scheme === 'file') {
            const st = await fsp.lstat(uri.fsPath).catch(ignore);
            if (st?.isDirectory()) {
                const items = await fsp.readdir(uri.fsPath, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
                // Sizes of the files at once, then the folders one by one
                const sizes = await Promise.all(
                    items.filter(d => d.isFile()).map(d => fsp.lstat(path.join(uri.fsPath, d.name)).then(s => s.size, () => 0)),
                );
                total += sizes.reduce((a, b) => a + b, 0);
                for (const d of items.filter(d => d.isDirectory())) {
                    await walk(vscode.Uri.joinPath(uri, d.name));
                }
            } else if (st?.isFile()) {
                total += st.size;
            }
            return;
        }
        const st = await tryStat(uri);
        if (st && isDirStat(st)) {
            for (const item of await listDir(uri).catch(() => [])) {
                await walk(vscode.Uri.joinPath(uri, item.name));
            }
        } else if (st) {
            total += st.size;
        }
    };
    for (const uri of uris) {
        await walk(uri);
    }
    return total;
}

/** Number of files and folders in `paths`, including themselves (local file system). */
async function countLocal(paths: string[], token: vscode.CancellationToken): Promise<number> {
    let n = 0;
    const walk = async (p: string): Promise<void> => {
        if (token.isCancellationRequested) {
            throw new Cancelled();
        }
        n++;
        const st = await fsp.lstat(p).catch(ignore);
        if (st?.isDirectory()) {
            for (const name of await fsp.readdir(p).catch(() => [] as string[])) {
                await walk(path.join(p, name));
            }
        }
    };
    for (const p of paths) {
        await walk(p);
    }
    return n;
}

/**
 * Deletes a local file or folder tree permanently, one item at a time, so it can be
 * cancelled and shows progress (one per item). Links are removed, never followed.
 */
async function removeLocal(p: string, token: vscode.CancellationToken, progress: Progress): Promise<void> {
    if (token.isCancellationRequested) {
        throw new Cancelled();
    }
    const st = await fsp.lstat(p).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') {
            return undefined; // already gone
        }
        throw e;
    });
    if (!st) {
        progress.advance?.(1);
        return;
    }
    if (st.isDirectory()) {
        for (const name of await fsp.readdir(p)) {
            await removeLocal(path.join(p, name), token, progress);
        }
        await fsp.rmdir(p);
    } else if (st.isSymbolicLink()) {
        await fsp.unlink(p); // also directory junctions and links to folders
    } else {
        // force: also read-only files on Windows
        await fsp.rm(p, { force: true });
    }
    progress.advance?.(1);
}

/** State of one copyLocal run. */
interface LocalCopy {
    token: vscode.CancellationToken;
    progress: Progress;
}

/**
 * Copies a local file or folder tree with progress in bytes. Large files are streamed, so a
 * copy can be cancelled in the middle of a file (the partial file is removed); small ones use
 * the native copy, which keeps attributes. Modification times are kept, also of folders (after
 * their content, as creating it changes them); links are copied as links.
 */
async function copyLocal(src: string, dest: string, t: LocalCopy): Promise<void> {
    const st = await fsp.lstat(src);
    if (st.isSymbolicLink()) {
        const target = await fsp.readlink(src);
        let type: 'file' | 'dir' | 'junction' = 'file';
        if ((await fsp.stat(src).catch(ignore))?.isDirectory()) {
            // Junctions (and links made as such) have absolute targets; relative ones are directory links
            type = process.platform === 'win32' && path.isAbsolute(target) ? 'junction' : 'dir';
        }
        await fsp.symlink(target, dest, type);
    } else if (st.isDirectory()) {
        await fsp.mkdir(dest);
        for (const name of await fsp.readdir(src)) {
            if (t.token.isCancellationRequested) {
                throw new Cancelled();
            }
            await copyLocal(path.join(src, name), path.join(dest, name), t);
        }
        await fsp.utimes(dest, st.atime, st.mtime).catch(ignore);
    } else {
        if (st.size < STREAM_FROM) {
            await fsp.copyFile(src, dest);
            t.progress.advance?.(st.size);
        } else {
            await streamCopy(src, dest, st, t);
        }
        await fsp.utimes(dest, st.atime, st.mtime).catch(ignore);
    }
}

async function streamCopy(src: string, dest: string, st: Stats, t: LocalCopy): Promise<void> {
    const input = fs.createReadStream(src, { highWaterMark: 1024 * 1024 });
    const count = new Transform({
        transform(chunk: Buffer, _enc, done) {
            t.progress.advance?.(chunk.length);
            done(null, chunk);
        },
    });
    const output = fs.createWriteStream(dest, { mode: st.mode });
    const stop = t.token.onCancellationRequested(() => input.destroy(new Cancelled()));
    try {
        await pipeline(input, count, output);
    } catch (e) {
        await fsp.rm(dest, { force: true }).catch(ignore);
        throw t.token.isCancellationRequested ? new Cancelled() : e;
    } finally {
        stop.dispose();
    }
    // The mode of a new file is reduced by the umask; on Windows this keeps "read-only"
    await fsp.chmod(dest, st.mode).catch(ignore);
}

/** Device of a local item, or of its nearest existing parent folder. */
async function deviceOf(uri: vscode.Uri): Promise<number | undefined> {
    for (let p: vscode.Uri | undefined = uri; p; p = u.parentOf(p)) {
        const st = await fsp.stat(p.fsPath).catch(ignore);
        if (st) {
            return st.dev;
        }
    }
    return undefined;
}

/**
 * Whether moving `src` to `dest` is a rename on the same file system, archive or server,
 * which takes no time per byte.
 */
async function isRename(src: vscode.Uri, dest: vscode.Uri): Promise<boolean> {
    if (isArchiveUri(src) || isArchiveUri(dest)) {
        return sameArchive(src, dest);
    }
    if (isRemote(src) || isRemote(dest)) {
        return sameRemote(src, dest);
    }
    if (src.scheme === 'file' && dest.scheme === 'file') {
        const [a, b] = await Promise.all([deviceOf(src), deviceOf(dest)]);
        return a !== undefined && a === b;
    }
    return src.scheme === dest.scheme;
}

export async function createDirectoryAny(uri: vscode.Uri, archives?: ArchiveManager): Promise<void> {
    if (isArchiveUri(uri)) {
        await needArchives(archives).createDirectory(uri);
    } else {
        await anyFs.createDirectory(uri);
    }
}

export async function writeFileAny(uri: vscode.Uri, data: Uint8Array, archives?: ArchiveManager): Promise<void> {
    if (isArchiveUri(uri)) {
        await needArchives(archives).writeFile(uri, data, { create: true, overwrite: true });
    } else {
        await anyFs.writeFile(uri, data);
    }
}

async function deleteAny(uri: vscode.Uri, recursive: boolean, archives?: ArchiveManager): Promise<void> {
    if (isArchiveUri(uri)) {
        await needArchives(archives).delete(uri, { recursive });
    } else {
        await anyFs.delete(uri, { recursive, useTrash: false });
    }
}

/** State of one copyTree run. */
interface TreeCopy {
    archives: ArchiveManager | undefined;
    token: vscode.CancellationToken;
    progress: Progress;
}

/**
 * Copy where an archive or a remote server is involved. Between archives the archive
 * manager copies itself; otherwise the tree is walked and modification times are kept.
 */
async function copyTree(src: vscode.Uri, dest: vscode.Uri, overwrite: boolean, t: TreeCopy): Promise<void> {
    if (isArchiveUri(src) && isArchiveUri(dest)) {
        await needArchives(t.archives).copy(src, dest, { overwrite });
        if (t.progress.advance) {
            t.progress.advance(await measure([src], t.token));
        }
        return;
    }
    const st = await anyFs.stat(src);
    const isDir = isDirStat(st);
    if (overwrite && (await tryStat(dest))) {
        await deleteAny(dest, true, t.archives);
    }
    if (isDir) {
        await createDirectoryAny(dest, t.archives);
        for (const [name] of await anyFs.readDirectory(src)) {
            if (t.token.isCancellationRequested) {
                throw new Cancelled();
            }
            await copyTree(vscode.Uri.joinPath(src, name), vscode.Uri.joinPath(dest, name), false, t);
        }
    } else {
        // Bytes are counted where they take time: sent to a server, else received from one,
        // else once the file is written
        const watch: TransferWatch = {
            onBytes: n => t.progress.advance?.(n),
            check: () => {
                if (t.token.isCancellationRequested) {
                    throw new Cancelled();
                }
            },
        };
        const upload = isRemote(dest);
        const download = !upload && isRemote(src);
        const data = await readAny(src, t.archives, download ? watch : undefined);
        await writeWithTime(dest, data, st.mtime, t.archives, upload ? watch : undefined);
        if (!upload && !download) {
            t.progress.advance?.(data.length);
        }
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
    const fs = anyFs;
    const result: TransferResult = { done: 0, skipped: 0 };
    let strategy = options.strategy;
    // Progress in bytes, unless the items are only renamed (moved on the same file system)
    const renaming = kind === 'move' && sources.length > 0 && (await isRename(sources[0], target));
    let plans: FilteredPlan[] | undefined;
    if (options.filter) {
        progress.total?.(undefined, renaming ? 'items' : 'bytes');
        progress.report({ message: 'Scanning...' });
        plans = await planFiltered(sources, options.filter, token);
        result.matched = plans.some(p => p.files.length || p.dirs.length);
    }
    if (progress.total) {
        if (plans) {
            const files = plans.flatMap(p => p.files);
            progress.total(renaming ? files.length : files.reduce((n, f) => n + f.size, 0), renaming ? 'items' : 'bytes');
        } else if (renaming) {
            progress.total(sources.length > 1 ? sources.length : undefined, 'items');
        } else {
            progress.total(undefined, 'bytes');
            progress.report({ message: 'Counting...' });
            progress.total(await measure(sources, token), 'bytes');
        }
    }
    /** Skipped data counts as done, so the progress reaches the end. */
    const skip = async (src: vscode.Uri) => {
        if (!renaming && progress.advance) {
            progress.advance(await measure([src], token));
        }
    };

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

    const one = async (src: vscode.Uri, dest: vscode.Uri): Promise<void> => {
        if (token.isCancellationRequested) {
            throw new Cancelled();
        }
        const remote = isRemote(src) || isRemote(dest);
        const inArchive = isArchiveUri(src) || isArchiveUri(dest);
        // Walked file by file, keeping times (workspace.fs.copy would not, between schemes);
        // only a move on the same server is a plain rename
        const viaTree = inArchive || (remote && !(kind === 'move' && sameRemote(src, dest)));
        const local = src.scheme === 'file' && dest.scheme === 'file';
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
                    await (inArchive && options.archives ? options.archives.afterCommit(removeIfEmpty) : removeIfEmpty());
                }
                return;
            }
            const action = await decide({ src, dest, srcStat, destStat });
            if (action === 'skip') {
                result.skipped++;
                await skip(src);
                return;
            }
            if (action === 'rename') {
                dest = await freeName(dest, srcIsDir);
                destStat = undefined;
            }
        }
        const overwrite = !!destStat;
        if (local && !renaming) {
            // A copy, or a move to another drive: copied with progress, then the source is removed
            if (overwrite) {
                await fsp.rm(dest.fsPath, { recursive: true, force: true });
            }
            await copyLocal(src.fsPath, dest.fsPath, { token, progress });
            if (kind === 'move') {
                await fsp.rm(src.fsPath, { recursive: true, force: true });
            }
        } else if (!viaTree) {
            await (kind === 'copy' ? fs.copy(src, dest, { overwrite }) : fs.rename(src, dest, { overwrite }));
            if (!renaming && progress.advance) {
                progress.advance(await measure([dest], token));
            }
        } else if (kind === 'move' && sameArchive(src, dest)) {
            await needArchives(options.archives).rename(src, dest, { overwrite });
        } else {
            await copyTree(src, dest, overwrite, { archives: options.archives, token, progress });
            if (kind === 'move') {
                const removeSources = () => deleteAny(src, true, options.archives);
                // Only after the target archive was written, so a failure cannot lose data
                await (inArchive && options.archives ? options.archives.afterCommit(removeSources) : removeSources());
            }
        }
        result.done++;
    };

    if (plans) {
        await transferPlanned(kind, plans, target, intoDir, one, renaming, options.archives, progress);
        return result;
    }

    const step = 100 / Math.max(1, sources.length);
    for (const src of sources) {
        const dest = intoDir ? vscode.Uri.joinPath(target, u.basename(src)) : target;
        await one(src, dest);
        if (renaming) {
            progress.advance?.(1);
        }
        progress.report({ increment: step });
    }
    return result;
}

// ---------------------------------------------------------------- filters

/** A file or folder found by planFiltered. */
interface PlanItem {
    uri: vscode.Uri;
    /** Path relative to the root, "/" separated; "" for the root itself. */
    rel: string;
    size: number;
    mtime?: number;
}

/** A folder found by planFiltered. */
interface PlanDir extends PlanItem {
    /** Everything inside it is taken: after a move or delete it is empty. */
    complete: boolean;
}

/** The items of one selected item that an operation with a filter works on. */
export interface FilteredPlan {
    root: vscode.Uri;
    /** Matching files (and links, which are never entered), in walk order. */
    files: PlanItem[];
    /**
     * Folders that match, or that contain something that does; parents before children. They
     * are created at the target, and removed by a move or delete once they are empty.
     */
    dirs: PlanDir[];
}

type AttrMap = Map<string, Partial<Record<AttrId, boolean>>>;
type Found = ItemInfo & { uri: vscode.Uri; link: boolean };

/**
 * The items inside a folder with what the filters test. Local items are read with lstat;
 * `attrs` has the attributes of local items by lower-case path, if needed.
 */
async function listInfos(dir: vscode.Uri, attrs: AttrMap | undefined): Promise<Found[]> {
    if (dir.scheme === 'file') {
        const dirents = await fsp.readdir(dir.fsPath, { withFileTypes: true });
        return Promise.all(dirents.map(d => localInfo(vscode.Uri.joinPath(dir, d.name), attrs)));
    }
    const ext = fsExtension(dir);
    if (ext) {
        // Sizes and times from one request
        return (await ext.readEntries(dir)).map(e => ({
            uri: vscode.Uri.joinPath(dir, e.name),
            name: e.name,
            dir: e.dir,
            link: !!e.link,
            size: e.size,
            times: { write: e.mtime },
        }));
    }
    const items = await anyFs.readDirectory(dir);
    return Promise.all(
        items.map(async ([name, type]) => {
            const uri = vscode.Uri.joinPath(dir, name);
            return virtualInfo(uri, name, await tryStat(uri), type);
        }),
    );
}

async function localInfo(uri: vscode.Uri, attrs: AttrMap | undefined): Promise<Found> {
    const p = uri.fsPath;
    let st = await fsp.lstat(p).catch(ignore);
    const link = !!st?.isSymbolicLink();
    if (link) {
        // Matched as what it points to, but never entered
        st = (await fsp.stat(p).catch(ignore)) ?? st;
    }
    return {
        uri,
        name: path.basename(p) || p,
        dir: !!st?.isDirectory(),
        link,
        size: st && !st.isDirectory() ? st.size : undefined,
        times: st ? { write: st.mtimeMs, access: st.atimeMs, creation: st.birthtimeMs || undefined } : {},
        attrs: attrs?.get(p.toLowerCase()),
    };
}

function virtualInfo(uri: vscode.Uri, name: string, st: vscode.FileStat | undefined, type = st?.type ?? vscode.FileType.File): Found {
    const dir = (type & vscode.FileType.Directory) !== 0;
    return {
        uri,
        name,
        dir,
        link: (type & vscode.FileType.SymbolicLink) !== 0,
        size: st && !dir ? st.size : undefined,
        times: st ? { write: st.mtime, creation: st.ctime > 0 ? st.ctime : undefined } : {},
    };
}

/**
 * Walks the given items and everything inside them and returns what an operation with the
 * filter works on: the matching files, and the folders that match or contain something that
 * does. A folder matching an excluded filter is skipped with its contents; other folders are
 * always entered, so e.g. "*.txt" also finds the text files in subfolders.
 */
export async function planFiltered(roots: vscode.Uri[], filter: ItemMatcher, token: vscode.CancellationToken): Promise<FilteredPlan[]> {
    let attrs: AttrMap | undefined;
    const local = roots.filter(r => r.scheme === 'file');
    if (filter.needsAttributes && local.length && attributeProvider().attributes.length) {
        attrs = await attributeProvider().readTree(
            local.map(r => r.fsPath),
            token,
        );
    }
    const plans: FilteredPlan[] = [];
    for (const root of roots) {
        const plan: FilteredPlan = { root, files: [], dirs: [] };
        const visit = async (item: Found, rel: string): Promise<{ taken: boolean; complete: boolean }> => {
            if (token.isCancellationRequested) {
                throw new Cancelled();
            }
            if (!item.dir || item.link) {
                if (filter.matches(item)) {
                    plan.files.push({ uri: item.uri, rel, size: item.size ?? 0, mtime: item.times.write });
                    return { taken: true, complete: true };
                }
                return { taken: false, complete: false };
            }
            if (filter.excludes(item)) {
                return { taken: false, complete: false };
            }
            // Before its contents, so parents come first; removed again if nothing is taken
            const entry: PlanDir = { uri: item.uri, rel, size: 0, mtime: item.times.write, complete: false };
            const index = plan.dirs.length;
            plan.dirs.push(entry);
            const children = await listInfos(item.uri, attrs).catch(() => undefined);
            let any = false;
            // A folder that cannot be read is not known to be empty afterwards
            let all = !!children;
            for (const child of children ?? []) {
                const r = await visit(child, rel ? `${rel}/${child.name}` : child.name);
                any ||= r.taken;
                all &&= r.complete;
            }
            if (!any && !filter.matches(item)) {
                plan.dirs.splice(index, 1);
                return { taken: false, complete: false };
            }
            entry.complete = all;
            return { taken: true, complete: all };
        };
        const info = root.scheme === 'file' ? await localInfo(root, attrs) : virtualInfo(root, u.basename(root), await anyFs.stat(root));
        await visit(info, '');
        plans.push(plan);
    }
    return plans;
}

/** Where an item of a plan goes. */
function plannedDest(plan: FilteredPlan, rel: string, target: vscode.Uri, intoDir: boolean): vscode.Uri {
    const destRoot = intoDir ? vscode.Uri.joinPath(target, u.basename(plan.root)) : target;
    return rel ? vscode.Uri.joinPath(destRoot, ...rel.split('/')) : destRoot;
}

/**
 * The copy or move of transfer() with a filter: the folders of the plan are created, then the
 * files go one by one (`one` handles conflicts); a move removes the folders it emptied.
 */
async function transferPlanned(
    kind: 'copy' | 'move',
    plans: FilteredPlan[],
    target: vscode.Uri,
    intoDir: boolean,
    one: (src: vscode.Uri, dest: vscode.Uri) => Promise<void>,
    renaming: boolean,
    archives: ArchiveManager | undefined,
    progress: Progress,
): Promise<void> {
    const count = plans.reduce((n, p) => n + p.files.length, 0);
    const step = 100 / Math.max(1, count);
    for (const plan of plans) {
        const destRoot = plannedDest(plan, '', target, intoDir);
        if (plan.dirs.length) {
            if (u.isSame(plan.root, destRoot)) {
                throw new Error(`Cannot ${kind} "${u.displayPath(plan.root)}" onto itself.`);
            }
            if (u.isInside(destRoot, plan.root)) {
                throw new Error(`Cannot ${kind} "${u.displayPath(plan.root)}" into its own subfolder.`);
            }
        }
        for (const d of plan.dirs) {
            const dest = plannedDest(plan, d.rel, target, intoDir);
            const st = await tryStat(dest);
            if (!st) {
                await createDirectoryAny(dest, archives);
            } else if (!isDirStat(st)) {
                throw new Error(`"${u.displayPath(dest)}" already exists and is not a folder.`);
            }
        }
        for (const f of plan.files) {
            await one(f.uri, plannedDest(plan, f.rel, target, intoDir));
            if (renaming) {
                progress.advance?.(1);
            }
            progress.report({ increment: step });
        }
        // Deepest first
        for (const d of [...plan.dirs].reverse()) {
            const dest = plannedDest(plan, d.rel, target, intoDir);
            if (dest.scheme === 'file' && d.mtime !== undefined) {
                // Creating the contents changed it
                await fsp.utimes(dest.fsPath, new Date(), new Date(d.mtime)).catch(ignore);
            }
            if (kind === 'move' && d.complete) {
                const removeIfEmpty = async () => {
                    try {
                        await deleteAny(d.uri, false, archives);
                    } catch {
                        // Not empty because some items were skipped - keep it
                    }
                };
                const inArchive = isArchiveUri(d.uri) || isArchiveUri(dest);
                await (inArchive && archives ? archives.afterCommit(removeIfEmpty) : removeIfEmpty());
            }
        }
    }
}

/** What deletePlanned removes at most: the files, and the folders that it empties. */
export function plannedDeletions(plans: FilteredPlan[]): { files: number; dirs: number; bytes: number } {
    let files = 0;
    let dirs = 0;
    let bytes = 0;
    for (const p of plans) {
        files += p.files.length;
        dirs += p.dirs.filter(d => d.complete).length;
        bytes += p.files.reduce((n, f) => n + f.size, 0);
    }
    return { files, dirs, bytes };
}

/**
 * Deletes the files of the plans, then the folders that are empty afterwards (only those
 * whose whole contents matched). Archives need an archive batch, like deleteItems.
 */
export async function deletePlanned(
    plans: FilteredPlan[],
    useTrash: boolean,
    progress: Progress,
    token: vscode.CancellationToken,
    archives?: ArchiveManager,
): Promise<void> {
    const { files, dirs } = plannedDeletions(plans);
    progress.total?.(files + dirs, 'items');
    const step = 100 / Math.max(1, files + dirs);
    const check = () => {
        if (token.isCancellationRequested) {
            throw new Cancelled();
        }
    };
    for (const plan of plans) {
        for (const f of plan.files) {
            check();
            progress.report({ message: u.displayPath(f.uri) });
            if (isArchiveUri(f.uri)) {
                await deleteAny(f.uri, false, archives);
            } else if (f.uri.scheme === 'file' && !useTrash) {
                // Links are removed, never followed
                const st = await fsp.lstat(f.uri.fsPath).catch(ignore);
                if (st?.isSymbolicLink()) {
                    await fsp.unlink(f.uri.fsPath);
                } else if (st) {
                    // force: also read-only files on Windows
                    await fsp.rm(f.uri.fsPath, { force: true });
                }
            } else {
                await anyFs.delete(f.uri, { recursive: false, useTrash });
            }
            progress.advance?.(1);
            progress.report({ increment: step });
        }
        for (const d of [...plan.dirs].reverse()) {
            if (!d.complete) {
                continue;
            }
            check();
            try {
                if (d.uri.scheme === 'file') {
                    // Only if it really is empty: the Recycle Bin would take what is left inside too
                    if (!(await fsp.readdir(d.uri.fsPath)).length) {
                        await (useTrash ? anyFs.delete(d.uri, { recursive: false, useTrash: true }) : fsp.rmdir(d.uri.fsPath));
                    }
                } else {
                    await deleteAny(d.uri, false, archives);
                }
            } catch {
                // Not empty, e.g. something was added meanwhile - keep it
            }
            progress.advance?.(1);
            progress.report({ increment: step });
        }
    }
}

export async function deleteItems(
    uris: vscode.Uri[],
    useTrash: boolean,
    progress: Progress,
    token: vscode.CancellationToken,
    archives?: ArchiveManager,
): Promise<void> {
    // Permanently from the local disk: item by item, with progress and cancellation
    const local = !useTrash && uris.every(x => x.scheme === 'file');
    if (local && progress.total) {
        progress.total(undefined, 'items');
        progress.report({ message: 'Counting...' });
        progress.total(await countLocal(uris.map(x => x.fsPath), token), 'items');
    } else {
        progress.total?.(uris.length > 1 ? uris.length : undefined, 'items');
    }
    const step = 100 / Math.max(1, uris.length);
    for (const uri of uris) {
        if (token.isCancellationRequested) {
            throw new Cancelled();
        }
        progress.report({ message: u.displayPath(uri) });
        if (isArchiveUri(uri)) {
            await deleteAny(uri, true, archives);
        } else if (local) {
            await removeLocal(uri.fsPath, token, progress);
        } else {
            await anyFs.delete(uri, { recursive: true, useTrash });
        }
        if (!local) {
            progress.advance?.(1);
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
