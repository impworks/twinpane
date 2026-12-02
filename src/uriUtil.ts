import * as vscode from 'vscode';
import * as path from 'path';
import { parseArchiveUri } from './archive/uri';
import { displayRemote, isRemoteUri, parseRemoteInput } from './remote/uri';

const DRIVE_ROOT = /^\/[a-zA-Z]:\/?$/;
const CASE_INSENSITIVE_FS = process.platform !== 'linux';

export function isRoot(uri: vscode.Uri): boolean {
    const p = uri.path;
    return p === '' || p === '/' || (uri.scheme === 'file' && DRIVE_ROOT.test(p));
}

/** Parent folder, or undefined at the root of a drive / file system. */
export function parentOf(uri: vscode.Uri): vscode.Uri | undefined {
    if (isRoot(uri)) {
        return undefined;
    }
    let p = path.posix.dirname(uri.path.replace(/\/+$/, ''));
    if (/^\/[a-zA-Z]:$/.test(p)) {
        p += '/'; // "c:" alone would mean "current dir on drive C"
    }
    return uri.with({ path: p });
}

export function basename(uri: vscode.Uri): string {
    return path.posix.basename(uri.path.replace(/\/+$/, ''));
}

/** File system path, URI, "C:\x\file.zip > /inner/path" for archive contents, "server:/path" for remote files. */
export function displayPath(uri: vscode.Uri): string {
    const archive = parseArchiveUri(uri);
    if (archive) {
        return `${displayPath(archive.file)} > ${archive.path}`;
    }
    if (isRemoteUri(uri)) {
        return displayRemote(uri);
    }
    return uri.scheme === 'file' ? uri.fsPath : uri.toString(true);
}

/** displayPath of a folder; folders inside archives get a trailing slash. */
export function displayDir(uri: vscode.Uri): string {
    const s = displayPath(uri);
    return parseArchiveUri(uri) && !s.endsWith('/') ? s + '/' : s;
}

/**
 * Interprets user input as an absolute path, a URI (scheme://...), a remote path
 * ("server:/path") or a path relative to `base`.
 * "\" separates folders like "/" on every platform (as in relative paths), also on Linux and
 * macOS, where it would otherwise be a valid character in names.
 */
export function parseUserPath(input: string, base: vscode.Uri): vscode.Uri {
    let s = input.trim();
    if (/^[a-zA-Z][\w+.-]+:\/\//.test(s)) {
        return vscode.Uri.parse(s);
    }
    // "server:/path", and on a remote server "/path" is absolute on that server
    const remote = parseRemoteInput(s);
    if (remote) {
        return remote;
    }
    if (isRemoteUri(base) && /^[\\/]/.test(s)) {
        return base.with({ path: path.posix.normalize(s.replace(/\\/g, '/')) });
    }
    if (process.platform !== 'win32') {
        s = s.replace(/\\/g, '/');
    }
    if (path.isAbsolute(s)) {
        return vscode.Uri.file(s);
    }
    return vscode.Uri.joinPath(base, s.replace(/\\/g, '/'));
}

function key(uri: vscode.Uri): string {
    let p = uri.path.replace(/\/+$/, '');
    if (uri.scheme === 'file' && CASE_INSENSITIVE_FS) {
        p = p.toLowerCase();
    }
    return `${uri.scheme}://${uri.authority.toLowerCase()}${p}`;
}

export function isSame(a: vscode.Uri, b: vscode.Uri): boolean {
    return key(a) === key(b);
}

export function isInside(child: vscode.Uri, parent: vscode.Uri): boolean {
    return key(child).startsWith(key(parent) + '/');
}
