// Shared helpers for all test areas.
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

/** Creates a fresh temporary folder; removed again by the returned cleanup function. */
export async function makeTempDir(prefix = 'twin-pane-'): Promise<{ dir: string; uri: vscode.Uri; cleanup: () => Promise<void> }> {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
    return {
        dir,
        uri: vscode.Uri.file(dir),
        cleanup: () => fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
    };
}

/**
 * Creates files and folders below `root`. Keys are relative paths ("/" separated);
 * a key ending with "/" is a folder, otherwise the value is the file content.
 */
export async function writeTree(root: string, tree: Record<string, string | Buffer>): Promise<void> {
    for (const [rel, content] of Object.entries(tree)) {
        const full = path.join(root, ...rel.split('/').filter(Boolean));
        if (rel.endsWith('/')) {
            await fsp.mkdir(full, { recursive: true });
        } else {
            await fsp.mkdir(path.dirname(full), { recursive: true });
            await fsp.writeFile(full, content);
        }
    }
}

/** Relative paths ("/" separated, folders with a trailing "/") of everything below `root`, sorted. */
export async function readTree(root: string): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string, prefix: string) => {
        for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
            if (e.isDirectory()) {
                out.push(prefix + e.name + '/');
                await walk(path.join(dir, e.name), prefix + e.name + '/');
            } else {
                out.push(prefix + e.name);
            }
        }
    };
    await walk(root, '');
    return out.sort();
}

/** Path of the 7-Zip console program, or undefined if it is not installed. */
export function findSevenZip(): string | undefined {
    return findProgram(['7z', '7zz', '7za'], [path.join(process.env['ProgramFiles'] ?? 'C:\\Program Files', '7-Zip')]);
}

/** Path of the RAR console program, or undefined if it is not installed. */
export function findRar(): string | undefined {
    return findProgram(['rar'], [path.join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'WinRAR')]);
}

function findProgram(names: string[], extraDirs: string[]): string | undefined {
    const dirs = [...(process.env['PATH'] ?? '').split(path.delimiter), ...extraDirs].filter(Boolean);
    const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
    for (const dir of dirs) {
        for (const name of names) {
            for (const ext of exts) {
                const full = path.join(dir, name + ext);
                if (fs.existsSync(full) && fs.statSync(full).isFile()) {
                    return full;
                }
            }
        }
    }
    return undefined;
}

/** Id of the extension under test ("publisher.name"), from its package.json (out/test -> root). */
export const EXTENSION_ID = (() => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
    return `${pkg.publisher}.${pkg.name}`;
})();

/** The extension under test, activated; its exports are the public TwinPaneApi. */
export async function activateExtension(): Promise<vscode.Extension<unknown>> {
    const ext = vscode.extensions.getExtension(EXTENSION_ID);
    if (!ext) {
        throw new Error(`Extension ${EXTENSION_ID} not found`);
    }
    await ext.activate();
    return ext;
}

/** Rejects if `p` resolves; returns the error otherwise. */
export async function rejects(p: Promise<unknown>): Promise<Error> {
    try {
        await p;
    } catch (e) {
        return e as Error;
    }
    throw new Error('Expected the promise to reject');
}
