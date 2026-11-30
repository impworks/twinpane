// Helpers for the "fs" test area (not a test file itself).
import * as vscode from 'vscode';
import { ArchiveRegistry } from '../../archives';
import { ArchiveFileSystemProvider, ArchiveManager } from '../../archive/manager';
import { ZipFormat } from '../../archive/zip';
import { archiveUri } from '../../archive/uri';

let shared: ArchiveManager | undefined;

/**
 * One ArchiveManager (ZIP only) for the whole test run, also registered as the
 * archive:// file system provider, so vscode.workspace.fs reaches the same in-memory state
 * as fsops (the extension itself is not activated in this area).
 */
export function testArchives(): ArchiveManager {
    if (!shared) {
        const formats = new ArchiveRegistry();
        formats.register(new ZipFormat());
        shared = new ArchiveManager(formats);
        ArchiveFileSystemProvider.register(shared);
    }
    return shared;
}

/** A fresh manager that is not registered, to look at what is really written on disk. */
export function freshArchives(): ArchiveManager {
    const formats = new ArchiveRegistry();
    formats.register(new ZipFormat());
    return new ArchiveManager(formats);
}

/**
 * Creates a ZIP file with the given entries (keys ending with "/" are folders) through the
 * shared manager, and returns the archive:// root URI.
 */
export async function makeZip(file: vscode.Uri, tree: Record<string, string>, mtime?: number): Promise<vscode.Uri> {
    const archives = testArchives();
    await archives.batch(async () => {
        archives.create(file, new ZipFormat());
        for (const [rel, content] of Object.entries(tree)) {
            const uri = archiveUri(file, rel);
            if (rel.endsWith('/')) {
                await archives.createDirectory(uri);
            } else {
                await archives.writeFile(uri, Buffer.from(content), { create: true, overwrite: true }, mtime);
            }
        }
    });
    return archiveUri(file);
}

/** Sorted relative paths in an archive (folders with a trailing "/"), read with a fresh manager. */
export async function zipTree(file: vscode.Uri): Promise<string[]> {
    const m = freshArchives();
    try {
        const out: string[] = [];
        const walk = async (uri: vscode.Uri, prefix: string) => {
            for (const [name, type] of await m.readDirectory(uri)) {
                if (type & vscode.FileType.Directory) {
                    out.push(prefix + name + '/');
                    await walk(vscode.Uri.joinPath(uri, name), prefix + name + '/');
                } else {
                    out.push(prefix + name);
                }
            }
        };
        await walk(archiveUri(file), '');
        return out.sort();
    } finally {
        m.dispose();
    }
}

/** Content of one entry, read with a fresh manager. */
export async function zipRead(file: vscode.Uri, inner: string): Promise<string> {
    const m = freshArchives();
    try {
        return (await m.readFile(archiveUri(file, inner))).toString();
    } finally {
        m.dispose();
    }
}

export interface ProgressLog {
    progress: vscode.Progress<{ message?: string; increment?: number }>;
    messages: string[];
    increments: number[];
}

export function progressLog(): ProgressLog {
    const messages: string[] = [];
    const increments: number[] = [];
    return {
        messages,
        increments,
        progress: {
            report(v) {
                if (v.message !== undefined) {
                    messages.push(v.message);
                }
                if (v.increment !== undefined) {
                    increments.push(v.increment);
                }
            },
        },
    };
}

export function token(cancelled = false): vscode.CancellationToken {
    const cts = new vscode.CancellationTokenSource();
    if (cancelled) {
        cts.cancel();
    }
    return cts.token;
}
