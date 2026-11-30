import * as assert from 'assert';
import * as vscode from 'vscode';
import { ARCHIVE_SCHEME, archiveUri, innerParts, isArchiveUri, parseArchiveUri } from '../../archive/uri';

describe('archive/uri', () => {
    const zip = vscode.Uri.file('C:\\Data\\My Files\\Ärger & Co.zip');

    it('puts the archive file into a hex authority and the inner path into the path', () => {
        const uri = archiveUri(zip, '/folder/file.txt');
        assert.strictEqual(uri.scheme, ARCHIVE_SCHEME);
        assert.match(uri.authority, /^[0-9a-f]+$/);
        assert.strictEqual(uri.path, '/folder/file.txt');
    });

    it('defaults to the root and adds a missing leading slash', () => {
        assert.strictEqual(archiveUri(zip).path, '/');
        assert.strictEqual(archiveUri(zip, 'a/b').path, '/a/b');
    });

    it('round-trips file and inner path, including spaces and umlauts', () => {
        const parsed = parseArchiveUri(archiveUri(zip, '/ö/ü ß.txt'));
        assert.ok(parsed);
        assert.strictEqual(parsed.file.toString(), zip.toString());
        assert.strictEqual(parsed.file.fsPath, zip.fsPath);
        assert.strictEqual(parsed.path, '/ö/ü ß.txt');
    });

    it('survives a round-trip through the string form, which lower-cases the authority', () => {
        const uri = archiveUri(zip, '/x');
        const again = vscode.Uri.parse(uri.toString().replace(uri.authority, uri.authority.toUpperCase()));
        const parsed = parseArchiveUri(again);
        assert.ok(parsed);
        assert.strictEqual(parsed.file.fsPath, zip.fsPath);
    });

    it('supports nested archives (archive file is itself an archive URI)', () => {
        const inner = archiveUri(zip, '/nested/inner.zip');
        const nested = archiveUri(inner, '/deep.txt');
        const p1 = parseArchiveUri(nested);
        assert.ok(p1);
        assert.strictEqual(p1.path, '/deep.txt');
        assert.ok(isArchiveUri(p1.file));
        const p2 = parseArchiveUri(p1.file);
        assert.ok(p2);
        assert.strictEqual(p2.path, '/nested/inner.zip');
        assert.strictEqual(p2.file.fsPath, zip.fsPath);
    });

    it('works with joinPath and parent folders without special cases', () => {
        const root = archiveUri(zip);
        const child = vscode.Uri.joinPath(root, 'a', 'b.txt');
        assert.strictEqual(parseArchiveUri(child)?.path, '/a/b.txt');
        assert.strictEqual(parseArchiveUri(child)?.file.fsPath, zip.fsPath);
    });

    it('isArchiveUri checks only the scheme', () => {
        assert.ok(isArchiveUri(archiveUri(zip)));
        assert.ok(!isArchiveUri(zip));
        assert.ok(!isArchiveUri(vscode.Uri.parse('untitled:x')));
    });

    it('parseArchiveUri rejects other schemes and invalid authorities', () => {
        assert.strictEqual(parseArchiveUri(zip), undefined);
        assert.strictEqual(parseArchiveUri(vscode.Uri.parse('archive://not-hex/x')), undefined);
        assert.strictEqual(parseArchiveUri(vscode.Uri.from({ scheme: 'archive', authority: '', path: '/x' })), undefined);
    });

    it('parseArchiveUri rejects hex that does not decode to a URI with a scheme', () => {
        const authority = Buffer.from('no scheme here', 'utf8').toString('hex');
        assert.strictEqual(parseArchiveUri(vscode.Uri.from({ scheme: 'archive', authority, path: '/' })), undefined);
    });

    it('innerParts splits the path and drops empty and "." segments', () => {
        assert.deepStrictEqual(innerParts('/'), []);
        assert.deepStrictEqual(innerParts(''), []);
        assert.deepStrictEqual(innerParts('/a/b/c.txt'), ['a', 'b', 'c.txt']);
        assert.deepStrictEqual(innerParts('a//./b/'), ['a', 'b']);
        assert.deepStrictEqual(innerParts('/../x'), ['..', 'x']);
    });
});
