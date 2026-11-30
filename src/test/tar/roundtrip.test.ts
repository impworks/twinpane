import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as zlib from 'zlib';
import { isCompressionAvailable, TarArchive, TarCompression, writeTar } from '../../archive/tarfile';
import type { CompressionLevel, WriteItem } from '../../archive/types';
import { makeTempDir, rejects } from '../helpers';
import { BLOCK, dirItem, find, MTIME, newItem, readAll, RECORD } from './tarTestUtil';

const COMPRESSIONS: TarCompression[] = ['none', 'gzip', 'zstd'];
const EXT: Record<TarCompression, string> = { none: '.tar', gzip: '.tar.gz', zstd: '.tar.zst' };

function decompress(c: TarCompression, b: Buffer): Buffer {
    if (c === 'gzip') {
        return zlib.gunzipSync(b);
    }
    if (c === 'zstd') {
        return (zlib as unknown as { zstdDecompressSync(b: Buffer): Buffer }).zstdDecompressSync(b);
    }
    return b;
}

describe('tarfile: isCompressionAvailable', () => {
    it('none and gzip are always available', () => {
        assert.strictEqual(isCompressionAvailable('none'), true);
        assert.strictEqual(isCompressionAvailable('gzip'), true);
    });
    it('zstd follows the zlib functions of this Node', () => {
        const z = zlib as unknown as Record<string, unknown>;
        const expected = typeof z.createZstdCompress === 'function' && typeof z.createZstdDecompress === 'function';
        assert.strictEqual(isCompressionAvailable('zstd'), expected);
    });
});

