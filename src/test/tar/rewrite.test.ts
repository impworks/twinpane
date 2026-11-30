// Rewriting archives with "keep" items, and the temporary decompressed copy (plain / dispose).
import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { isCompressionAvailable, TarArchive, TarCompression, writeTar } from '../../archive/tarfile';
import type { WriteItem } from '../../archive/types';
import { makeTempDir, rejects } from '../helpers';
import { dirItem, find, keepItem, MTIME, newItem, paxData, rawArchive, rawEntry, readAll, writeRaw } from './tarTestUtil';

const COMPRESSIONS: TarCompression[] = ['none', 'gzip', 'zstd'];
const EXT: Record<TarCompression, string> = { none: '.tar', gzip: '.tar.gz', zstd: '.tar.zst' };
const TEMP_DIR = path.join(os.tmpdir(), 'twin-pane-tar');

function compress(c: TarCompression, b: Buffer): Buffer {
    return c === 'gzip' ? zlib.gzipSync(b) : c === 'zstd' ? (zlib as unknown as { zstdCompressSync(b: Buffer): Buffer }).zstdCompressSync(b) : b;
}

for (const compression of COMPRESSIONS) {
    describe(`tarfile rewrite with keep items (${compression})`, function () {
        let tmp: Awaited<ReturnType<typeof makeTempDir>>;
        const big = crypto.randomBytes(2 * 1024 * 1024 + 777);

        before(function () {
            if (!isCompressionAvailable(compression)) {
                this.skip();
            }
        });
        beforeEach(async () => {
            tmp = await makeTempDir('tar-rw-');
        });
        afterEach(async () => {
            await tmp?.cleanup();
        });

        async function source(name = 'src'): Promise<{ file: string; archive: TarArchive }> {
            const file = path.join(tmp.dir, name + EXT[compression]);
            await writeTar(
                file,
                [
                    dirItem('d', MTIME - 5000),
                    newItem('d/a.txt', 'AAA', MTIME - 1000),
                    newItem('d/empty', ''),
                    newItem('big.bin', big),
                    newItem('ü'.repeat(60) + '/long ' + 'n'.repeat(120), 'unicode long'),
                    newItem('gone.txt', 'to be deleted'),
                ],
                undefined,
                { compression },
            );
            return { file, archive: await TarArchive.open(file, compression) };
        }

        it('rewrites in place: keeps, renames, deletes and adds entries', async function () {
            this.timeout(60000);
            const { file, archive } = await source();
            try {
                const longName = 'ü'.repeat(60) + '/long ' + 'n'.repeat(120);
                const items: WriteItem[] = [
                    dirItem('d', MTIME - 5000),
                    keepItem('d/a.txt', find(archive, 'd/a.txt')),
                    keepItem('d/empty', find(archive, 'd/empty')),
                    dirItem('moved'),
                    keepItem('moved/big renamed.bin', find(archive, 'big.bin')),
                    keepItem('short.txt', find(archive, longName)),
                    keepItem('x'.repeat(150) + '/ä.txt', find(archive, 'd/a.txt')), // same entry twice
                    newItem('added.txt', 'new'),
                ];
                await writeTar(file, items, archive, { compression });
            } finally {
                await archive.dispose();
            }
            const a = await TarArchive.open(file, compression);
            try {
                assert.deepStrictEqual(
                    a.items.map(i => [i.path, i.dir, i.size]),
                    [
                        ['d', true, 0],
                        ['d/a.txt', false, 3],
                        ['d/empty', false, 0],
                        ['moved', true, 0],
                        ['moved/big renamed.bin', false, big.length],
                        ['short.txt', false, 12],
                        ['x'.repeat(150) + '/ä.txt', false, 3],
                        ['added.txt', false, 3],
                    ],
                );
                assert.strictEqual((await a.read(find(a, 'd/a.txt'))).toString(), 'AAA');
                assert.ok((await a.read(find(a, 'moved/big renamed.bin'))).equals(big));
                assert.strictEqual((await a.read(find(a, 'short.txt'))).toString(), 'unicode long');
                assert.strictEqual((await a.read(find(a, 'x'.repeat(150) + '/ä.txt'))).toString(), 'AAA');
                // Kept entries keep their timestamps
                assert.strictEqual(find(a, 'd/a.txt').mtime, MTIME - 1000);
                assert.strictEqual(find(a, 'moved/big renamed.bin').mtime, MTIME);
                assert.strictEqual(find(a, 'd').mtime, MTIME - 5000);
            } finally {
                await a.dispose();
            }
            assert.deepStrictEqual(await fsp.readdir(tmp.dir), [path.basename(file)]);
        });

        it('writes kept entries into another file with another compression', async function () {
            this.timeout(60000);
            const { archive } = await source();
            try {
                for (const other of COMPRESSIONS.filter(isCompressionAvailable)) {
                    const out = path.join(tmp.dir, 'copy-' + other + EXT[other]);
                    await writeTar(out, archive.items.map(i => (i.dir ? dirItem(i.path, i.mtime) : keepItem(i.path, i))), archive, { compression: other, level: 'fastest' });
                    const m = await readAll(out, other);
                    assert.deepStrictEqual([...m.keys()], archive.items.map(i => i.path), other);
                    assert.ok(m.get('big.bin')!.equals(big), other);
                    assert.strictEqual(m.get('gone.txt')!.toString(), 'to be deleted', other);
                }
            } finally {
                await archive.dispose();
            }
        });

        it('requires a source for keep items', async () => {
            const { archive } = await source();
            await archive.dispose();
            const out = path.join(tmp.dir, 'out' + EXT[compression]);
            const err = await rejects(writeTar(out, [keepItem('a', find(archive, 'd/a.txt'))], undefined, { compression }));
            assert.strictEqual(err.message, 'The archive being written has no source for its unchanged entries.');
            assert.strictEqual(fs.existsSync(out), false);
        });

        it('does not need a source when nothing is kept', async () => {
            const { archive } = await source();
            try {
                const out = path.join(tmp.dir, 'out' + EXT[compression]);
                await writeTar(out, [newItem('n', 'n')], archive, { compression });
                assert.deepStrictEqual([...(await readAll(out, compression)).keys()], ['n']);
                if (compression !== 'none') {
                    // No decompressed copy was made
                    assert.strictEqual((archive as unknown as { tempFile?: string }).tempFile, undefined);
                }
            } finally {
                await archive.dispose();
            }
        });

        it('keeps symbolic links and turns hard links into copies', async () => {
            const raw = rawArchive(
                rawEntry({ name: 'dir/target.txt', mode: 0o640 }, Buffer.from('target data')),
                rawEntry({ name: 'sym', type: '2', linkname: 'dir/target.txt', mode: 0o777 }),
                rawEntry({ name: 'PaxHeader/longsym', type: 'x' }, paxData({ linkpath: 'ü/' + 'l'.repeat(150) })),
                rawEntry({ name: 'longsym', type: '2', linkname: 'shortened' }),
                rawEntry({ name: 'hard', type: '1', linkname: 'dir/target.txt', mode: 0o600 }),
                rawEntry({ name: 'script.sh', mode: 0o755 }, Buffer.from('#!/bin/sh')),
            );
            const file = await writeRaw(tmp.dir, 'links' + EXT[compression], compress(compression, raw));
            const src = await TarArchive.open(file, compression);
            const out = path.join(tmp.dir, 'out' + EXT[compression]);
            try {
                // The hard link target is renamed: the copy must still have the data
                await writeTar(
                    out,
                    [
                        keepItem('renamed/target.txt', find(src, 'dir/target.txt')),
                        keepItem('sym', find(src, 'sym')),
                        keepItem('longsym', find(src, 'longsym')),
                        keepItem('hard copy', find(src, 'hard')),
                        keepItem('script.sh', find(src, 'script.sh')),
                    ],
                    src,
                    { compression },
                );
            } finally {
                await src.dispose();
            }
            const a = await TarArchive.open(out, compression);
            try {
                assert.deepStrictEqual(
                    a.items.map(i => [i.path, i.type, i.linkname, i.size, i.mode]),
                    [
                        ['renamed/target.txt', '0', '', 11, 0o640],
                        ['sym', '2', 'dir/target.txt', 0, 0o777],
                        ['longsym', '2', 'ü/' + 'l'.repeat(150), 0, 0o644],
                        ['hard copy', '0', '', 11, 0o600],
                        ['script.sh', '0', '', 9, 0o755],
                    ],
                );
                assert.strictEqual((await a.read(find(a, 'hard copy'))).toString(), 'target data');
            } finally {
                await a.dispose();
            }
        });

        it('fails to keep a hard link whose target is missing and leaves no files behind', async () => {
            const raw = rawArchive(rawEntry({ name: 'dangling', type: '1', linkname: 'missing' }));
            const file = await writeRaw(tmp.dir, 'dl' + EXT[compression], compress(compression, raw));
            const src = await TarArchive.open(file, compression);
            const out = path.join(tmp.dir, 'out' + EXT[compression]);
            try {
                const err = await rejects(writeTar(out, [keepItem('dangling', find(src, 'dangling'))], src, { compression }));
                assert.match(err.message, /not in the archive/);
            } finally {
                await src.dispose();
            }
            assert.deepStrictEqual(await fsp.readdir(tmp.dir), [path.basename(file)]);
        });

        it('fails when a kept entry points beyond the end of a truncated source', async () => {
            const raw = rawArchive(rawEntry({ name: 'ok' }, Buffer.from('ok')), rawEntry({ name: 'cut' }, Buffer.alloc(4000, 0x43)));
            const truncated = raw.subarray(0, 2 * 512 + 512 + 100);
            const file = await writeRaw(tmp.dir, 'tr' + EXT[compression], compress(compression, truncated));
            const src = await TarArchive.open(file, compression);
            const out = path.join(tmp.dir, 'out' + EXT[compression]);
            try {
                const err = await rejects(writeTar(out, [keepItem('ok', find(src, 'ok')), keepItem('cut', find(src, 'cut'))], src, { compression }));
                assert.strictEqual(err.message, '"cut": unexpected end of the TAR archive.');
            } finally {
                await src.dispose();
            }
            assert.deepStrictEqual(await fsp.readdir(tmp.dir), [path.basename(file)]);
        });
    });
}

