// Writing archives through a console archiver (7-Zip, RAR) that changes archives in place.
//
// The ArchiveManager hands over the complete new content of the archive. Rebuilding the
// archive from scratch would unpack and repack everything, so the difference to the current
// archive is applied instead: delete, rename, add. That runs on a temporary copy, which then
// replaces the archive, so a failure leaves the archive unchanged.

import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { ArchiveItem, ArchiveReader, ArchiveWriteOptions, CompressionLevel, WriteItem } from './types';

export interface CliPasswords {
    /** Password of the encrypted file list, needed to open the archive at all. */
    header?: string;
    /** Password of encrypted entries (solid archives may need it to delete or rename). */
    source?: string;
}

export interface CliAddOptions {
    compression: CompressionLevel;
    /** Encrypt the added files with this password. */
    password?: string;
    /** The file list is (to be) encrypted with this password; it also encrypts the files. */
    headerPassword?: string;
}

/** The commands of an archiver. Paths inside the archive are "/" separated. */
export interface CliArchiver {
    /** Shown in messages, e.g. "RAR". */
    readonly label: string;
    /** Extension the temporary copy gets, so the program does not add its own. */
    readonly extension: string;
    delete(archive: string, paths: string[], passwords: CliPasswords): Promise<void>;
    rename(archive: string, pairs: [string, string][], passwords: CliPasswords): Promise<void>;
    /** Adds files and folders given relative to `cwd`, keeping these relative paths. */
    add(archive: string, cwd: string, paths: string[], options: CliAddOptions): Promise<void>;
    /** Paths of the files (not folders) in the archive, to check the result. */
    listFiles(archive: string, passwords: CliPasswords): Promise<string[]>;
}

interface AddGroup {
    compression: CompressionLevel;
    password?: string;
    files: { path: string; mtime: number; data: () => Promise<Buffer> }[];
    dirs: { path: string; mtime: number }[];
}

export interface UpdatePlan {
    /** Deleted entries, except folders that still contain something to rename. */
    deleteFirst: string[];
    renames: [string, string][];
    /** Deleted folders that are empty once the renames are done. */
    deleteLate: string[];
    /** Second step of renames that went through a temporary name. */
    renamesBack: [string, string][];
    groups: AddGroup[];
}

const isInside = (p: string, dir: string) => p.startsWith(dir + '/');

/** Works out the commands that turn `source` into `items`. */
export function planUpdate(items: WriteItem[], source: ArchiveReader | undefined): UpdatePlan {
    const srcItems = source?.items ?? [];
    const kept = new Set<ArchiveItem>();
    const renames: [string, string][] = [];
    const newDirs = new Set<string>();
    const groups = new Map<string, AddGroup>();
    const group = (compression: CompressionLevel, password: string | undefined) => {
        const key = `${compression}\0${password ?? ''}`;
        let g = groups.get(key);
        if (!g) {
            g = { compression, password, files: [], dirs: [] };
            groups.set(key, g);
        }
        return g;
    };

    for (const it of items) {
        if (it.kind === 'keep') {
            kept.add(it.item);
            if (it.item.path !== it.path) {
                renames.push([it.item.path, it.path]);
            }
        } else if (it.kind === 'dir') {
            newDirs.add(it.path);
        } else {
            const o = it.options;
            group(o.compression, o.encrypt ? o.password : undefined).files.push(it);
        }
    }

    const srcDirs = new Set(srcItems.filter(i => i.dir).map(i => i.path));
    // Folders without anything inside need an entry of their own; others exist through their content
    const parents = new Set<string>();
    for (const i of items) {
        for (let p = i.path, cut = p.lastIndexOf('/'); cut > 0; p = p.slice(0, cut), cut = p.lastIndexOf('/')) {
            parents.add(p.slice(0, cut));
        }
    }
    const emptyDirs = items.filter(
        (i): i is Extract<WriteItem, { kind: 'dir' }> => i.kind === 'dir' && !srcDirs.has(i.path) && !parents.has(i.path),
    );
    if (emptyDirs.length) {
        (groups.values().next().value ?? group('normal', undefined)).dirs.push(...emptyDirs);
    }

    const deleteFiles = srcItems.filter(i => !i.dir && !kept.has(i)).map(i => i.path);
    const deleteDirs = [...srcDirs].filter(d => !newDirs.has(d));
    const renameSources = renames.map(r => r[0]);
    const deleteLate = deleteDirs.filter(d => renameSources.some(s => isInside(s, d)));
    const late = new Set(deleteLate);
    const deleteFirst = [...deleteFiles, ...deleteDirs.filter(d => !late.has(d))];

    // A rename onto a name that is still taken at that moment goes through a temporary name
    const busy = new Set([...renameSources, ...deleteLate]);
    const renamesBack: [string, string][] = [];
    const tag = crypto.randomBytes(4).toString('hex');
    const direct = renames.map(([from, to]): [string, string] => {
        if (!busy.has(to)) {
            return [from, to];
        }
        const tmp = `${to}.~tp${tag}`;
        renamesBack.push([tmp, to]);
        return [from, tmp];
    });

    return {
        deleteFirst,
        renames: direct,
        deleteLate,
        renamesBack,
        groups: [...groups.values()],
    };
}

