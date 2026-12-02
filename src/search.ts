import * as vscode from 'vscode';
import * as path from 'path';
import * as u from './uriUtil';
import { fileSize, isRemote, largeFileLimit, listDir, readBytes } from './fsx';
import { showError } from './util';

const MAX_RESULTS = 10000;
const MAX_TEXT_FILE_SIZE = 50 * 1024 * 1024;

interface ResultItem extends vscode.QuickPickItem {
    uri: vscode.Uri;
}

/**
 * Far-style masks: "*.ts;*.json", "?" and "*" wildcards, case-insensitive.
 * A mask without wildcards matches as a substring of the name.
 */
export function compileMask(text: string): (name: string) => boolean {
    const parts = text
        .split(/[;,]/)
        .map(s => s.trim())
        .filter(Boolean)
        .map(p => (p === '*.*' ? '*' : /[*?]/.test(p) ? p : `*${p}*`));
    if (parts.length === 0) {
        return () => true;
    }
    const res = parts.map(p => {
        const src = p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
        return new RegExp(`^${src}$`, 'i');
    });
    return name => res.some(r => r.test(name));
}

async function containsText(uri: vscode.Uri, needle: string, caseSensitive: boolean): Promise<boolean> {
    const size = await fileSize(uri);
    // On a server every file is downloaded to be searched: large ones are left out, as asking
    // for each of them would make the search unusable
    const limit = isRemote(uri) ? largeFileLimit() : 0;
    if (size > MAX_TEXT_FILE_SIZE || (limit && size > limit)) {
        return false;
    }
    const buf = await readBytes(uri);
    const isUtf16 = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe;
    const content = buf.toString(isUtf16 ? 'utf16le' : 'utf8');
    return (caseSensitive ? content : content.toLowerCase()).includes(needle);
}

export interface SearchOptions {
    mask: string;
    text: string;
    caseSensitive: boolean;
}

/**
 * What to search: `items` are checked themselves (selected files), `dirs` are listed,
 * and with `recursive` their subfolders as well.
 */
export interface SearchScope {
    items: { uri: vscode.Uri; dir: boolean }[];
    dirs: vscode.Uri[];
    recursive: boolean;
}

/**
 * Searches the scope and shows results live in a QuickPick. `root` is the pane folder,
 * result locations are shown relative to it.
 * Resolves with the picked item, or undefined if the user dismissed the list.
 */
export function searchFiles(root: vscode.Uri, scope: SearchScope, opts: SearchOptions): Promise<vscode.Uri | undefined> {
    const matches = compileMask(opts.mask);
    const needle = opts.caseSensitive ? opts.text : opts.text.toLowerCase();
    const qp = vscode.window.createQuickPick<ResultItem>();
    qp.title = `Find "${opts.mask}"${opts.text ? ` containing "${opts.text}"` : ''} in ${u.displayPath(root)}`;
    qp.placeholder = 'Searching...';
    qp.matchOnDescription = true;
    qp.busy = true;

    const cts = new vscode.CancellationTokenSource();
    const results: ResultItem[] = [];
    let dirty = false;
    let currentDir = root;

    const publish = () => {
        const active = qp.activeItems;
        qp.items = results.slice();
        if (active.length) {
            qp.activeItems = active;
        }
    };
    const timer = setInterval(() => {
        if (dirty) {
            dirty = false;
            publish();
        }
        if (qp.busy) {
            qp.placeholder = `Searching ${u.displayPath(currentDir)}`;
        }
    }, 250);

    const relative = (dir: vscode.Uri) =>
        (root.scheme === 'file' ? path.relative(root.fsPath, dir.fsPath) : path.posix.relative(root.path, dir.path)) || '.';

    const check = async (name: string, uri: vscode.Uri, dir: boolean, parent: vscode.Uri): Promise<void> => {
        if (!matches(name)) {
            return;
        }
        if (needle) {
            if (dir) {
                return;
            }
            try {
                if (!(await containsText(uri, needle, opts.caseSensitive))) {
                    return;
                }
            } catch {
                return;
            }
        }
        results.push({
            label: `${dir ? '$(folder)' : '$(file)'} ${name}`,
            description: relative(parent),
            uri,
        });
        dirty = true;
    };

    const walk = async () => {
        for (const item of scope.items) {
            const parent = u.parentOf(item.uri) ?? root;
            await check(u.basename(item.uri), item.uri, item.dir, parent);
        }
        const queue: vscode.Uri[] = [...scope.dirs];
        for (let qi = 0; qi < queue.length; qi++) {
            if (cts.token.isCancellationRequested || results.length >= MAX_RESULTS) {
                return;
            }
            const dir = queue[qi];
            currentDir = dir;
            let items;
            try {
                items = await listDir(dir);
            } catch {
                continue; // access denied etc.
            }
            for (const item of items) {
                if (cts.token.isCancellationRequested) {
                    return;
                }
                const child = vscode.Uri.joinPath(dir, item.name);
                if (scope.recursive && item.dir && !item.link) {
                    queue.push(child);
                }
                await check(item.name, child, item.dir, dir);
            }
        }
    };

    return new Promise(resolve => {
        let finished = false;
        const finish = (r: vscode.Uri | undefined) => {
            if (finished) {
                return;
            }
            finished = true;
            clearInterval(timer);
            cts.cancel();
            resolve(r);
            qp.dispose();
        };
        qp.onDidAccept(() => finish(qp.activeItems[0]?.uri));
        qp.onDidHide(() => finish(undefined));
        qp.show();

        walk()
            .catch(showError)
            .finally(() => {
                if (finished) {
                    return;
                }
                clearInterval(timer);
                publish();
                qp.busy = false;
                const capped = results.length >= MAX_RESULTS ? ` (stopped at ${MAX_RESULTS})` : '';
                qp.placeholder = results.length ? `${results.length} found${capped} - type to filter` : 'Nothing found';
            });
    });
}
