// Crafted, damaged and unusual archives, Zip64 structures and resource handling of the reader.
import * as assert from 'assert';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as zlib from 'zlib';
import { crc32, writeZip, ZipArchive } from '../../archive/zipfile';
import { makeTempDir, rejects } from '../helpers';
import { centralPositions, craftZip, eocdPos, ext, fileItem, randomData, textData, writeAndOpen } from './zipTestUtil';

function u64(v: number): Buffer {
    const b = Buffer.alloc(8);
    b.writeUInt32LE(v % 0x100000000, 0);
    b.writeUInt32LE(Math.floor(v / 0x100000000), 4);
    return b;
}

describe('zip: damaged and unusual archives', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let file: string;

    beforeEach(async () => {
        tmp = await makeTempDir('zip-rob-');
        file = path.join(tmp.dir, 'r.zip');
    });
    afterEach(async () => {
        await tmp.cleanup();
    });

    async function open(b: Buffer): Promise<ZipArchive> {
        await fsp.writeFile(file, b);
        return ZipArchive.open(file);
    }

    describe('not an archive / truncated', () => {
        it('rejects an empty file', async () => {
            await assert.rejects(open(Buffer.alloc(0)), /Not a ZIP archive \(end of central directory not found\)/);
        });

        it('rejects random data and short files', async () => {
            await assert.rejects(open(randomData(5000, 1)), /Not a ZIP archive/);
            await assert.rejects(open(Buffer.from('PK')), /Not a ZIP archive/);
            await assert.rejects(open(Buffer.alloc(21)), /Not a ZIP archive/);
        });

        it('rejects archives truncated at the end', async () => {
            await writeZip(file, [fileItem('a.txt', textData(100))], undefined, {});
            const raw = await fsp.readFile(file);
            for (const cut of [1, 10, 21, Math.floor(raw.length / 2)]) {
                await assert.rejects(open(raw.subarray(0, raw.length - cut)), /Not a ZIP archive/, `cut ${cut}`);
            }
        });

        it('reports a central directory beyond the end of the file', async () => {
            const raw = craftZip([{ name: 'a', payload: Buffer.from('a') }]);
            raw.writeUInt32LE(0x7fff0000, eocdPos(raw) + 16);
            await assert.rejects(open(raw), /Unexpected end of archive/);
        });

        it('reports a damaged central directory', async () => {
            const raw = craftZip([{ name: 'a', payload: Buffer.from('a') }, { name: 'b', payload: Buffer.from('b') }]);
            const cd = raw.readUInt32LE(eocdPos(raw) + 16);
            raw.writeUInt32LE(0xdeadbeef, cd);
            await assert.rejects(open(raw), /The central directory of the archive is damaged/);
        });

        it('stops at the first damaged central record but keeps the ones before', async () => {
            const raw = craftZip([{ name: 'a', payload: Buffer.from('a') }, { name: 'b', payload: Buffer.from('b') }]);
            const cd = raw.readUInt32LE(eocdPos(raw) + 16);
            raw.writeUInt32LE(0xdeadbeef, cd + 46 + 1);
            const zip = await open(raw);
            assert.deepStrictEqual(zip.items.map(i => i.path), ['a']);
        });

        it('tolerates junk after the end record', async () => {
            const zip = await open(craftZip([{ name: 'a.txt', payload: Buffer.from('abc') }], { trailing: Buffer.from('trailing junk') }));
            assert.strictEqual((await zip.read(zip.items[0], undefined)).toString(), 'abc');
        });

        it('trusts the records, not the entry count of the end record', async () => {
            const entries = [{ name: 'a', payload: Buffer.from('1') }, { name: 'b', payload: Buffer.from('2') }];
            assert.strictEqual((await open(craftZip(entries, { countOverride: 10 }))).items.length, 2);
            assert.strictEqual((await open(craftZip(entries, { countOverride: 0 }))).items.length, 2);
        });

        it('opens an archive with zero entries', async () => {
            const zip = await open(craftZip([]));
            assert.deepStrictEqual(zip.items, []);
            assert.strictEqual(zip.comment, undefined);
        });
    });

    describe('damaged entry data', () => {
        it('reports a CRC error for damaged stored data', async () => {
            const zip = await open(craftZip([{ name: 's.txt', payload: Buffer.from('hello world'), crc: crc32(Buffer.from('hello world')) ^ 0xff }]));
            await assert.rejects(zip.read(zip.items[0], undefined), /^Error: "s\.txt": CRC error, the archive is damaged\.$/);
        });

        it('reports damaged deflate data with the entry name', async () => {
            const plain = textData(200);
            const def = zlib.deflateRawSync(plain);
            const bad = Buffer.from(def);
            for (let i = 10; i < bad.length; i += 7) {
                bad[i] ^= 0xa5;
            }
            const zip = await open(craftZip([{ name: 'd.txt', payload: bad, method: 8, crc: crc32(plain), size: plain.length }]));
            const err = await rejects(zip.read(zip.items[0], undefined));
            assert.match(err.message, /^"d\.txt": /);
        });

        it('reports truncated deflate data', async () => {
            const plain = textData(200);
            const def = zlib.deflateRawSync(plain);
            const zip = await open(craftZip([{ name: 'd.txt', payload: def.subarray(0, def.length >> 1), method: 8, crc: crc32(plain), size: plain.length }]));
            await assert.rejects(zip.read(zip.items[0], undefined), /^Error: "d\.txt": /);
        });

        it('reports a missing local header', async () => {
            const zip = await open(craftZip([{ name: 'x.txt', payload: Buffer.from('x'), badLocalSignature: true }]));
            await assert.rejects(zip.read(zip.items[0], undefined), /"x\.txt": local header not found, the archive is damaged\./);
        });

        it('reports an entry whose data runs past the end of the file', async () => {
            const zip = await open(craftZip([{ name: 'x.txt', payload: Buffer.from('x'), cdCompressedSize: 1000000 }]));
            await assert.rejects(zip.read(zip.items[0], undefined), /Unexpected end of archive/);
        });

        it('reports unknown compression methods by number and known ones by name', async () => {
            const zip = await open(
                craftZip([
                    { name: 'm77', payload: Buffer.from('x'), method: 77 },
                    { name: 'm1', payload: Buffer.from('x'), method: 1 },
                    { name: 'm6', payload: Buffer.from('x'), method: 6 },
                    { name: 'm95', payload: Buffer.from('x'), method: 95 },
                ]),
            );
            await assert.rejects(zip.read(zip.items[0], undefined), /^Error: "m77": compression method 77 is not supported\.$/);
            await assert.rejects(zip.read(zip.items[1], undefined), /compression method Shrink is not supported/);
            await assert.rejects(zip.read(zip.items[2], undefined), /compression method Implode is not supported/);
            await assert.rejects(zip.read(zip.items[3], undefined), /compression method XZ is not supported/);
        });

        it('reads Zstandard entries when Node supports it', async function () {
            const z = zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer };
            const plain = textData(500);
            if (!z.zstdCompressSync) {
                const zip = await open(craftZip([{ name: 'z', payload: Buffer.from('x'), method: 93 }]));
                await assert.rejects(zip.read(zip.items[0], undefined), /compression method 93 is not supported/);
                this.skip();
            }
            const zip = await open(craftZip([{ name: 'z.txt', payload: z.zstdCompressSync(plain), method: 93, crc: crc32(plain), size: plain.length }]));
            assert.ok((await zip.read(zip.items[0], undefined)).equals(plain));
        });
    });

    describe('names', () => {
        it('normalizes paths: separators, "." and ".." segments, leading slashes', async () => {
            const zip = await open(
                craftZip([
                    { name: '../../evil.txt', payload: Buffer.from('1') },
                    { name: '/abs/path.txt', payload: Buffer.from('2') },
                    { name: 'win\\style\\name.txt', payload: Buffer.from('3') },
                    { name: './a/./b//c.txt', payload: Buffer.from('4') },
                    { name: 'a/../../up.txt', payload: Buffer.from('5') },
                ]),
            );
            assert.deepStrictEqual(zip.items.map(i => i.path), ['evil.txt', 'abs/path.txt', 'win/style/name.txt', 'a/b/c.txt', 'a/up.txt']);
            assert.strictEqual((await zip.read(zip.items[0], undefined)).toString(), '1');
        });

        it('skips entries whose name is empty after normalization', async () => {
            const zip = await open(
                craftZip([
                    { name: './', payload: Buffer.alloc(0) },
                    { name: '..', payload: Buffer.alloc(0) },
                    { name: 'real.txt', payload: Buffer.from('r') },
                    { name: '/', payload: Buffer.alloc(0) },
                ]),
            );
            assert.deepStrictEqual(zip.items.map(i => i.path), ['real.txt']);
        });

        it('detects folders by trailing slash or backslash', async () => {
            const zip = await open(craftZip([{ name: 'f1/', payload: Buffer.alloc(0) }, { name: 'f2\\', payload: Buffer.alloc(0) }, { name: 'file', payload: Buffer.alloc(0) }]));
            assert.deepStrictEqual(zip.items.map(i => [i.path, i.dir]), [['f1', true], ['f2', true], ['file', false]]);
        });

        it('detects folders by the directory attribute only when they are empty', async () => {
            const zip = await open(
                craftZip([
                    { name: 'attrdir', payload: Buffer.alloc(0), externalAttr: 0x10 },
                    { name: 'attrfile', payload: Buffer.from('data'), externalAttr: 0x10 },
                ]),
            );
            assert.deepStrictEqual(zip.items.map(i => [i.path, i.dir]), [['attrdir', true], ['attrfile', false]]);
        });

        it('decodes names without the UTF-8 flag as code page 437', async () => {
            // "Ä" 0x8e, "é" 0x82, box drawing 0xc9, "ß" 0xe1, NBSP 0xff
            const zip = await open(craftZip([{ name: Buffer.from([0x8e, 0x82, 0xc9, 0xe1, 0xff, 0x41]), payload: Buffer.alloc(0) }]));
            assert.strictEqual(zip.items[0].path, 'Äé╔ß A');
        });

        it('decodes names with the UTF-8 flag as UTF-8', async () => {
            const name = 'Grüße 日本.txt';
            const zip = await open(craftZip([{ name, payload: Buffer.alloc(0), flags: 0x800 }]));
            assert.strictEqual(zip.items[0].path, name);
        });

        it('uses the Info-ZIP unicode path field when its CRC matches the raw name', async () => {
            const raw = Buffer.from('Gr??e.txt', 'latin1');
            const uni = (crc: number) => {
                const d = Buffer.alloc(5);
                d[0] = 1;
                d.writeUInt32LE(crc, 1);
                return ext(0x7075, Buffer.concat([d, Buffer.from('Grüße.txt', 'utf8')]));
            };
            const zip = await open(
                craftZip([
                    { name: raw, payload: Buffer.alloc(0), extra: uni(crc32(raw)) },
                    { name: Buffer.from('stale.txt'), payload: Buffer.alloc(0), extra: uni(crc32(raw)) },
                ]),
            );
            assert.strictEqual(zip.items[0].path, 'Grüße.txt');
            assert.strictEqual(zip.items[1].path, 'stale.txt', 'a stale unicode path is ignored');
        });
    });

    describe('timestamps', () => {
        const dosDate = ((2021 - 1980) << 9) | (3 << 5) | 4;
        const dosTime = (5 << 11) | (6 << 5) | 7;
        const dosMs = new Date(2021, 2, 4, 5, 6, 14).getTime();

        function ntfs(ms: number): Buffer {
            const d = Buffer.alloc(32);
            d.writeUInt16LE(1, 4);
            d.writeUInt16LE(24, 6);
            d.set(u64((ms + 11644473600000) * 10000), 8);
            return ext(0x000a, d);
        }
        function unix(sec: number, flags = 1): Buffer {
            const d = Buffer.alloc(5);
            d[0] = flags;
            d.writeUInt32LE(sec, 1);
            return ext(0x5455, d);
        }

        it('uses the DOS time when there is no extra time field', async () => {
            const zip = await open(craftZip([{ name: 'a', payload: Buffer.alloc(0), dosDate, dosTime }]));
            assert.strictEqual(zip.items[0].mtime, dosMs);
        });

        it('returns 0 for a zero DOS date', async () => {
            const zip = await open(craftZip([{ name: 'a', payload: Buffer.alloc(0), dosDate: 0, dosTime: 0 }]));
            assert.strictEqual(zip.items[0].mtime, 0);
        });

        it('prefers the NTFS time (millisecond precision) over the Unix and DOS times', async () => {
            const ms = Date.UTC(2020, 0, 2, 3, 4, 5, 678);
            const zip = await open(craftZip([{ name: 'a', payload: Buffer.alloc(0), dosDate, dosTime, extra: Buffer.concat([unix(1000), ntfs(ms)]) }]));
            assert.strictEqual(zip.items[0].mtime, ms);
        });

        it('uses the Unix time of the extended timestamp field', async () => {
            const zip = await open(craftZip([{ name: 'a', payload: Buffer.alloc(0), dosDate, dosTime, extra: unix(1234567890) }]));
            assert.strictEqual(zip.items[0].mtime, 1234567890000);
        });

        it('ignores an extended timestamp field without the modification time flag', async () => {
            const zip = await open(craftZip([{ name: 'a', payload: Buffer.alloc(0), dosDate, dosTime, extra: unix(1234567890, 2) }]));
            assert.strictEqual(zip.items[0].mtime, dosMs);
        });

        it('ignores a truncated extra field', async () => {
            const truncated = Buffer.concat([unix(1234567890).subarray(0, 4 + 3)]);
            truncated.writeUInt16LE(5, 2); // claims 5 bytes, has 3
            const zip = await open(craftZip([{ name: 'a', payload: Buffer.alloc(0), dosDate, dosTime, extra: truncated }]));
            assert.strictEqual(zip.items[0].mtime, dosMs);
        });
    });

    describe('Zip64 structures', () => {
        it('reads sizes and offsets from the Zip64 extra field', async () => {
            const payloads = [Buffer.from('first entry'), textData(10)];
            const zip64 = (size: number, csize: number, offset: number) => ext(0x0001, Buffer.concat([u64(size), u64(csize), u64(offset)]));
            // Offsets: the first local header is at 0; compute the second from the first's length
            const firstLen = 30 + 1 + 28 + payloads[0].length;
            const raw = craftZip([
                { name: 'a', payload: payloads[0], cdSize: 0xffffffff, cdCompressedSize: 0xffffffff, cdOffset: 0xffffffff, extra: zip64(payloads[0].length, payloads[0].length, 0) },
                { name: 'b', payload: payloads[1], cdSize: 0xffffffff, cdCompressedSize: 0xffffffff, cdOffset: 0xffffffff, extra: zip64(payloads[1].length, payloads[1].length, firstLen) },
            ]);
            const zip = await open(raw);
            assert.deepStrictEqual(zip.items.map(i => [i.path, i.size, i.compressedSize]), [['a', 11, 11], ['b', payloads[1].length, payloads[1].length]]);
            assert.strictEqual(zip.items[1].offset, firstLen);
            assert.ok((await zip.read(zip.items[0], undefined)).equals(payloads[0]));
            assert.ok((await zip.read(zip.items[1], undefined)).equals(payloads[1]));
        });

        it('reads only the Zip64 values whose classic field is saturated', async () => {
            // Only the offset is in the extra field
            const p = Buffer.from('offset only');
            const zip = await open(craftZip([{ name: 'o', payload: p, cdOffset: 0xffffffff, extra: ext(0x0001, u64(0)) }]));
            assert.strictEqual(zip.items[0].size, p.length);
            assert.strictEqual(zip.items[0].offset, 0);
            assert.ok((await zip.read(zip.items[0], undefined)).equals(p));
        });

        it('reads the Zip64 end of central directory record', async () => {
            const zip = await open(craftZip([{ name: 'a.txt', payload: Buffer.from('aaa') }, { name: 'b.txt', payload: Buffer.from('bbb') }], { zip64End: true, comment: Buffer.from('z64') }));
            assert.deepStrictEqual(zip.items.map(i => i.path), ['a.txt', 'b.txt']);
            assert.strictEqual(zip.comment, 'z64');
            assert.strictEqual((await zip.read(zip.items[1], undefined)).toString(), 'bbb');
        });

        it('finds the Zip64 end record of an archive with data in front of it', async () => {
            const zip = await open(craftZip([{ name: 'a.txt', payload: Buffer.from('aaa') }], { zip64End: true, prefix: randomData(3000, 2) }));
            assert.strictEqual((await zip.read(zip.items[0], undefined)).toString(), 'aaa');
        });
    });

    describe('volume references', () => {
        it('reports missing volumes when the end record says the archive is split', async () => {
            const raw = craftZip([{ name: 'a', payload: Buffer.from('a') }], { thisDisk: 2, cdDisk: 2 });
            await assert.rejects(open(raw), new RegExp(`Volume "${path.join(tmp.dir, 'r.z01').replace(/\\/g, '\\\\')}" is missing`));
        });

        it('reports a central directory on a volume that does not exist', async () => {
            const raw = craftZip([{ name: 'a', payload: Buffer.from('a') }], { cdDisk: 3 });
            await assert.rejects(open(raw), /The archive refers to volume 4, but has only 1\./);
        });

        it('reports an entry on a volume that does not exist', async () => {
            await writeZip(file, [fileItem('a.txt', 'a')], undefined, {});
            const raw = await fsp.readFile(file);
            raw.writeUInt16LE(5, centralPositions(raw)[0] + 34);
            const zip = await open(raw);
            assert.strictEqual(zip.items[0].disk, 5);
            await assert.rejects(zip.read(zip.items[0], undefined), /refers to volume 6, but has only 1/);
        });
    });

    describe('file handles', () => {
        // Collects every FileHandle opened through fs/promises while `fn` runs.
        async function trackHandles(fn: () => Promise<void>): Promise<fsp.FileHandle[]> {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const mod = require('fs/promises') as { open: typeof fsp.open };
            const orig = mod.open;
            const handles: fsp.FileHandle[] = [];
            mod.open = (async (...args: Parameters<typeof fsp.open>) => {
                const h = await orig(...args);
                handles.push(h);
                return h;
            }) as typeof fsp.open;
            try {
                await fn();
            } finally {
                mod.open = orig;
            }
            return handles;
        }

        it('closes all handles after open() and sequential reads', async () => {
            await writeZip(file, Array.from({ length: 5 }, (_, i) => fileItem(`f${i}`, `data${i}`)), undefined, {});
            const handles = await trackHandles(async () => {
                const zip = await ZipArchive.open(file);
                for (const e of zip.items) {
                    await zip.read(e, undefined);
                }
            });
            assert.ok(handles.length > 0, 'the tracker saw no handles');
            assert.deepStrictEqual(handles.map(h => h.fd), handles.map(() => -1));
        });

        it('closes all handles after writing a split archive and rewriting it', async () => {
            const handles = await trackHandles(async () => {
                const src = await writeAndOpen(file, [fileItem('big', randomData(200 * 1024, 1))], { volumeSize: 64 * 1024 });
                await writeZip(file, [{ kind: 'keep', path: 'big', item: src.items[0] }], src, {});
            });
            assert.ok(handles.length > 0);
            assert.deepStrictEqual(handles.map(h => h.fd), handles.map(() => -1));
        });

        // Concurrent callers of ZipArchive.use() must share one Volumes object, otherwise
        // handles leak and keep the archive locked.
        it('concurrent read() calls leak no file handles', async () => {
            await writeZip(file, Array.from({ length: 8 }, (_, i) => fileItem(`f${i}`, `data${i}`)), undefined, {});
            const zip = await ZipArchive.open(file);
            const handles = await trackHandles(async () => {
                await Promise.all(zip.items.map(e => zip.read(e, undefined)));
            });
            assert.ok(handles.length > 0);
            assert.deepStrictEqual(handles.map(h => h.fd), handles.map(() => -1));
        });
    });
});
