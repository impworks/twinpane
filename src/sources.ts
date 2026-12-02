import * as vscode from 'vscode';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { formatBytes, withTimeout } from './util';

/** An entry of the Alt+F1 popup. Selecting it navigates the pane to `uri`. */
export interface SourceItem {
    label: string;
    description?: string;
    /** Also used to highlight the source the pane is in, as its root. */
    uri: vscode.Uri;
    /** Where to go when picked, if not `uri` - e.g. the home folder on a server, known after connecting. */
    resolve?(): Promise<vscode.Uri>;
}

/**
 * Contributes a group of entries to the Alt+F1 popup. Anything that can be browsed
 * (processes, SFTP, FTP, network shares) should be exposed as a vscode.FileSystemProvider
 * with its own URI scheme, and a SourceProvider returning the entry points into it.
 */
export interface SourceProvider {
    readonly id: string;
    readonly label: string;
    getItems(): Promise<SourceItem[]>;
}

export interface SourceGroup {
    label: string;
    items: SourceItem[];
}

export class SourceRegistry {
    private readonly providers: SourceProvider[] = [];

    register(provider: SourceProvider): vscode.Disposable {
        this.providers.push(provider);
        return new vscode.Disposable(() => {
            const i = this.providers.indexOf(provider);
            if (i >= 0) {
                this.providers.splice(i, 1);
            }
        });
    }

    async getGroups(): Promise<SourceGroup[]> {
        const groups = await Promise.all(
            this.providers.map(async p => {
                try {
                    return { label: p.label, items: await p.getItems() };
                } catch {
                    return { label: p.label, items: [] };
                }
            }),
        );
        return groups.filter(g => g.items.length > 0);
    }
}

async function exists(p: string): Promise<boolean> {
    try {
        await fsp.access(p);
        return true;
    } catch {
        return false;
    }
}

async function describeVolume(root: string): Promise<string | undefined> {
    try {
        const s = await withTimeout(fsp.statfs(root), 1500);
        if (!s) {
            return undefined;
        }
        return `${formatBytes(s.blocks * s.bsize)}, ${formatBytes(s.bavail * s.bsize)} free`;
    } catch {
        return undefined;
    }
}

export class DrivesSourceProvider implements SourceProvider {
    readonly id = 'drives';
    readonly label = 'Drives';

    async getItems(): Promise<SourceItem[]> {
        let roots: string[];
        if (process.platform === 'win32') {
            const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
            const found = await Promise.all(
                letters.map(async l => ((await withTimeout(exists(`${l}:\\`), 1500)) ? `${l}:\\` : undefined)),
            );
            roots = found.filter((r): r is string => !!r);
        } else {
            roots = ['/'];
            const mountDirs = process.platform === 'darwin' ? ['/Volumes'] : ['/mnt', `/media/${os.userInfo().username}`];
            for (const dir of mountDirs) {
                try {
                    for (const name of await fsp.readdir(dir)) {
                        roots.push(path.join(dir, name));
                    }
                } catch {
                    // not present
                }
            }
        }
        return Promise.all(
            roots.map(async root => ({
                label: process.platform === 'win32' ? root.slice(0, 2) : root,
                description: await describeVolume(root),
                uri: vscode.Uri.file(root),
            })),
        );
    }
}

export class PlacesSourceProvider implements SourceProvider {
    readonly id = 'places';
    readonly label = 'Places';

    async getItems(): Promise<SourceItem[]> {
        const items: SourceItem[] = [{ label: 'Home', description: os.homedir(), uri: vscode.Uri.file(os.homedir()) }];
        for (const f of vscode.workspace.workspaceFolders ?? []) {
            items.push({ label: f.name, description: 'Workspace folder', uri: f.uri });
        }
        return items;
    }
}