for (const compression of COMPRESSIONS) {
    describe(`tarfile round-trip (${compression})`, function () {
        let tmp: Awaited<ReturnType<typeof makeTempDir>>;
        let n = 0;
        const target = () => path.join(tmp.dir, `a${++n}${EXT[compression]}`);

        before(function () {
            if (!isCompressionAvailable(compression)) {
                this.skip();
            }
        });
        beforeEach(async () => {
            tmp = await makeTempDir('tar-rt-');
        });
        afterEach(async () => {
            await tmp?.cleanup();
        });

        it('writes and reads files, folders and empty files', async () => {
            const f = target();
            await writeTar(
                f,
                [
                    dirItem('docs'),
                    newItem('docs/readme.txt', 'hello world'),
                    dirItem('docs/sub'),
                    newItem('docs/sub/empty.bin', Buffer.alloc(0)),
                    dirItem('emptydir'),
                    newItem('top.txt', 'top'),
                ],
                undefined,
                { compression },
            );
            const a = await TarArchive.open(f, compression);
            try {
                assert.deepStrictEqual(
                    a.items.map(i => [i.path, i.dir, i.size]),
                    [
                        ['docs', true, 0],
                        ['docs/readme.txt', false, 11],
                        ['docs/sub', true, 0],
                        ['docs/sub/empty.bin', false, 0],
                        ['emptydir', true, 0],
                        ['top.txt', false, 3],
                    ],
                );
                assert.strictEqual((await a.read(find(a, 'docs/readme.txt'))).toString(), 'hello world');
                assert.strictEqual((await a.read(find(a, 'docs/sub/empty.bin'))).length, 0);
                assert.strictEqual((await a.read(find(a, 'docs'))).length, 0);
                for (const i of a.items) {
                    assert.strictEqual(i.encrypted, false);
                    assert.strictEqual(i.mtime, MTIME);
                    assert.strictEqual(i.type, i.dir ? '5' : '0');
                    assert.strictEqual(i.mode, i.dir ? 0o755 : 0o644);
                    assert.strictEqual(i.linkname, '');
                }
                assert.strictEqual(a.file, f);
                assert.strictEqual(a.compression, compression);
            } finally {
                await a.dispose();
            }
        });

        it('writes an empty archive that opens with no items', async () => {
            const f = target();
            await writeTar(f, [], undefined, { compression });
            const plain = decompress(compression, await fsp.readFile(f));
            assert.strictEqual(plain.length, RECORD);
            assert.ok(plain.every(b => b === 0));
            const a = await TarArchive.open(f, compression);
            assert.deepStrictEqual(a.items, []);
            await a.dispose();
        });

        it('pads the uncompressed stream to whole records and ends with two zero blocks', async () => {
            for (const size of [0, 1, 511, 512, 513, RECORD - 3 * BLOCK, RECORD - 2 * BLOCK, RECORD]) {
                const f = target();
                await writeTar(f, [newItem('x.bin', Buffer.alloc(size, 0x41))], undefined, { compression });
                const plain = decompress(compression, await fsp.readFile(f));
                assert.strictEqual(plain.length % RECORD, 0, `size ${size}`);
                const dataEnd = BLOCK + Math.ceil(size / BLOCK) * BLOCK;
                assert.ok(plain.length >= dataEnd + 2 * BLOCK, `size ${size}`);
                assert.ok(plain.subarray(dataEnd).every(b => b === 0), `size ${size}`);
            }
        });

        it('stores binary data with every byte value unchanged', async () => {
            const all = Buffer.alloc(256 * 4);
            for (let i = 0; i < all.length; i++) {
                all[i] = i % 256;
            }
            const rnd = crypto.randomBytes(70000);
            const f = target();
            await writeTar(f, [newItem('all.bin', all), newItem('rnd.bin', rnd)], undefined, { compression });
            const m = await readAll(f, compression);
            assert.ok(m.get('all.bin')!.equals(all));
            assert.ok(m.get('rnd.bin')!.equals(rnd));
        });

        it('handles large files (several MB, crossing internal chunk sizes)', async function () {
            this.timeout(60000);
            const big = crypto.randomBytes(3 * 1024 * 1024 + 123);
            const f = target();
            await writeTar(f, [newItem('big.bin', big), newItem('after.txt', 'after')], undefined, { compression });
            const a = await TarArchive.open(f, compression);
            try {
                assert.strictEqual(find(a, 'big.bin').size, big.length);
                assert.ok((await a.read(find(a, 'big.bin'))).equals(big));
                assert.strictEqual((await a.read(find(a, 'after.txt'))).toString(), 'after');
            } finally {
                await a.dispose();
            }
        });

        it('lists many entries', async function () {
            this.timeout(60000);
            const items: WriteItem[] = [dirItem('many')];
            for (let i = 0; i < 400; i++) {
                items.push(newItem(`many/f${i}.txt`, `content ${i}`.repeat(i % 7)));
            }
            const f = target();
            await writeTar(f, items, undefined, { compression });
            const m = await readAll(f, compression);
            assert.strictEqual(m.size, 401);
            for (let i = 0; i < 400; i++) {
                assert.strictEqual(m.get(`many/f${i}.txt`)!.toString(), `content ${i}`.repeat(i % 7));
            }
        });

        it('round-trips long ASCII names (ustar prefix and PAX)', async () => {
            const seg = (c: string, len: number) => c.repeat(len);
            const names = [
                seg('a', 100), // exactly fits the name field
                seg('b', 101), // no slash: PAX
                `${seg('p', 50)}/${seg('n', 99)}`, // prefix split
                `${seg('p', 155)}/${seg('n', 100)}`, // maximum ustar
                `${seg('p', 156)}/${seg('n', 100)}`, // prefix too long: PAX
                `${seg('p', 10)}/${seg('n', 101)}`, // last part too long: PAX
                `${seg('d', 60)}/${seg('e', 60)}/${seg('f', 60)}/${seg('g', 60)}/file.txt`,
                Array.from({ length: 60 }, (_, i) => `dir${i}`).join('/') + '/deep.txt',
                seg('z', 3000),
            ];
            const f = target();
            await writeTar(f, names.map((nm, i) => newItem(nm, `#${i}`)), undefined, { compression });
            const m = await readAll(f, compression);
            assert.deepStrictEqual([...m.keys()], names);
            names.forEach((nm, i) => assert.strictEqual(m.get(nm)!.toString(), `#${i}`));
        });

        it('round-trips long folder names', async () => {
            const names = ['x'.repeat(99), 'y'.repeat(100), 'z'.repeat(200), `${'q'.repeat(150)}/${'r'.repeat(99)}`];
            const f = target();
            await writeTar(f, names.map(nm => dirItem(nm)), undefined, { compression });
            const a = await TarArchive.open(f, compression);
            assert.deepStrictEqual(
                a.items.map(i => [i.path, i.dir, i.type]),
                names.map(nm => [nm, true, '5']),
            );
            await a.dispose();
        });

        it('round-trips unicode names of many lengths (PAX record length boundaries)', async () => {
            const names: string[] = [
                'äöüÄÖÜß.txt',
                '日本語/ファイル.txt',
                'emoji 😀 file.txt',
                'Ελληνικά/κείμενο',
                'mixed/ascii and ü',
                'tab\there.txt',
            ];
            for (const len of [1, 5, 40, 86, 87, 88, 89, 90, 91, 99, 100, 480, 985, 986, 987, 988, 989, 990, 2000]) {
                names.push('ü' + 'u'.repeat(len));
            }
            const f = target();
            await writeTar(f, names.map((nm, i) => newItem(nm, `data ${i} ${nm}`)), undefined, { compression });
            const m = await readAll(f, compression);
            assert.deepStrictEqual([...m.keys()], names);
            names.forEach((nm, i) => assert.strictEqual(m.get(nm)!.toString('utf8'), `data ${i} ${nm}`));
        });

        it('round-trips unicode folder names', async () => {
            const f = target();
            await writeTar(f, [dirItem('Ordner äöü'), newItem('Ordner äöü/Datei ß.txt', 'x')], undefined, { compression });
            const a = await TarArchive.open(f, compression);
            assert.deepStrictEqual(
                a.items.map(i => [i.path, i.dir]),
                [
                    ['Ordner äöü', true],
                    ['Ordner äöü/Datei ß.txt', false],
                ],
            );
            await a.dispose();
        });

        it('keeps timestamps at second precision', async () => {
            const cases: [number, number][] = [
                [MTIME, MTIME],
                [MTIME + 999, MTIME], // milliseconds are cut
                [0, 0],
                [1000, 1000],
                [-5000, -5000], // before 1970: PAX mtime
                [-1500, -1500], // fractional PAX mtime
                [8589934591000, 8589934591000], // largest octal value
                [1e13, 1e13], // beyond octal: PAX mtime
            ];
            const f = target();
            await writeTar(
                f,
                cases.map(([t], i) => newItem(`t${i}.txt`, 'x', t)),
                undefined,
                { compression },
            );
            const a = await TarArchive.open(f, compression);
            cases.forEach(([, expected], i) => assert.strictEqual(find(a, `t${i}.txt`).mtime, expected, `case ${i}`));
            await a.dispose();
        });

        it('keeps folder timestamps', async () => {
            const f = target();
            await writeTar(f, [dirItem('d', 1234567000), dirItem('old', -86400000)], undefined, { compression });
            const a = await TarArchive.open(f, compression);
            assert.strictEqual(find(a, 'd').mtime, 1234567000);
            assert.strictEqual(find(a, 'old').mtime, -86400000);
            await a.dispose();
        });

        it('produces identical output for identical input', async () => {
            const items = () => [dirItem('a'), newItem('a/b.txt', 'abc'), newItem('ü'.repeat(120), 'u')];
            const f1 = target();
            const f2 = target();
            await writeTar(f1, items(), undefined, { compression });
            await writeTar(f2, items(), undefined, { compression });
            assert.ok((await fsp.readFile(f1)).equals(await fsp.readFile(f2)));
        });

        it('replaces an existing target and leaves no temporary files', async () => {
            const f = target();
            await fsp.writeFile(f, 'old content');
            await writeTar(f, [newItem('new.txt', 'new')], undefined, { compression });
            const m = await readAll(f, compression);
            assert.deepStrictEqual([...m.keys()], ['new.txt']);
            assert.deepStrictEqual(await fsp.readdir(tmp.dir), [path.basename(f)]);
        });

        it('leaves the target untouched and removes the temporary file when data() fails', async () => {
            const f = target();
            await fsp.writeFile(f, 'original');
            const failing: WriteItem = {
                kind: 'new',
                path: 'bad.txt',
                mtime: MTIME,
                data: async () => {
                    throw new Error('cannot read source');
                },
                options: { compression: 'normal', encrypt: false },
            };
            const err = await rejects(writeTar(f, [newItem('ok.txt', 'ok'), failing], undefined, { compression }));
            assert.strictEqual(err.message, 'cannot read source');
            assert.strictEqual(await fsp.readFile(f, 'utf8'), 'original');
            assert.deepStrictEqual(await fsp.readdir(tmp.dir), [path.basename(f)]);
        });

        it('fails when the target folder does not exist', async () => {
            const f = path.join(tmp.dir, 'missing', 'x' + EXT[compression]);
            await rejects(writeTar(f, [newItem('a', 'b')], undefined, { compression }));
            assert.strictEqual(fs.existsSync(path.join(tmp.dir, 'missing')), false);
        });

        it('rejects opening a missing file', async () => {
            const err = await rejects(TarArchive.open(path.join(tmp.dir, 'nope' + EXT[compression]), compression));
            assert.match(err.message, /ENOENT|no such file/i);
        });

        it('reads items passed as copies (not the same object)', async () => {
            const f = target();
            await writeTar(f, [newItem('a.txt', 'AAA'), newItem('b.txt', 'BBBB')], undefined, { compression });
            const a = await TarArchive.open(f, compression);
            try {
                const copy = { ...find(a, 'b.txt') };
                assert.strictEqual((await a.read(copy)).toString(), 'BBBB');
            } finally {
                await a.dispose();
            }
        });

        it('reads files concurrently', async () => {
            const f = target();
            const items = Array.from({ length: 20 }, (_, i) => newItem(`f${i}`, `v${i}`.repeat(100 * i)));
            await writeTar(f, items, undefined, { compression });
            const a = await TarArchive.open(f, compression);
            try {
                const res = await Promise.all(a.items.map(i => a.read(i)));
                res.forEach((b, i) => assert.strictEqual(b.toString(), `v${i}`.repeat(100 * i)));
            } finally {
                await a.dispose();
            }
        });
    });
}