describe('tarfile temporary decompressed copy', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;

    beforeEach(async () => {
        tmp = await makeTempDir('tar-tmp-');
    });
    afterEach(async () => {
        await tmp?.cleanup();
    });

    it('uncompressed archives are read directly and dispose() keeps the file', async () => {
        const f = path.join(tmp.dir, 'p.tar');
        await writeTar(f, [newItem('a', 'A')], undefined, { compression: 'none' });
        const a = await TarArchive.open(f, 'none');
        assert.strictEqual(await a.plain(), f);
        assert.strictEqual((await a.read(a.items[0])).toString(), 'A');
        await a.dispose();
        await a.dispose();
        assert.ok(fs.existsSync(f));
    });

    for (const c of ['gzip', 'zstd'] as TarCompression[]) {
        it(`${c}: listing alone makes no copy; reading makes one copy that dispose() removes`, async function () {
            if (!isCompressionAvailable(c)) {
                this.skip();
            }
            const f = path.join(tmp.dir, 'c' + EXT[c]);
            await writeTar(f, [newItem('a', 'A'), newItem('b', 'BB')], undefined, { compression: c });
            const a = await TarArchive.open(f, c);
            assert.strictEqual((a as unknown as { tempFile?: string }).tempFile, undefined);

            const [ra, rb] = await Promise.all([a.read(a.items[0]), a.read(a.items[1])]);
            assert.deepStrictEqual([ra.toString(), rb.toString()], ['A', 'BB']);
            const plain = await a.plain();
            assert.strictEqual(await a.plain(), plain, 'the copy is reused');
            assert.strictEqual(path.dirname(plain), TEMP_DIR);
            assert.match(path.basename(plain), /^[0-9a-f]{16}\.tar$/);
            // The copy is the uncompressed TAR
            const raw = await fsp.readFile(plain);
            assert.strictEqual(raw.subarray(a.items[1].offset, a.items[1].offset + 2).toString(), 'BB');

            await a.dispose();
            assert.strictEqual(fs.existsSync(plain), false);
            assert.ok(fs.existsSync(f), 'the archive itself stays');
            await a.dispose(); // twice is fine

            // Reading after dispose makes a new copy
            assert.strictEqual((await a.read(a.items[1])).toString(), 'BB');
            const plain2 = await a.plain();
            assert.notStrictEqual(plain2, plain);
            assert.ok(fs.existsSync(plain2));
            await a.dispose();
            assert.strictEqual(fs.existsSync(plain2), false);
        });

        it(`${c}: empty files, folders and symlinks are read without making a copy`, async function () {
            if (!isCompressionAvailable(c)) {
                this.skip();
            }
            const raw = rawArchive(rawEntry({ name: 'd/', type: '5' }), rawEntry({ name: 'e' }), rawEntry({ name: 's', type: '2', linkname: 'e' }));
            const f = await writeRaw(tmp.dir, 'n' + EXT[c], compress(c, raw));
            const a = await TarArchive.open(f, c);
            for (const i of a.items) {
                assert.strictEqual((await a.read(i)).length, 0);
            }
            assert.strictEqual((a as unknown as { tempFile?: string }).tempFile, undefined);
            await a.dispose();
        });

        it(`${c}: a failing decompression rejects read() and a later attempt retries`, async function () {
            if (!isCompressionAvailable(c)) {
                this.skip();
            }
            const f = path.join(tmp.dir, 'r' + EXT[c]);
            await writeTar(f, [newItem('a', crypto.randomBytes(100000))], undefined, { compression: c });
            const a = await TarArchive.open(f, c);
            const good = await fsp.readFile(f);
            // Damage the file after listing
            await fsp.writeFile(f, good.subarray(0, 1000));
            await rejects(a.read(a.items[0]));
            const failed = (a as unknown as { tempFile?: string }).tempFile;
            await fsp.writeFile(f, good);
            assert.strictEqual((await a.read(a.items[0])).length, 100000);
            await a.dispose();
            // Do not leave the partial copy of the failed attempt behind (guards against a regression of the leak tested below)
            if (failed) {
                await fsp.rm(failed, { force: true });
            }
        });

        // Regression: the partial temp file of a failed decompression must be removed.
        it(`${c}: a failed decompression does not leak its partial temporary file`, async function () {
            if (!isCompressionAvailable(c)) {
                this.skip();
            }
            const f = path.join(tmp.dir, 'leak' + EXT[c]);
            await writeTar(f, [newItem('a', crypto.randomBytes(100000))], undefined, { compression: c });
            const a = await TarArchive.open(f, c);
            const good = await fsp.readFile(f);
            await fsp.writeFile(f, good.subarray(0, 1000));
            await rejects(a.read(a.items[0]));
            const failed = (a as unknown as { tempFile?: string }).tempFile;
            await fsp.writeFile(f, good);
            await a.read(a.items[0]);
            await a.dispose();
            const leaked = failed !== undefined && fs.existsSync(failed);
            if (failed) {
                await fsp.rm(failed, { force: true });
            }
            assert.strictEqual(leaked, false);
        });
    }
});
