// End-to-end tests of src/archive/sevenzip.ts with the installed 7-Zip: creating, reading,
// updating (through updateArchive), encryption, volumes and read-only formats.
import * as assert from 'assert';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { SevenZipArchive, SevenZipFormat, SevenZipReadOnlyFormat, SevenZipTarFormat } from '../../archive/sevenzip';
import {
    ArchiveFormat,
    ArchiveItem,
    ArchiveReader,
    ArchiveWriteOptions,
    EntryWriteOptions,
    PasswordRequiredError,
    WriteItem,
} from '../../archive/types';
import { ExternalTools, runTool } from '../../tools';
import { findSevenZip, makeTempDir, rejects, writeTree } from '../helpers';
import { resetIntegrations, setIntegration } from './fakeTool';

const sevenZip = findSevenZip();
const MTIME = new Date(2021, 5, 15, 12, 30, 10).getTime();

const add = (p: string, data: string | Buffer, options: Partial<EntryWriteOptions> = {}, mtime = MTIME): WriteItem => ({
    kind: 'new',
    path: p,
    mtime,
    data: async () => (typeof data === 'string' ? Buffer.from(data) : data),
    options: { compression: 'normal', encrypt: false, ...options },
});
const dirItem = (p: string, mtime = MTIME): WriteItem => ({ kind: 'dir', path: p, mtime });
const keep = (item: ArchiveItem, p = item.path): WriteItem => ({ kind: 'keep', path: p, item });

/** Items of `reader` as "path" or "path/" for folders, sorted. */
const names = (r: ArchiveReader) => r.items.map(i => i.path + (i.dir ? '/' : '')).sort();

/** The WriteItems that keep the complete content of `r`. */
const keepAll = (r: ArchiveReader): WriteItem[] => r.items.map(i => (i.dir ? dirItem(i.path) : keep(i)));

/** Contents of all files, as text. */
async function contents(r: ArchiveReader, password?: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const i of r.items.filter(x => !x.dir)) {
        out[i.path] = (await r.read(i, password)).toString('utf8');
    }
    return out;
}

const get = (r: ArchiveReader, p: string) => {
    const it = r.items.find(i => i.path === p);
    assert.ok(it, `no item ${p} in ${names(r).join(', ')}`);
    return it;
};

/** Runs 7-Zip directly (for fixtures). */
async function z(args: string[], cwd?: string): Promise<void> {
    const r = await runTool(sevenZip!, args, { cwd });
    assert.strictEqual(r.code, 0, r.stderr.toString() + r.stdout.toString());
}

