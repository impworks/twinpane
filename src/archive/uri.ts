import * as vscode from 'vscode';

/**
 * Archive contents are addressed as archive://<hex of the archive file URI>/path/inside.
 * The archive file goes into the authority so that the path is the plain path inside the
 * archive: parent folders, joinPath, basename and isRoot work without special cases.
 * Hex keeps the authority valid and survives VS Code lower-casing it.
 */
export const ARCHIVE_SCHEME = 'archive';

export function archiveUri(file: vscode.Uri, inner = '/'): vscode.Uri {
    return vscode.Uri.from({
        scheme: ARCHIVE_SCHEME,
        authority: Buffer.from(file.toString(), 'utf8').toString('hex'),
        path: inner.startsWith('/') ? inner : '/' + inner,
    });
}

export function isArchiveUri(uri: vscode.Uri): boolean {
    return uri.scheme === ARCHIVE_SCHEME;
}

/** The archive file and the path inside it ("/" for the root). */
export function parseArchiveUri(uri: vscode.Uri): { file: vscode.Uri; path: string } | undefined {
    if (uri.scheme !== ARCHIVE_SCHEME || !/^[0-9a-f]+$/i.test(uri.authority)) {
        return undefined;
    }
    try {
        const file = vscode.Uri.parse(Buffer.from(uri.authority, 'hex').toString('utf8'), true);
        return { file, path: uri.path || '/' };
    } catch {
        return undefined;
    }
}

/** Path segments inside the archive. */
export function innerParts(path: string): string[] {
    return path.split('/').filter(s => s && s !== '.');
}
