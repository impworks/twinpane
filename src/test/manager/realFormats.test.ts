// ArchiveManager with the real ZIP and TAR formats.
import * as assert from 'assert';
import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { ArchiveRegistry } from '../../archives';
import { ArchiveManager, ArchiveWriteSettings } from '../../archive/manager';
import { archiveUri } from '../../archive/uri';
import { ZipFormat } from '../../archive/zip';
import { TarFormat } from '../../archive/tar';
import { ZipArchive } from '../../archive/zipfile';
import { WriteItem } from '../../archive/types';
import { Cancelled } from '../../util';
import { findSevenZip, makeTempDir, readTree, rejects } from '../helpers';
import { fsCode, prompter, sleep } from './fakeFormat';

const PLAIN: ArchiveWriteSettings = { compression: 'normal', encryption: 'none' };

/** Writes a ZIP with the given files (keys ending with "/" are folders). */
async function makeZip(file: string, tree: Record<string, string | Buffer>): Promise<vscode.Uri> {
    const items: WriteItem[] = Object.entries(tree).map(([p, c]) =>
        p.endsWith('/')
            ? { kind: 'dir', path: p.slice(0, -1), mtime: Date.now() }
            : { kind: 'new', path: p, mtime: Date.now(), data: async () => Buffer.from(c), options: { compression: 'normal', encrypt: false } },
    );
    const uri = vscode.Uri.file(file);
    await new ZipFormat().write(uri, items, undefined, {});
    return uri;
}

/** Content of all files of a ZIP, read without the manager. */
async function zipContent(file: string): Promise<Record<string, string>> {
    const z = await ZipArchive.open(file);
    const out: Record<string, string> = {};
    for (const i of z.items) {
        out[i.path] = i.dir ? '/' : (await z.read(i, undefined)).toString();
    }
    return out;
}

