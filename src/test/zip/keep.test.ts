import * as assert from 'assert';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as zlib from 'zlib';
import { PasswordRequiredError } from '../../archive/types';
import { crc32, writeZip, ZipArchive } from '../../archive/zipfile';
import { makeTempDir, rejects } from '../helpers';
import { craftZip, dirItem, entry, ext, fileItem, keepItem, MTIME, randomData, tempFiles, textData, writeAndOpen, zipCryptoEncrypt } from './zipTestUtil';

describe('zip: keeping entries when rewriting an archive', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let file: string;

    beforeEach(async () => {
        tmp = await makeTempDir('zip-keep-');
        file = path.join(tmp.dir, 'k.zip');
    });
    afterEach(async () => {
        await tmp.cleanup();
    });

    it('keeps all entries unchanged (raw copy, same metadata)', async () => {
        const src = await writeAndOpen(file, [
            dirItem('d', MTIME - 3600_000),
            fileItem('d/text.txt', textData(300), { mtime: MTIME - 7200_000 }),
            fileItem('d/stored.txt', 'stored', { compression: 'store' }),
            fileItem('empty', ''),
        ]);
        const out = path.join(tmp.dir, 'out.zip');
        const zip = await writeAndOpen(out, src.items.map(i => keepItem(i)), {}, src);
        assert.deepStrictEqual(zip.items.map(i => i.path), src.items.map(i => i.path));
        for (const [i, e] of zip.items.entries()) {
            const s = src.items[i];
            for (const k of ['dir', 'size', 'mtime', 'method', 'crc', 'compressedSize', 'dosTime', 'dosDate', 'externalAttr', 'versionMadeBy', 'flags', 'encrypted'] as const) {
                assert.deepStrictEqual(e[k], s[k], `${e.path}.${k}`);
            }
            assert.ok((await zip.read(e, undefined)).equals(await src.read(s, undefined)), e.path);
        }
    });

    it('rewrites an archive in place: keep, add and remove entries', async () => {
        const src = await writeAndOpen(file, [fileItem('a.txt', 'A'), fileItem('b.txt', 'B'), fileItem('c.txt', 'C')]);
        const zip = await writeAndOpen(file, [keepItem(entry(src, 'c.txt')), fileItem('new.txt', 'NEW'), keepItem(entry(src, 'a.txt'))], {}, src);
        assert.deepStrictEqual(zip.items.map(i => i.path), ['c.txt', 'new.txt', 'a.txt']);
        assert.deepStrictEqual(await Promise.all(zip.items.map(async i => (await zip.read(i, undefined)).toString())), ['C', 'NEW', 'A']);
        assert.deepStrictEqual(await tempFiles(tmp.dir), []);
    });

    it('renames and moves kept entries', async () => {
        const src = await writeAndOpen(file, [dirItem('old'), fileItem('old/f.txt', textData(20)), fileItem('g.txt', 'g')]);
        const zip = await writeAndOpen(
            file,
            [dirItem('new'), keepItem(entry(src, 'old/f.txt'), 'new/f-renamed.txt'), keepItem(entry(src, 'g.txt'), 'new/deeper/g.txt'), keepItem(entry(src, 'old'), 'old2')],
            {},
            src,
        );
        assert.deepStrictEqual(zip.items.map(i => [i.path, i.dir]), [['new', true], ['new/f-renamed.txt', false], ['new/deeper/g.txt', false], ['old2', true]]);
        assert.ok((await zip.read(entry(zip, 'new/f-renamed.txt'), undefined)).equals(textData(20)));
        assert.strictEqual((await zip.read(entry(zip, 'new/deeper/g.txt'), undefined)).toString(), 'g');
    });

    it('updates the UTF-8 flag when a kept entry gets a new name', async () => {
        const src = await writeAndOpen(file, [fileItem('plain.txt', 'p'), fileItem('Grüße.txt', 'u')]);
        const zip = await writeAndOpen(file, [keepItem(entry(src, 'plain.txt'), 'jetzt ü.txt'), keepItem(entry(src, 'Grüße.txt'), 'ascii.txt')], {}, src);
        assert.strictEqual(entry(zip, 'jetzt ü.txt').flags & 0x800, 0x800);
        assert.strictEqual(entry(zip, 'ascii.txt').flags & 0x800, 0);
        assert.strictEqual((await zip.read(entry(zip, 'jetzt ü.txt'), undefined)).toString(), 'p');
        assert.strictEqual((await zip.read(entry(zip, 'ascii.txt'), undefined)).toString(), 'u');
    });

    it('keeps AES-encrypted entries without knowing the password', async () => {
        const secret = textData(400);
        const src = await writeAndOpen(file, [fileItem('s.txt', secret, { encrypt: true, password: 'pw' }), fileItem('p.txt', 'plain')]);
        const zip = await writeAndOpen(file, [keepItem(entry(src, 's.txt'), 'dir/renamed secret.txt'), keepItem(entry(src, 'p.txt')), fileItem('added.txt', 'added')], {}, src);
        const e = entry(zip, 'dir/renamed secret.txt');
        assert.strictEqual(e.encrypted, true);
        assert.deepStrictEqual(e.aes && [e.aes.version, e.aes.strength, e.aes.method], [2, 3, 8]);
        assert.ok((await zip.read(e, 'pw')).equals(secret));
        const err = await rejects(zip.read(e, 'other'));
        assert.ok(err instanceof PasswordRequiredError && err.wrong);
        const missing = await rejects(zip.read(e, undefined));
        assert.ok(missing instanceof PasswordRequiredError && !missing.wrong);
    });

    it('keeps an encrypted entry several times in a row', async () => {
        let src = await writeAndOpen(file, [fileItem('s', 'secret data', { encrypt: true, password: 'pw' })]);
        for (let round = 0; round < 3; round++) {
            src = await writeAndOpen(file, [keepItem(src.items[0], `s${round}`), fileItem(`n${round}`, `${round}`)], {}, src);
        }
        assert.deepStrictEqual(src.items.map(i => i.path), ['s2', 'n2']);
        assert.strictEqual((await src.read(src.items[0], 'pw')).toString(), 'secret data');
    });

    for (const descriptor of [false, true]) {
        it(`keeps ZipCrypto entries ${descriptor ? 'with' : 'without'} a data descriptor (check byte stays valid)`, async () => {
            const plain = textData(100);
            const deflated = zlib.deflateRawSync(plain);
            const crc = crc32(plain);
            const dosTime = 0x7b2c;
            const check = descriptor ? (dosTime >> 8) & 0xff : crc >>> 24;
            const payload = zipCryptoEncrypt(deflated, 'zc', check);
            const desc = Buffer.alloc(16);
            desc.writeUInt32LE(0x08074b50, 0);
            desc.writeUInt32LE(crc, 4);
            desc.writeUInt32LE(payload.length, 8);
            desc.writeUInt32LE(plain.length, 12);
            await fsp.writeFile(
                file,
                craftZip([{ name: 'zc.txt', payload, method: 8, flags: 1 | (descriptor ? 8 : 0), crc, size: plain.length, dosTime, trailer: descriptor ? desc : undefined }]),
            );
            const src = await ZipArchive.open(file);
            assert.ok((await src.read(src.items[0], 'zc')).equals(plain));
            const zip = await writeAndOpen(file, [keepItem(src.items[0], 'moved/zc.txt')], {}, src);
            const e = zip.items[0];
            assert.strictEqual(e.flags & 8, descriptor ? 8 : 0, 'the descriptor flag is kept only for encrypted entries that had it');
            assert.strictEqual(e.dosTime, dosTime);
            assert.strictEqual(e.crc, crc);
            assert.ok((await zip.read(e, 'zc')).equals(plain));
            const err = await rejects(zip.read(e, undefined));
            assert.ok(err instanceof PasswordRequiredError);
            if (descriptor) {
                // The data descriptor follows the data in the new file
                const raw = await fsp.readFile(file);
                const local = e.offset;
                const dataStart = local + 30 + raw.readUInt16LE(local + 26) + raw.readUInt16LE(local + 28);
                assert.strictEqual(raw.readUInt32LE(dataStart + e.compressedSize), 0x08074b50);
                assert.strictEqual(raw.readUInt32LE(dataStart + e.compressedSize + 4), crc);
                // Local header has zero CRC and sizes when a descriptor follows
                assert.strictEqual(raw.readUInt32LE(local + 14), 0);
                assert.strictEqual(raw.readUInt32LE(local + 18), 0);
            }
        });
    }

    it('drops the data descriptor of unencrypted entries and writes the sizes into the local header', async () => {
        const plain = textData(50);
        const deflated = zlib.deflateRawSync(plain);
        const crc = crc32(plain);
        const desc = Buffer.alloc(16);
        desc.writeUInt32LE(0x08074b50, 0);
        desc.writeUInt32LE(crc, 4);
        desc.writeUInt32LE(deflated.length, 8);
        desc.writeUInt32LE(plain.length, 12);
        await fsp.writeFile(file, craftZip([{ name: 'd.txt', payload: deflated, method: 8, flags: 8, crc, size: plain.length, trailer: desc }]));
        const src = await ZipArchive.open(file);
        assert.strictEqual(src.items[0].flags & 8, 8);
        const zip = await writeAndOpen(file, [keepItem(src.items[0])], {}, src);
        const e = zip.items[0];
        assert.strictEqual(e.flags & 8, 0);
        const raw = await fsp.readFile(file);
        assert.strictEqual(raw.readUInt32LE(e.offset + 14), crc);
        assert.strictEqual(raw.readUInt32LE(e.offset + 18), deflated.length);
        assert.strictEqual(raw.readUInt32LE(e.offset + 22), plain.length);
        assert.ok((await zip.read(e, undefined)).equals(plain));
    });

    it('keeps "made by", attributes and timestamps of foreign entries', async () => {
        const unixTime = Buffer.alloc(5);
        unixTime[0] = 1;
        unixTime.writeUInt32LE(1600000000, 1);
        await fsp.writeFile(
            file,
            craftZip([{ name: 'unix.sh', payload: Buffer.from('#!/bin/sh\n'), versionMadeBy: 0x031e, externalAttr: 0x81ed0000, extra: ext(0x5455, unixTime) }]),
        );
        const src = await ZipArchive.open(file);
        assert.strictEqual(src.items[0].mtime, 1600000000 * 1000);
        const zip = await writeAndOpen(file, [keepItem(src.items[0])], {}, src);
        const e = zip.items[0];
        assert.strictEqual(e.versionMadeBy, 0x031e);
        assert.strictEqual(e.externalAttr >>> 0, 0x81ed0000);
        assert.strictEqual(e.mtime, 1600000000 * 1000);
        assert.strictEqual((await zip.read(e, undefined)).toString(), '#!/bin/sh\n');
    });

    it('keeps entries whose local header has a different extra field than the central record', async () => {
        await fsp.writeFile(file, craftZip([{ name: 'x.txt', payload: Buffer.from('payload'), localExtra: ext(0xcafe, Buffer.alloc(300, 7)) }]));
        const src = await ZipArchive.open(file);
        assert.strictEqual((await src.read(src.items[0], undefined)).toString(), 'payload');
        const zip = await writeAndOpen(file, [keepItem(src.items[0])], {}, src);
        assert.strictEqual((await zip.read(zip.items[0], undefined)).toString(), 'payload');
    });

    it('re-encodes CP437 names as UTF-8 when keeping them', async () => {
        // 0x81 = "ü", 0x84 = "ä" in code page 437
        await fsp.writeFile(file, craftZip([{ name: Buffer.from([0x81, 0x62, 0x84, 0x2e, 0x74]), payload: Buffer.from('cp') }]));
        const src = await ZipArchive.open(file);
        assert.strictEqual(src.items[0].path, 'übä.t');
        const zip = await writeAndOpen(file, [keepItem(src.items[0])], {}, src);
        assert.strictEqual(zip.items[0].path, 'übä.t');
        assert.strictEqual(zip.items[0].flags & 0x800, 0x800);
        assert.strictEqual((await zip.read(zip.items[0], undefined)).toString(), 'cp');
    });

    it('keeps entries with unsupported compression methods as raw bytes', async () => {
        const payload = randomData(64, 2);
        await fsp.writeFile(file, craftZip([{ name: 'bz.bin', payload, method: 12, crc: 0x12345678, size: 1000 }]));
        const src = await ZipArchive.open(file);
        const zip = await writeAndOpen(file, [keepItem(src.items[0]), fileItem('ok.txt', 'ok')], {}, src);
        const e = entry(zip, 'bz.bin');
        assert.strictEqual(e.method, 12);
        assert.strictEqual(e.size, 1000);
        assert.strictEqual(e.crc, 0x12345678);
        assert.strictEqual(e.compressedSize, 64);
        await assert.rejects(zip.read(e, undefined), /compression method BZip2 is not supported/);
        assert.strictEqual((await zip.read(entry(zip, 'ok.txt'), undefined)).toString(), 'ok');
    });

    it('copies entries larger than the 1 MB copy chunk', async function () {
        this.timeout(30000);
        const big = randomData(2.5 * 1024 * 1024, 21);
        const src = await writeAndOpen(file, [fileItem('big.bin', big, { compression: 'store' })]);
        const zip = await writeAndOpen(file, [keepItem(src.items[0], 'big2.bin')], {}, src);
        assert.ok((await zip.read(zip.items[0], undefined)).equals(big));
    });

    it('keeps a kept item twice under different names', async () => {
        const src = await writeAndOpen(file, [fileItem('a.txt', textData(10))]);
        const zip = await writeAndOpen(file, [keepItem(src.items[0], 'one.txt'), keepItem(src.items[0], 'two.txt')], {}, src);
        for (const n of ['one.txt', 'two.txt']) {
            assert.ok((await zip.read(entry(zip, n), undefined)).equals(textData(10)));
        }
    });

    it('can write the rewritten archive to another file and leaves the source untouched', async () => {
        const src = await writeAndOpen(file, [fileItem('a.txt', 'a')]);
        const before = await fsp.readFile(file);
        const other = path.join(tmp.dir, 'other.zip');
        await writeZip(other, [keepItem(src.items[0]), fileItem('b.txt', 'b')], src, {});
        assert.ok((await fsp.readFile(file)).equals(before));
        const zip = await ZipArchive.open(other);
        assert.deepStrictEqual(zip.items.map(i => i.path), ['a.txt', 'b.txt']);
    });

    it('an error while rewriting keeps the original archive', async () => {
        const src = await writeAndOpen(file, [fileItem('a.txt', 'a')]);
        const before = await fsp.readFile(file);
        await assert.rejects(writeZip(file, [keepItem(src.items[0]), fileItem('bad', 'x', { encrypt: true })], src, {}), /password is required/);
        assert.ok((await fsp.readFile(file)).equals(before));
        assert.deepStrictEqual(await tempFiles(tmp.dir), []);
    });

    it('fails cleanly when the source archive was damaged meanwhile', async () => {
        const src = await writeAndOpen(file, [fileItem('a.txt', textData(10))]);
        const raw = await fsp.readFile(file);
        raw.writeUInt32LE(0, 0); // destroy the local header signature
        await fsp.writeFile(file, raw);
        const out = path.join(tmp.dir, 'out.zip');
        await assert.rejects(writeZip(out, [keepItem(src.items[0])], src, {}), /"a\.txt": local header not found, the archive is damaged/);
        await assert.rejects(fsp.stat(out));
        assert.deepStrictEqual(await tempFiles(tmp.dir), []);
    });
});
