import * as vscode from 'vscode';

/**
 * Files on remote servers are addressed as twinpane-remote://<connection id>/absolute/path.
 * The id (lower-case hex) stays the same when a connection is renamed or changed, keeps host
 * and user name out of stored URIs (pane paths, editor tabs), and survives VS Code
 * lower-casing the authority. One scheme serves all connection types (SSH now, FTP later).
 */
export const REMOTE_SCHEME = 'twinpane-remote';

export function remoteUri(id: string, path = '/'): vscode.Uri {
    return vscode.Uri.from({ scheme: REMOTE_SCHEME, authority: id, path: path.startsWith('/') ? path : '/' + path });
}

export function isRemoteUri(uri: vscode.Uri): boolean {
    return uri.scheme === REMOTE_SCHEME;
}

/** The connection id of a remote URI. */
export function remoteId(uri: vscode.Uri): string | undefined {
    return isRemoteUri(uri) && uri.authority ? uri.authority.toLowerCase() : undefined;
}

/** Both URIs are on the same connection. */
export function sameRemote(a: vscode.Uri, b: vscode.Uri): boolean {
    const id = remoteId(a);
    return !!id && id === remoteId(b);
}

/** Connection names by id, for display and for typed paths; kept current by the connection store. */
const names = new Map<string, string>();

export function setRemoteNames(entries: Iterable<[string, string]>): void {
    names.clear();
    for (const [id, name] of entries) {
        names.set(id, name);
    }
}

export function remoteName(id: string): string | undefined {
    return names.get(id);
}

/** Connection id by name (case-insensitive). */
export function findRemoteByName(name: string): string | undefined {
    const want = name.toLowerCase();
    for (const [id, n] of names) {
        if (n.toLowerCase() === want) {
            return id;
        }
    }
    return undefined;
}

/** "name:/path" for a known connection, otherwise the URI. */
export function displayRemote(uri: vscode.Uri): string {
    const name = remoteName(remoteId(uri) ?? '');
    return name ? `${name}:${uri.path || '/'}` : uri.toString(true);
}

/**
 * Parses "name:/path" (as shown by displayRemote) for a known connection. Names have at
 * least two characters, so this never takes a Windows drive letter ("C:/x").
 */
export function parseRemoteInput(input: string): vscode.Uri | undefined {
    const m = /^([^:/\\]{2,}):([/\\].*)?$/.exec(input);
    const id = m && findRemoteByName(m[1]);
    return id ? remoteUri(id, (m[2] ?? '/').replace(/\\/g, '/')) : undefined;
}
