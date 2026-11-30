import * as assert from 'assert';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { writeZip, ZipArchive } from '../../archive/zipfile';
import { makeTempDir, rejects } from '../helpers';
import { centralPositions, dirItem, entry, fileItem, listDir, MTIME, randomData, tempFiles, textData, writeAndOpen } from './zipTestUtil';

describe('zip: write and read back', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let file: string;

    beforeEach(async () => {
        tmp = await makeTempDir('zip-rt-');
        file = path.join(tmp.dir, 'test.zip');
    });
    afterEach(async () => {
        await tmp.cleanup();
    });

    describe('entries', () => {
        it('round-trips files, folders and nested paths in order', async () => {
            const zip = await writeAndOpen(file, [
                dirItem('a'),
                dirItem('a/b'),
                fileItem('a/b/c.txt', 'deep'),
                fileItem('a/one.txt', 'one'),
                fileItem('root.txt', 'root'),
                dirItem('empty'),
            ]);
            assert.deepStrictEqual(
                zip.items.map(i => [i.path, i.dir]),
                [['a', true], ['a/b', true], ['a/b/c.txt', false], ['a/one.txt', false], ['root.txt', false], ['empty', true]],
            );
            assert.strictEqual((await zip.read(entry(zip, 'a/b/c.txt'), undefined)).toString(), 'deep');
            assert.strictEqual((await zip.read(entry(zip, 'a/one.txt'), undefined)).toString(), 'one');
            assert.strictEqual((await zip.read(entry(zip, 'root.txt'), undefined)).toString(), 'root');
        });

        it('reading a folder returns an empty buffer', async () => {
            const zip = await writeAndOpen(file, [dirItem('d')]);
            const b = await zip.read(zip.items[0], undefined);
            assert.strictEqual(b.length, 0);
        });

        it('stores folders with a trailing slash, size 0 and the directory attribute', async () => {
            const zip = await writeAndOpen(file, [dirItem('dir/sub')]);
            const e = entry(zip, 'dir/sub');
            assert.strictEqual(e.size, 0);
            assert.strictEqual(e.compressedSize, 0);
            assert.strictEqual(e.externalAttr, 0x10);
            assert.strictEqual(e.method, 0);
            const raw = await fsp.readFile(file);
            assert.ok(raw.includes(Buffer.from('dir/sub/')));
        });

        it('round-trips empty files', async () => {
            const zip = await writeAndOpen(file, [fileItem('empty.txt', ''), fileItem('empty2.bin', Buffer.alloc(0), { compression: 'best' })]);
            for (const e of zip.items) {
                assert.strictEqual(e.dir, false);
                assert.strictEqual(e.size, 0);
                assert.strictEqual(e.compressedSize, 0);
                assert.strictEqual(e.method, 0, 'empty files are stored');
                assert.strictEqual(e.crc, 0);
                assert.strictEqual((await zip.read(e, undefined)).length, 0);
            }
        });

        it('writes an archive without entries', async () => {
            const zip = await writeAndOpen(file, []);
            assert.deepStrictEqual(zip.items, []);
            assert.strictEqual((await fsp.stat(file)).size, 22);
        });

        it('round-trips unicode names and sets the UTF-8 flag only when needed', async () => {
            const names = ['ascii.txt', 'Umlaute äöüÄÖÜß.txt', '日本語/ファイル.txt', 'emoji 😀.txt', 'cyr жук.txt'];
            const zip = await writeAndOpen(file, names.map((n, i) => fileItem(n, `content ${i}`)));
            assert.deepStrictEqual(zip.items.map(i => i.path), names);
            for (let i = 0; i < names.length; i++) {
                const e = entry(zip, names[i]);
                assert.strictEqual(e.flags & 0x800, i === 0 ? 0 : 0x800, names[i]);
                assert.strictEqual((await zip.read(e, undefined)).toString(), `content ${i}`);
            }
        });

        it('sets the UTF-8 flag for unicode folder names', async () => {
            const zip = await writeAndOpen(file, [dirItem('Ordner äöü'), dirItem('plain')]);
            assert.strictEqual(entry(zip, 'Ordner äöü').flags & 0x800, 0x800);
            assert.strictEqual(entry(zip, 'plain').flags & 0x800, 0);
        });

        it('round-trips names with spaces and special ASCII characters', async () => {
            const names = ['a b c.txt', "it's (1) [x] {y} #~!@$%^&+=;,.txt", 'dir with space/file .txt'];
            const zip = await writeAndOpen(file, names.map(n => fileItem(n, n)));
            assert.deepStrictEqual(zip.items.map(i => i.path), names);
            for (const n of names) {
                assert.strictEqual((await zip.read(entry(zip, n), undefined)).toString(), n);
            }
        });

        it('round-trips binary data with all byte values', async () => {
            const all = Buffer.alloc(256 * 40);
            for (let i = 0; i < all.length; i++) {
                all[i] = i & 0xff;
            }
            const zip = await writeAndOpen(file, [fileItem('bytes.bin', all), fileItem('random.bin', randomData(12345, 9))]);
            assert.ok((await zip.read(entry(zip, 'bytes.bin'), undefined)).equals(all));
            assert.ok((await zip.read(entry(zip, 'random.bin'), undefined)).equals(randomData(12345, 9)));
        });

        it('round-trips large data (compressible and incompressible)', async function () {
            this.timeout(60000);
            const text = textData(80000); // about 4.5 MB
            const rnd = randomData(3 * 1024 * 1024, 11);
            const zip = await writeAndOpen(file, [fileItem('big.txt', text), fileItem('big.bin', rnd, { compression: 'fastest' })]);
            const t = entry(zip, 'big.txt');
            assert.strictEqual(t.size, text.length);
            assert.ok(t.compressedSize < text.length / 5);
            assert.ok((await zip.read(t, undefined)).equals(text));
            const r = entry(zip, 'big.bin');
            assert.strictEqual(r.method, 0, 'incompressible data is stored');
            assert.ok((await zip.read(r, undefined)).equals(rnd));
        });

        it('records size, CRC and the Windows "made by" values', async () => {
            const data = Buffer.from('123456789', 'latin1');
            const zip = await writeAndOpen(file, [fileItem('n.txt', data, { compression: 'store' })]);
            const e = entry(zip, 'n.txt');
            assert.strictEqual(e.size, 9);
            assert.strictEqual(e.compressedSize, 9);
            assert.strictEqual(e.crc, 0xcbf43926);
            assert.strictEqual(e.versionMadeBy, 63);
            assert.strictEqual(e.externalAttr, 0x20);
            assert.strictEqual(e.encrypted, false);
            assert.strictEqual(e.aes, undefined);
            assert.strictEqual(e.disk, 0);
            assert.strictEqual(e.offset, 0);
            assert.strictEqual(e.flags, 0);
        });

        it('reads the entries in any order and repeatedly', async () => {
            const items = Array.from({ length: 20 }, (_, i) => fileItem(`f${i}.txt`, `data ${i} `.repeat(i + 1)));
            const zip = await writeAndOpen(file, items);
            for (const i of [19, 0, 7, 7, 13, 1]) {
                assert.strictEqual((await zip.read(entry(zip, `f${i}.txt`), undefined)).toString(), `data ${i} `.repeat(i + 1));
            }
        });

        it('reads entries concurrently', async () => {
            const items = Array.from({ length: 30 }, (_, i) => fileItem(`f${i}.txt`, `data ${i} `.repeat(100 + i)));
            const zip = await writeAndOpen(file, items);
            const all = await Promise.all(zip.items.map(e => zip.read(e, undefined)));
            all.forEach((b, i) => assert.strictEqual(b.toString(), `data ${i} `.repeat(100 + i)));
        });

        it('does not keep the archive file open after open() and read()', async () => {
            const zip = await writeAndOpen(file, [fileItem('a.txt', 'a')]);
            await zip.read(zip.items[0], undefined);
            // Renaming fails on Windows while a handle is open without delete sharing; it must work here
            const moved = path.join(tmp.dir, 'moved.zip');
            await fsp.rename(file, moved);
            await fsp.rm(moved);
        });
    });

    describe('compression levels', () => {
        const text = textData(3000);

        it('"store" stores the data uncompressed', async () => {
            const zip = await writeAndOpen(file, [fileItem('t.txt', text, { compression: 'store' })]);
            const e = entry(zip, 't.txt');
            assert.strictEqual(e.method, 0);
            assert.strictEqual(e.compressedSize, text.length);
            assert.ok((await zip.read(e, undefined)).equals(text));
            // Stored data appears verbatim in the file
            assert.ok((await fsp.readFile(file)).includes(text));
        });

        for (const level of ['fastest', 'normal', 'best'] as const) {
            it(`"${level}" deflates compressible data`, async () => {
                const zip = await writeAndOpen(file, [fileItem('t.txt', text, { compression: level })]);
                const e = entry(zip, 't.txt');
                assert.strictEqual(e.method, 8);
                assert.ok(e.compressedSize < text.length / 3, `${e.compressedSize} vs ${text.length}`);
                assert.ok((await zip.read(e, undefined)).equals(text));
            });

            it(`"${level}" stores data that does not get smaller`, async () => {
                const rnd = randomData(5000, 2);
                const zip = await writeAndOpen(file, [fileItem('r.bin', rnd, { compression: level }), fileItem('one.txt', 'x', { compression: level })]);
                for (const e of zip.items) {
                    assert.strictEqual(e.method, 0, e.path);
                    assert.strictEqual(e.compressedSize, e.size, e.path);
                }
                assert.ok((await zip.read(entry(zip, 'r.bin'), undefined)).equals(rnd));
                assert.strictEqual((await zip.read(entry(zip, 'one.txt'), undefined)).toString(), 'x');
            });
        }

        it('"best" is not larger than "fastest" and the levels really differ', async () => {
            const data = Buffer.concat([textData(20000), randomData(1000, 1), textData(5000)]);
            const sizes: Record<string, number> = {};
            for (const level of ['fastest', 'normal', 'best'] as const) {
                const zip = await writeAndOpen(file, [fileItem('d', data, { compression: level })]);
                sizes[level] = zip.items[0].compressedSize;
            }
            assert.ok(sizes.best <= sizes.normal && sizes.normal <= sizes.fastest, JSON.stringify(sizes));
            assert.ok(sizes.best < sizes.fastest, JSON.stringify(sizes));
        });

        it('mixes levels per entry', async () => {
            const zip = await writeAndOpen(file, [
                fileItem('s.txt', text, { compression: 'store' }),
                fileItem('n.txt', text, { compression: 'normal' }),
            ]);
            assert.strictEqual(entry(zip, 's.txt').method, 0);
            assert.strictEqual(entry(zip, 'n.txt').method, 8);
        });

        it('writes "version needed" 10 for stored and 20 for deflated entries and folders', async () => {
            await writeZip(file, [fileItem('s.txt', text, { compression: 'store' }), fileItem('d.txt', text), dirItem('dir')], undefined, {});
            const raw = await fsp.readFile(file);
            const cps = centralPositions(raw);
            assert.deepStrictEqual(cps.map(p => raw.readUInt16LE(p + 6)), [10, 20, 20]);
            // Local headers agree
            const locals = cps.map(p => raw.readUInt32LE(p + 42));
            assert.deepStrictEqual(locals.map(p => raw.readUInt16LE(p + 4)), [10, 20, 20]);
        });
    });

    describe('timestamps', () => {
        it('keeps the modification time with one second precision', async () => {
            const t = new Date(2023, 10, 5, 8, 9, 11, 765).getTime();
            const zip = await writeAndOpen(file, [fileItem('a', 'x', { mtime: t }), dirItem('d', t)]);
            for (const e of zip.items) {
                assert.strictEqual(e.mtime, Math.floor(t / 1000) * 1000, e.path);
            }
        });

        it('writes the DOS date and time in local time with two second precision', async () => {
            const t = new Date(2023, 10, 5, 8, 9, 11).getTime();
            const zip = await writeAndOpen(file, [fileItem('a', 'x', { mtime: t })]);
            const e = zip.items[0];
            assert.strictEqual(e.dosDate, ((2023 - 1980) << 9) | (11 << 5) | 5);
            assert.strictEqual(e.dosTime, (8 << 11) | (9 << 5) | 5);
        });

        it('clamps the DOS date before 1980 but keeps the real time in the extended field', async () => {
            const t = new Date(1975, 2, 3, 4, 5, 6).getTime();
            const zip = await writeAndOpen(file, [fileItem('old', 'x', { mtime: t })]);
            const e = zip.items[0];
            assert.strictEqual(e.dosDate, (0 << 9) | (1 << 5) | 1);
            assert.strictEqual(e.dosTime, 0);
            assert.strictEqual(e.mtime, t);
        });

        it('handles an invalid time without failing', async () => {
            const zip = await writeAndOpen(file, [fileItem('nan', 'x', { mtime: NaN })]);
            const e = zip.items[0];
            assert.strictEqual(e.dosDate, (0 << 9) | (1 << 5) | 1);
            assert.ok(Number.isFinite(e.mtime));
            assert.strictEqual((await zip.read(e, undefined)).toString(), 'x');
        });

        // The extended timestamp holds a 32-bit Unix time; after 2038 the DOS date (up to 2107) is used.
        it('round-trips modification times after 2038', async () => {
            const t = new Date(2050, 5, 1, 12, 0, 0).getTime();
            const zip = await writeAndOpen(file, [fileItem('future', 'x', { mtime: t })]);
            assert.strictEqual(zip.items[0].mtime, t);
        });

        it('clamps the DOS date after 2107', async () => {
            const t = new Date(2200, 0, 1).getTime();
            const zip = await writeAndOpen(file, [fileItem('far', 'x', { mtime: t })]);
            const e = zip.items[0];
            assert.strictEqual(e.dosDate, ((2107 - 1980) << 9) | (12 << 5) | 31);
            assert.strictEqual(e.dosTime, (23 << 11) | (59 << 5) | 29);
        });
    });

    describe('comments', () => {
        it('has no comment unless one is given', async () => {
            assert.strictEqual((await writeAndOpen(file, [fileItem('a', 'a')])).comment, undefined);
            assert.strictEqual((await writeAndOpen(file, [fileItem('a', 'a')], { comment: '' })).comment, undefined);
        });

        it('round-trips ASCII and unicode comments', async () => {
            for (const c of ['hello', 'Zeile 1\r\nZeile 2\näöü ß 日本 😀']) {
                const zip = await writeAndOpen(file, [fileItem('a', 'a')], { comment: c });
                assert.strictEqual(zip.comment, c);
                assert.strictEqual((await zip.read(zip.items[0], undefined)).toString(), 'a');
            }
        });

        it('stores a comment in an archive without entries', async () => {
            const zip = await writeAndOpen(file, [], { comment: 'only a comment' });
            assert.deepStrictEqual(zip.items, []);
            assert.strictEqual(zip.comment, 'only a comment');
        });

        it('accepts the maximum comment length and truncates longer comments', async () => {
            const max = 'c'.repeat(0xffff);
            assert.strictEqual((await writeAndOpen(file, [fileItem('a', 'a')], { comment: max })).comment, max);
            const zip = await writeAndOpen(file, [fileItem('a', 'a')], { comment: 'd'.repeat(70000) });
            assert.strictEqual(zip.comment, 'd'.repeat(0xffff));
            assert.strictEqual((await zip.read(zip.items[0], undefined)).toString(), 'a');
        });

        it('a comment that contains an end-record signature does not confuse the reader', async () => {
            const zip = await writeAndOpen(file, [fileItem('a', 'abc')], { comment: 'PK\u0005\u0006 looks like an end record' });
            assert.strictEqual(zip.items.length, 1);
            assert.strictEqual((await zip.read(zip.items[0], undefined)).toString(), 'abc');
        });
    });

    describe('writing', () => {
        it('replaces an existing archive', async () => {
            await writeZip(file, [fileItem('old.txt', 'old')], undefined, {});
            const zip = await writeAndOpen(file, [fileItem('new.txt', 'new')]);
            assert.deepStrictEqual(zip.items.map(i => i.path), ['new.txt']);
            assert.deepStrictEqual(await listDir(tmp.dir), ['test.zip']);
        });

        it('leaves no temporary files behind', async () => {
            await writeZip(file, [fileItem('a', 'a'), dirItem('d')], undefined, {});
            assert.deepStrictEqual(await tempFiles(tmp.dir), []);
        });

        it('calls each data callback once', async () => {
            let calls = 0;
            await writeZip(file, [{ kind: 'new', path: 'a', mtime: MTIME, data: async () => (calls++, Buffer.from('x')), options: { compression: 'normal', encrypt: false } }], undefined, {});
            assert.strictEqual(calls, 1);
        });

        it('a failing data callback aborts, keeps the old archive and removes temporaries', async () => {
            await writeZip(file, [fileItem('keep.txt', 'old content')], undefined, {});
            const before = await fsp.readFile(file);
            const err = await rejects(
                writeZip(
                    file,
                    [fileItem('a', 'a'), { kind: 'new', path: 'b', mtime: MTIME, data: async () => Promise.reject(new Error('read failed')), options: { compression: 'normal', encrypt: false } }],
                    undefined,
                    {},
                ),
            );
            assert.strictEqual(err.message, 'read failed');
            assert.ok((await fsp.readFile(file)).equals(before));
            assert.deepStrictEqual(await tempFiles(tmp.dir), []);
        });

        it('a "keep" item without a source archive is rejected', async () => {
            const src = await writeAndOpen(path.join(tmp.dir, 'src.zip'), [fileItem('x.txt', 'x')]);
            const err = await rejects(writeZip(file, [{ kind: 'keep', path: 'x.txt', item: src.items[0] }], undefined, {}));
            assert.match(err.message, /"x\.txt" does not belong to the archive being written/);
            await assert.rejects(fsp.stat(file));
            assert.deepStrictEqual(await tempFiles(tmp.dir), []);
        });

        it('fails when the target folder does not exist', async () => {
            const target = path.join(tmp.dir, 'no', 'such', 'dir', 'a.zip');
            await assert.rejects(writeZip(target, [fileItem('a', 'a')], undefined, {}), (e: NodeJS.ErrnoException) => e.code === 'ENOENT');
            assert.deepStrictEqual(await listDir(tmp.dir), []);
        });

        it('writes the target without an extension', async () => {
            const target = path.join(tmp.dir, 'noext');
            await writeZip(target, [fileItem('a', 'abc')], undefined, {});
            const zip = await ZipArchive.open(target);
            assert.strictEqual((await zip.read(zip.items[0], undefined)).toString(), 'abc');
        });

        it('starts with a local header (no split signature) when not split', async () => {
            await writeZip(file, [fileItem('a', 'a')], undefined, {});
            const raw = await fsp.readFile(file);
            assert.strictEqual(raw.readUInt32LE(0), 0x04034b50);
        });
    });

    describe('data in front of the archive (self-extractor)', () => {
        it('reads an archive with a prefix', async () => {
            await writeZip(file, [dirItem('d'), fileItem('d/a.txt', textData(100)), fileItem('b.bin', randomData(3000, 4), { compression: 'store' })], undefined, { comment: 'sfx' });
            const raw = await fsp.readFile(file);
            const sfx = path.join(tmp.dir, 'sfx.zip');
            await fsp.writeFile(sfx, Buffer.concat([Buffer.from('MZ' + 'x'.repeat(4094)), raw]));
            const zip = await ZipArchive.open(sfx);
            assert.deepStrictEqual(zip.items.map(i => i.path), ['d', 'd/a.txt', 'b.bin']);
            assert.strictEqual(zip.comment, 'sfx');
            assert.ok((await zip.read(entry(zip, 'd/a.txt'), undefined)).equals(textData(100)));
            assert.ok((await zip.read(entry(zip, 'b.bin'), undefined)).equals(randomData(3000, 4)));
        });

        it('keeps entries of an archive with a prefix when rewriting it', async () => {
            await writeZip(file, [fileItem('a.txt', textData(50))], undefined, {});
            const sfx = path.join(tmp.dir, 'sfx.zip');
            await fsp.writeFile(sfx, Buffer.concat([randomData(777, 1), await fsp.readFile(file)]));
            const src = await ZipArchive.open(sfx);
            const out = path.join(tmp.dir, 'out.zip');
            const zip = await writeAndOpen(out, [{ kind: 'keep', path: 'a.txt', item: src.items[0] }], {}, src);
            assert.ok((await zip.read(zip.items[0], undefined)).equals(textData(50)));
        });
    });
});
