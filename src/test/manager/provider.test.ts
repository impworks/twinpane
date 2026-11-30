// ArchiveFileSystemProvider: directly on a test manager, and the one registered by the extension.
import * as assert from 'assert';
import * as vscode from 'vscode';
import * as path from 'path';
import { ArchiveRegistry } from '../../archives';
import { ArchiveFileSystemProvider, ArchiveManager } from '../../archive/manager';
import { archiveUri } from '../../archive/uri';
import { ZipFormat } from '../../archive/zip';
import { ZipArchive } from '../../archive/zipfile';
import { WriteItem } from '../../archive/types';
import { activateExtension, makeTempDir, rejects } from '../helpers';
import { FakeFormat, fakeListing, fe, fsCode, prompter, writeFake } from './fakeFormat';

async function makeZip(file: string, tree: Record<string, string>): Promise<vscode.Uri> {
    const items: WriteItem[] = Object.entries(tree).map(([p, c]) =>
        p.endsWith('/')
            ? { kind: 'dir', path: p.slice(0, -1), mtime: Date.now() }
            : { kind: 'new', path: p, mtime: Date.now(), data: async () => Buffer.from(c), options: { compression: 'normal', encrypt: false } },
    );
    const uri = vscode.Uri.file(file);
    await new ZipFormat().write(uri, items, undefined, {});
    return uri;
}

async function zipContent(file: string): Promise<Record<string, string>> {
    const z = await ZipArchive.open(file);
    const out: Record<string, string> = {};
    for (const i of z.items) {
        out[i.path] = i.dir ? '/' : (await z.read(i, undefined)).toString();
    }
    return out;
}

const text = (b: Uint8Array) => Buffer.from(b).toString();

describe('ArchiveFileSystemProvider', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let fake: FakeFormat;
    let mgr: ArchiveManager;
    let provider: ArchiveFileSystemProvider;

    beforeEach(async () => {
        tmp = await makeTempDir('tpc-provider-');
        fake = new FakeFormat();
        const reg = new ArchiveRegistry();
        reg.register(fake);
        reg.register(new FakeFormat({ id: 'ro', label: 'RO', extension: '.rofake', writable: false }));
        mgr = new ArchiveManager(reg);
        mgr.passwordPrompt = prompter().fn;
        provider = new ArchiveFileSystemProvider(mgr);
    });

    afterEach(async () => {
        mgr.dispose();
        await tmp.cleanup();
    });

    async function mk(name: string, entries = [fe('d/a.txt', 'A'), fe('b.txt', 'B')]): Promise<vscode.Uri> {
        const file = path.join(tmp.dir, name);
        await writeFake(file, { entries });
        return vscode.Uri.file(file);
    }
    const at = (file: vscode.Uri, inner = '/') => archiveUri(file, inner);

    it('shares the change event of the manager and has a no-op watch', () => {
        assert.strictEqual(provider.onDidChangeFile, mgr.onDidChangeFile);
        const w = provider.watch();
        assert.ok(w instanceof vscode.Disposable);
        w.dispose();
    });

    it('serves stat, readDirectory and readFile', async () => {
        const file = await mk('a.fake');
        assert.strictEqual((await provider.stat(at(file, '/d'))).type, vscode.FileType.Directory);
        assert.deepStrictEqual(await provider.readDirectory(at(file)), [
            ['d', vscode.FileType.Directory],
            ['b.txt', vscode.FileType.File],
        ]);
        assert.strictEqual(text(await provider.readFile(at(file, '/d/a.txt'))), 'A');
    });

    it('changes the archive with writeFile, createDirectory, delete, rename and copy', async () => {
        const file = await mk('a.fake');
        const events: vscode.FileChangeEvent[][] = [];
        const sub = provider.onDidChangeFile(e => events.push(e));
        try {
            await provider.writeFile(at(file, '/new.txt'), Buffer.from('N'), { create: true, overwrite: false });
            await provider.createDirectory(at(file, '/e/f'));
            await provider.copy(at(file, '/b.txt'), at(file, '/e/b.txt'), { overwrite: false });
            await provider.rename(at(file, '/d'), at(file, '/e/f/d'), { overwrite: false });
            await provider.delete(at(file, '/b.txt'), { recursive: false });
        } finally {
            sub.dispose();
        }
        assert.strictEqual(events.length, 5);
        assert.deepStrictEqual(await fakeListing(file.fsPath), {
            'new.txt': 'N',
            e: '/',
            'e/f': '/',
            'e/f/d': '/',
            'e/f/d/a.txt': 'A',
            'e/b.txt': 'B',
        });
    });

    it('passes file system errors through', async () => {
        const file = await mk('a.fake');
        assert.strictEqual(fsCode(await rejects(provider.stat(at(file, '/nope')))), 'FileNotFound');
        assert.strictEqual(fsCode(await rejects(provider.readFile(at(file, '/d')))), 'FileIsADirectory');
        assert.strictEqual(fsCode(await rejects(provider.readDirectory(at(file, '/b.txt')))), 'FileNotADirectory');
        assert.strictEqual(
            fsCode(await rejects(provider.writeFile(at(file, '/b.txt'), Buffer.from('x'), { create: true, overwrite: false }))),
            'FileExists',
        );
        assert.strictEqual(fsCode(await rejects(provider.delete(at(file), { recursive: true }))), 'NoPermissions');
        assert.strictEqual(fsCode(await rejects(provider.rename(at(file, '/b.txt'), at(file, '/d'), { overwrite: false }))), 'FileExists');
        assert.strictEqual(fsCode(await rejects(provider.copy(at(file, '/x'), at(file, '/y'), { overwrite: false }))), 'FileNotFound');
        assert.strictEqual(fsCode(await rejects(provider.createDirectory(at(file, '/b.txt')))), 'FileExists');
    });

    it('reports read-only formats as read-only and refuses changes', async () => {
        const file = path.join(tmp.dir, 'r.rofake');
        await writeFake(file, { entries: [fe('x', 'x')] });
        const u = vscode.Uri.file(file);
        assert.strictEqual((await provider.stat(at(u, '/x'))).permissions, vscode.FilePermission.Readonly);
        const e = await rejects(provider.writeFile(at(u, '/x'), Buffer.from('y'), { create: true, overwrite: true }));
        assert.strictEqual(e.message, 'RO archives cannot be changed.');
    });

    it('turns a cancelled password prompt into NoPermissions and stays quiet afterwards', async () => {
        const file = await mk('e.fake', [fe('s.txt', 'secret', { password: 'pw' })]);
        const p1 = prompter(undefined);
        mgr.passwordPrompt = p1.fn;
        const e = await rejects(provider.readFile(at(file, '/s.txt')));
        assert.strictEqual(fsCode(e), 'NoPermissions');
        assert.match(e.message, /No password was entered/);
        // Reads through the provider are not explicit: no new prompt
        assert.strictEqual(fsCode(await rejects(provider.readFile(at(file, '/s.txt')))), 'NoPermissions');
        assert.strictEqual(p1.calls.length, 1);
        assert.ok(await provider.stat(at(file, '/s.txt')));
        // Saving is explicit: asks again
        const p2 = prompter('pw');
        mgr.passwordPrompt = p2.fn;
        await provider.writeFile(at(file, '/s.txt'), Buffer.from('changed'), { create: false, overwrite: true });
        assert.strictEqual(p2.calls.length, 1);
        assert.strictEqual(text(await provider.readFile(at(file, '/s.txt'))), 'changed');
    });
});

