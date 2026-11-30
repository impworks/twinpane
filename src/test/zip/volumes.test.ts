import * as assert from 'assert';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { MIN_VOLUME_SIZE } from '../../archive/types';
import { writeZip, ZipArchive } from '../../archive/zipfile';
import { makeTempDir, rejects } from '../helpers';
import { dirItem, entry, fileItem, keepItem, listDir, randomData, tempFiles, textData, writeAndOpen } from './zipTestUtil';

const VOL = MIN_VOLUME_SIZE;

describe('zip: split archives (volumes)', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let file: string;

    beforeEach(async () => {
        tmp = await makeTempDir('zip-vol-');
        file = path.join(tmp.dir, 'v.zip');
    });
    afterEach(async () => {
        await tmp.cleanup();
    });

    it('rejects volume sizes below the minimum', async () => {
        for (const size of [0, 1, 1000, VOL - 1]) {
            const err = await rejects(writeZip(file, [fileItem('a', 'a')], undefined, { volumeSize: size }));
            assert.strictEqual(err.message, 'The volume size must be at least 64 KB.');
        }
        assert.deepStrictEqual(await listDir(tmp.dir), []);
    });

    it('splits into name.z01, name.z02, ..., name.zip and reads them back', async () => {
        const big = randomData(300 * 1024, 1);
        const zip = await writeAndOpen(file, [fileItem('a.txt', 'first'), fileItem('big.bin', big), fileItem('z.txt', 'last')], { volumeSize: VOL });
        assert.deepStrictEqual(await listDir(tmp.dir), ['v.z01', 'v.z02', 'v.z03', 'v.z04', 'v.zip']);
        for (const n of ['v.z01', 'v.z02', 'v.z03', 'v.z04']) {
            assert.strictEqual((await fsp.stat(path.join(tmp.dir, n))).size, VOL, n);
        }
        assert.ok((await fsp.stat(file)).size <= VOL);
        assert.strictEqual(zip.volumeSize, VOL);
        assert.strictEqual(entry(zip, 'a.txt').disk, 0);
        assert.strictEqual(entry(zip, 'a.txt').offset, 4, 'after the split signature');
        assert.ok(entry(zip, 'z.txt').disk >= 4);
        assert.strictEqual((await zip.read(entry(zip, 'a.txt'), undefined)).toString(), 'first');
        assert.ok((await zip.read(entry(zip, 'big.bin'), undefined)).equals(big));
        assert.strictEqual((await zip.read(entry(zip, 'z.txt'), undefined)).toString(), 'last');
        assert.deepStrictEqual(await tempFiles(tmp.dir), []);
    });

    it('starts the first volume with the split signature', async () => {
        await writeZip(file, [fileItem('big.bin', randomData(100 * 1024, 2))], undefined, { volumeSize: VOL });
        const first = await fsp.readFile(path.join(tmp.dir, 'v.z01'));
        assert.strictEqual(first.readUInt32LE(0), 0x08074b50);
        assert.strictEqual(first.readUInt32LE(4), 0x04034b50);
    });

    it('writes a single file with the "single segment" marker if everything fits into one volume', async () => {
        const zip = await writeAndOpen(file, [fileItem('a.txt', 'small')], { volumeSize: VOL });
        assert.deepStrictEqual(await listDir(tmp.dir), ['v.zip']);
        const raw = await fsp.readFile(file);
        assert.strictEqual(raw.readUInt32LE(0), 0x30304b50);
        assert.strictEqual(zip.volumeSize, undefined);
        assert.strictEqual((await zip.read(zip.items[0], undefined)).toString(), 'small');
    });

    it('never splits headers: many small entries across volumes', async function () {
        this.timeout(30000);
        const items = Array.from({ length: 400 }, (_, i) => fileItem(`dir${i % 7}/file-${i}-${'x'.repeat(i % 50)}.bin`, randomData(700 + (i % 13) * 37, i), { compression: 'store' }));
        const zip = await writeAndOpen(file, [dirItem('dir0'), ...items], { volumeSize: VOL });
        const vols = (await listDir(tmp.dir)).filter(n => /\.z\d\d$/.test(n));
        assert.ok(vols.length >= 4, vols.join(','));
        assert.strictEqual(zip.items.length, 401);
        const disks = new Set(zip.items.map(i => i.disk));
        assert.ok(disks.size >= 4);
        for (let i = 0; i < 400; i += 17) {
            const e = zip.items[i + 1];
            assert.ok((await zip.read(e, undefined)).equals(randomData(700 + (i % 13) * 37, i)), e.path);
        }
        // Each entry's local header lies completely inside its volume
        const sizes = await Promise.all([...vols, 'v.zip'].map(async n => (await fsp.stat(path.join(tmp.dir, n))).size));
        for (const e of zip.items) {
            assert.ok(e.offset + 30 + Buffer.byteLength(e.path) + 1 <= sizes[e.disk], e.path);
        }
    });

    it('supports a larger volume size and compressed and encrypted entries', async () => {
        const text = textData(20000);
        const rnd = randomData(400 * 1024, 5);
        const zip = await writeAndOpen(
            file,
            [fileItem('t.txt', text), fileItem('r.bin', rnd, { encrypt: true, password: 'pw' }), fileItem('s.txt', 'tail', { encrypt: true, password: 'pw' })],
            { volumeSize: 150 * 1024, comment: 'split comment' },
        );
        const names = await listDir(tmp.dir);
        assert.ok(names.length >= 3 && names.includes('v.z01') && names.includes('v.z02') && names.includes('v.zip'), names.join(','));
        assert.strictEqual(zip.volumeSize, 150 * 1024);
        assert.strictEqual(zip.comment, 'split comment');
        assert.ok((await zip.read(entry(zip, 't.txt'), undefined)).equals(text));
        assert.ok((await zip.read(entry(zip, 'r.bin'), 'pw')).equals(rnd));
        assert.strictEqual((await zip.read(entry(zip, 's.txt'), 'pw')).toString(), 'tail');
    });

    it('names volumes of a target without extension name.z01 too', async () => {
        const target = path.join(tmp.dir, 'noext');
        await writeZip(target, [fileItem('b', randomData(100 * 1024, 3))], undefined, { volumeSize: VOL });
        assert.deepStrictEqual(await listDir(tmp.dir), ['noext', 'noext.z01']);
        const zip = await ZipArchive.open(target);
        assert.ok((await zip.read(zip.items[0], undefined)).equals(randomData(100 * 1024, 3)));
    });

    it('uses three digits after volume 99', async function () {
        this.timeout(60000);
        const data = randomData(101 * VOL, 6);
        const zip = await writeAndOpen(file, [fileItem('huge.bin', data, { compression: 'store' })], { volumeSize: VOL });
        const names = await listDir(tmp.dir);
        assert.ok(names.includes('v.z99'));
        assert.ok(names.includes('v.z100'));
        assert.ok(names.includes('v.z101'));
        assert.ok((await zip.read(zip.items[0], undefined)).equals(data));
    });

    it('fails when the volume size cannot hold a header, and cleans up', async () => {
        const longName = 'n'.repeat(65500);
        const err = await rejects(writeZip(file, [fileItem('a', randomData(70000, 1)), fileItem(longName, 'x')], undefined, { volumeSize: VOL }));
        assert.strictEqual(err.message, 'The volume size is too small for the archive headers.');
        assert.deepStrictEqual(await listDir(tmp.dir), []);
    });

    it('handles a long comment with the minimum volume size', async () => {
        const comment = 'c'.repeat(60000);
        const zip = await writeAndOpen(file, [fileItem('a', randomData(100000, 1))], { volumeSize: VOL, comment });
        assert.strictEqual(zip.comment, comment);
        assert.ok((await zip.read(zip.items[0], undefined)).equals(randomData(100000, 1)));
    });

    it('opening fails with a clear message when a volume is missing', async () => {
        await writeZip(file, [fileItem('big', randomData(200 * 1024, 4))], undefined, { volumeSize: VOL });
        await fsp.rm(path.join(tmp.dir, 'v.z02'));
        const err = await rejects(ZipArchive.open(file));
        assert.strictEqual(err.message, `Volume "${path.join(tmp.dir, 'v.z02')}" is missing.`);
    });

    it('reading fails when a volume was truncated', async () => {
        await writeZip(file, [fileItem('big', randomData(200 * 1024, 4))], undefined, { volumeSize: VOL });
        await fsp.truncate(path.join(tmp.dir, 'v.z02'), 1000);
        const zip = await ZipArchive.open(file);
        await assert.rejects(zip.read(zip.items[0], undefined), /Unexpected end of archive|CRC error|damaged/);
    });

    describe('rewriting', () => {
        it('rewrites a split archive with fewer volumes and removes the stale ones', async () => {
            const src = await writeAndOpen(file, [fileItem('small.txt', 'keep me'), fileItem('big', randomData(400 * 1024, 7))], { volumeSize: VOL });
            assert.strictEqual((await listDir(tmp.dir)).length, 7);
            const zip = await writeAndOpen(file, [keepItem(entry(src, 'small.txt')), fileItem('mid', randomData(100 * 1024, 8))], { volumeSize: VOL }, src);
            assert.deepStrictEqual(await listDir(tmp.dir), ['v.z01', 'v.zip']);
            assert.strictEqual((await zip.read(entry(zip, 'small.txt'), undefined)).toString(), 'keep me');
            assert.ok((await zip.read(entry(zip, 'mid'), undefined)).equals(randomData(100 * 1024, 8)));
        });

        it('turns a split archive into a single file and removes all volumes', async () => {
            const big = randomData(300 * 1024, 9);
            const src = await writeAndOpen(file, [fileItem('big', big), fileItem('t.txt', 'tail')], { volumeSize: VOL });
            const zip = await writeAndOpen(file, src.items.map(i => keepItem(i)), {}, src);
            assert.deepStrictEqual(await listDir(tmp.dir), ['v.zip']);
            assert.strictEqual(zip.volumeSize, undefined);
            // The kept data spanned several source volumes
            assert.ok((await zip.read(entry(zip, 'big'), undefined)).equals(big));
            assert.strictEqual((await zip.read(entry(zip, 't.txt'), undefined)).toString(), 'tail');
        });

        it('splits an existing single-file archive', async () => {
            const big = randomData(200 * 1024, 10);
            const src = await writeAndOpen(file, [fileItem('big', big, { encrypt: true, password: 'pw' })]);
            const zip = await writeAndOpen(file, [keepItem(src.items[0])], { volumeSize: VOL }, src);
            assert.deepStrictEqual(await listDir(tmp.dir), ['v.z01', 'v.z02', 'v.z03', 'v.zip']);
            assert.ok((await zip.read(zip.items[0], 'pw')).equals(big));
        });

        it('rewrites a split archive into more volumes', async () => {
            const src = await writeAndOpen(file, [fileItem('a', randomData(100 * 1024, 11))], { volumeSize: VOL });
            const zip = await writeAndOpen(file, [keepItem(src.items[0]), fileItem('b', randomData(200 * 1024, 12))], { volumeSize: VOL }, src);
            assert.deepStrictEqual(await listDir(tmp.dir), ['v.z01', 'v.z02', 'v.z03', 'v.z04', 'v.zip']);
            assert.ok((await zip.read(entry(zip, 'a'), undefined)).equals(randomData(100 * 1024, 11)));
            assert.ok((await zip.read(entry(zip, 'b'), undefined)).equals(randomData(200 * 1024, 12)));
        });
    });
});