/** Path inside the archive as a relative file system path; refuses ".." and absolute paths. */
function safeRelative(p: string): string {
    const parts = p.split('/');
    if (!p || parts.some(s => !s || s === '.' || s === '..') || /^[a-z]:/i.test(p)) {
        throw new Error(`"${p}" cannot be added: invalid path inside the archive.`);
    }
    // New entries pass through the file system, so they need names it accepts
    if (process.platform === 'win32' && parts.some(s => /[<>:"|?*\x00-\x1f]|[. ]$/.test(s))) {
        throw new Error(`"${p}" cannot be added: the name contains characters that Windows does not allow in file names.`);
    }
    return path.join(...parts);
}

/** Writes the content of a group to `dir`, with modification times. */
async function stage(g: AddGroup, dir: string): Promise<string[]> {
    const paths: string[] = [];
    for (const f of g.files) {
        const p = path.join(dir, safeRelative(f.path));
        await fsp.mkdir(path.dirname(p), { recursive: true });
        await fsp.writeFile(p, await f.data());
        await fsp.utimes(p, new Date(), new Date(f.mtime));
        paths.push(f.path);
    }
    for (const d of g.dirs) {
        const p = path.join(dir, safeRelative(d.path));
        await fsp.mkdir(p, { recursive: true });
        await fsp.utimes(p, new Date(), new Date(d.mtime));
        paths.push(d.path);
    }
    return paths;
}

async function exists(p: string): Promise<boolean> {
    return fsp.stat(p).then(
        () => true,
        () => false,
    );
}

/** Applies the new content to the archive file `target` (created if `source` is undefined). */
export async function updateArchive(
    archiver: CliArchiver,
    target: string,
    items: WriteItem[],
    source: ArchiveReader | undefined,
    options: ArchiveWriteOptions,
): Promise<void> {
    const plan = planUpdate(items, source);
    const unchanged =
        !plan.deleteFirst.length && !plan.renames.length && !plan.deleteLate.length && !plan.groups.length;
    if (source && unchanged) {
        return;
    }
    const temp = path.join(
        path.dirname(target),
        `.${path.basename(target)}.${crypto.randomBytes(4).toString('hex')}.tmp${archiver.extension}`,
    );
    const stageRoot = plan.groups.length ? await fsp.mkdtemp(path.join(os.tmpdir(), 'twin-pane-add-')) : undefined;
    const passwords: CliPasswords = { header: options.headerPassword, source: options.sourcePassword };
    try {
        if (source) {
            await fsp.copyFile(target, temp);
        }
        if (plan.deleteFirst.length) {
            await archiver.delete(temp, plan.deleteFirst, passwords);
        }
        if (plan.renames.length) {
            await archiver.rename(temp, plan.renames, passwords);
        }
        if (plan.deleteLate.length) {
            await archiver.delete(temp, plan.deleteLate, passwords);
        }
        if (plan.renamesBack.length) {
            await archiver.rename(temp, plan.renamesBack, passwords);
        }
        for (const [i, g] of plan.groups.entries()) {
            const dir = path.join(stageRoot!, String(i));
            const paths = await stage(g, dir);
            await archiver.add(temp, dir, paths, {
                compression: g.compression,
                password: g.password,
                headerPassword: options.headerPassword,
            });
        }
        if (!(await exists(temp))) {
            throw new Error(`${archiver.label} archives cannot be empty. Delete the archive file instead.`);
        }
        await verify(archiver, temp, items, passwords);
        await fsp.rename(temp, target);
    } catch (e) {
        await fsp.rm(temp, { force: true }).catch(() => undefined);
        throw e;
    } finally {
        if (stageRoot) {
            await fsp.rm(stageRoot, { recursive: true, force: true }).catch(() => undefined);
        }
    }
}

/**
 * The archivers silently ignore names that match nothing, so the result is compared with
 * what it should contain before it replaces the archive.
 */
async function verify(archiver: CliArchiver, archive: string, items: WriteItem[], passwords: CliPasswords): Promise<void> {
    const expected = new Set(items.filter(i => i.kind !== 'dir').map(i => i.path));
    const actual = new Set(await archiver.listFiles(archive, passwords));
    const missing = [...expected].filter(p => !actual.has(p));
    const extra = [...actual].filter(p => !expected.has(p));
    if (missing.length || extra.length) {
        const few = (l: string[]) => l.slice(0, 3).join(', ') + (l.length > 3 ? `, ... (${l.length})` : '');
        throw new Error(
            `${archiver.label}: the archive did not come out as expected, so it was left unchanged.` +
                (missing.length ? ` Missing: ${few(missing)}.` : '') +
                (extra.length ? ` Unexpected: ${few(extra)}.` : ''),
        );
    }
}

/** "2026-11-30 14:03:18.6925373" or "2026-11-30 14:03:18,123456789" (local time) in ms. */
export function parseLocalTime(s: string | undefined): number {
    const m = /(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)(?::(\d\d))?(?:[.,](\d+))?/.exec(s ?? '');
    if (!m) {
        return 0;
    }
    const ms = m[7] ? Math.floor(Number(('0.' + m[7]).slice(0, 5)) * 1000) : 0;
    return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0), ms).getTime();
}

/** Banners, archive properties, separators and progress lines: never part of a message. */
const NOISE =
    /^(7-Zip|RAR|UNRAR)\s+\d|^Copyright|^Scanning|^Open archive|^Listing archive|^Path =|^Type =|^-{2,}$|^\d+ (files?|folders?)\b|^(Errors|Warnings): \d+$|^(ERRORS|WARNINGS):$/i;
/** Lines that state the actual problem. */
const ERROR_LINE = /^(Open )?ERROR\b|^Fatal|^Can ?not |wrong password|password is incorrect/i;

/**
 * Last meaningful lines of a program's error output, for messages. If an error line would be
 * cut off, the lines starting at the first error line are kept instead.
 */
export function errorText(...outputs: string[]): string {
    const lines = outputs
        .join('\n')
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(l => l && !NOISE.test(l));
    const first = lines.findIndex(l => ERROR_LINE.test(l));
    const from = Math.max(0, lines.length - 4);
    const start = first >= 0 && first < from ? first : from;
    return lines.slice(start, start + 4).join(' ');
}