describe('archive:// served by the activated extension', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;

    before(async () => {
        await activateExtension();
    });

    beforeEach(async () => {
        tmp = await makeTempDir('tpc-provider-ext-');
    });

    afterEach(async () => {
        await tmp.cleanup();
    });

    it('registers a writable archive scheme', async () => {
        // The registration reaches workspace.fs asynchronously, shortly after activation
        const deadline = Date.now() + 5000;
        while (vscode.workspace.fs.isWritableFileSystem('archive') === undefined && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 50));
        }
        assert.strictEqual(vscode.workspace.fs.isWritableFileSystem('archive'), true);
    });

    it('reads a ZIP through vscode.workspace.fs', async () => {
        const file = await makeZip(path.join(tmp.dir, 'r.zip'), { 'dir/': '', 'dir/a.txt': 'alpha', 'b.txt': 'beta' });
        const root = archiveUri(file);
        const list = await vscode.workspace.fs.readDirectory(root);
        assert.deepStrictEqual(list.sort(), [
            ['b.txt', vscode.FileType.File],
            ['dir', vscode.FileType.Directory],
        ]);
        const st = await vscode.workspace.fs.stat(vscode.Uri.joinPath(root, 'b.txt'));
        assert.strictEqual(st.type, vscode.FileType.File);
        assert.strictEqual(st.size, 4);
        assert.strictEqual(text(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(root, 'dir', 'a.txt'))), 'alpha');
        const err = await rejects(Promise.resolve(vscode.workspace.fs.stat(vscode.Uri.joinPath(root, 'missing.txt'))));
        assert.strictEqual(fsCode(err), 'FileNotFound');
    });

    it('changes a ZIP through vscode.workspace.fs', async () => {
        const file = await makeZip(path.join(tmp.dir, 'w.zip'), { 'dir/': '', 'dir/a.txt': 'alpha', 'b.txt': 'beta', 'old.txt': 'old' });
        const root = archiveUri(file);
        const u = (...p: string[]) => vscode.Uri.joinPath(root, ...p);
        await vscode.workspace.fs.writeFile(u('new.txt'), Buffer.from('new content'));
        await vscode.workspace.fs.writeFile(u('b.txt'), Buffer.from('beta 2'));
        await vscode.workspace.fs.createDirectory(u('made', 'here'));
        await vscode.workspace.fs.copy(u('dir'), u('made', 'dir copy'));
        await vscode.workspace.fs.rename(u('old.txt'), u('made', 'renamed.txt'));
        await vscode.workspace.fs.delete(u('dir'), { recursive: true });
        assert.deepStrictEqual(await zipContent(file.fsPath), {
            'b.txt': 'beta 2',
            'new.txt': 'new content',
            made: '/',
            'made/here': '/',
            'made/dir copy': '/',
            'made/dir copy/a.txt': 'alpha',
            'made/renamed.txt': 'old',
        });
        assert.strictEqual(text(await vscode.workspace.fs.readFile(u('made', 'dir copy', 'a.txt'))), 'alpha');
    });

    it('serves formats registered through the extension API', async () => {
        const ext = await activateExtension();
        const api = ext.exports as { registerArchiveFormat(f: FakeFormat): vscode.Disposable };
        const fmt = new FakeFormat({ id: 'apifake', extension: '.apifake', writable: false });
        const reg = api.registerArchiveFormat(fmt);
        try {
            const file = path.join(tmp.dir, 'x.apifake');
            await writeFake(file, { entries: [fe('inside.txt', 'from api format')] });
            const u = archiveUri(vscode.Uri.file(file), '/inside.txt');
            assert.strictEqual(text(await vscode.workspace.fs.readFile(u)), 'from api format');
            assert.strictEqual((await vscode.workspace.fs.stat(u)).permissions, vscode.FilePermission.Readonly);
        } finally {
            reg.dispose();
        }
    });
});
