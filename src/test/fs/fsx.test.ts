import * as assert from 'assert';
import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { fileSize, isDirStat, listDir, readBytes, readEntries, tryStat } from '../../fsx';
import { makeTempDir, rejects, writeTree } from '../helpers';
import { makeZip, testArchives } from './fsTestUtil';

const win = process.platform === 'win32';

function attrib(args: string[], file: string): void {
    cp.execFileSync('attrib', [...args, file], { windowsHide: true });
}

/** Creates a symbolic link; false if Windows does not allow it (no developer mode). */
async function trySymlink(target: string, link: string, type: 'file' | 'dir'): Promise<boolean> {
    try {
        await fsp.symlink(target, link, type);
        return true;
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EPERM') {
            return false;
        }
        throw e;
    }
}

describe('fsx', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    beforeEach(async () => {
        tmp = await makeTempDir('tp-fsx-');
    });
    afterEach(async () => {
        if (win) {
            // Attributes would block the cleanup (read-only) - clear them all
            try {
                cp.execSync(`attrib -r -h -s "${tmp.dir}\\*" /s /d`, { windowsHide: true, stdio: 'ignore' });
            } catch {
                // nothing to clear
            }
        }
        await tmp.cleanup();
    });

    describe('readEntries (local)', function () {
        this.timeout(20000);

        it('returns an empty list for an empty folder', async () => {
            assert.deepStrictEqual(await readEntries(tmp.uri), []);
        });
        it('lists files and folders with size and mtime, folders without size', async () => {
            await writeTree(tmp.dir, { 'file.txt': '12345', 'sub/': '' });
            const when = new Date('2020-05-06T07:08:09Z');
            await fsp.utimes(path.join(tmp.dir, 'file.txt'), when, when);
            const entries = await readEntries(tmp.uri);
            assert.strictEqual(entries.length, 2);
            const [dir, file] = entries;
            assert.deepStrictEqual({ name: dir.name, dir: dir.dir, size: dir.size, link: dir.link, hidden: dir.hidden }, {
                name: 'sub',
                dir: true,
                size: undefined,
                link: false,
                hidden: false,
            });
            assert.strictEqual(typeof dir.mtime, 'number');
            assert.deepStrictEqual(
                { name: file.name, dir: file.dir, size: file.size, link: file.link, hidden: file.hidden },
                { name: 'file.txt', dir: false, size: 5, link: false, hidden: false },
            );
            assert.strictEqual(Math.round(file.mtime!), when.getTime());
        });
        it('sorts folders first, then case-insensitively with natural numbers', async () => {
            await writeTree(tmp.dir, {
                'b.txt': '',
                'A.txt': '',
                'file10.txt': '',
                'file2.txt': '',
                'Zdir/': '',
                'adir/': '',
                'dir10/': '',
                'dir9/': '',
            });
            const names = (await readEntries(tmp.uri)).map(e => e.name);
            assert.deepStrictEqual(names, ['adir', 'dir9', 'dir10', 'Zdir', 'A.txt', 'b.txt', 'file2.txt', 'file10.txt']);
        });
        it('marks dot files and dot folders as hidden', async () => {
            await writeTree(tmp.dir, { '.git/': '', '.env': 'x', 'normal': '' });
            const e = await readEntries(tmp.uri);
            assert.deepStrictEqual(
                e.map(x => [x.name, x.hidden]),
                [
                    ['.git', true],
                    ['.env', true],
                    ['normal', false],
                ],
            );
        });
        it('marks items with the hidden or system attribute as hidden (Windows)', async function () {
            if (!win) {
                this.skip();
            }
            await writeTree(tmp.dir, { 'h.txt': '', 's.txt': '', 'hs.txt': '', 'plain.txt': '', 'hdir/': '', 'r.txt': '' });
            attrib(['+h'], path.join(tmp.dir, 'h.txt'));
            attrib(['+s'], path.join(tmp.dir, 's.txt'));
            attrib(['+h', '+s'], path.join(tmp.dir, 'hs.txt'));
            attrib(['+h'], path.join(tmp.dir, 'hdir'));
            attrib(['+r'], path.join(tmp.dir, 'r.txt'));
            const e = await readEntries(tmp.uri);
            const hidden = Object.fromEntries(e.map(x => [x.name, x.hidden]));
            assert.deepStrictEqual(hidden, {
                hdir: true,
                'h.txt': true,
                'hs.txt': true,
                'plain.txt': false,
                'r.txt': false,
                's.txt': true,
            });
        });
        it('reads attributes in folders whose name contains cmd special characters', async function () {
            if (!win) {
                this.skip();
            }
            const odd = path.join(tmp.dir, 'a&b %PATH% (x) ^c! ;=');
            await writeTree(odd, { 'secret.txt': '', 'open.txt': '' });
            attrib(['+h'], path.join(odd, 'secret.txt'));
            const e = await readEntries(vscode.Uri.file(odd));
            assert.deepStrictEqual(
                e.map(x => [x.name, x.hidden]),
                [
                    ['open.txt', false],
                    ['secret.txt', true],
                ],
            );
        });
        it('reads attributes of names outside the ANSI code page', async function () {
            if (!win) {
                this.skip();
            }
            const name = 'ünïcödé-日本語-ß.txt';
            await writeTree(tmp.dir, { [name]: 'x', 'other.txt': '' });
            attrib(['+h'], path.join(tmp.dir, name));
            const e = await readEntries(tmp.uri);
            assert.deepStrictEqual(
                e.map(x => [x.name, x.hidden]),
                [
                    ['other.txt', false],
                    [name, true],
                ],
            );
        });
        it('marks directory junctions as links and folders', async function () {
            if (!win) {
                this.skip();
            }
            await writeTree(tmp.dir, { 'target/inner.txt': 'x' });
            await fsp.symlink(path.join(tmp.dir, 'target'), path.join(tmp.dir, 'jn'), 'junction');
            const jn = (await readEntries(tmp.uri)).find(e => e.name === 'jn')!;
            assert.strictEqual(jn.link, true);
            assert.strictEqual(jn.dir, true);
            assert.strictEqual(jn.size, undefined);
        });
        it('shows a broken junction anyway (as folder without size and time)', async function () {
            if (!win) {
                this.skip();
            }
            await writeTree(tmp.dir, { 'target/': '' });
            await fsp.symlink(path.join(tmp.dir, 'target'), path.join(tmp.dir, 'broken'), 'junction');
            await fsp.rmdir(path.join(tmp.dir, 'target'));
            const e = await readEntries(tmp.uri);
            assert.strictEqual(e.length, 1);
            assert.deepStrictEqual(
                { name: e[0].name, dir: e[0].dir, link: e[0].link, size: e[0].size, mtime: e[0].mtime },
                { name: 'broken', dir: true, link: true, size: undefined, mtime: undefined },
            );
        });
        it('marks file symlinks as links with the size of the target', async function () {
            await writeTree(tmp.dir, { 'real.txt': '1234567' });
            if (!(await trySymlink(path.join(tmp.dir, 'real.txt'), path.join(tmp.dir, 'sl.txt'), 'file'))) {
                this.skip();
            }
            const sl = (await readEntries(tmp.uri)).find(e => e.name === 'sl.txt')!;
            assert.deepStrictEqual({ dir: sl.dir, link: sl.link, size: sl.size }, { dir: false, link: true, size: 7 });
        });
        it('marks folder symlinks as folders', async function () {
            await writeTree(tmp.dir, { 'realdir/': '' });
            if (!(await trySymlink(path.join(tmp.dir, 'realdir'), path.join(tmp.dir, 'sldir'), 'dir'))) {
                this.skip();
            }
            const sl = (await readEntries(tmp.uri)).find(e => e.name === 'sldir')!;
            assert.deepStrictEqual({ dir: sl.dir, link: sl.link }, { dir: true, link: true });
        });
        it('rejects for a missing folder', async () => {
            await rejects(readEntries(vscode.Uri.file(path.join(tmp.dir, 'missing'))));
        });
        it('rejects for a file', async () => {
            await writeTree(tmp.dir, { 'f.txt': '' });
            await rejects(readEntries(vscode.Uri.file(path.join(tmp.dir, 'f.txt'))));
        });
    });

    describe('readEntries (virtual, archive://)', function () {
        this.timeout(20000);
        it('lists through vscode.workspace.fs, sorted, dot names hidden', async () => {
            testArchives();
            const zip = vscode.Uri.file(path.join(tmp.dir, 'v.zip'));
            const root = await makeZip(zip, { 'b.txt': '12', 'A.txt': '1', '.hidden': '', 'dir2/x': 'x', 'dir10/': '', '.hdir/': '' });
            const e = await readEntries(root);
            assert.deepStrictEqual(
                e.map(x => [x.name, x.dir, x.size, x.hidden, x.link]),
                [
                    ['.hdir', true, undefined, true, false],
                    ['dir2', true, undefined, false, false],
                    ['dir10', true, undefined, false, false],
                    ['.hidden', false, 0, true, false],
                    ['A.txt', false, 1, false, false],
                    ['b.txt', false, 2, false, false],
                ],
            );
            assert.ok(e.every(x => typeof x.mtime === 'number'));
            const sub = await readEntries(vscode.Uri.joinPath(root, 'dir2'));
            assert.deepStrictEqual(sub.map(x => x.name), ['x']);
        });
        it('rejects for a missing virtual folder', async () => {
            testArchives();
            const zip = vscode.Uri.file(path.join(tmp.dir, 'v2.zip'));
            const root = await makeZip(zip, { 'a.txt': '' });
            await rejects(readEntries(vscode.Uri.joinPath(root, 'nope')));
        });
    });

    describe('listDir', () => {
        it('lists local names with dir and link flags, without stat', async () => {
            await writeTree(tmp.dir, { 'f.txt': '', 'd/': '' });
            const items = (await listDir(tmp.uri)).sort((a, b) => a.name.localeCompare(b.name));
            assert.deepStrictEqual(items, [
                { name: 'd', dir: true, link: false },
                { name: 'f.txt', dir: false, link: false },
            ]);
        });
        it('reports a junction as link and not as folder', async function () {
            if (!win) {
                this.skip();
            }
            await writeTree(tmp.dir, { 'target/': '' });
            await fsp.symlink(path.join(tmp.dir, 'target'), path.join(tmp.dir, 'jn'), 'junction');
            const jn = (await listDir(tmp.uri)).find(i => i.name === 'jn')!;
            assert.deepStrictEqual(jn, { name: 'jn', dir: false, link: true });
        });
        it('lists virtual folders', async () => {
            testArchives();
            const zip = vscode.Uri.file(path.join(tmp.dir, 'l.zip'));
            const root = await makeZip(zip, { 'f.txt': '', 'd/x': '' });
            const items = (await listDir(root)).sort((a, b) => a.name.localeCompare(b.name));
            assert.deepStrictEqual(items, [
                { name: 'd', dir: true, link: false },
                { name: 'f.txt', dir: false, link: false },
            ]);
        });
        it('rejects for missing folders', async () => {
            await rejects(listDir(vscode.Uri.file(path.join(tmp.dir, 'missing'))));
        });
    });

    describe('fileSize / readBytes', () => {
        it('reads local files', async () => {
            await writeTree(tmp.dir, { 'f.bin': Buffer.from([0, 1, 2, 255]) });
            const uri = vscode.Uri.file(path.join(tmp.dir, 'f.bin'));
            assert.strictEqual(await fileSize(uri), 4);
            const b = await readBytes(uri);
            assert.ok(Buffer.isBuffer(b));
            assert.deepStrictEqual([...b], [0, 1, 2, 255]);
        });
        it('handles empty files', async () => {
            await writeTree(tmp.dir, { 'empty': '' });
            const uri = vscode.Uri.file(path.join(tmp.dir, 'empty'));
            assert.strictEqual(await fileSize(uri), 0);
            assert.strictEqual((await readBytes(uri)).length, 0);
        });
        it('reads virtual files as a Buffer', async () => {
            testArchives();
            const zip = vscode.Uri.file(path.join(tmp.dir, 'r.zip'));
            const root = await makeZip(zip, { 'in/data.txt': 'hello zip' });
            const uri = vscode.Uri.joinPath(root, 'in', 'data.txt');
            assert.strictEqual(await fileSize(uri), 9);
            const b = await readBytes(uri);
            assert.ok(Buffer.isBuffer(b));
            assert.strictEqual(b.toString(), 'hello zip');
        });
        it('rejects for missing files', async () => {
            const uri = vscode.Uri.file(path.join(tmp.dir, 'missing'));
            await rejects(fileSize(uri));
            await rejects(readBytes(uri));
        });
    });

    describe('tryStat / isDirStat', () => {
        it('returns the stat of existing items', async () => {
            await writeTree(tmp.dir, { 'f.txt': 'abc', 'd/': '' });
            const f = await tryStat(vscode.Uri.file(path.join(tmp.dir, 'f.txt')));
            const d = await tryStat(vscode.Uri.file(path.join(tmp.dir, 'd')));
            assert.ok(f && d);
            assert.strictEqual(f.size, 3);
            assert.strictEqual(isDirStat(f), false);
            assert.strictEqual(isDirStat(d), true);
        });
        it('returns undefined for missing items and unknown schemes', async () => {
            assert.strictEqual(await tryStat(vscode.Uri.file(path.join(tmp.dir, 'missing'))), undefined);
            assert.strictEqual(await tryStat(vscode.Uri.parse('no-such-scheme-xyz:/a')), undefined);
        });
        it('isDirStat checks the directory bit, also combined with SymbolicLink', () => {
            const st = (type: vscode.FileType): vscode.FileStat => ({ type, ctime: 0, mtime: 0, size: 0 });
            assert.strictEqual(isDirStat(st(vscode.FileType.Directory)), true);
            assert.strictEqual(isDirStat(st(vscode.FileType.Directory | vscode.FileType.SymbolicLink)), true);
            assert.strictEqual(isDirStat(st(vscode.FileType.File | vscode.FileType.SymbolicLink)), false);
            assert.strictEqual(isDirStat(st(vscode.FileType.File)), false);
            assert.strictEqual(isDirStat(st(vscode.FileType.Unknown)), false);
            assert.strictEqual(isDirStat(st(vscode.FileType.SymbolicLink)), false);
        });
        it('works for archive entries', async () => {
            testArchives();
            const zip = vscode.Uri.file(path.join(tmp.dir, 's.zip'));
            const root = await makeZip(zip, { 'd/f.txt': 'xy' });
            assert.strictEqual(isDirStat((await tryStat(root))!), true);
            assert.strictEqual(isDirStat((await tryStat(vscode.Uri.joinPath(root, 'd')))!), true);
            assert.strictEqual((await tryStat(vscode.Uri.joinPath(root, 'd', 'f.txt')))!.size, 2);
            assert.strictEqual(await tryStat(vscode.Uri.joinPath(root, 'nope')), undefined);
        });
    });
});