describe('ArchiveManager (real formats)', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let reg: ArchiveRegistry;
    let mgr: ArchiveManager;
    const zip = new ZipFormat();
    const tars = TarFormat.all();
    const managers: ArchiveManager[] = [];

    beforeEach(async () => {
        tmp = await makeTempDir('tpc-manager-real-');
        reg = new ArchiveRegistry();
        reg.register(zip);
        tars.forEach(t => reg.register(t));
        mgr = fresh();
    });

    afterEach(async () => {
        managers.splice(0).forEach(m => m.dispose());
        await tmp.cleanup();
    });

    /** A new manager on the same registry, as after a restart. */
    function fresh(): ArchiveManager {
        const m = new ArchiveManager(reg);
        m.passwordPrompt = prompter().fn;
        managers.push(m);
        return m;
    }
    const p = (name: string) => path.join(tmp.dir, name);
    const at = (file: vscode.Uri, inner = '/') => archiveUri(file, inner);
    const text = (b: Uint8Array) => Buffer.from(b).toString();
    const names = async (m: ArchiveManager, u: vscode.Uri) =>
        (await m.readDirectory(u)).map(([n, t]) => `${n}${t === vscode.FileType.Directory ? '/' : ''}`).sort();

    describe('ZIP', () => {
        it('creates a new archive in a batch', async () => {
            const file = vscode.Uri.file(p('new.zip'));
            mgr.create(file, zip);
            await mgr.batch(
                async () => {
                    await mgr.createDirectory(at(file, '/empty'));
                    await mgr.writeFile(at(file, '/a/b.txt'), Buffer.from('bee'), { create: true, overwrite: false });
                    await mgr.writeFile(at(file, '/ü n i.txt'), Buffer.from('unicode'), { create: true, overwrite: false });
                },
                { targets: [{ file, settings: PLAIN }] },
            );
            assert.deepStrictEqual(await zipContent(file.fsPath), { empty: '/', a: '/', 'a/b.txt': 'bee', 'ü n i.txt': 'unicode' });
            assert.deepStrictEqual(await names(fresh(), at(file)), ['a/', 'empty/', 'ü n i.txt']);
        });

        it('reads an existing archive, also binary content', async () => {
            const bin = crypto.randomBytes(70_000);
            const file = await makeZip(p('in.zip'), { 'd/': '', 'd/bin.dat': bin, 't.txt': 'text' });
            assert.deepStrictEqual(await names(mgr, at(file)), ['d/', 't.txt']);
            assert.ok((await mgr.readFile(at(file, '/d/bin.dat'))).equals(bin));
            const st = await mgr.stat(at(file, '/d/bin.dat'));
            assert.strictEqual(st.size, bin.length);
            assert.strictEqual(st.permissions, undefined);
            const info = await mgr.open(file);
            assert.strictEqual(info.format, zip);
            assert.strictEqual(info.encrypted, false);
        });

        it('renames, copies, deletes and adds; a fresh manager sees the result', async () => {
            const file = await makeZip(p('ops.zip'), { 'd/': '', 'd/a.txt': 'A', 'b.txt': 'B', 'gone.txt': 'G' });
            await mgr.rename(at(file, '/b.txt'), at(file, '/d/b2.txt'), { overwrite: false });
            await mgr.copy(at(file, '/d'), at(file, '/d copy'), { overwrite: false });
            await mgr.delete(at(file, '/gone.txt'), { recursive: false });
            await mgr.writeFile(at(file, '/d/a.txt'), Buffer.from('A2'), { create: false, overwrite: true });
            assert.deepStrictEqual(await zipContent(file.fsPath), {
                d: '/',
                'd/a.txt': 'A2',
                'd/b2.txt': 'B',
                'd copy': '/',
                'd copy/a.txt': 'A',
                'd copy/b2.txt': 'B',
            });
            const m2 = fresh();
            assert.strictEqual(text(await m2.readFile(at(file, '/d copy/b2.txt'))), 'B');
        });

        it('is valid for 7-Zip after changes', async function () {
            const seven = findSevenZip();
            if (!seven) {
                this.skip();
            }
            const file = await makeZip(p('seven.zip'), { 'x.txt': 'x'.repeat(5000), 'y.txt': 'y' });
            await mgr.batch(async () => {
                await mgr.rename(at(file, '/x.txt'), at(file, '/sub/x.txt'), { overwrite: false });
                await mgr.writeFile(at(file, '/z.bin'), crypto.randomBytes(3000), { create: true, overwrite: false });
            });
            const out = execFileSync(seven!, ['t', file.fsPath], { encoding: 'utf8' });
            assert.match(out, /Everything is Ok/);
        });

        it('encrypts new entries with AES and asks for the password when reading', async () => {
            const file = vscode.Uri.file(p('enc.zip'));
            mgr.create(file, zip);
            await mgr.batch(
                async () => {
                    await mgr.writeFile(at(file, '/secret.txt'), Buffer.from('top secret'), { create: true, overwrite: false });
                },
                { targets: [{ file, settings: { compression: 'best', encryption: 'files', password: 'pässwörd' } }] },
            );
            const m2 = fresh();
            const pr = prompter('wrong', 'pässwörd');
            m2.passwordPrompt = pr.fn;
            const info = await m2.open(file);
            assert.strictEqual(info.encrypted, true);
            assert.strictEqual(info.headerEncrypted, false);
            assert.strictEqual(text(await m2.readFile(at(file, '/secret.txt'))), 'top secret');
            assert.deepStrictEqual(
                pr.calls.map(c => c.wrong),
                [false, true],
            );
            assert.strictEqual(info.password, 'pässwörd');

            const m3 = fresh();
            assert.strictEqual(await m3.tryPassword(file, 'nope'), false);
            assert.strictEqual(await m3.tryPassword(file, 'pässwörd'), true);

            const m4 = fresh();
            m4.passwordPrompt = prompter(undefined).fn;
            assert.ok((await rejects(m4.readFile(at(file, '/secret.txt')))) instanceof Cancelled);
        });

        it('adding to an encrypted archive keeps the old entries readable and encrypts the new one', async () => {
            const file = vscode.Uri.file(p('enc2.zip'));
            mgr.create(file, zip);
            await mgr.batch(async () => mgr.writeFile(at(file, '/a.txt'), Buffer.from('aaa'), { create: true, overwrite: false }), {
                targets: [{ file, settings: { compression: 'normal', encryption: 'files', password: 'pw' } }],
            });
            const m2 = fresh();
            m2.passwordPrompt = prompter('pw').fn;
            await m2.writeFile(at(file, '/b.txt'), Buffer.from('bbb'), { create: true, overwrite: false });
            const z = await ZipArchive.open(file.fsPath);
            assert.deepStrictEqual(
                z.items.map(i => [i.path, i.encrypted]),
                [
                    ['a.txt', true],
                    ['b.txt', true],
                ],
            );
            for (const i of z.items) {
                assert.strictEqual((await z.read(i, 'pw')).toString(), i.path === 'a.txt' ? 'aaa' : 'bbb');
            }
        });

        it('sees changes another program made to the file', async () => {
            const file = await makeZip(p('ext.zip'), { 'one.txt': '1' });
            assert.deepStrictEqual(await names(mgr, at(file)), ['one.txt']);
            await makeZip(file.fsPath, { 'one.txt': '1', 'two.txt': 'two' });
            await sleep(1100);
            assert.deepStrictEqual(await names(mgr, at(file)), ['one.txt', 'two.txt']);
            assert.strictEqual(text(await mgr.readFile(at(file, '/two.txt'))), 'two');
        });

        it('spills big new content to a temporary file and writes it correctly', async () => {
            const file = await makeZip(p('big.zip'), {});
            const big = crypto.randomBytes(5 * 1024 * 1024);
            await mgr.batch(async () => {
                await mgr.writeFile(at(file, '/big.bin'), big, { create: true, overwrite: false });
                assert.ok((await mgr.readFile(at(file, '/big.bin'))).equals(big));
            });
            const tempDir = (mgr as unknown as { tempDir: string }).tempDir;
            assert.deepStrictEqual(await fsp.readdir(tempDir), []);
            assert.ok((await fresh().readFile(at(file, '/big.bin'))).equals(big));
        });

        it('splits a new archive into volumes and keeps them split when changed', async () => {
            const file = vscode.Uri.file(p('split.zip'));
            mgr.create(file, zip);
            await mgr.batch(
                async () => {
                    await mgr.writeFile(at(file, '/r.bin'), crypto.randomBytes(200_000), { create: true, overwrite: false });
                },
                { targets: [{ file, settings: { ...PLAIN, compression: 'store', volumeSize: 65536 } }] },
            );
            const vols = (await readTree(tmp.dir)).filter(n => n.startsWith('split.'));
            assert.ok(vols.length >= 4, `volumes: ${vols.join(', ')}`);
            const m2 = fresh();
            await m2.writeFile(at(file, '/s.txt'), Buffer.from('small'), { create: true, overwrite: false });
            const z = await ZipArchive.open(file.fsPath);
            assert.strictEqual(z.volumeSize, 65536);
            assert.deepStrictEqual(
                z.items.map(i => i.path),
                ['r.bin', 's.txt'],
            );
        });

        it('a failed write of a new archive leaves no file behind', async () => {
            const file = vscode.Uri.file(p('fail.zip'));
            mgr.create(file, zip);
            const e = await rejects(
                mgr.batch(async () => mgr.writeFile(at(file, '/x'), Buffer.from('x'), { create: true, overwrite: false }), {
                    targets: [{ file, settings: { ...PLAIN, volumeSize: 1000 } }],
                }),
            );
            assert.match(e.message, /volume size must be at least/);
            assert.deepStrictEqual(await readTree(tmp.dir), []);
            assert.strictEqual(fsCode(await rejects(mgr.stat(at(file)))), 'FileNotFound');
        });

        it('a file that is not a ZIP fails to open', async () => {
            await fsp.writeFile(p('bad.zip'), 'this is not a zip file');
            const e = await rejects(mgr.open(vscode.Uri.file(p('bad.zip'))));
            assert.match(e.message, /Not a ZIP archive/);
        });

        it('a ZIP inside a ZIP is a plain file entry', async () => {
            const innerFile = await makeZip(p('inner.zip'), { 'deep.txt': 'deep' });
            const inner = await fsp.readFile(innerFile.fsPath);
            const outer = await makeZip(p('outer.zip'), { 'inner.zip': inner });
            const st = await mgr.stat(at(outer, '/inner.zip'));
            assert.strictEqual(st.type, vscode.FileType.File);
            assert.ok((await mgr.readFile(at(outer, '/inner.zip'))).equals(inner));
            const e = await rejects(mgr.readDirectory(archiveUri(at(outer, '/inner.zip'))));
            assert.match(e.message, /Only archives on the local file system/);
        });
    });

    describe('TAR', () => {
        for (const id of ['tar', 'tgz']) {
            it(`${id}: create, change and reopen`, async function () {
                const format = tars.find(t => t.id === id);
                if (!format) {
                    this.skip();
                }
                const file = vscode.Uri.file(p(`t${format!.extension}`));
                mgr.create(file, format!);
                await mgr.batch(
                    async () => {
                        await mgr.writeFile(at(file, '/dir/a.txt'), Buffer.from('a'), { create: true, overwrite: false });
                        await mgr.writeFile(at(file, '/b.txt'), Buffer.from('b'), { create: true, overwrite: false });
                    },
                    { targets: [{ file, settings: { ...PLAIN, compression: 'best' } }] },
                );
                assert.ok(fs.existsSync(file.fsPath));
                const m2 = fresh();
                assert.deepStrictEqual(await names(m2, at(file)), ['b.txt', 'dir/']);
                await m2.rename(at(file, '/b.txt'), at(file, '/dir/b.txt'), { overwrite: false });
                await m2.delete(at(file, '/dir/a.txt'), { recursive: false });
                await m2.copy(at(file, '/dir/b.txt'), at(file, '/c.txt'), { overwrite: false });
                const m3 = fresh();
                assert.deepStrictEqual(await names(m3, at(file)), ['c.txt', 'dir/']);
                assert.deepStrictEqual(await names(m3, at(file, '/dir')), ['b.txt']);
                assert.strictEqual(text(await m3.readFile(at(file, '/c.txt'))), 'b');
                assert.strictEqual((await m3.open(file)).format, format);
            });
        }

        it('copies and moves between ZIP and TAR', async () => {
            const z = await makeZip(p('z.zip'), { 'f/': '', 'f/one.txt': 'one', 'two.txt': 'two' });
            const t = vscode.Uri.file(p('t.tar'));
            mgr.create(t, tars.find(x => x.id === 'tar')!);
            await mgr.batch(
                async () => {
                    await mgr.copy(at(z, '/f'), at(t, '/f'), { overwrite: false });
                    await mgr.rename(at(z, '/two.txt'), at(t, '/two.txt'), { overwrite: false });
                },
                { targets: [{ file: t, settings: PLAIN }] },
            );
            assert.deepStrictEqual(await zipContent(z.fsPath), { f: '/', 'f/one.txt': 'one' });
            const m2 = fresh();
            assert.strictEqual(text(await m2.readFile(at(t, '/f/one.txt'))), 'one');
            assert.strictEqual(text(await m2.readFile(at(t, '/two.txt'))), 'two');
            // and back
            await m2.rename(at(t, '/two.txt'), at(z, '/back.txt'), { overwrite: false });
            assert.strictEqual((await zipContent(z.fsPath))['back.txt'], 'two');
            assert.deepStrictEqual(await names(fresh(), at(t)), ['f/']);
        });
    });
});
