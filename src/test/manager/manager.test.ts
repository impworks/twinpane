// ArchiveManager tests with a recording fake format (see fakeFormat.ts).
import * as assert from 'assert';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { ArchiveRegistry } from '../../archives';
import { ArchiveManager } from '../../archive/manager';
import { archiveUri } from '../../archive/uri';
import { Cancelled } from '../../util';
import { makeTempDir, rejects } from '../helpers';
import { FakeContent, FakeEntry, FakeFormat, FakeReader, fakeListing, fd, fe, fsCode, prompter, readFake, sleep, writeFake } from './fakeFormat';

const BASIC: FakeEntry[] = [fd('dir'), fe('dir/a.txt', 'A'), fe('top.txt', 'top text'), fe('implicit/sub/deep.txt', 'deep')];

describe('ArchiveManager (fake format)', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let fake: FakeFormat;
    let ro: FakeFormat;
    let unavailable: FakeFormat;
    let reg: ArchiveRegistry;
    let mgr: ArchiveManager;

    beforeEach(async () => {
        tmp = await makeTempDir('tpc-manager-');
        fake = new FakeFormat();
        ro = new FakeFormat({ id: 'ro', label: 'RO', extension: '.rofake', writable: false });
        unavailable = new FakeFormat({ id: 'na', label: 'NA', extension: '.nafake', writable: false, writeUnavailable: 'Install the NA tool.' });
        reg = new ArchiveRegistry();
        reg.register(fake);
        reg.register(ro);
        reg.register(unavailable);
        mgr = new ArchiveManager(reg);
    });

    afterEach(async () => {
        mgr.dispose();
        await tmp.cleanup();
    });

    async function mk(name: string, content: FakeContent | FakeEntry[] = BASIC): Promise<vscode.Uri> {
        const file = path.join(tmp.dir, name);
        await writeFake(file, Array.isArray(content) ? { entries: content } : content);
        return vscode.Uri.file(file);
    }
    const at = (file: vscode.Uri, inner = '/') => archiveUri(file, inner);
    const text = (b: Uint8Array) => Buffer.from(b).toString();
    const kinds = (i: number) => fake.writes[i].items.map(x => `${x.kind}:${x.path}`);
    const names = async (u: vscode.Uri) => (await mgr.readDirectory(u)).map(([n, t]) => `${n}${t === vscode.FileType.Directory ? '/' : ''}`).sort();

    // ------------------------------------------------------------------ open

    describe('open', () => {
        it('returns the archive info of a plain archive', async () => {
            const file = await mk('a.fake');
            const info = await mgr.open(file);
            assert.strictEqual(info.file.fsPath, file.fsPath);
            assert.strictEqual(info.format, fake);
            assert.strictEqual(info.encrypted, false);
            assert.strictEqual(info.headerEncrypted, false);
            assert.strictEqual(info.password, undefined);
            assert.deepStrictEqual(fake.opens, [undefined]);
        });

        it('caches the opened archive', async () => {
            const file = await mk('a.fake');
            const a = await mgr.open(file);
            const b = await mgr.open(file);
            await mgr.readDirectory(at(file));
            assert.strictEqual(a, b);
            assert.strictEqual(fake.opens.length, 1);
        });

        it('treats file names case-insensitively on Windows and macOS', async function () {
            if (process.platform === 'linux') {
                this.skip();
            }
            const file = await mk('Case.fake');
            const a = await mgr.open(file);
            const b = await mgr.open(vscode.Uri.file(file.fsPath.toUpperCase()));
            assert.strictEqual(a, b);
        });

        it('throws FileNotFound for a missing archive file', async () => {
            const e = await rejects(mgr.open(vscode.Uri.file(path.join(tmp.dir, 'missing.fake'))));
            assert.strictEqual(fsCode(e), 'FileNotFound');
        });

        it('rejects files no format can open', async () => {
            const file = vscode.Uri.file(path.join(tmp.dir, 'plain.txt'));
            await fsp.writeFile(file.fsPath, 'x');
            const e = await rejects(mgr.open(file));
            assert.match(e.message, /"plain\.txt" is not a supported archive/);
        });

        it('rejects archives that are not on the local file system (no nested archives)', async () => {
            const outer = await mk('outer.fake', [fe('inner.fake', JSON.stringify({ entries: [] }))]);
            let e = await rejects(mgr.open(at(outer, '/inner.fake')));
            assert.match(e.message, /Only archives on the local file system/);
            e = await rejects(mgr.readDirectory(archiveUri(at(outer, '/inner.fake'))));
            assert.match(e.message, /Only archives on the local file system/);
            e = await rejects(mgr.open(vscode.Uri.parse('untitled:x.fake')));
            assert.match(e.message, /Only archives on the local file system/);
        });

        it('passes errors of the format through and does not cache the failure', async () => {
            const file = vscode.Uri.file(path.join(tmp.dir, 'broken.fake'));
            await fsp.writeFile(file.fsPath, 'not json');
            await rejects(mgr.open(file));
            await writeFake(file.fsPath, { entries: [fe('ok.txt', 'ok')] });
            assert.deepStrictEqual(await names(at(file)), ['ok.txt']);
        });

        it('does not look at the file again within a second', async () => {
            const file = await mk('a.fake');
            await mgr.open(file);
            await writeFake(file.fsPath, { entries: [fe('other.txt', 'changed on disk')] });
            assert.deepStrictEqual(await names(at(file)), ['dir/', 'implicit/', 'top.txt']);
            assert.strictEqual(fake.opens.length, 1);
        });

        it('reloads the archive when the file changed on disk and disposes the old reader', async () => {
            const file = await mk('a.fake');
            const info = await mgr.open(file);
            await writeFake(file.fsPath, { entries: [fe('other.txt', 'changed on disk')] });
            await sleep(1100);
            assert.deepStrictEqual(await names(at(file)), ['other.txt']);
            assert.strictEqual(text(await mgr.readFile(at(file, '/other.txt'))), 'changed on disk');
            assert.strictEqual(fake.opens.length, 2);
            assert.strictEqual(fake.disposed, 1);
            // Same model object, updated in place
            assert.strictEqual(await mgr.open(file), info);
        });

        it('does not reopen an unchanged file after the recheck interval', async () => {
            const file = await mk('a.fake');
            await mgr.open(file);
            await sleep(1100);
            await mgr.readDirectory(at(file));
            assert.strictEqual(fake.opens.length, 1);
        });

        it('forgets an archive whose file was deleted', async () => {
            const file = await mk('a.fake');
            await mgr.open(file);
            await fsp.rm(file.fsPath);
            await sleep(1100);
            assert.strictEqual(fsCode(await rejects(mgr.stat(at(file, '/top.txt')))), 'FileNotFound');
            await writeFake(file.fsPath, { entries: [fe('new.txt', 'n')] });
            assert.deepStrictEqual(await names(at(file)), ['new.txt']);
        });

        it('does not reload while the archive has unwritten changes', async () => {
            const file = await mk('a.fake');
            await mgr.batch(async () => {
                await mgr.writeFile(at(file, '/mine.txt'), Buffer.from('m'), { create: true, overwrite: false });
                await writeFake(file.fsPath, { entries: [fe('theirs.txt', 't')] });
                await sleep(1100);
                assert.ok((await names(at(file))).includes('mine.txt'));
                assert.strictEqual(fake.opens.length, 1);
            });
        });
    });

    // ------------------------------------------------------------- reading

    describe('stat / readDirectory / readFile', () => {
        it('lists folders, including folders without an entry of their own', async () => {
            const file = await mk('a.fake');
            assert.deepStrictEqual(await names(at(file)), ['dir/', 'implicit/', 'top.txt']);
            assert.deepStrictEqual(await names(at(file, '/dir')), ['a.txt']);
            assert.deepStrictEqual(await names(at(file, '/implicit')), ['sub/']);
            assert.deepStrictEqual(await names(at(file, '/implicit/sub')), ['deep.txt']);
        });

        it('normalizes "." and empty path segments', async () => {
            const file = await mk('a.fake');
            assert.strictEqual(text(await mgr.readFile(at(file, '/./implicit//sub/./deep.txt'))), 'deep');
        });

        it('stats files and folders', async () => {
            const file = await mk('a.fake');
            const f = await mgr.stat(at(file, '/top.txt'));
            assert.strictEqual(f.type, vscode.FileType.File);
            assert.strictEqual(f.size, 8);
            assert.strictEqual(f.mtime, 1_600_000_000_000);
            assert.strictEqual(f.ctime, f.mtime);
            assert.strictEqual(f.permissions, undefined);
            const d = await mgr.stat(at(file, '/dir'));
            assert.strictEqual(d.type, vscode.FileType.Directory);
            assert.strictEqual(d.size, 0);
            assert.strictEqual(d.mtime, 1_500_000_000_000);
            const root = await mgr.stat(at(file));
            assert.strictEqual(root.type, vscode.FileType.Directory);
            // Implicit folders take the time of the archive file
            const implicit = await mgr.stat(at(file, '/implicit'));
            assert.strictEqual(implicit.mtime, (await fsp.stat(file.fsPath)).mtimeMs);
        });

        it('marks entries of read-only formats as read-only', async () => {
            const file = await mk('a.rofake');
            assert.strictEqual((await mgr.stat(at(file, '/top.txt'))).permissions, vscode.FilePermission.Readonly);
            assert.strictEqual((await mgr.stat(at(file))).permissions, vscode.FilePermission.Readonly);
            const na = await mk('a.nafake');
            assert.strictEqual((await mgr.stat(at(na, '/dir'))).permissions, vscode.FilePermission.Readonly);
        });

        it('reads file content', async () => {
            const file = await mk('a.fake');
            assert.strictEqual(text(await mgr.readFile(at(file, '/dir/a.txt'))), 'A');
            assert.deepStrictEqual(fake.reads, [{ path: 'dir/a.txt', password: undefined }]);
        });

        it('a later entry with the same path wins; a folder entry replaces a file of the same name', async () => {
            const file = await mk('a.fake', [fe('x.txt', 'one'), fe('x.txt', 'two'), fe('y', 'file'), fd('y'), fe('y/in.txt', 'in')]);
            assert.strictEqual(text(await mgr.readFile(at(file, '/x.txt'))), 'two');
            assert.strictEqual((await mgr.stat(at(file, '/y'))).type, vscode.FileType.Directory);
            assert.deepStrictEqual(await names(at(file, '/y')), ['in.txt']);
        });

        it('ignores entries with an empty path', async () => {
            const file = await mk('a.fake', [fe('', 'nothing'), fe('/', 'root'), fe('ok.txt', 'ok')]);
            assert.deepStrictEqual(await names(at(file)), ['ok.txt']);
        });

        it('reports FileNotFound, FileNotADirectory and FileIsADirectory', async () => {
            const file = await mk('a.fake');
            assert.strictEqual(fsCode(await rejects(mgr.stat(at(file, '/nope')))), 'FileNotFound');
            assert.strictEqual(fsCode(await rejects(mgr.stat(at(file, '/top.txt/below')))), 'FileNotFound');
            assert.strictEqual(fsCode(await rejects(mgr.readDirectory(at(file, '/nope')))), 'FileNotFound');
            assert.strictEqual(fsCode(await rejects(mgr.readDirectory(at(file, '/top.txt')))), 'FileNotADirectory');
            assert.strictEqual(fsCode(await rejects(mgr.readFile(at(file, '/nope')))), 'FileNotFound');
            assert.strictEqual(fsCode(await rejects(mgr.readFile(at(file, '/dir')))), 'FileIsADirectory');
            assert.strictEqual(fsCode(await rejects(mgr.readFile(at(file)))), 'FileIsADirectory');
        });

        it('reports FileNotFound for URIs that are not archive URIs', async () => {
            const bad = vscode.Uri.from({ scheme: 'archive', authority: 'nothex', path: '/x' });
            assert.strictEqual(fsCode(await rejects(mgr.stat(bad))), 'FileNotFound');
            assert.strictEqual(fsCode(await rejects(mgr.readFile(vscode.Uri.file(path.join(tmp.dir, 'x'))))), 'FileNotFound');
        });

        it('passes read errors of the format through', async () => {
            const file = await mk('a.fake', [fe('bad.txt', 'x', { corrupt: true })]);
            assert.match((await rejects(mgr.readFile(at(file, '/bad.txt')))).message, /corrupt entry bad\.txt/);
        });
    });

    // ------------------------------------------------------------- writing

    describe('writeFile', () => {
        it('adds a file and writes the archive at once outside a batch', async () => {
            const file = await mk('a.fake');
            await mgr.writeFile(at(file, '/new.txt'), Buffer.from('hello'), { create: true, overwrite: false }, 1234);
            assert.strictEqual(fake.writes.length, 1);
            assert.deepStrictEqual(kinds(0), [
                'dir:dir',
                'keep:dir/a.txt',
                'keep:top.txt',
                'dir:implicit',
                'dir:implicit/sub',
                'keep:implicit/sub/deep.txt',
                'new:new.txt',
            ]);
            const w = fake.writes[0];
            const added = w.items[6];
            assert.ok(added.kind === 'new');
            assert.strictEqual(added.mtime, 1234);
            assert.deepStrictEqual(added.options, { compression: 'normal', encrypt: false, password: undefined });
            assert.ok(w.source instanceof FakeReader);
            assert.strictEqual(w.file.fsPath, file.fsPath);
            assert.deepStrictEqual(w.options, {
                volumeSize: undefined,
                headerPassword: undefined,
                sourcePassword: undefined,
                comment: undefined,
                compression: undefined,
            });
            // keep items are the items of the reader
            const keep = w.items[1];
            assert.ok(keep.kind === 'keep');
            assert.ok((w.source as FakeReader).items.includes(keep.item as never));
            assert.deepStrictEqual(await fakeListing(file.fsPath), {
                dir: '/',
                'dir/a.txt': 'A',
                'top.txt': 'top text',
                implicit: '/',
                'implicit/sub': '/',
                'implicit/sub/deep.txt': 'deep',
                'new.txt': 'hello',
            });
            // The archive was reloaded from the written file
            assert.strictEqual(fake.opens.length, 2);
            const st = await mgr.stat(at(file, '/new.txt'));
            assert.strictEqual(st.size, 5);
            assert.strictEqual(st.mtime, 1234);
        });

        it('copies the content, so the caller may reuse its buffer', async () => {
            const file = await mk('a.fake');
            await mgr.batch(async () => {
                const big = Buffer.from('xxabcxx');
                const view = big.subarray(2, 5);
                await mgr.writeFile(at(file, '/v.txt'), view, { create: true, overwrite: false });
                big.fill(0x7a);
                assert.strictEqual(text(await mgr.readFile(at(file, '/v.txt'))), 'abc');
                assert.strictEqual((await mgr.stat(at(file, '/v.txt'))).size, 3);
            });
            assert.strictEqual((await fakeListing(file.fsPath))['v.txt'], 'abc');
        });

        it('writes empty files', async () => {
            const file = await mk('a.fake');
            await mgr.writeFile(at(file, '/empty'), new Uint8Array(0), { create: true, overwrite: false });
            assert.strictEqual((await fakeListing(file.fsPath))['empty'], '');
            assert.strictEqual((await mgr.stat(at(file, '/empty'))).size, 0);
        });

        it('creates missing parent folders', async () => {
            const file = await mk('a.fake', []);
            await mgr.writeFile(at(file, '/x/y/z.txt'), Buffer.from('z'), { create: true, overwrite: false });
            assert.deepStrictEqual(kinds(0), ['dir:x', 'dir:x/y', 'new:x/y/z.txt']);
        });

        it('replaces an existing file with overwrite', async () => {
            const file = await mk('a.fake');
            await mgr.writeFile(at(file, '/top.txt'), Buffer.from('replaced'), { create: false, overwrite: true });
            assert.ok(kinds(0).includes('new:top.txt'));
            assert.ok(!kinds(0).includes('keep:top.txt'));
            assert.strictEqual(text(await mgr.readFile(at(file, '/top.txt'))), 'replaced');
        });

        it('checks create / overwrite and the kind of the target', async () => {
            const file = await mk('a.fake');
            const opts = { create: true, overwrite: true };
            assert.strictEqual(fsCode(await rejects(mgr.writeFile(at(file, '/top.txt'), Buffer.from('x'), { create: true, overwrite: false }))), 'FileExists');
            assert.strictEqual(fsCode(await rejects(mgr.writeFile(at(file, '/nope.txt'), Buffer.from('x'), { create: false, overwrite: true }))), 'FileNotFound');
            assert.strictEqual(fsCode(await rejects(mgr.writeFile(at(file, '/dir'), Buffer.from('x'), opts))), 'FileIsADirectory');
            assert.strictEqual(fsCode(await rejects(mgr.writeFile(at(file), Buffer.from('x'), opts))), 'FileIsADirectory');
            assert.strictEqual(fsCode(await rejects(mgr.writeFile(at(file, '/top.txt/x'), Buffer.from('x'), opts))), 'FileNotADirectory');
            assert.strictEqual(fake.writes.length, 0);
            assert.deepStrictEqual(await names(at(file)), ['dir/', 'implicit/', 'top.txt']);
        });

        it('refuses to change read-only formats with their message', async () => {
            const file = await mk('a.rofake');
            const before = await fsp.readFile(file.fsPath);
            const e = await rejects(mgr.writeFile(at(file, '/n.txt'), Buffer.from('x'), { create: true, overwrite: false }));
            assert.strictEqual(e.message, 'RO archives cannot be changed.');
            const na = await mk('a.nafake');
            const e2 = await rejects(mgr.writeFile(at(na, '/n.txt'), Buffer.from('x'), { create: true, overwrite: false }));
            assert.strictEqual(e2.message, 'Install the NA tool.');
            assert.deepStrictEqual(await fsp.readFile(file.fsPath), before);
            assert.strictEqual(fsCode(await rejects(mgr.stat(at(file, '/n.txt')))), 'FileNotFound');
        });

        it('fires change events for the archive root and the changed entry', async () => {
            const file = await mk('a.fake');
            const events: vscode.FileChangeEvent[][] = [];
            const sub = mgr.onDidChangeFile(e => events.push(e));
            try {
                const uri = at(file, '/dir/new.txt');
                await mgr.writeFile(uri, Buffer.from('x'), { create: true, overwrite: false });
                assert.strictEqual(events.length, 1);
                assert.deepStrictEqual(
                    events[0].map(e => [e.type, e.uri.toString()]),
                    [
                        [vscode.FileChangeType.Changed, at(file).toString()],
                        [vscode.FileChangeType.Changed, uri.toString()],
                    ],
                );
            } finally {
                sub.dispose();
            }
        });

        it('keeps the archive intact and drops the change when writing fails', async () => {
            const file = await mk('a.fake');
            const before = await fsp.readFile(file.fsPath);
            const events: unknown[] = [];
            const sub = mgr.onDidChangeFile(e => events.push(e));
            fake.failWrite = new Error('disk full');
            try {
                const e = await rejects(mgr.writeFile(at(file, '/new.txt'), Buffer.from('x'), { create: true, overwrite: false }));
                assert.strictEqual(e.message, 'disk full');
            } finally {
                sub.dispose();
            }
            assert.deepStrictEqual(await fsp.readFile(file.fsPath), before);
            assert.strictEqual(events.length, 0);
            assert.strictEqual(fsCode(await rejects(mgr.stat(at(file, '/new.txt')))), 'FileNotFound');
            // The next change does not contain the failed one
            fake.failWrite = undefined;
            await mgr.createDirectory(at(file, '/later'));
            assert.ok(!kinds(1).includes('new:new.txt'));
            assert.ok(kinds(1).includes('dir:later'));
        });

        it('spills big content to a temporary file until the archive is written', async () => {
            const file = await mk('a.fake', []);
            const big = Buffer.alloc(5 * 1024 * 1024, 0x41);
            big.write('start', 0);
            big.write('end', big.length - 3);
            let tempDir = '';
            await mgr.batch(async () => {
                await mgr.writeFile(at(file, '/big.bin'), big, { create: true, overwrite: false });
                tempDir = (mgr as unknown as { tempDir: string }).tempDir;
                assert.ok(tempDir && fs.existsSync(tempDir), 'temp folder exists');
                assert.strictEqual((await fsp.readdir(tempDir)).length, 1);
                const back = await mgr.readFile(at(file, '/big.bin'));
                assert.ok(back.equals(big));
                assert.strictEqual((await mgr.stat(at(file, '/big.bin'))).size, big.length);
            });
            assert.deepStrictEqual(await fsp.readdir(tempDir), [], 'temp file removed after writing');
            const content = await readFake(file.fsPath);
            assert.ok(Buffer.from(content.entries[0].b64!, 'base64').equals(big));
            mgr.dispose();
            for (let i = 0; i < 50 && fs.existsSync(tempDir); i++) {
                await sleep(50);
            }
            assert.ok(!fs.existsSync(tempDir), 'temp folder removed on dispose');
        });
    });

    describe('createDirectory', () => {
        it('creates a folder with its parents and writes it', async () => {
            const file = await mk('a.fake', []);
            await mgr.createDirectory(at(file, '/p/q'));
            assert.deepStrictEqual(kinds(0), ['dir:p', 'dir:p/q']);
            assert.strictEqual((await mgr.stat(at(file, '/p/q'))).type, vscode.FileType.Directory);
        });

        it('accepts an existing folder without writing', async () => {
            const file = await mk('a.fake');
            await mgr.createDirectory(at(file, '/dir'));
            await mgr.createDirectory(at(file, '/implicit/sub'));
            await mgr.createDirectory(at(file));
            assert.strictEqual(fake.writes.length, 0);
        });

        it('refuses existing files and paths through files', async () => {
            const file = await mk('a.fake');
            assert.strictEqual(fsCode(await rejects(mgr.createDirectory(at(file, '/top.txt')))), 'FileExists');
            assert.strictEqual(fsCode(await rejects(mgr.createDirectory(at(file, '/top.txt/sub')))), 'FileNotADirectory');
            assert.strictEqual(fake.writes.length, 0);
        });

        it('refuses read-only formats', async () => {
            const file = await mk('a.rofake');
            assert.strictEqual((await rejects(mgr.createDirectory(at(file, '/new')))).message, 'RO archives cannot be changed.');
        });
    });

    describe('delete', () => {
        it('deletes a file', async () => {
            const file = await mk('a.fake');
            await mgr.delete(at(file, '/top.txt'), { recursive: false });
            assert.ok(!kinds(0).some(k => k.endsWith('top.txt')));
            assert.strictEqual(fsCode(await rejects(mgr.stat(at(file, '/top.txt')))), 'FileNotFound');
        });

        it('deletes a folder recursively', async () => {
            const file = await mk('a.fake');
            await mgr.delete(at(file, '/implicit'), { recursive: true });
            assert.deepStrictEqual(kinds(0), ['dir:dir', 'keep:dir/a.txt', 'keep:top.txt']);
        });

        it('refuses a non-empty folder without recursive, accepts an empty one', async () => {
            const file = await mk('a.fake', [fd('empty'), fe('full/x', 'x')]);
            assert.match((await rejects(mgr.delete(at(file, '/full'), { recursive: false }))).message, /"full" is not empty/);
            await mgr.delete(at(file, '/empty'), { recursive: false });
            assert.deepStrictEqual(kinds(0), ['dir:full', 'keep:full/x']);
        });

        it('refuses the root and missing entries', async () => {
            const file = await mk('a.fake');
            assert.strictEqual(fsCode(await rejects(mgr.delete(at(file), { recursive: true }))), 'NoPermissions');
            assert.strictEqual(fsCode(await rejects(mgr.delete(at(file, '/nope'), { recursive: true }))), 'FileNotFound');
            assert.strictEqual(fake.writes.length, 0);
        });

        it('refuses read-only formats', async () => {
            const file = await mk('a.rofake');
            assert.strictEqual((await rejects(mgr.delete(at(file, '/top.txt'), { recursive: false }))).message, 'RO archives cannot be changed.');
            assert.ok(await mgr.stat(at(file, '/top.txt')));
        });
    });

    // --------------------------------------------------- rename / copy

    describe('rename and copy inside one archive', () => {
        it('rename keeps the stored entry under the new path', async () => {
            const file = await mk('a.fake');
            const events: vscode.FileChangeEvent[][] = [];
            const sub = mgr.onDidChangeFile(e => events.push(e));
            try {
                await mgr.rename(at(file, '/top.txt'), at(file, '/renamed.txt'), { overwrite: false });
            } finally {
                sub.dispose();
            }
            assert.strictEqual(fake.writes.length, 1);
            assert.ok(kinds(0).includes('keep:renamed.txt'));
            assert.ok(!kinds(0).includes('keep:top.txt'));
            assert.strictEqual(text(await mgr.readFile(at(file, '/renamed.txt'))), 'top text');
            assert.ok(events[0].some(e => e.uri.toString() === at(file, '/renamed.txt').toString()));
        });

        it('copy keeps both entries without recompressing', async () => {
            const file = await mk('a.fake');
            await mgr.copy(at(file, '/top.txt'), at(file, '/dir/copy.txt'), { overwrite: false });
            const w = fake.writes[0];
            const a = w.items.find(i => i.path === 'top.txt');
            const b = w.items.find(i => i.path === 'dir/copy.txt');
            assert.ok(a?.kind === 'keep' && b?.kind === 'keep');
            assert.strictEqual(a.item, b.item);
            const listing = await fakeListing(file.fsPath);
            assert.strictEqual(listing['top.txt'], 'top text');
            assert.strictEqual(listing['dir/copy.txt'], 'top text');
        });

        it('moves folders with their content and creates missing target parents', async () => {
            const file = await mk('a.fake');
            await mgr.rename(at(file, '/implicit'), at(file, '/new/place'), { overwrite: false });
            assert.deepStrictEqual(await names(at(file)), ['dir/', 'new/', 'top.txt']);
            assert.strictEqual(text(await mgr.readFile(at(file, '/new/place/sub/deep.txt'))), 'deep');
            assert.ok(kinds(0).includes('keep:new/place/sub/deep.txt'));
        });

        it('a copied folder is independent of the original', async () => {
            const file = await mk('a.fake');
            await mgr.batch(async () => {
                await mgr.copy(at(file, '/dir'), at(file, '/dir2'), { overwrite: false });
                await mgr.writeFile(at(file, '/dir2/extra.txt'), Buffer.from('e'), { create: true, overwrite: false });
                await mgr.delete(at(file, '/dir2/a.txt'), { recursive: false });
            });
            assert.deepStrictEqual(await names(at(file, '/dir')), ['a.txt']);
            assert.deepStrictEqual(await names(at(file, '/dir2')), ['extra.txt']);
        });

        it('checks the target', async () => {
            const file = await mk('a.fake');
            assert.strictEqual(fsCode(await rejects(mgr.rename(at(file, '/top.txt'), at(file, '/dir'), { overwrite: false }))), 'FileExists');
            assert.strictEqual(fsCode(await rejects(mgr.copy(at(file, '/top.txt'), at(file), { overwrite: true }))), 'FileExists');
            assert.strictEqual(fsCode(await rejects(mgr.rename(at(file, '/nope'), at(file, '/x'), { overwrite: false }))), 'FileNotFound');
            assert.strictEqual(fsCode(await rejects(mgr.rename(at(file, '/top.txt'), at(file, '/top.txt'), { overwrite: false }))), 'FileExists');
            assert.match((await rejects(mgr.rename(at(file, '/implicit'), at(file, '/implicit/sub/x'), { overwrite: false }))).message, /into itself/);
            assert.match((await rejects(mgr.copy(at(file, '/implicit'), at(file, '/implicit/x'), { overwrite: true }))).message, /into itself/);
            assert.strictEqual(fsCode(await rejects(mgr.copy(at(file, '/dir'), at(file, '/top.txt/x'), { overwrite: false }))), 'FileNotADirectory');
            assert.strictEqual(fake.writes.length, 0);
        });

        // Regression: the target parent must be checked before the source of a move
        // inside one archive is removed from the tree.
        it('a move into a path below a file fails and keeps the source', async () => {
            const file = await mk('a.fake');
            const e = await rejects(mgr.rename(at(file, '/dir'), at(file, '/top.txt/x'), { overwrite: false }));
            assert.strictEqual(fsCode(e), 'FileNotADirectory');
            assert.deepStrictEqual(await names(at(file, '/dir')), ['a.txt']);
            await mgr.createDirectory(at(file, '/other'));
            assert.strictEqual((await fakeListing(file.fsPath))['dir/a.txt'], 'A');
        });

        it('replaces the target with overwrite', async () => {
            const file = await mk('a.fake');
            await mgr.rename(at(file, '/dir/a.txt'), at(file, '/top.txt'), { overwrite: true });
            assert.strictEqual(text(await mgr.readFile(at(file, '/top.txt'))), 'A');
            assert.deepStrictEqual(await names(at(file, '/dir')), []);
        });

        it('renaming onto itself with overwrite keeps the entry', async () => {
            const file = await mk('a.fake');
            await mgr.rename(at(file, '/top.txt'), at(file, '/top.txt'), { overwrite: true });
            assert.strictEqual(text(await mgr.readFile(at(file, '/top.txt'))), 'top text');
        });

        it('a sibling whose name starts like the source is not "inside" it', async () => {
            const file = await mk('a.fake');
            await mgr.copy(at(file, '/dir'), at(file, '/dir-copy'), { overwrite: false });
            assert.deepStrictEqual(await names(at(file, '/dir-copy')), ['a.txt']);
        });

        it('refuses read-only formats', async () => {
            const file = await mk('a.rofake');
            assert.strictEqual((await rejects(mgr.rename(at(file, '/top.txt'), at(file, '/x'), { overwrite: false }))).message, 'RO archives cannot be changed.');
            assert.strictEqual((await rejects(mgr.copy(at(file, '/top.txt'), at(file, '/x'), { overwrite: false }))).message, 'RO archives cannot be changed.');
        });
    });

    describe('rename and copy between archives', () => {
        it('copy adds the content as new entries to the target only', async () => {
            const a = await mk('a.fake');
            const b = await mk('b.fake', [fe('b.txt', 'b')]);
            await mgr.copy(at(a, '/implicit'), at(b, '/in/copied'), { overwrite: false });
            assert.strictEqual(fake.writes.length, 1);
            assert.strictEqual(fake.writes[0].file.fsPath, b.fsPath);
            assert.deepStrictEqual(kinds(0), ['keep:b.txt', 'dir:in', 'dir:in/copied', 'dir:in/copied/sub', 'new:in/copied/sub/deep.txt']);
            const added = fake.writes[0].items[4];
            assert.ok(added.kind === 'new');
            assert.strictEqual(added.mtime, 1_600_000_000_000);
            assert.deepStrictEqual(added.options, { compression: 'normal', encrypt: false, password: undefined });
            assert.strictEqual((await fakeListing(b.fsPath))['in/copied/sub/deep.txt'], 'deep');
            assert.ok(await mgr.stat(at(a, '/implicit/sub/deep.txt')));
        });

        it('move writes both archives', async () => {
            const a = await mk('a.fake');
            const b = await mk('b.fake', []);
            await mgr.rename(at(a, '/top.txt'), at(b, '/top.txt'), { overwrite: false });
            assert.strictEqual(fake.writes.length, 2);
            assert.strictEqual(fake.writes[0].file.fsPath, b.fsPath);
            assert.strictEqual(fake.writes[1].file.fsPath, a.fsPath);
            assert.deepStrictEqual(await fakeListing(b.fsPath), { 'top.txt': 'top text' });
            assert.ok(!('top.txt' in (await fakeListing(a.fsPath))));
        });

        it('copies from a read-only archive, but does not move from it', async () => {
            const src = await mk('src.rofake');
            const dst = await mk('dst.fake', []);
            await mgr.copy(at(src, '/top.txt'), at(dst, '/t.txt'), { overwrite: false });
            assert.deepStrictEqual(await fakeListing(dst.fsPath), { 't.txt': 'top text' });
            const e = await rejects(mgr.rename(at(src, '/dir/a.txt'), at(dst, '/a.txt'), { overwrite: false }));
            assert.strictEqual(e.message, 'RO archives cannot be changed.');
            assert.strictEqual(fake.writes.length, 1);
            assert.ok(await mgr.stat(at(src, '/dir/a.txt')));
        });

        it('does not copy into a read-only archive', async () => {
            const src = await mk('src.fake');
            const dst = await mk('dst.rofake', []);
            assert.strictEqual((await rejects(mgr.copy(at(src, '/top.txt'), at(dst, '/t.txt'), { overwrite: false }))).message, 'RO archives cannot be changed.');
        });

        it('a failed write of the target keeps the source', async () => {
            const a = await mk('a.fake');
            // The target format can write in principle, but fails
            const failing = new FakeFormat({ id: 'fail', extension: '.failfake' });
            failing.failWrite = new Error('target broken');
            reg.register(failing);
            const t = path.join(tmp.dir, 't.failfake');
            await writeFake(t, { entries: [] });
            const e = await rejects(mgr.copy(at(a, '/top.txt'), at(vscode.Uri.file(t), '/top.txt'), { overwrite: false }));
            assert.strictEqual(e.message, 'target broken');
            assert.deepStrictEqual(await names(at(vscode.Uri.file(t))), []);
            assert.strictEqual(text(await mgr.readFile(at(a, '/top.txt'))), 'top text');
        });

        // Regression: a cross-archive move writes the target first; when that fails the
        // source entry must stay (in memory and in later writes of the source archive).
        it('a failed move to another archive keeps the source entry', async () => {
            const a = await mk('a.fake');
            const failing = new FakeFormat({ id: 'fail', extension: '.failfake' });
            failing.failWrite = new Error('target broken');
            reg.register(failing);
            const t = vscode.Uri.file(path.join(tmp.dir, 't.failfake'));
            await writeFake(t.fsPath, { entries: [] });
            await rejects(mgr.rename(at(a, '/top.txt'), at(t, '/top.txt'), { overwrite: false }));
            assert.strictEqual(text(await mgr.readFile(at(a, '/top.txt'))), 'top text');
            await mgr.createDirectory(at(a, '/other'));
            assert.strictEqual((await fakeListing(a.fsPath))['top.txt'], 'top text');
        });
    });

    // ------------------------------------------------------------- batches

    describe('batch', () => {
        it('writes each changed archive once at the end and returns the result', async () => {
            const a = await mk('a.fake');
            const b = await mk('b.fake', []);
            const events: vscode.FileChangeEvent[][] = [];
            const sub = mgr.onDidChangeFile(e => events.push(e));
            try {
                const r = await mgr.batch(async () => {
                    await mgr.writeFile(at(a, '/1.txt'), Buffer.from('1'), { create: true, overwrite: false });
                    await mgr.writeFile(at(a, '/2.txt'), Buffer.from('2'), { create: true, overwrite: false });
                    await mgr.delete(at(a, '/top.txt'), { recursive: false });
                    await mgr.copy(at(a, '/dir/a.txt'), at(b, '/a.txt'), { overwrite: false });
                    assert.strictEqual(fake.writes.length, 0);
                    return 42;
                });
                assert.strictEqual(r, 42);
            } finally {
                sub.dispose();
            }
            assert.strictEqual(fake.writes.length, 2);
            assert.deepStrictEqual(
                fake.writes.map(w => path.basename(w.file.fsPath)).sort(),
                ['a.fake', 'b.fake'],
            );
            assert.strictEqual(events.length, 2);
            const aEvent = events.find(e => e[0].uri.toString() === at(a).toString())!;
            assert.strictEqual(aEvent.length, 4);
        });

        it('does not write archives that were only read', async () => {
            const a = await mk('a.fake');
            await mgr.batch(async () => {
                await mgr.readFile(at(a, '/top.txt'));
                await mgr.readDirectory(at(a));
            });
            assert.strictEqual(fake.writes.length, 0);
        });

        it('nested batches are part of the outer one', async () => {
            const a = await mk('a.fake');
            await mgr.batch(async () => {
                await mgr.writeFile(at(a, '/1.txt'), Buffer.from('1'), { create: true, overwrite: false });
                await mgr.batch(async () => {
                    await mgr.writeFile(at(a, '/2.txt'), Buffer.from('2'), { create: true, overwrite: false });
                });
                assert.strictEqual(fake.writes.length, 0);
            });
            assert.strictEqual(fake.writes.length, 1);
        });

        it('afterCommit runs after the archives were written, or at once outside a batch', async () => {
            const a = await mk('a.fake');
            const b = await mk('b.fake');
            const order: string[] = [];
            await mgr.batch(async () => {
                await mgr.writeFile(at(a, '/1.txt'), Buffer.from('1'), { create: true, overwrite: false });
                await mgr.afterCommit(async () => {
                    order.push(`deferred after ${fake.writes.length} writes`);
                    // Changes made here are written too
                    await mgr.delete(at(b, '/top.txt'), { recursive: false });
                    assert.strictEqual(fake.writes.length, 1);
                });
                order.push('fn done');
            });
            assert.deepStrictEqual(order, ['fn done', 'deferred after 1 writes']);
            assert.strictEqual(fake.writes.length, 2);
            assert.ok(!('top.txt' in (await fakeListing(b.fsPath))));

            let ran = false;
            await mgr.afterCommit(async () => {
                ran = true;
            });
            assert.ok(ran);
        });

        it('writes the changes made before a failure, runs deferred actions and rethrows', async () => {
            const a = await mk('a.fake');
            let deferred = false;
            const e = await rejects(
                mgr.batch(async () => {
                    await mgr.writeFile(at(a, '/done.txt'), Buffer.from('d'), { create: true, overwrite: false });
                    await mgr.afterCommit(async () => {
                        deferred = true;
                    });
                    throw new Cancelled();
                }),
            );
            assert.ok(e instanceof Cancelled);
            assert.ok(deferred);
            assert.strictEqual((await fakeListing(a.fsPath))['done.txt'], 'd');
        });

        it('does not run deferred actions when writing fails, and the archive stays intact', async () => {
            const a = await mk('a.fake');
            const before = await fsp.readFile(a.fsPath);
            fake.failWrite = new Error('disk full');
            let deferred = false;
            const e = await rejects(
                mgr.batch(async () => {
                    await mgr.writeFile(at(a, '/x.txt'), Buffer.from('x'), { create: true, overwrite: false });
                    await mgr.delete(at(a, '/dir'), { recursive: true });
                    await mgr.afterCommit(async () => {
                        deferred = true;
                    });
                }),
            );
            assert.strictEqual(e.message, 'disk full');
            assert.ok(!deferred);
            assert.deepStrictEqual(await fsp.readFile(a.fsPath), before);
            assert.deepStrictEqual(await names(at(a)), ['dir/', 'implicit/', 'top.txt']);
            // The deferred list was cleared: a later batch does not run it
            fake.failWrite = undefined;
            await mgr.batch(async () => mgr.createDirectory(at(a, '/z')));
            assert.ok(!deferred);
        });

        it('a failing target fails before fn runs', async () => {
            let ran = false;
            const missing = vscode.Uri.file(path.join(tmp.dir, 'missing.fake'));
            const e = await rejects(
                mgr.batch(
                    async () => {
                        ran = true;
                    },
                    { targets: [{ file: missing, settings: { compression: 'normal', encryption: 'none' } }] },
                ),
            );
            assert.strictEqual(fsCode(e), 'FileNotFound');
            assert.ok(!ran);
            // The batch depth was restored: single changes are written at once again
            const a = await mk('a.fake');
            await mgr.createDirectory(at(a, '/n'));
            assert.strictEqual(fake.writes.length, 1);
        });

        it('reports progress while writing', async () => {
            const a = await mk('a.fake');
            const messages: string[] = [];
            await mgr.batch(async () => mgr.createDirectory(at(a, '/n')), {
                progress: { report: v => messages.push(v.message ?? '') },
            });
            assert.deepStrictEqual(messages, ['Writing a.fake']);
        });

        it('uses the settings of a target for new entries and the archive', async () => {
            const a = await mk('a.fake');
            await mgr.batch(
                async () => {
                    await mgr.writeFile(at(a, '/enc.txt'), Buffer.from('secret'), { create: true, overwrite: false });
                },
                { targets: [{ file: a, settings: { compression: 'best', encryption: 'files', password: 'pw' } }] },
            );
            const w = fake.writes[0];
            const added = w.items.find(i => i.path === 'enc.txt')!;
            assert.ok(added.kind === 'new');
            assert.deepStrictEqual(added.options, { compression: 'best', encrypt: true, password: 'pw' });
            assert.strictEqual(w.options.compression, 'best');
            assert.strictEqual(w.options.headerPassword, undefined);
            const content = await readFake(a.fsPath);
            assert.strictEqual(content.entries.find(e => e.path === 'enc.txt')!.password, 'pw');
            const info = await mgr.open(a);
            assert.strictEqual(info.encrypted, true);
        });

        it('encrypts only with a password and an encryption mode', async () => {
            const a = await mk('a.fake', []);
            await mgr.batch(
                async () => {
                    await mgr.writeFile(at(a, '/1.txt'), Buffer.from('1'), { create: true, overwrite: false });
                },
                { targets: [{ file: a, settings: { compression: 'store', encryption: 'none', password: 'pw' } }] },
            );
            await mgr.batch(
                async () => {
                    await mgr.writeFile(at(a, '/2.txt'), Buffer.from('2'), { create: true, overwrite: false });
                },
                { targets: [{ file: a, settings: { compression: 'fastest', encryption: 'files' } }] },
            );
            const o1 = fake.writes[0].items.find(i => i.path === '1.txt')!;
            const o2 = fake.writes[1].items.find(i => i.path === '2.txt')!;
            assert.ok(o1.kind === 'new' && o2.kind === 'new');
            assert.deepStrictEqual(o1.options, { compression: 'store', encrypt: false, password: undefined });
            assert.deepStrictEqual(o2.options, { compression: 'fastest', encrypt: false, password: undefined });
        });

        it('forgets the target settings after the batch', async () => {
            const a = await mk('a.fake', []);
            await mgr.batch(async () => undefined, {
                targets: [{ file: a, settings: { compression: 'store', encryption: 'none' } }],
            });
            await mgr.writeFile(at(a, '/x.txt'), Buffer.from('x'), { create: true, overwrite: false });
            const added = fake.writes[0].items[0];
            assert.ok(added.kind === 'new');
            assert.strictEqual(added.options.compression, 'normal');
            assert.strictEqual(fake.writes[0].options.compression, undefined);
        });

        it('"filesAndHeader" encrypts the file list; the archive reopens with that password', async () => {
            const a = await mk('a.fake');
            const p = prompter();
            mgr.passwordPrompt = p.fn;
            await mgr.batch(
                async () => {
                    await mgr.writeFile(at(a, '/x.txt'), Buffer.from('x'), { create: true, overwrite: false });
                },
                { targets: [{ file: a, settings: { compression: 'normal', encryption: 'filesAndHeader', password: 'hp' } }] },
            );
            assert.strictEqual(fake.writes[0].options.headerPassword, 'hp');
            assert.strictEqual((await readFake(a.fsPath)).headerPassword, 'hp');
            const info = await mgr.open(a);
            assert.strictEqual(info.headerEncrypted, true);
            assert.strictEqual(fake.opens[fake.opens.length - 1], 'hp');
            assert.strictEqual(p.calls.length, 0);
            // A later change keeps the header encrypted. (The entry password is asked for
            // again here, although it was given in this session.)
            mgr.passwordPrompt = prompter('hp').fn;
            await mgr.createDirectory(at(a, '/later'));
            assert.strictEqual(fake.writes[1].options.headerPassword, 'hp');
        });

        it('keeps the comment and the volume size of an existing archive', async () => {
            const a = await mk('a.fake', { comment: 'hello', volumeSize: 100_000, entries: [fe('x', 'x')] });
            await mgr.batch(async () => mgr.createDirectory(at(a, '/d')), {
                targets: [{ file: a, settings: { compression: 'normal', encryption: 'none', volumeSize: 70_000 } }],
            });
            const o = fake.writes[0].options;
            assert.strictEqual(o.comment, 'hello');
            assert.strictEqual(o.volumeSize, 100_000);
        });
    });

    describe('create', () => {
        it('starts an empty archive that is written by the batch', async () => {
            const file = vscode.Uri.file(path.join(tmp.dir, 'new.fake'));
            const info = mgr.create(file, fake);
            assert.strictEqual(info.format, fake);
            assert.strictEqual(info.encrypted, false);
            assert.deepStrictEqual(await names(at(file)), []);
            await mgr.batch(
                async () => {
                    await mgr.writeFile(at(file, '/d/x.txt'), Buffer.from('x'), { create: true, overwrite: false });
                },
                { targets: [{ file, settings: { compression: 'best', encryption: 'none', volumeSize: 65536 } }] },
            );
            const w = fake.writes[0];
            assert.strictEqual(w.source, undefined);
            assert.strictEqual(w.options.comment, undefined);
            assert.strictEqual(w.options.volumeSize, 65536);
            assert.strictEqual(w.options.compression, 'best');
            assert.deepStrictEqual(await fakeListing(file.fsPath), { d: '/', 'd/x.txt': 'x' });
            assert.strictEqual(text(await mgr.readFile(at(file, '/d/x.txt'))), 'x');
        });

        it('is written by a single change outside a batch', async () => {
            const file = vscode.Uri.file(path.join(tmp.dir, 'new.fake'));
            mgr.create(file, fake);
            await mgr.writeFile(at(file, '/x.txt'), Buffer.from('x'), { create: true, overwrite: false });
            assert.deepStrictEqual(await fakeListing(file.fsPath), { 'x.txt': 'x' });
        });

        it('replaces an existing file', async () => {
            const file = await mk('old.fake');
            mgr.create(file, fake);
            assert.deepStrictEqual(await names(at(file)), []);
            await mgr.writeFile(at(file, '/only.txt'), Buffer.from('o'), { create: true, overwrite: false });
            assert.deepStrictEqual(await fakeListing(file.fsPath), { 'only.txt': 'o' });
        });

        it('is not created when the batch fails before anything was added', async () => {
            const file = vscode.Uri.file(path.join(tmp.dir, 'new.fake'));
            mgr.create(file, fake);
            const e = await rejects(
                mgr.batch(
                    async () => {
                        throw new Cancelled();
                    },
                    { targets: [{ file, settings: { compression: 'normal', encryption: 'none' } }] },
                ),
            );
            assert.ok(e instanceof Cancelled);
            assert.strictEqual(fake.writes.length, 0);
            assert.ok(!fs.existsSync(file.fsPath));
            assert.strictEqual(fsCode(await rejects(mgr.open(file))), 'FileNotFound');
        });

        it('is written when the batch fails after something was added', async () => {
            const file = vscode.Uri.file(path.join(tmp.dir, 'new.fake'));
            mgr.create(file, fake);
            await rejects(
                mgr.batch(
                    async () => {
                        await mgr.writeFile(at(file, '/half.txt'), Buffer.from('h'), { create: true, overwrite: false });
                        throw new Error('stopped');
                    },
                    { targets: [{ file, settings: { compression: 'normal', encryption: 'none' } }] },
                ),
            );
            assert.deepStrictEqual(await fakeListing(file.fsPath), { 'half.txt': 'h' });
        });

        it('is dropped when writing fails', async () => {
            const file = vscode.Uri.file(path.join(tmp.dir, 'new.fake'));
            mgr.create(file, fake);
            fake.failWrite = new Error('disk full');
            await rejects(mgr.writeFile(at(file, '/x.txt'), Buffer.from('x'), { create: true, overwrite: false }));
            assert.ok(!fs.existsSync(file.fsPath));
            assert.strictEqual(fsCode(await rejects(mgr.stat(at(file)))), 'FileNotFound');
        });
    });

    // ----------------------------------------------------------- passwords

    describe('passwords: encrypted file list', () => {
        const HEADER: FakeContent = { headerPassword: 'hp', entries: [fe('a.txt', 'A', { password: 'hp' }), fe('b.txt', 'B')] };

        it('asks for the password to open the archive', async () => {
            const file = await mk('h.fake', HEADER);
            const p = prompter('hp');
            mgr.passwordPrompt = p.fn;
            const info = await mgr.open(file);
            assert.deepStrictEqual(p.calls, [{ file: file.fsPath, wrong: false }]);
            assert.deepStrictEqual(fake.opens, [undefined, 'hp']);
            assert.strictEqual(info.headerEncrypted, true);
            assert.strictEqual(info.encrypted, true);
            assert.strictEqual(info.password, 'hp');
            // The same password opens the entries without another prompt
            assert.strictEqual(text(await mgr.readFile(at(file, '/a.txt'))), 'A');
            assert.strictEqual(p.calls.length, 1);
        });

        it('asks again after a wrong password', async () => {
            const file = await mk('h.fake', HEADER);
            const p = prompter('bad', 'hp');
            mgr.passwordPrompt = p.fn;
            const info = await mgr.open(file);
            assert.deepStrictEqual(
                p.calls.map(c => c.wrong),
                [false, true],
            );
            assert.strictEqual(info.headerEncrypted, true);
            assert.deepStrictEqual(await names(at(file)), ['a.txt', 'b.txt']);
        });

        // Regression: after a wrong header password followed by the right one, the right
        // one becomes the entry password.
        it('after a wrong then right header password, the right one becomes the entry password', async () => {
            const file = await mk('h.fake', HEADER);
            const p = prompter('bad', 'hp');
            mgr.passwordPrompt = p.fn;
            const info = await mgr.open(file);
            assert.strictEqual(info.password, 'hp');
            assert.strictEqual(await mgr.tryPassword(file, 'hp'), true);
            assert.strictEqual(text(await mgr.readFile(at(file, '/a.txt'))), 'A');
            assert.strictEqual(p.calls.length, 2);
        });

        it('cancelling the prompt throws Cancelled; an explicit open asks again', async () => {
            const file = await mk('h.fake', HEADER);
            mgr.passwordPrompt = prompter(undefined).fn;
            assert.ok((await rejects(mgr.open(file))) instanceof Cancelled);
            const p = prompter('hp');
            mgr.passwordPrompt = p.fn;
            await mgr.open(file);
            assert.strictEqual(p.calls.length, 1);
        });

        // Regression: a cancelled header password prompt is remembered, so non-explicit
        // access (e.g. stat through the provider) stays quiet instead of prompting again.
        it('a cancelled header password prompt is not asked again by non-explicit access', async () => {
            const file = await mk('h.fake', HEADER);
            const p = prompter(undefined, 'unexpected');
            mgr.passwordPrompt = p.fn;
            assert.ok((await rejects(mgr.stat(at(file, '/a.txt'), false))) instanceof Cancelled);
            const e = await rejects(mgr.stat(at(file, '/a.txt'), false));
            assert.ok(e instanceof Cancelled);
            assert.strictEqual(p.calls.length, 1);
        });

        it('reopens a changed archive with the known password', async () => {
            const file = await mk('h.fake', HEADER);
            const p = prompter('hp');
            mgr.passwordPrompt = p.fn;
            await mgr.open(file);
            await writeFake(file.fsPath, { headerPassword: 'hp', entries: [fe('c.txt', 'changed C')] });
            await sleep(1100);
            assert.deepStrictEqual(await names(at(file)), ['c.txt']);
            assert.strictEqual(p.calls.length, 1);
        });

        it('passes the header and entry passwords when the archive is written', async () => {
            const file = await mk('h.fake', HEADER);
            mgr.passwordPrompt = prompter('hp').fn;
            await mgr.writeFile(at(file, '/new.txt'), Buffer.from('n'), { create: true, overwrite: false });
            const w = fake.writes[0];
            assert.strictEqual(w.options.headerPassword, 'hp');
            assert.strictEqual(w.options.sourcePassword, 'hp');
            // New entries in an archive with encrypted entries are encrypted as well
            const added = w.items.find(i => i.path === 'new.txt')!;
            assert.ok(added.kind === 'new');
            assert.deepStrictEqual(added.options, { compression: 'normal', encrypt: true, password: 'hp' });
            assert.strictEqual((await readFake(file.fsPath)).headerPassword, 'hp');
        });

        it('without a prompt callback, the VS Code input box is used (cancel = Cancelled)', async function () {
            const file = await mk('h.fake', HEADER);
            mgr.passwordPrompt = undefined;
            const pending = mgr.open(file).then(
                () => 'opened',
                (e: unknown) => e,
            );
            // Close the input box as soon as it shows
            let result: unknown;
            for (let i = 0; i < 40 && result === undefined; i++) {
                await sleep(100);
                await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
                result = await Promise.race([pending, sleep(10).then(() => undefined)]);
            }
            assert.ok(result instanceof Cancelled, `got ${String(result)}`);
        });
    });

    describe('passwords: encrypted entries', () => {
        const ENC: FakeEntry[] = [fe('plain.txt', 'plain'), fe('big.bin', 'big secret', { password: 'pw' }), fe('small.bin', 'sm', { password: 'pw' })];

        it('opens without a prompt and reports encrypted entries', async () => {
            const file = await mk('e.fake', ENC);
            mgr.passwordPrompt = prompter().fn;
            const info = await mgr.open(file);
            assert.strictEqual(info.encrypted, true);
            assert.strictEqual(info.headerEncrypted, false);
            assert.strictEqual(info.password, undefined);
            assert.strictEqual(text(await mgr.readFile(at(file, '/plain.txt'))), 'plain');
        });

        it('asks when an encrypted entry is read, again after a wrong password, then remembers it', async () => {
            const file = await mk('e.fake', ENC);
            const p = prompter('bad', 'pw');
            mgr.passwordPrompt = p.fn;
            assert.strictEqual(text(await mgr.readFile(at(file, '/big.bin'))), 'big secret');
            assert.deepStrictEqual(p.calls, [
                { file: file.fsPath, wrong: false },
                { file: file.fsPath, wrong: true },
            ]);
            assert.strictEqual((await mgr.open(file)).password, 'pw');
            assert.strictEqual(text(await mgr.readFile(at(file, '/small.bin'))), 'sm');
            assert.strictEqual(p.calls.length, 2);
        });

        it('cancelling throws Cancelled; non-explicit reads then stay quiet until an explicit one', async () => {
            const file = await mk('e.fake', ENC);
            const p1 = prompter(undefined);
            mgr.passwordPrompt = p1.fn;
            assert.ok((await rejects(mgr.readFile(at(file, '/big.bin'), false))) instanceof Cancelled);
            assert.ok((await rejects(mgr.readFile(at(file, '/big.bin'), false))) instanceof Cancelled);
            assert.ok((await rejects(mgr.readFile(at(file, '/small.bin'), false))) instanceof Cancelled);
            assert.strictEqual(p1.calls.length, 1);
            // Non-encrypted things still work
            assert.strictEqual(text(await mgr.readFile(at(file, '/plain.txt'), false)), 'plain');
            const p2 = prompter('pw');
            mgr.passwordPrompt = p2.fn;
            assert.strictEqual(text(await mgr.readFile(at(file, '/big.bin'))), 'big secret');
            assert.strictEqual(p2.calls.length, 1);
        });

        it('an explicit open clears a previous cancel', async () => {
            const file = await mk('e.fake', ENC);
            mgr.passwordPrompt = prompter(undefined).fn;
            await rejects(mgr.readFile(at(file, '/big.bin'), false));
            await mgr.open(file);
            const p = prompter('pw');
            mgr.passwordPrompt = p.fn;
            assert.strictEqual(text(await mgr.readFile(at(file, '/big.bin'), false)), 'big secret');
            assert.strictEqual(p.calls.length, 1);
        });

        it('entries with different passwords ask for each', async () => {
            const file = await mk('e.fake', [fe('a', 'A', { password: 'pa' }), fe('b', 'B', { password: 'pb' })]);
            const p = prompter('pa', 'pb');
            mgr.passwordPrompt = p.fn;
            assert.strictEqual(text(await mgr.readFile(at(file, '/a'))), 'A');
            assert.strictEqual(text(await mgr.readFile(at(file, '/b'))), 'B');
            assert.deepStrictEqual(
                p.calls.map(c => c.wrong),
                [false, true],
            );
            // The known password was tried first for b
            assert.deepStrictEqual(
                fake.reads.filter(r => r.path === 'b').map(r => r.password),
                ['pa', 'pb'],
            );
            assert.strictEqual((await mgr.open(file)).password, 'pb');
        });

        it('passes other read errors through without asking again', async () => {
            const file = await mk('e.fake', [fe('x', 'x', { password: 'pw', corrupt: true })]);
            const p = prompter('pw');
            mgr.passwordPrompt = p.fn;
            assert.match((await rejects(mgr.readFile(at(file, '/x')))).message, /corrupt/);
            assert.strictEqual(p.calls.length, 1);
        });

        it('keeps passwords per archive', async () => {
            const a = await mk('a.fake', ENC);
            const b = await mk('b.fake', ENC);
            const p = prompter('pw', 'pw');
            mgr.passwordPrompt = p.fn;
            await mgr.readFile(at(a, '/small.bin'));
            assert.strictEqual(p.calls.length, 1);
            await mgr.readFile(at(a, '/big.bin'));
            assert.strictEqual(p.calls.length, 1);
            await mgr.readFile(at(b, '/small.bin'));
            assert.deepStrictEqual(
                p.calls.map(c => path.basename(c.file)),
                ['a.fake', 'b.fake'],
            );
            assert.strictEqual((await mgr.open(a)).password, 'pw');
            assert.strictEqual((await mgr.open(b)).password, 'pw');
        });

        it('a password survives a reload of the changed archive', async () => {
            const file = await mk('e.fake', ENC);
            const p = prompter('pw');
            mgr.passwordPrompt = p.fn;
            await mgr.readFile(at(file, '/small.bin'));
            await writeFake(file.fsPath, { entries: [...ENC, fe('more.bin', 'more!', { password: 'pw' })] });
            await sleep(1100);
            assert.strictEqual(text(await mgr.readFile(at(file, '/more.bin'))), 'more!');
            assert.strictEqual(p.calls.length, 1);
        });

        it('changing the archive asks for the password first, checked on the smallest encrypted entry', async () => {
            const file = await mk('e.fake', ENC);
            const p = prompter('bad', 'pw');
            mgr.passwordPrompt = p.fn;
            await mgr.writeFile(at(file, '/new.txt'), Buffer.from('n'), { create: true, overwrite: false });
            assert.deepStrictEqual(
                p.calls.map(c => c.wrong),
                [false, true],
            );
            assert.deepStrictEqual(fake.reads, [
                { path: 'small.bin', password: 'bad' },
                { path: 'small.bin', password: 'pw' },
            ]);
            const w = fake.writes[0];
            assert.strictEqual(w.options.sourcePassword, 'pw');
            const added = w.items.find(i => i.path === 'new.txt')!;
            assert.ok(added.kind === 'new');
            assert.deepStrictEqual(added.options, { compression: 'normal', encrypt: true, password: 'pw' });
        });

        it('a replaced entry keeps its own encryption state', async () => {
            const file = await mk('e.fake', ENC);
            mgr.passwordPrompt = prompter('pw').fn;
            await mgr.batch(async () => {
                await mgr.writeFile(at(file, '/plain.txt'), Buffer.from('p2'), { create: false, overwrite: true });
                await mgr.writeFile(at(file, '/big.bin'), Buffer.from('b2'), { create: false, overwrite: true });
            });
            const items = fake.writes[0].items;
            const plain = items.find(i => i.path === 'plain.txt')!;
            const big = items.find(i => i.path === 'big.bin')!;
            assert.ok(plain.kind === 'new' && big.kind === 'new');
            assert.strictEqual(plain.options.encrypt, false);
            assert.deepStrictEqual(big.options, { compression: 'normal', encrypt: true, password: 'pw' });
        });

        it('cancelling the password for a change throws Cancelled and changes nothing', async () => {
            const file = await mk('e.fake', ENC);
            mgr.passwordPrompt = prompter(undefined).fn;
            assert.ok((await rejects(mgr.delete(at(file, '/plain.txt'), { recursive: false }))) instanceof Cancelled);
            assert.strictEqual(fake.writes.length, 0);
            assert.ok(await mgr.stat(at(file, '/plain.txt')));
        });

        it('changing an archive without encrypted entries does not ask', async () => {
            const file = await mk('a.fake');
            mgr.passwordPrompt = prompter().fn;
            await mgr.delete(at(file, '/top.txt'), { recursive: false });
            assert.strictEqual(fake.writes.length, 1);
        });

        it('copying an encrypted entry to another archive asks for its password', async () => {
            const src = await mk('e.fake', ENC);
            const dst = await mk('d.fake', []);
            const p = prompter('pw');
            mgr.passwordPrompt = p.fn;
            await mgr.copy(at(src, '/big.bin'), at(dst, '/big.bin'), { overwrite: false });
            assert.strictEqual(p.calls.length, 1);
            const added = fake.writes[0].items[0];
            assert.ok(added.kind === 'new');
            // The target has no encrypted entries, so the copy is not encrypted
            assert.strictEqual(added.options.encrypt, false);
            assert.deepStrictEqual(await fakeListing(dst.fsPath), { 'big.bin': 'big secret' });
        });

        it('moving an encrypted entry to another archive asks only once', async () => {
            const src = await mk('e.fake', ENC);
            const dst = await mk('d.fake', []);
            const p = prompter('pw');
            mgr.passwordPrompt = p.fn;
            await mgr.rename(at(src, '/big.bin'), at(dst, '/big.bin'), { overwrite: false });
            assert.strictEqual(p.calls.length, 1);
            assert.ok(!('big.bin' in (await fakeListing(src.fsPath))));
            assert.strictEqual(fake.writes[1].options.sourcePassword, 'pw');
        });
    });

    describe('tryPassword', () => {
        const ENC: FakeEntry[] = [fe('big.bin', 'big secret', { password: 'pw' }), fe('s', 's', { password: 'pw' })];

        it('accepts the right password and remembers it', async () => {
            const file = await mk('e.fake', ENC);
            mgr.passwordPrompt = prompter().fn;
            assert.strictEqual(await mgr.tryPassword(file, 'bad'), false);
            assert.strictEqual((await mgr.open(file)).password, undefined);
            assert.strictEqual(await mgr.tryPassword(file, 'pw'), true);
            assert.strictEqual((await mgr.open(file)).password, 'pw');
            assert.deepStrictEqual(
                fake.reads.map(r => r.path),
                ['s', 's'],
            );
            // Now known: compared without reading
            assert.strictEqual(await mgr.tryPassword(file, 'other'), false);
            assert.strictEqual(await mgr.tryPassword(file, 'pw'), true);
            assert.strictEqual(fake.reads.length, 2);
            assert.strictEqual(text(await mgr.readFile(at(file, '/big.bin'))), 'big secret');
        });

        it('is false for archives without encrypted entries', async () => {
            const file = await mk('a.fake');
            assert.strictEqual(await mgr.tryPassword(file, 'pw'), false);
        });

        it('passes other errors through', async () => {
            const file = await mk('e.fake', [fe('x', 'x', { password: 'pw', corrupt: true })]);
            assert.match((await rejects(mgr.tryPassword(file, 'pw'))).message, /corrupt/);
        });

        it('clears a previous cancel', async () => {
            const file = await mk('e.fake', ENC);
            mgr.passwordPrompt = prompter(undefined).fn;
            await rejects(mgr.readFile(at(file, '/s'), false));
            assert.strictEqual(await mgr.tryPassword(file, 'pw'), true);
            mgr.passwordPrompt = prompter().fn;
            assert.strictEqual(text(await mgr.readFile(at(file, '/s'), false)), 's');
        });

        it('fails for missing archives', async () => {
            const e = await rejects(mgr.tryPassword(vscode.Uri.file(path.join(tmp.dir, 'missing.fake')), 'pw'));
            assert.strictEqual(fsCode(e), 'FileNotFound');
        });
    });

    describe('dispose', () => {
        it('disposes the readers and stops change events', async () => {
            const a = await mk('a.fake');
            const b = await mk('b.fake');
            await mgr.open(a);
            await mgr.open(b);
            let events = 0;
            mgr.onDidChangeFile(() => events++);
            mgr.dispose();
            await sleep(10);
            assert.strictEqual(fake.disposed, 2);
            // A manager that was disposed still writes, but nobody is told any more
            await mgr.createDirectory(at(a, '/x'));
            assert.strictEqual(events, 0);
        });

        it('can be called on an unused manager', () => {
            const m = new ArchiveManager(reg);
            m.dispose();
        });
    });
});
