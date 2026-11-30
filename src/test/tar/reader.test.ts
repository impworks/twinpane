// Reading hand-built archives: header variants, PAX / GNU extensions, special types, damage.
import * as assert from 'assert';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as zlib from 'zlib';
import { isCompressionAvailable, TarArchive, TarCompression, writeTar } from '../../archive/tarfile';
import { makeTempDir, rejects } from '../helpers';
import { BLOCK, find, MTIME, newItem, paxData, rawArchive, rawEntry, rawHeader, writeRaw } from './tarTestUtil';

const zstdCompress = (b: Buffer): Buffer => (zlib as unknown as { zstdCompressSync(b: Buffer): Buffer }).zstdCompressSync(b);

function compress(c: TarCompression, b: Buffer): Buffer {
    return c === 'gzip' ? zlib.gzipSync(b) : c === 'zstd' ? zstdCompress(b) : b;
}

describe('tarfile reader (hand-built archives)', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let n = 0;

    beforeEach(async () => {
        tmp = await makeTempDir('tar-rd-');
    });
    afterEach(async () => {
        await tmp?.cleanup();
    });

    async function open(data: Buffer, c: TarCompression = 'none'): Promise<TarArchive> {
        const f = await writeRaw(tmp.dir, `r${++n}.tar`, compress(c, data));
        return TarArchive.open(f, c);
    }

    describe('header variants', () => {
        for (const magic of ['ustar', 'gnu', 'v7'] as const) {
            it(`reads ${magic} headers`, async () => {
                const a = await open(
                    rawArchive(
                        rawEntry({ name: 'dir/', type: '5', magic, mode: 0o750 }),
                        rawEntry({ name: 'dir/file.txt', magic, mode: 0o600 }, Buffer.from('content')),
                    ),
                );
                assert.deepStrictEqual(
                    a.items.map(i => [i.path, i.dir, i.size, i.mode, i.mtime]),
                    [
                        ['dir', true, 0, 0o750, MTIME],
                        ['dir/file.txt', false, 7, 0o600, MTIME],
                    ],
                );
                assert.strictEqual((await a.read(find(a, 'dir/file.txt'))).toString(), 'content');
            });
        }

        it('treats a NUL type flag as a regular file (old V7)', async () => {
            const a = await open(rawArchive(rawEntry({ name: 'old.txt', type: '', magic: 'v7' }, Buffer.from('v7'))));
            assert.strictEqual(a.items[0].type, '0');
            assert.strictEqual((await a.read(a.items[0])).toString(), 'v7');
        });

        it('treats a regular file whose name ends with "/" as a folder', async () => {
            const a = await open(rawArchive(rawEntry({ name: 'olddir/', type: '0', magic: 'v7' })));
            assert.deepStrictEqual(
                a.items.map(i => [i.path, i.dir, i.type]),
                [['olddir', true, '5']],
            );
        });

        it('uses the ustar prefix', async () => {
            const a = await open(rawArchive(rawEntry({ name: 'name.txt', prefix: 'some/long/prefix' }, Buffer.from('p'))));
            assert.strictEqual(a.items[0].path, 'some/long/prefix/name.txt');
            assert.strictEqual((await a.read(a.items[0])).toString(), 'p');
        });

        it('ignores the prefix area of GNU headers (holds atime/ctime there)', async () => {
            const gnuTimes = Buffer.from('14530000000\0' + '14530000000\0', 'latin1');
            const a = await open(rawArchive(rawEntry({ name: 'gnu.txt', magic: 'gnu', rawAt345: gnuTimes }, Buffer.from('g'))));
            assert.strictEqual(a.items[0].path, 'gnu.txt');
        });

        it('uses the full 100 bytes of the name field when it has no NUL', async () => {
            const name = 'n'.repeat(100);
            const a = await open(rawArchive(rawEntry({ name }, Buffer.from('x'))));
            assert.strictEqual(a.items[0].path, name);
        });

        it('accepts signed header checksums', async () => {
            // Bytes > 127 in the name make the signed and unsigned sums differ
            const a = await open(rawArchive(rawEntry({ name: 'äöü.txt', checksum: 'signed' }, Buffer.from('s'))));
            assert.strictEqual(a.items[0].path, 'äöü.txt');
        });

        it('reads raw UTF-8 names without PAX', async () => {
            const a = await open(rawArchive(rawEntry({ name: '日本/ß.txt' }, Buffer.from('u'))));
            assert.strictEqual(a.items[0].path, '日本/ß.txt');
        });

        it('reads GNU base-256 size and mtime', async () => {
            const data = Buffer.from('base256 data');
            const a = await open(rawArchive(rawEntry({ name: 'b.bin', sizeBase256: data.length, mtimeBase256: 1700000000 }, data), rawEntry({ name: 'next.txt' }, Buffer.from('n'))));
            assert.strictEqual(a.items[0].size, data.length);
            assert.strictEqual(a.items[0].mtime, 1700000000 * 1000);
            assert.ok((await a.read(a.items[0])).equals(data));
            assert.strictEqual((await a.read(a.items[1])).toString(), 'n');
        });

        it('reads octal fields terminated by a space instead of NUL', async () => {
            const a = await open(
                rawArchive(rawEntry({ name: 'sp.txt', sizeField: '00000000003 ', modeField: '0000644 ' }, Buffer.from('abc'))),
            );
            assert.strictEqual(a.items[0].size, 3);
            assert.strictEqual(a.items[0].mode, 0o644);
        });

        // Regression: numeric fields padded with leading spaces (old tar programs) must not read as 0.
        it('reads octal fields padded with leading spaces', async () => {
            const a = await open(
                rawArchive(rawEntry({ name: 'lead.txt', sizeField: '          3 ', modeField: '   644 \0', checksumLeadingSpaces: true }, Buffer.from('abc'))),
            );
            assert.strictEqual(a.items[0].size, 3);
            assert.strictEqual(a.items[0].mode, 0o644);
            assert.strictEqual((await a.read(a.items[0])).toString(), 'abc');
        });

        it('reports the data offset of each entry in the uncompressed stream', async () => {
            const raw = rawArchive(rawEntry({ name: 'a' }, Buffer.from('AAAA')), rawEntry({ name: 'b' }, Buffer.alloc(700, 0x42)));
            const a = await open(raw);
            assert.strictEqual(a.items[0].offset, BLOCK);
            assert.strictEqual(a.items[1].offset, 3 * BLOCK);
            assert.strictEqual(raw.subarray(a.items[1].offset, a.items[1].offset + 700).toString(), 'B'.repeat(700));
        });

        it('stops at the first zero block and ignores what follows', async () => {
            const raw = Buffer.concat([rawEntry({ name: 'a' }, Buffer.from('A')), Buffer.alloc(BLOCK), rawEntry({ name: 'hidden' }, Buffer.from('H'))]);
            const a = await open(raw);
            assert.deepStrictEqual(a.items.map(i => i.path), ['a']);
        });

        it('accepts an archive without end blocks', async () => {
            const a = await open(rawEntry({ name: 'a' }, Buffer.from('A')));
            assert.deepStrictEqual(a.items.map(i => i.path), ['a']);
            assert.strictEqual((await a.read(a.items[0])).toString(), 'A');
        });
    });

    describe('names', () => {
        it('normalizes "./", "..", backslashes and duplicate slashes', async () => {
            const a = await open(
                rawArchive(
                    rawEntry({ name: './', type: '5' }),
                    rawEntry({ name: './a/b.txt' }, Buffer.from('1')),
                    rawEntry({ name: '../../evil.txt' }, Buffer.from('2')),
                    rawEntry({ name: '/abs//x/./y.txt' }, Buffer.from('3')),
                    rawEntry({ name: 'win\\style\\z.txt' }, Buffer.from('4')),
                    rawEntry({ name: 'trail/', type: '5' }),
                ),
            );
            assert.deepStrictEqual(
                a.items.map(i => i.path),
                ['a/b.txt', 'evil.txt', 'abs/x/y.txt', 'win/style/z.txt', 'trail'],
            );
        });

        it('skips entries whose name is empty after normalization but still skips their data', async () => {
            const a = await open(rawArchive(rawEntry({ name: '..' }, Buffer.alloc(1000, 1)), rawEntry({ name: 'ok' }, Buffer.from('ok'))));
            assert.deepStrictEqual(a.items.map(i => i.path), ['ok']);
            assert.strictEqual((await a.read(a.items[0])).toString(), 'ok');
        });
    });

    describe('PAX', () => {
        it('uses path, linkpath, size and mtime from an extended header', async () => {
            const longName = 'p/'.repeat(80) + 'ü-name.txt';
            const data = Buffer.from('pax data');
            const a = await open(
                rawArchive(
                    rawEntry({ name: 'PaxHeader/x', type: 'x' }, paxData({ path: longName, mtime: '1234567890.5' })),
                    rawEntry({ name: 'short' }, data),
                    rawEntry({ name: 'PaxHeader/l', type: 'x' }, paxData({ linkpath: 'target/' + 'ä'.repeat(70) })),
                    rawEntry({ name: 'link', type: '2', linkname: 'ignored' }),
                ),
            );
            assert.strictEqual(a.items[0].path, longName);
            assert.strictEqual(a.items[0].mtime, 1234567890500);
            assert.ok((await a.read(a.items[0])).equals(data));
            assert.strictEqual(a.items[1].linkname, 'target/' + 'ä'.repeat(70));
            assert.strictEqual(a.items[1].mtime, MTIME);
        });

        it('applies an extended header to the next entry only', async () => {
            const a = await open(
                rawArchive(
                    rawEntry({ name: 'h', type: 'x' }, paxData({ path: 'renamed.txt' })),
                    rawEntry({ name: 'orig1' }, Buffer.from('1')),
                    rawEntry({ name: 'orig2' }, Buffer.from('2')),
                ),
            );
            assert.deepStrictEqual(a.items.map(i => i.path), ['renamed.txt', 'orig2']);
        });

        it('applies global headers to all later entries, overridden by extended headers', async () => {
            const a = await open(
                rawArchive(
                    rawEntry({ name: 'first' }, Buffer.from('0')),
                    rawEntry({ name: 'g', type: 'g' }, paxData({ mtime: '1000' })),
                    rawEntry({ name: 'second' }, Buffer.from('1')),
                    rawEntry({ name: 'x', type: 'x' }, paxData({ mtime: '2000' })),
                    rawEntry({ name: 'third' }, Buffer.from('2')),
                    rawEntry({ name: 'fourth' }, Buffer.from('3')),
                ),
            );
            assert.deepStrictEqual(
                a.items.map(i => [i.path, i.mtime]),
                [
                    ['first', MTIME],
                    ['second', 1000000],
                    ['third', 2000000],
                    ['fourth', 1000000],
                ],
            );
        });

        it('uses the PAX size instead of the header size', async () => {
            const data = Buffer.from('twelve bytes');
            const a = await open(
                rawArchive(
                    rawEntry({ name: 'x', type: 'x' }, paxData({ size: String(data.length) })),
                    Buffer.concat([rawHeader({ name: 'sized', size: 0 }), data, Buffer.alloc(BLOCK - data.length)]),
                    rawEntry({ name: 'after' }, Buffer.from('A')),
                ),
            );
            assert.strictEqual(a.items[0].size, data.length);
            assert.ok((await a.read(a.items[0])).equals(data));
            assert.strictEqual((await a.read(a.items[1])).toString(), 'A');
        });

        it('ignores malformed PAX records', async () => {
            const bad = Buffer.from('xx path=nope\n', 'utf8');
            const a = await open(rawArchive(rawEntry({ name: 'x', type: 'x' }, bad), rawEntry({ name: 'kept' }, Buffer.from('k'))));
            assert.deepStrictEqual(a.items.map(i => i.path), ['kept']);
        });

        it('handles an empty extended header', async () => {
            const a = await open(rawArchive(rawEntry({ name: 'x', type: 'x' }), rawEntry({ name: 'plain' }, Buffer.from('p'))));
            assert.deepStrictEqual(a.items.map(i => i.path), ['plain']);
        });
    });

    describe('GNU long names', () => {
        it('reads ././@LongLink names (L) and link targets (K)', async () => {
            const longName = 'gnu/' + 'l'.repeat(300) + '.txt';
            const longTarget = 'target/' + 'k'.repeat(250);
            const a = await open(
                rawArchive(
                    rawEntry({ name: '././@LongLink', type: 'L', magic: 'gnu' }, Buffer.from(longName + '\0')),
                    rawEntry({ name: longName.slice(0, 100), magic: 'gnu' }, Buffer.from('long')),
                    rawEntry({ name: '././@LongLink', type: 'K', magic: 'gnu' }, Buffer.from(longTarget + '\0')),
                    rawEntry({ name: '././@LongLink', type: 'L', magic: 'gnu' }, Buffer.from('sym/' + 's'.repeat(120) + '\0')),
                    rawEntry({ name: 'sym', type: '2', magic: 'gnu', linkname: longTarget.slice(0, 100) }),
                    rawEntry({ name: 'short.txt', magic: 'gnu' }, Buffer.from('s')),
                ),
            );
            assert.deepStrictEqual(
                a.items.map(i => [i.path, i.type, i.linkname]),
                [
                    [longName, '0', ''],
                    ['sym/' + 's'.repeat(120), '2', longTarget],
                    ['short.txt', '0', ''],
                ],
            );
            assert.strictEqual((await a.read(a.items[0])).toString(), 'long');
        });
    });

    describe('special entry types', () => {
        it('lists symbolic links with their target and reads them as empty', async () => {
            const a = await open(rawArchive(rawEntry({ name: 'target.txt' }, Buffer.from('T')), rawEntry({ name: 'link', type: '2', linkname: 'target.txt' })));
            const l = find(a, 'link');
            assert.deepStrictEqual([l.type, l.linkname, l.size, l.dir], ['2', 'target.txt', 0, false]);
            assert.strictEqual((await a.read(l)).length, 0);
        });

        it('resolves hard links to the content of an earlier entry', async () => {
            const a = await open(
                rawArchive(
                    rawEntry({ name: 'dir/orig.txt' }, Buffer.from('original')),
                    rawEntry({ name: 'hard', type: '1', linkname: './dir/orig.txt' }),
                    rawEntry({ name: 'hard2', type: '1', linkname: 'hard' }),
                ),
            );
            const h = find(a, 'hard');
            assert.strictEqual(h.size, 0);
            assert.strictEqual(a.resolve(h), find(a, 'dir/orig.txt'));
            assert.strictEqual((await a.read(h)).toString(), 'original');
            // A hard link to a hard link is not followed
            await rejects(a.read(find(a, 'hard2')));
        });

        it('resolves a hard link to the latest earlier entry of that name', async () => {
            const a = await open(
                rawArchive(
                    rawEntry({ name: 'f' }, Buffer.from('v1')),
                    rawEntry({ name: 'link1', type: '1', linkname: 'f' }),
                    rawEntry({ name: 'f' }, Buffer.from('v2')),
                    rawEntry({ name: 'link2', type: '1', linkname: 'f' }),
                ),
            );
            assert.strictEqual((await a.read(find(a, 'link1'))).toString(), 'v1');
            assert.strictEqual((await a.read(find(a, 'link2'))).toString(), 'v2');
        });

        it('fails to read a hard link whose target is missing or later in the archive', async () => {
            const a = await open(
                rawArchive(
                    rawEntry({ name: 'early', type: '1', linkname: 'late' }),
                    rawEntry({ name: 'late' }, Buffer.from('L')),
                    rawEntry({ name: 'dangling', type: '1', linkname: 'nowhere' }),
                ),
            );
            for (const p of ['early', 'dangling']) {
                const err = await rejects(a.read(find(a, p)));
                assert.match(err.message, /is a hard link to ".*", which is not in the archive/);
                assert.throws(() => a.resolve(find(a, p)), /not in the archive/);
            }
        });

        it('lists contiguous files (type 7) as files', async () => {
            const a = await open(rawArchive(rawEntry({ name: 'contig', type: '7' }, Buffer.from('c7'))));
            assert.deepStrictEqual([a.items[0].type, a.items[0].size], ['7', 2]);
            assert.strictEqual((await a.read(a.items[0])).toString(), 'c7');
        });

        it('skips devices and FIFOs, and unknown types including their data', async () => {
            const a = await open(
                rawArchive(
                    rawEntry({ name: 'chr', type: '3' }),
                    rawEntry({ name: 'blk', type: '4' }),
                    rawEntry({ name: 'fifo', type: '6' }),
                    rawEntry({ name: 'dumpdir', type: 'D' }, Buffer.alloc(1500, 0x44)),
                    rawEntry({ name: 'vol', type: 'V' }),
                    rawEntry({ name: 'file' }, Buffer.from('F')),
                ),
            );
            assert.deepStrictEqual(a.items.map(i => i.path), ['file']);
            assert.strictEqual((await a.read(a.items[0])).toString(), 'F');
        });

        it('ignores a size given on a folder header', async () => {
            const a = await open(rawArchive(rawHeader({ name: 'd/', type: '5', size: 1024 }), rawEntry({ name: 'd/f' }, Buffer.from('f'))));
            assert.deepStrictEqual(
                a.items.map(i => [i.path, i.size]),
                [
                    ['d', 0],
                    ['d/f', 1],
                ],
            );
        });
    });

    describe('damaged input', () => {
        it('opens an empty file as an empty archive', async () => {
            const a = await open(Buffer.alloc(0));
            assert.deepStrictEqual(a.items, []);
        });

        // Regression: a small non-TAR file must not open as an empty archive (writes would overwrite it).
        it('rejects a non-empty file shorter than one block', async () => {
            const err = await rejects(open(Buffer.from('short garbage')));
            assert.strictEqual(err.message, 'Not a TAR archive.');
        });

        it('rejects a file that is not a TAR archive', async () => {
            const err = await rejects(open(Buffer.alloc(4096, 0x61)));
            assert.strictEqual(err.message, 'Not a TAR archive.');
        });

        it('rejects a wrong checksum in the first header as "not a TAR archive"', async () => {
            const err = await rejects(open(rawArchive(rawEntry({ name: 'a', checksum: 'bad' }, Buffer.from('x')))));
            assert.strictEqual(err.message, 'Not a TAR archive.');
        });

        it('rejects a wrong checksum in a later header as damage', async () => {
            const err = await rejects(open(rawArchive(rawEntry({ name: 'a' }, Buffer.from('x')), rawEntry({ name: 'b', checksum: 'bad' }, Buffer.from('y')))));
            assert.strictEqual(err.message, 'The TAR archive is damaged (wrong header checksum).');
        });

        it('detects a flipped byte in a written header', async () => {
            const f = path.join(tmp.dir, 'w.tar');
            await writeTar(f, [newItem('one.txt', '1'), newItem('two.txt', '2')], undefined, { compression: 'none' });
            const b = await fsp.readFile(f);
            b[2 * BLOCK + 1] ^= 0x01; // name of the second header
            await fsp.writeFile(f, b);
            const err = await rejects(TarArchive.open(f, 'none'));
            assert.match(err.message, /damaged/);
        });

        it('lists a truncated entry but fails to read its data', async () => {
            const full = rawArchive(rawEntry({ name: 'ok' }, Buffer.from('fine')), rawEntry({ name: 'cut' }, Buffer.alloc(5000, 0x43)));
            const a = await open(full.subarray(0, 2 * BLOCK + BLOCK + 1000));
            assert.deepStrictEqual(a.items.map(i => [i.path, i.size]), [
                ['ok', 4],
                ['cut', 5000],
            ]);
            assert.strictEqual((await a.read(a.items[0])).toString(), 'fine');
            const err = await rejects(a.read(a.items[1]));
            assert.strictEqual(err.message, '"cut": unexpected end of the TAR archive.');
        });

        it('stops at a truncated header block', async () => {
            const a = await open(Buffer.concat([rawEntry({ name: 'ok' }, Buffer.from('fine')), rawHeader({ name: 'partial' }).subarray(0, 300)]));
            assert.deepStrictEqual(a.items.map(i => i.path), ['ok']);
        });

        it('rejects a plain TAR opened as gzip', async () => {
            const f = await writeRaw(tmp.dir, 'plain.tar.gz', rawArchive(rawEntry({ name: 'a' }, Buffer.from('a'))));
            const err = await rejects(TarArchive.open(f, 'gzip'));
            assert.strictEqual(err.message, 'Not a gzip compressed file.');
        });

        it('rejects a plain TAR opened as Zstandard', async function () {
            if (!isCompressionAvailable('zstd')) {
                this.skip();
            }
            const f = await writeRaw(tmp.dir, 'plain.tar.zst', rawArchive(rawEntry({ name: 'a' }, Buffer.from('a'))));
            const err = await rejects(TarArchive.open(f, 'zstd'));
            assert.strictEqual(err.message, 'Not a Zstandard compressed file.');
        });

        it('rejects a gzip file opened as Zstandard and vice versa', async function () {
            if (!isCompressionAvailable('zstd')) {
                this.skip();
            }
            const raw = rawArchive(rawEntry({ name: 'a' }, Buffer.from('a')));
            const gz = await writeRaw(tmp.dir, 'x.tar.gz', zlib.gzipSync(raw));
            const zs = await writeRaw(tmp.dir, 'x.tar.zst', zstdCompress(raw));
            assert.strictEqual((await rejects(TarArchive.open(gz, 'zstd'))).message, 'Not a Zstandard compressed file.');
            assert.strictEqual((await rejects(TarArchive.open(zs, 'gzip'))).message, 'Not a gzip compressed file.');
        });

        for (const c of ['gzip', 'zstd'] as TarCompression[]) {
            it(`rejects a truncated ${c} stream`, async function () {
                if (!isCompressionAvailable(c)) {
                    this.skip();
                }
                const big = Buffer.alloc(200000);
                for (let i = 0; i < big.length; i++) {
                    big[i] = (i * 2654435761) >>> 24;
                }
                const raw = rawArchive(rawEntry({ name: 'a' }, big), rawEntry({ name: 'b' }, Buffer.from('b')));
                const comp = compress(c, raw);
                const f = await writeRaw(tmp.dir, `cut.${c}`, comp.subarray(0, Math.floor(comp.length / 2)));
                const err = await rejects(TarArchive.open(f, c));
                assert.match(err.message, /unexpected end|end of file|truncated|damaged|incomplete/i);
            });

            it(`reads an archive whose ${c} stream holds no TAR as "Not a TAR archive."`, async function () {
                if (!isCompressionAvailable(c)) {
                    this.skip();
                }
                const f = await writeRaw(tmp.dir, `junk.${c}`, compress(c, Buffer.alloc(2048, 0x55)));
                assert.strictEqual((await rejects(TarArchive.open(f, c))).message, 'Not a TAR archive.');
            });

            it(`reads hand-built ${c} archives with extensions`, async function () {
                if (!isCompressionAvailable(c)) {
                    this.skip();
                }
                const long = 'x/'.repeat(100) + 'end';
                const raw = rawArchive(
                    rawEntry({ name: 'g', type: 'g' }, paxData({ comment: 'global' })),
                    rawEntry({ name: 'x', type: 'x' }, paxData({ path: long })),
                    rawEntry({ name: 'short' }, Buffer.from('L')),
                    rawEntry({ name: 'dev', type: '3' }),
                    rawEntry({ name: 'f' }, Buffer.from('F')),
                    rawEntry({ name: 'h', type: '1', linkname: 'f' }),
                );
                const a = await open(raw, c);
                try {
                    assert.deepStrictEqual(a.items.map(i => i.path), [long, 'f', 'h']);
                    assert.strictEqual((await a.read(a.items[0])).toString(), 'L');
                    assert.strictEqual((await a.read(a.items[2])).toString(), 'F');
                    // Offsets refer to the uncompressed stream
                    assert.strictEqual(raw.subarray(a.items[1].offset, a.items[1].offset + 1).toString(), 'F');
                } finally {
                    await a.dispose();
                }
            });
        }
    });
});
