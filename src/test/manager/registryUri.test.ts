import * as assert from 'assert';
import * as vscode from 'vscode';
import { ArchiveRegistry } from '../../archives';
import { readOnlyMessage } from '../../archive/manager';
import { ARCHIVE_SCHEME, archiveUri, innerParts, isArchiveUri, parseArchiveUri } from '../../archive/uri';
import { FakeFormat } from './fakeFormat';

describe('ArchiveRegistry', () => {
    it('finds formats by file and by id, in registration order', () => {
        const reg = new ArchiveRegistry();
        const a = new FakeFormat({ id: 'a', extension: '.aa' });
        const b = new FakeFormat({ id: 'b', extension: '.bb' });
        const a2 = new FakeFormat({ id: 'a2', extension: '.aa' });
        reg.register(a);
        reg.register(b);
        reg.register(a2);
        assert.strictEqual(reg.find(vscode.Uri.file('C:/x/file.aa')), a);
        assert.strictEqual(reg.find(vscode.Uri.file('C:/x/FILE.BB')), b);
        assert.strictEqual(reg.find(vscode.Uri.file('C:/x/file.cc')), undefined);
        assert.strictEqual(reg.byId('b'), b);
        assert.strictEqual(reg.byId('a2'), a2);
        assert.strictEqual(reg.byId('zz'), undefined);
    });

    it('dispose of the registration removes the format, twice is harmless', () => {
        const reg = new ArchiveRegistry();
        const a = new FakeFormat({ id: 'a', extension: '.aa' });
        const a2 = new FakeFormat({ id: 'a2', extension: '.aa' });
        const da = reg.register(a);
        reg.register(a2);
        da.dispose();
        assert.strictEqual(reg.find(vscode.Uri.file('C:/x/file.aa')), a2);
        assert.strictEqual(reg.byId('a'), undefined);
        da.dispose();
        assert.strictEqual(reg.byId('a2'), a2);
    });

    it('writable() lists formats with write, creatable() also those with writeUnavailable', () => {
        const reg = new ArchiveRegistry();
        const w = new FakeFormat({ id: 'w', extension: '.w' });
        const ro = new FakeFormat({ id: 'ro', extension: '.ro', writable: false });
        const missing = new FakeFormat({ id: 'm', extension: '.m', writable: false, writeUnavailable: 'Install X.' });
        reg.register(w);
        reg.register(ro);
        reg.register(missing);
        assert.deepStrictEqual(
            reg.writable().map(f => f.id),
            ['w'],
        );
        assert.deepStrictEqual(
            reg.creatable().map(f => f.id),
            ['w', 'm'],
        );
    });

    it('writable() follows formats whose write appears or disappears later', () => {
        const reg = new ArchiveRegistry();
        const f = new FakeFormat({ id: 'f', extension: '.f', writable: false });
        reg.register(f);
        assert.deepStrictEqual(reg.writable(), []);
        f.write = async () => undefined;
        assert.deepStrictEqual(reg.writable(), [f]);
    });

    it('an empty registry finds nothing', () => {
        const reg = new ArchiveRegistry();
        assert.strictEqual(reg.find(vscode.Uri.file('C:/a.zip')), undefined);
        assert.deepStrictEqual(reg.writable(), []);
        assert.deepStrictEqual(reg.creatable(), []);
    });
});

describe('readOnlyMessage', () => {
    it('uses writeUnavailable when set', () => {
        assert.strictEqual(readOnlyMessage(new FakeFormat({ writable: false, writeUnavailable: 'Install 7-Zip.' })), 'Install 7-Zip.');
    });
    it('falls back to a generic text with the label', () => {
        assert.strictEqual(readOnlyMessage(new FakeFormat({ label: 'ISO', writable: false })), 'ISO archives cannot be changed.');
    });
});

describe('archive uri', () => {
    const file = vscode.Uri.file('C:\\Temp\\Some Folder\\Ärchiv #1.zip');

    it('round-trips the archive file and the inner path', () => {
        const u = archiveUri(file, '/a/b c/ü.txt');
        assert.strictEqual(u.scheme, ARCHIVE_SCHEME);
        assert.ok(isArchiveUri(u));
        assert.match(u.authority, /^[0-9a-f]+$/);
        const p = parseArchiveUri(u)!;
        assert.strictEqual(p.file.toString(), file.toString());
        assert.strictEqual(p.file.fsPath, file.fsPath);
        assert.strictEqual(p.path, '/a/b c/ü.txt');
    });

    it('defaults to the root and adds a missing leading slash', () => {
        assert.strictEqual(archiveUri(file).path, '/');
        assert.strictEqual(archiveUri(file, 'x/y').path, '/x/y');
    });

    it('survives a string round trip and joinPath / parent operations', () => {
        const u = vscode.Uri.parse(archiveUri(file, '/dir/f.txt').toString());
        assert.strictEqual(parseArchiveUri(u)!.file.fsPath, file.fsPath);
        const joined = vscode.Uri.joinPath(archiveUri(file), 'dir', 'f.txt');
        assert.strictEqual(parseArchiveUri(joined)!.path, '/dir/f.txt');
        const parent = vscode.Uri.joinPath(joined, '..');
        assert.strictEqual(parseArchiveUri(parent)!.path, '/dir');
    });

    it('accepts an upper-case hex authority', () => {
        const u = archiveUri(file, '/x');
        const upper = u.with({ authority: u.authority.toUpperCase() });
        assert.strictEqual(parseArchiveUri(upper)!.file.fsPath, file.fsPath);
    });

    it('an empty path means the root', () => {
        const u = vscode.Uri.from({ scheme: ARCHIVE_SCHEME, authority: archiveUri(file).authority, path: '' });
        assert.strictEqual(parseArchiveUri(u)!.path, '/');
    });

    it('rejects other schemes, non-hex and undecodable authorities', () => {
        assert.strictEqual(isArchiveUri(file), false);
        assert.strictEqual(parseArchiveUri(file), undefined);
        assert.strictEqual(parseArchiveUri(vscode.Uri.from({ scheme: ARCHIVE_SCHEME, authority: 'xyz', path: '/' })), undefined);
        assert.strictEqual(parseArchiveUri(vscode.Uri.from({ scheme: ARCHIVE_SCHEME, authority: '', path: '/' })), undefined);
        // hex of "no scheme here": strict parsing fails
        const hex = Buffer.from('no scheme here').toString('hex');
        assert.strictEqual(parseArchiveUri(vscode.Uri.from({ scheme: ARCHIVE_SCHEME, authority: hex, path: '/' })), undefined);
    });

    it('innerParts drops empty and "." segments', () => {
        assert.deepStrictEqual(innerParts('/'), []);
        assert.deepStrictEqual(innerParts(''), []);
        assert.deepStrictEqual(innerParts('/a/b'), ['a', 'b']);
        assert.deepStrictEqual(innerParts('a//./b/'), ['a', 'b']);
        assert.deepStrictEqual(innerParts('./x/./'), ['x']);
        // ".." is kept, it is a name inside the archive here
        assert.deepStrictEqual(innerParts('a/../b'), ['a', '..', 'b']);
    });
});