describe('tarfile: compression levels', function () {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    const LEVELS: (CompressionLevel | undefined)[] = ['store', 'fastest', 'normal', 'best', undefined];
    // Compressible but not trivial data: pseudo-random words (deterministic)
    const WORDS = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota', 'kappa', 'lambda', 'mu'];
    let seed = 1;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
    const data = Buffer.from(Array.from({ length: 60000 }, () => WORDS[rnd() % WORDS.length]).join(' '));

    beforeEach(async () => {
        tmp = await makeTempDir('tar-lvl-');
    });
    afterEach(async () => {
        await tmp?.cleanup();
    });

    async function sizes(c: TarCompression): Promise<Map<string, Buffer>> {
        const out = new Map<string, Buffer>();
        for (const level of LEVELS) {
            const f = path.join(tmp.dir, `${c}-${level ?? 'default'}${EXT[c]}`);
            await writeTar(f, [newItem('data.txt', data)], undefined, { compression: c, level });
            const m = await readAll(f, c);
            assert.ok(m.get('data.txt')!.equals(data), `${c} ${level}`);
            out.set(level ?? 'default', await fsp.readFile(f));
        }
        return out;
    }

    it('none ignores the level', async () => {
        const s = await sizes('none');
        const ref = s.get('default')!;
        for (const b of s.values()) {
            assert.ok(b.equals(ref));
        }
        assert.strictEqual(ref.length % RECORD, 0);
    });

    it('gzip: every level is valid gzip, store does not compress, better levels are not larger', async () => {
        const s = await sizes('gzip');
        for (const [k, b] of s) {
            assert.strictEqual(b[0], 0x1f, k);
            assert.strictEqual(b[1], 0x8b, k);
        }
        const plainLen = zlib.gunzipSync(s.get('store')!).length;
        assert.ok(s.get('store')!.length > plainLen, 'store must not be smaller than the TAR');
        assert.ok(s.get('fastest')!.length < plainLen / 2);
        assert.ok(s.get('normal')!.length < s.get('fastest')!.length);
        assert.ok(s.get('best')!.length < s.get('normal')!.length);
        // Default is "normal"
        assert.ok(s.get('default')!.equals(s.get('normal')!));
        // zlib marks level 9 in the XFL byte
        assert.strictEqual(s.get('best')![8], 2);
    });

    it('zstd: every level is a valid frame, better levels are smaller, default is normal', async function () {
        if (!isCompressionAvailable('zstd')) {
            this.skip();
        }
        const s = await sizes('zstd');
        for (const [k, b] of s) {
            assert.deepStrictEqual([...b.subarray(0, 4)], [0x28, 0xb5, 0x2f, 0xfd], k);
        }
        assert.ok(s.get('normal')!.length < s.get('fastest')!.length);
        assert.ok(s.get('best')!.length < s.get('normal')!.length);
        assert.ok(s.get('default')!.equals(s.get('normal')!));
        // zstd has no stored mode: "store" uses the fastest level
        assert.ok(s.get('store')!.equals(s.get('fastest')!));
    });
});