describe('sevenzip with the real 7-Zip', function () {
    this.timeout(60000);
    let tools: ExternalTools;
    let format: SevenZipFormat;
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let n = 0;
    /** A fresh archive path. */
    const fresh = (ext = '.7z') => vscode.Uri.file(path.join(tmp.dir, `a${++n}${ext}`));

    before(async function () {
        if (!sevenZip) {
            this.skip();
        }
        tmp = await makeTempDir('tp-cli-7z-');
        await setIntegration('sevenZipPath', sevenZip);
        tools = new ExternalTools();
        await tools.checkAll(true);
        assert.strictEqual(tools.available('sevenZip'), sevenZip);
        format = new SevenZipFormat(tools);
    });
    after(async () => {
        tools?.dispose();
        await resetIntegrations();
        await tmp?.cleanup();
    });

    const write = (file: vscode.Uri, items: WriteItem[], source?: ArchiveReader, options: ArchiveWriteOptions = {}) =>
        format.write!(file, items, source, options);

    /** Creates an archive with a standard content and returns it opened. */
    async function standard(): Promise<{ file: vscode.Uri; r: ArchiveReader }> {
        const file = fresh();
        await write(file, [
            add('a.txt', 'AAA'),
            add('b.txt', 'BBB'),
            dirItem('d'),
            add('d/x.txt', 'XXX'),
            dirItem('d/sub'),
            add('d/sub/y.txt', 'YYY'),
            dirItem('empty'),
        ]);
        return { file, r: await format.open(file, undefined) };
    }

    describe('creating and reading', () => {
        it('creates an archive with files, folders and empty folders', async () => {
            const { r } = await standard();
            assert.deepStrictEqual(names(r), ['a.txt', 'b.txt', 'd/sub/y.txt', 'd/x.txt', 'empty/']);
            assert.deepStrictEqual(await contents(r), {
                'a.txt': 'AAA',
                'b.txt': 'BBB',
                'd/x.txt': 'XXX',
                'd/sub/y.txt': 'YYY',
            });
            assert.strictEqual(r.headerEncrypted, false);
        });

        it('keeps sizes and modification times', async () => {
            const file = fresh();
            const t1 = new Date(2019, 0, 2, 3, 4, 6).getTime();
            const t2 = new Date(2020, 11, 31, 23, 59, 58).getTime();
            await write(file, [add('f.bin', Buffer.alloc(12345, 7), {}, t1), dirItem('e', t2)]);
            const r = await format.open(file, undefined);
            const f = get(r, 'f.bin');
            assert.strictEqual(f.size, 12345);
            assert.strictEqual(f.dir, false);
            assert.strictEqual(f.encrypted, false);
            assert.ok(Math.abs(f.mtime - t1) < 1000, `${new Date(f.mtime).toISOString()} vs ${new Date(t1).toISOString()}`);
            const e = get(r, 'e');
            assert.strictEqual(e.dir, true);
            assert.strictEqual(e.size, 0);
            assert.ok(Math.abs(e.mtime - t2) < 1000);
        });

        it('handles unusual names: dash, spaces, umlauts, other scripts, @ and wildcards-like characters', async () => {
            const file = fresh();
            const list = ['-dash.txt', '--', 'with space.txt', 'äöüÄÖÜß.txt', '日本語/名前.txt', '@at.txt', '[x].txt', 'a;b,c.txt', '%TEMP%.txt', 'a$b.txt'];
            await write(
                file,
                list.map(p => add(p, 'content of ' + p)),
            );
            const r = await format.open(file, undefined);
            assert.deepStrictEqual(names(r), [...list].sort());
            const c = await contents(r);
            for (const p of list) {
                assert.strictEqual(c[p], 'content of ' + p);
            }
        });

        it('reads empty and binary files exactly', async () => {
            const file = fresh();
            const bin = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
            await write(file, [add('empty.txt', ''), add('bin.dat', bin)]);
            const r = await format.open(file, undefined);
            assert.strictEqual((await r.read(get(r, 'empty.txt'), undefined)).length, 0);
            assert.ok((await r.read(get(r, 'bin.dat'), undefined)).equals(bin));
        });

        it('reads a larger file', async () => {
            const file = fresh();
            const big = Buffer.alloc(3 * 1024 * 1024);
            for (let i = 0; i < big.length; i++) {
                big[i] = (i * 31) & 0xff;
            }
            await write(file, [add('big.bin', big, { compression: 'fastest' })]);
            const r = await format.open(file, undefined);
            assert.ok((await r.read(get(r, 'big.bin'), undefined)).equals(big));
        });

        it('reads only the named entry, not entries with the same name in subfolders', async () => {
            const file = fresh();
            await write(file, [add('same.txt', 'top'), add('d/same.txt', 'nested')]);
            const r = await format.open(file, undefined);
            assert.strictEqual((await r.read(get(r, 'same.txt'), undefined)).toString(), 'top');
            assert.strictEqual((await r.read(get(r, 'd/same.txt'), undefined)).toString(), 'nested');
        });

        it('folders read as empty', async () => {
            const { r } = await standard();
            assert.strictEqual((await r.read(get(r, 'empty'), undefined)).length, 0);
        });

        it('compression levels make a difference', async () => {
            const data = Buffer.from('compressible text '.repeat(20000));
            const stored = fresh();
            const best = fresh();
            await write(stored, [add('t.txt', data, { compression: 'store' })]);
            await write(best, [add('t.txt', data, { compression: 'best' })]);
            const s1 = (await fsp.stat(stored.fsPath)).size;
            const s2 = (await fsp.stat(best.fsPath)).size;
            assert.ok(s1 > data.length, `stored ${s1}`);
            assert.ok(s2 < data.length / 10, `best ${s2}`);
            const r = await format.open(stored, undefined);
            assert.ok((await r.read(get(r, 't.txt'), undefined)).equals(data));
        });

        it('refuses to create an empty archive', async () => {
            const file = fresh();
            const err = await rejects(write(file, []));
            assert.strictEqual(err.message, '7-Zip archives cannot be empty. Delete the archive file instead.');
            assert.ok(!fs.existsSync(file.fsPath));
        });

        it('an archive of only empty folders', async () => {
            const file = fresh();
            await write(file, [dirItem('e1'), dirItem('e2'), dirItem('e2/e3')]);
            const r = await format.open(file, undefined);
            assert.deepStrictEqual(names(r), ['e1/', 'e2/e3/']);
        });

        it('refuses invalid paths and leaves nothing behind', async () => {
            const file = fresh();
            const err = await rejects(write(file, [add('ok.txt', 'x'), add('../evil.txt', 'x')]));
            assert.match(err.message, /invalid path inside the archive/);
            assert.ok(!fs.existsSync(file.fsPath));
            assert.ok(!fs.existsSync(path.join(path.dirname(tmp.dir), 'evil.txt')));
            assert.deepStrictEqual(
                (await fsp.readdir(tmp.dir)).filter(x => x.includes('.tmp')),
                [],
            );
        });

        it('a file that is not an archive cannot be opened', async () => {
            const file = path.join(tmp.dir, 'garbage.7z');
            await fsp.writeFile(file, 'this is not an archive');
            const err = await rejects(format.open(vscode.Uri.file(file), undefined));
            assert.ok(!(err instanceof PasswordRequiredError));
            assert.ok(err.message.startsWith('7-Zip: '), err.message);
        });

        it('a missing file cannot be opened', async () => {
            const err = await rejects(format.open(vscode.Uri.file(path.join(tmp.dir, 'missing.7z')), undefined));
            assert.ok(err.message.startsWith('7-Zip: '), err.message);
            // Windows: "The system cannot find the file specified", Linux: "No such file or directory"
            assert.match(err.message, /cannot find|no such file/i);
        });

        it('opens archives of other formats that 7-Zip knows, e.g. ZIP named .7z', async () => {
            const src = path.join(tmp.dir, 'zsrc');
            await writeTree(src, { 'z.txt': 'zip content' });
            const file = path.join(tmp.dir, 'really-a-zip.7z');
            await z(['a', '-tzip', file, 'z.txt'], src);
            const r = await format.open(vscode.Uri.file(file), undefined);
            assert.deepStrictEqual(await contents(r), { 'z.txt': 'zip content' });
        });
    });

    describe('updating', () => {
        it('does not touch the archive when nothing changed', async () => {
            const { file, r } = await standard();
            const before = await fsp.stat(file.fsPath);
            await write(file, keepAll(r), r);
            const after = await fsp.stat(file.fsPath);
            assert.strictEqual(after.mtimeMs, before.mtimeMs);
            assert.strictEqual(after.size, before.size);
        });

        it('adds files to an existing archive', async () => {
            const { file, r } = await standard();
            await write(file, [...keepAll(r), add('new.txt', 'NEW'), add('d/new2.txt', 'N2')], r);
            const r2 = await format.open(file, undefined);
            assert.deepStrictEqual(names(r2), ['a.txt', 'b.txt', 'd/new2.txt', 'd/sub/y.txt', 'd/x.txt', 'empty/', 'new.txt']);
            const c = await contents(r2);
            assert.strictEqual(c['new.txt'], 'NEW');
            assert.strictEqual(c['a.txt'], 'AAA');
        });

        it('replaces the content of a file', async () => {
            const { file, r } = await standard();
            const items = keepAll(r).map(i => (i.path === 'a.txt' ? add('a.txt', 'replaced') : i));
            await write(file, items, r);
            const r2 = await format.open(file, undefined);
            assert.strictEqual((await contents(r2))['a.txt'], 'replaced');
            assert.strictEqual(r2.items.filter(i => i.path === 'a.txt').length, 1);
        });

        it('deletes files', async () => {
            const { file, r } = await standard();
            await write(
                file,
                keepAll(r).filter(i => i.path !== 'b.txt' && i.path !== 'd/sub/y.txt'),
                r,
            );
            const r2 = await format.open(file, undefined);
            assert.deepStrictEqual(names(r2), ['a.txt', 'd/x.txt', 'empty/']);
        });

        it('deletes a folder with its content', async () => {
            const { file, r } = await standard();
            await write(
                file,
                keepAll(r).filter(i => !(i.path === 'd' || i.path.startsWith('d/'))),
                r,
            );
            const r2 = await format.open(file, undefined);
            assert.deepStrictEqual(names(r2), ['a.txt', 'b.txt', 'empty/']);
        });

        it('deletes an empty folder', async () => {
            const { file, r } = await standard();
            await write(
                file,
                keepAll(r).filter(i => i.path !== 'empty'),
                r,
            );
            const r2 = await format.open(file, undefined);
            assert.deepStrictEqual(names(r2), ['a.txt', 'b.txt', 'd/sub/y.txt', 'd/x.txt']);
        });

        it('a folder that becomes empty stays as a folder', async () => {
            const { file, r } = await standard();
            await write(
                file,
                // The manager passes the folder as a "dir" item; the archive has no entry for it
                // (7z archives made from files only), so planUpdate adds it as an empty folder
                [...keepAll(r).filter(i => !i.path.startsWith('d/sub/')), dirItem('d/sub')],
                r,
            );
            const r2 = await format.open(file, undefined);
            assert.deepStrictEqual(names(r2), ['a.txt', 'b.txt', 'd/sub/', 'd/x.txt', 'empty/']);
        });

        it('renames a file', async () => {
            const { file, r } = await standard();
            const items = keepAll(r).map(i => (i.path === 'a.txt' ? keep(get(r, 'a.txt'), 'renamed.txt') : i));
            await write(file, items, r);
            const r2 = await format.open(file, undefined);
            assert.deepStrictEqual(names(r2), ['b.txt', 'd/sub/y.txt', 'd/x.txt', 'empty/', 'renamed.txt']);
            assert.strictEqual((await contents(r2))['renamed.txt'], 'AAA');
        });

        it('moves a file into another folder', async () => {
            const { file, r } = await standard();
            const items = keepAll(r).map(i => (i.path === 'a.txt' ? keep(get(r, 'a.txt'), 'd/sub/a.txt') : i));
            await write(file, items, r);
            const r2 = await format.open(file, undefined);
            assert.deepStrictEqual(names(r2), ['b.txt', 'd/sub/a.txt', 'd/sub/y.txt', 'd/x.txt', 'empty/']);
            assert.strictEqual((await contents(r2))['d/sub/a.txt'], 'AAA');
        });

        it('renames a folder with its content', async () => {
            const { file, r } = await standard();
            const items: WriteItem[] = keepAll(r).map(i =>
                i.path === 'd' || i.path.startsWith('d/')
                    ? i.kind === 'keep'
                        ? keep(i.item, 'e' + i.path.slice(1))
                        : dirItem('e' + i.path.slice(1))
                    : i,
            );
            await write(file, items, r);
            const r2 = await format.open(file, undefined);
            assert.deepStrictEqual(names(r2), ['a.txt', 'b.txt', 'e/sub/y.txt', 'e/x.txt', 'empty/']);
            const c = await contents(r2);
            assert.strictEqual(c['e/x.txt'], 'XXX');
            assert.strictEqual(c['e/sub/y.txt'], 'YYY');
        });

        it('renames an empty folder', async () => {
            const { file, r } = await standard();
            const items = keepAll(r).map(i => (i.path === 'empty' ? dirItem('vacant') : i));
            await write(file, items, r);
            const r2 = await format.open(file, undefined);
            assert.ok(names(r2).includes('vacant/'), names(r2).join());
            assert.ok(!names(r2).includes('empty/'));
        });

        it('swaps the names of two files', async () => {
            const { file, r } = await standard();
            const items = keepAll(r).map(i =>
                i.path === 'a.txt' ? keep(get(r, 'a.txt'), 'b.txt') : i.path === 'b.txt' ? keep(get(r, 'b.txt'), 'a.txt') : i,
            );
            await write(file, items, r);
            const r2 = await format.open(file, undefined);
            assert.deepStrictEqual(names(r2), ['a.txt', 'b.txt', 'd/sub/y.txt', 'd/x.txt', 'empty/']);
            const c = await contents(r2);
            assert.strictEqual(c['a.txt'], 'BBB');
            assert.strictEqual(c['b.txt'], 'AAA');
        });

        it('a file takes the name of the folder it was in', async () => {
            const file = fresh();
            await write(file, [dirItem('d'), add('d/x', 'X')]);
            const r = await format.open(file, undefined);
            await write(file, [keep(get(r, 'd/x'), 'd')], r);
            const r2 = await format.open(file, undefined);
            assert.deepStrictEqual(names(r2), ['d']);
            assert.strictEqual((await contents(r2))['d'], 'X');
        });

        it('combines delete, rename, replace and add in one update', async () => {
            const { file, r } = await standard();
            const items: WriteItem[] = [
                keep(get(r, 'a.txt'), 'd/a-moved.txt'),
                add('b.txt', 'B2'),
                dirItem('d'),
                keep(get(r, 'd/x.txt')),
                dirItem('newdir'),
                add('newdir/n.txt', 'N', { compression: 'store' }),
                dirItem('newempty'),
            ];
            await write(file, items, r);
            const r2 = await format.open(file, undefined);
            assert.deepStrictEqual(names(r2), ['b.txt', 'd/a-moved.txt', 'd/x.txt', 'newdir/n.txt', 'newempty/']);
            assert.deepStrictEqual(await contents(r2), {
                'b.txt': 'B2',
                'd/a-moved.txt': 'AAA',
                'd/x.txt': 'XXX',
                'newdir/n.txt': 'N',
            });
        });

        it('deleting everything leaves an empty archive', async () => {
            const { file, r } = await standard();
            await write(file, [], r);
            assert.ok(fs.existsSync(file.fsPath));
            const r2 = await format.open(file, undefined);
            assert.deepStrictEqual(r2.items, []);
        });

        it('handles names starting with a dash and with spaces in deletes and renames', async () => {
            const file = fresh();
            await write(file, [add('-a.txt', '1'), add('b c.txt', '2'), add('-d e.txt', '3'), add('ä.txt', '4')]);
            const r = await format.open(file, undefined);
            await write(file, [keep(get(r, '-a.txt'), '-renamed.txt'), keep(get(r, 'ä.txt'), 'ö.txt')], r);
            const r2 = await format.open(file, undefined);
            assert.deepStrictEqual(names(r2), ['-renamed.txt', 'ö.txt']);
            assert.deepStrictEqual(await contents(r2), { '-renamed.txt': '1', 'ö.txt': '4' });
        });

        it('does not treat names as wildcards when deleting', async () => {
            const file = fresh();
            await write(file, [add('*.txt'.replace('*', 'star'), '1'), add('a.txt', '2'), add('b.txt', '3')]);
            const r = await format.open(file, undefined);
            // Delete only "a.txt"; "b.txt" and "star.txt" stay
            await write(file, [keep(get(r, 'star.txt')), keep(get(r, 'b.txt'))], r);
            const r2 = await format.open(file, undefined);
            assert.deepStrictEqual(names(r2), ['b.txt', 'star.txt']);
        });

        it('deleting a top-level file does not delete files with the same name in subfolders', async () => {
            const file = fresh();
            await write(file, [add('same.txt', 'top'), add('d/same.txt', 'nested')]);
            const r = await format.open(file, undefined);
            await write(file, [keep(get(r, 'd/same.txt'))], r);
            const r2 = await format.open(file, undefined);
            assert.deepStrictEqual(names(r2), ['d/same.txt']);
        });

        it('a failed update leaves the archive unchanged', async () => {
            const { file, r } = await standard();
            const before = await fsp.readFile(file.fsPath);
            const err = await rejects(write(file, [...keepAll(r), add('bad/../x', 'x')], r));
            assert.match(err.message, /invalid path/);
            assert.ok((await fsp.readFile(file.fsPath)).equals(before));
            assert.deepStrictEqual(
                (await fsp.readdir(tmp.dir)).filter(x => x.includes('.tmp')),
                [],
            );
        });

        it('fails without touching the archive when the source is not the archive any more', async () => {
            const { file, r } = await standard();
            // Someone else replaced the archive in the meantime: "a.txt" is gone
            const other = fresh();
            await write(other, [add('zzz.txt', 'Z')]);
            await fsp.copyFile(other.fsPath, file.fsPath);
            const before = await fsp.readFile(file.fsPath);
            const err = await rejects(write(file, keepAll(r).filter(i => i.path !== 'b.txt'), r));
            assert.match(err.message, /did not come out as expected/);
            assert.ok((await fsp.readFile(file.fsPath)).equals(before));
        });
    });

    describe('encryption', () => {
        it('encrypts files only: the list is readable, the contents need the password', async () => {
            const file = fresh();
            await write(file, [add('secret.txt', 'top secret', { encrypt: true, password: 'pw1' }), add('plain.txt', 'open')]);
            const r = await format.open(file, undefined);
            assert.strictEqual(r.headerEncrypted, false);
            assert.strictEqual(get(r, 'secret.txt').encrypted, true);
            assert.strictEqual(get(r, 'plain.txt').encrypted, false);
            assert.strictEqual((await r.read(get(r, 'plain.txt'), undefined)).toString(), 'open');
            const missing = await rejects(r.read(get(r, 'secret.txt'), undefined));
            assert.ok(missing instanceof PasswordRequiredError);
            assert.strictEqual(missing.wrong, false);
            const wrong = await rejects(r.read(get(r, 'secret.txt'), 'nope'));
            assert.ok(wrong instanceof PasswordRequiredError, String(wrong));
            assert.strictEqual(wrong.wrong, true);
            assert.strictEqual((await r.read(get(r, 'secret.txt'), 'pw1')).toString(), 'top secret');
        });

        it('different passwords per group', async () => {
            const file = fresh();
            await write(file, [add('one.txt', '1', { encrypt: true, password: 'p1' }), add('two.txt', '2', { encrypt: true, password: 'p2' })]);
            const r = await format.open(file, undefined);
            assert.strictEqual((await r.read(get(r, 'one.txt'), 'p1')).toString(), '1');
            assert.strictEqual((await r.read(get(r, 'two.txt'), 'p2')).toString(), '2');
            const err = await rejects(r.read(get(r, 'one.txt'), 'p2'));
            assert.ok(err instanceof PasswordRequiredError);
        });

        it('passwords with spaces, quotes and umlauts', async () => {
            const file = fresh();
            const pw = 'pa ss "wörd" -x';
            await write(file, [add('s.txt', 'S', { encrypt: true, password: pw })]);
            const r = await format.open(file, undefined);
            assert.strictEqual((await r.read(get(r, 's.txt'), pw)).toString(), 'S');
        });

        it('header encryption: the archive cannot be listed without the password', async () => {
            const file = fresh();
            await write(file, [add('h.txt', 'hidden'), dirItem('hd'), add('hd/i.txt', 'inner')], undefined, { headerPassword: 'hpw' });
            const missing = await rejects(format.open(file, undefined));
            assert.ok(missing instanceof PasswordRequiredError, String(missing));
            assert.strictEqual(missing.wrong, false);
            const wrong = await rejects(format.open(file, 'bad'));
            assert.ok(wrong instanceof PasswordRequiredError, String(wrong));
            assert.strictEqual(wrong.wrong, true);
            const r = await format.open(file, 'hpw');
            assert.strictEqual(r.headerEncrypted, true);
            assert.deepStrictEqual(names(r), ['h.txt', 'hd/i.txt']);
            assert.ok(r.items.filter(i => !i.dir).every(i => i.encrypted));
            assert.deepStrictEqual(await contents(r, 'hpw'), { 'h.txt': 'hidden', 'hd/i.txt': 'inner' });
            const err = await rejects(r.read(get(r, 'h.txt'), 'bad'));
            assert.ok(err instanceof PasswordRequiredError, String(err));
            assert.strictEqual(err.wrong, true);
        });

        it('header encryption is kept when the archive is updated', async () => {
            const file = fresh();
            await write(file, [add('a.txt', 'A'), add('b.txt', 'B'), add('c.txt', 'C')], undefined, { headerPassword: 'hpw' });
            const r = await format.open(file, 'hpw');
            await write(
                file,
                [keep(get(r, 'a.txt'), 'a2.txt'), keep(get(r, 'c.txt')), add('n.txt', 'N')],
                r,
                { headerPassword: 'hpw', sourcePassword: 'hpw' },
            );
            assert.ok((await rejects(format.open(file, undefined))) instanceof PasswordRequiredError);
            const r2 = await format.open(file, 'hpw');
            assert.deepStrictEqual(await contents(r2, 'hpw'), { 'a2.txt': 'A', 'c.txt': 'C', 'n.txt': 'N' });
        });

        it('updating a header-encrypted archive without its password fails and keeps it', async () => {
            const file = fresh();
            await write(file, [add('a.txt', 'A'), add('b.txt', 'B')], undefined, { headerPassword: 'hpw' });
            const r = await format.open(file, 'hpw');
            const before = await fsp.readFile(file.fsPath);
            const err = await rejects(write(file, [keep(get(r, 'a.txt'))], r, {}));
            assert.ok(err instanceof Error);
            assert.ok((await fsp.readFile(file.fsPath)).equals(before));
            assert.deepStrictEqual(
                (await fsp.readdir(tmp.dir)).filter(x => x.includes('.tmp')),
                [],
            );
        });

        it('deleting from a solid archive with encrypted files works with the source password', async () => {
            const file = fresh();
            await write(file, [
                add('a.txt', 'A'.repeat(1000), { encrypt: true, password: 'spw' }),
                add('b.txt', 'B'.repeat(1000), { encrypt: true, password: 'spw' }),
            ]);
            const r = await format.open(file, undefined);
            await write(file, [keep(get(r, 'b.txt'))], r, { sourcePassword: 'spw' });
            const r2 = await format.open(file, undefined);
            assert.deepStrictEqual(names(r2), ['b.txt']);
            assert.strictEqual((await r2.read(get(r2, 'b.txt'), 'spw')).toString(), 'B'.repeat(1000));
        });

        it('deleting from a solid archive with encrypted files fails without the source password', async () => {
            const file = fresh();
            await write(file, [
                add('a.txt', 'A'.repeat(1000), { encrypt: true, password: 'spw' }),
                add('b.txt', 'B'.repeat(1000), { encrypt: true, password: 'spw' }),
            ]);
            const r = await format.open(file, undefined);
            const before = await fsp.readFile(file.fsPath);
            await rejects(write(file, [keep(get(r, 'b.txt'))], r, {}));
            assert.ok((await fsp.readFile(file.fsPath)).equals(before));
        });
    });

    describe('volumes', () => {
        it('reads a 7z archive split into volumes through its first volume', async () => {
            const src = path.join(tmp.dir, 'vsrc');
            const data = Buffer.alloc(300 * 1024);
            for (let i = 0; i < data.length; i++) {
                data[i] = (i * 7919) % 251;
            }
            await writeTree(src, { 'big.bin': data, 'small.txt': 'small' });
            const vol = path.join(tmp.dir, 'vol.7z');
            await z(['a', '-t7z', '-mx0', '-v100k', vol, 'big.bin', 'small.txt'], src);
            const parts = (await fsp.readdir(tmp.dir)).filter(x => x.startsWith('vol.7z.')).sort();
            assert.ok(parts.length >= 3, parts.join());
            assert.ok(!format.canOpen(vscode.Uri.file(vol + '.001')), 'volumes are not opened by the 7z format');
            const r = await SevenZipArchive.open(sevenZip!, vol + '.001', undefined);
            assert.deepStrictEqual(names(r), ['big.bin', 'small.txt']);
            assert.ok((await r.read(get(r, 'big.bin'), undefined)).equals(data));
            assert.strictEqual((await r.read(get(r, 'small.txt'), undefined)).toString(), 'small');
        });

        it('a missing volume is an error', async () => {
            const src = path.join(tmp.dir, 'vsrc2');
            await writeTree(src, { 'big.bin': Buffer.alloc(250 * 1024, 1) });
            const vol = path.join(tmp.dir, 'vol2.7z');
            await z(['a', '-t7z', '-mx0', '-v100k', vol, 'big.bin'], src);
            await fsp.rm(vol + '.002');
            let err: Error | undefined;
            try {
                const r = await SevenZipArchive.open(sevenZip!, vol + '.001', undefined);
                await r.read(get(r, 'big.bin'), undefined);
            } catch (e) {
                err = e as Error;
            }
            assert.ok(err, 'reading must fail');
            assert.ok(!(err instanceof PasswordRequiredError));
        });
    });

    describe('read-only formats', () => {
        const ro = (id: string): ArchiveFormat => SevenZipReadOnlyFormat.all(tools).find(f => f.id === id)!;
        const tarFmt = (id: string): ArchiveFormat => SevenZipTarFormat.all(tools).find(f => f.id === id)!;
        let src: string;

        before(async () => {
            src = path.join(tmp.dir, 'rosrc');
            await writeTree(src, { 'one.txt': 'first file', 'sub/two.txt': 'second file', 'sub/deeper/three.txt': 'third', 'emptydir/': '' });
        });

        it('WIM', async () => {
            const file = path.join(tmp.dir, 'x.wim');
            await z(['a', '-twim', file, 'one.txt', 'sub'], src);
            const f = ro('wim');
            assert.ok(f.canOpen(vscode.Uri.file(file)));
            const r = await f.open(vscode.Uri.file(file), undefined);
            assert.deepStrictEqual(names(r), ['one.txt', 'sub/', 'sub/deeper/', 'sub/deeper/three.txt', 'sub/two.txt']);
            assert.deepStrictEqual(await contents(r), { 'one.txt': 'first file', 'sub/two.txt': 'second file', 'sub/deeper/three.txt': 'third' });
            assert.strictEqual(f.write, undefined);
        });

        // For BZ2 and XZ "7z l -slt" prints the entry block without a "Path = " line (only
        // "Size = " and "Packed Size = "); the entry is then named after the archive.
        for (const [id, type, ext] of [
            ['gz', 'gzip', '.gz'],
            ['bz2', 'bzip2', '.bz2'],
            ['xz', 'xz', '.xz'],
        ] as const) {
            it(`${id.toUpperCase()} single compressed file lists its one entry`, async () => {
                const file = path.join(tmp.dir, 'one.txt' + ext);
                await z(['a', `-t${type}`, file, 'one.txt'], src);
                const r = await ro(id).open(vscode.Uri.file(file), undefined);
                assert.strictEqual(r.items.length, 1);
                assert.strictEqual(r.items[0].path, 'one.txt');
                assert.strictEqual(r.items[0].dir, false);
                assert.strictEqual((await r.read(r.items[0], undefined)).toString(), 'first file');
            });
        }

        it('GZ without a stored name is named after the archive', async () => {
            const file = path.join(tmp.dir, 'noname.dat.gz');
            const zlib = await import('zlib');
            await fsp.writeFile(file, zlib.gzipSync(Buffer.from('zlib data')));
            const r = await ro('gz').open(vscode.Uri.file(file), undefined);
            assert.deepStrictEqual(
                r.items.map(i => i.path),
                ['noname.dat'],
            );
            assert.strictEqual(r.items[0].mtime, 0);
            assert.strictEqual((await r.read(r.items[0], undefined)).toString(), 'zlib data');
        });

        it('CAB made with makecab', async function () {
            const makecab = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'makecab.exe');
            if (!fs.existsSync(makecab)) {
                this.skip();
            }
            const file = path.join(tmp.dir, 'one.cab');
            const res = await runTool(makecab, [path.join(src, 'one.txt'), file], { cwd: tmp.dir });
            assert.strictEqual(res.code, 0, res.stdout.toString());
            const f = ro('cab');
            assert.ok(f.canOpen(vscode.Uri.file(file)));
            const r = await f.open(vscode.Uri.file(file), undefined);
            assert.deepStrictEqual(names(r), ['one.txt']);
            assert.strictEqual((await r.read(r.items[0], undefined)).toString(), 'first file');
        });

        it('a damaged read-only archive gives a 7-Zip error', async () => {
            const file = path.join(tmp.dir, 'broken.iso');
            await fsp.writeFile(file, Buffer.alloc(4096, 0x41));
            const err = await rejects(ro('iso').open(vscode.Uri.file(file), undefined));
            assert.ok(err.message.startsWith('7-Zip: '), err.message);
        });

        for (const [id, type, ext] of [
            ['tbz2', 'bzip2', '.tar.bz2'],
            ['txz', 'xz', '.tar.xz'],
            ['tbz2', 'bzip2', '.tbz2'],
            ['txz', 'xz', '.txz'],
        ] as const) {
            it(`compressed TAR ${ext}: unpacked to a temporary TAR that dispose removes`, async () => {
                const tar = path.join(tmp.dir, `pack${ext}.tar`);
                await fsp.rm(tar, { force: true });
                await z(['a', '-ttar', tar, 'one.txt', 'sub', 'emptydir'], src);
                const file = path.join(tmp.dir, `x${n++}${ext}`);
                await z(['a', `-t${type}`, file, tar]);
                const f = tarFmt(id);
                assert.ok(f.canOpen(vscode.Uri.file(file)));
                assert.strictEqual(f.write, undefined);
                const r = await f.open(vscode.Uri.file(file), undefined);
                assert.deepStrictEqual(names(r), ['emptydir/', 'one.txt', 'sub/', 'sub/deeper/', 'sub/deeper/three.txt', 'sub/two.txt']);
                assert.deepStrictEqual(await contents(r), {
                    'one.txt': 'first file',
                    'sub/two.txt': 'second file',
                    'sub/deeper/three.txt': 'third',
                });
                const temp = (r as unknown as { temp: string }).temp;
                assert.ok(typeof temp === 'string' && fs.existsSync(temp), 'temporary tar exists while open');
                assert.ok(r.dispose);
                await r.dispose!();
                assert.ok(!fs.existsSync(temp), 'temporary tar removed by dispose');
            });
        }

        it('a damaged compressed TAR fails', async () => {
            const file = path.join(tmp.dir, 'broken.tar.xz');
            await fsp.writeFile(file, 'definitely not xz');
            const err = await rejects(tarFmt('txz').open(vscode.Uri.file(file), undefined));
            assert.ok(err instanceof Error);
        });
    });
});
