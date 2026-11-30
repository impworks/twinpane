import * as assert from 'assert';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as zlib from 'zlib';
import { PasswordRequiredError } from '../../archive/types';
import { crc32, writeZip, ZipArchive } from '../../archive/zipfile';
import { makeTempDir, rejects } from '../helpers';
import {
    centralPositions,
    collidingPassword,
    craftZip,
    dirItem,
    entry,
    fileItem,
    findExtra,
    randomData,
    tempFiles,
    textData,
    writeAndOpen,
    zipCryptoCheckByte,
    zipCryptoEncrypt,
} from './zipTestUtil';

async function expectPassword(p: Promise<unknown>, wrong: boolean): Promise<void> {
    const err = await rejects(p);
    assert.ok(err instanceof PasswordRequiredError, `expected PasswordRequiredError, got ${err}`);
    assert.strictEqual(err.wrong, wrong);
}

describe('zip: encryption', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let file: string;

    beforeEach(async () => {
        tmp = await makeTempDir('zip-enc-');
        file = path.join(tmp.dir, 'enc.zip');
    });
    afterEach(async () => {
        await tmp.cleanup();
    });

    describe('WinZip AES-256 written by writeZip', () => {
        it('marks the entry as AES-256 AE-2 and reads it with the right password', async () => {
            const text = textData(500);
            const zip = await writeAndOpen(file, [fileItem('secret.txt', text, { encrypt: true, password: 'pw' })]);
            const e = zip.items[0];
            assert.strictEqual(e.encrypted, true);
            assert.strictEqual(e.flags & 1, 1);
            assert.strictEqual(e.method, 99);
            assert.ok(e.aes);
            assert.strictEqual(e.aes.version, 2);
            assert.strictEqual(e.aes.strength, 3);
            assert.strictEqual(e.aes.method, 8);
            assert.strictEqual(e.crc, 0, 'AE-2 stores no CRC');
            assert.strictEqual(e.size, text.length);
            assert.ok((await zip.read(e, 'pw')).equals(text));
        });

        it('adds salt, verifier and authentication code to the data', async () => {
            const data = randomData(1000, 3);
            const zip = await writeAndOpen(file, [fileItem('r.bin', data, { encrypt: true, password: 'pw', compression: 'store' })]);
            const e = zip.items[0];
            assert.strictEqual(e.aes?.method, 0);
            assert.strictEqual(e.compressedSize, data.length + 16 + 2 + 10);
            assert.ok((await zip.read(e, 'pw')).equals(data));
        });

        it('writes "version needed" 51', async () => {
            await writeZip(file, [fileItem('a', 'abc', { encrypt: true, password: 'pw' })], undefined, {});
            const raw = await fsp.readFile(file);
            const cp = centralPositions(raw)[0];
            assert.strictEqual(raw.readUInt16LE(cp + 6), 51);
            assert.strictEqual(raw.readUInt16LE(raw.readUInt32LE(cp + 42) + 4), 51);
        });

        it('does not leak the plain text into the file', async () => {
            const marker = Buffer.from('THIS-IS-A-VERY-SECRET-MARKER-'.repeat(20));
            await writeZip(file, [fileItem('s', marker, { encrypt: true, password: 'pw', compression: 'store' })], undefined, {});
            assert.ok(!(await fsp.readFile(file)).includes(Buffer.from('THIS-IS-A-VERY-SECRET')));
        });

        it('uses a random salt (same input gives different output)', async () => {
            const a = path.join(tmp.dir, 'a.zip');
            const b = path.join(tmp.dir, 'b.zip');
            const it = () => fileItem('s', 'same content', { encrypt: true, password: 'pw' });
            await writeZip(a, [it()], undefined, {});
            await writeZip(b, [it()], undefined, {});
            assert.ok(!(await fsp.readFile(a)).equals(await fsp.readFile(b)));
        });

        it('requires a password: missing password gives wrong === false', async () => {
            const zip = await writeAndOpen(file, [fileItem('s', 'x', { encrypt: true, password: 'pw' })]);
            await expectPassword(zip.read(zip.items[0], undefined), false);
        });

        it('rejects a wrong password with wrong === true', async () => {
            const zip = await writeAndOpen(file, [fileItem('s', textData(10), { encrypt: true, password: 'right' })]);
            for (const pw of ['wrong', '', 'Right', 'right ', 'righ']) {
                await expectPassword(zip.read(zip.items[0], pw), true);
            }
        });

        it('handles empty files', async () => {
            const zip = await writeAndOpen(file, [fileItem('empty', '', { encrypt: true, password: 'pw' })]);
            const e = zip.items[0];
            assert.strictEqual(e.size, 0);
            assert.strictEqual(e.compressedSize, 28);
            assert.strictEqual(e.aes?.method, 0);
            assert.strictEqual((await zip.read(e, 'pw')).length, 0);
            await expectPassword(zip.read(e, 'nope'), true);
        });

        it('encrypts large data spanning many counter chunks', async function () {
            this.timeout(30000);
            const data = randomData(1024 * 1024 + 4321, 8);
            const zip = await writeAndOpen(file, [fileItem('big', data, { encrypt: true, password: 'pw', compression: 'store' })]);
            assert.ok((await zip.read(zip.items[0], 'pw')).equals(data));
        });

        it('supports unicode passwords', async () => {
            const pw = 'Passwört 日本 🔑';
            const zip = await writeAndOpen(file, [fileItem('s', 'unicode pw', { encrypt: true, password: pw })]);
            assert.strictEqual((await zip.read(zip.items[0], pw)).toString(), 'unicode pw');
            await expectPassword(zip.read(zip.items[0], 'Passwort 日本 🔑'), true);
        });

        it('encrypts per entry: mixed plain and encrypted entries with different passwords', async () => {
            const zip = await writeAndOpen(file, [
                dirItem('d'),
                fileItem('d/plain.txt', 'plain'),
                fileItem('d/one.txt', 'one', { encrypt: true, password: 'pw1' }),
                fileItem('d/two.txt', 'two', { encrypt: true, password: 'pw2', compression: 'store' }),
                fileItem('d/ignored.txt', 'pw given but not encrypted', { encrypt: false, password: 'unused' }),
            ]);
            assert.deepStrictEqual(zip.items.map(i => i.encrypted), [false, false, true, true, false]);
            assert.strictEqual((await zip.read(entry(zip, 'd/plain.txt'), undefined)).toString(), 'plain');
            assert.strictEqual((await zip.read(entry(zip, 'd/plain.txt'), 'any password')).toString(), 'plain');
            assert.strictEqual((await zip.read(entry(zip, 'd/one.txt'), 'pw1')).toString(), 'one');
            assert.strictEqual((await zip.read(entry(zip, 'd/two.txt'), 'pw2')).toString(), 'two');
            await expectPassword(zip.read(entry(zip, 'd/one.txt'), 'pw2'), true);
            await expectPassword(zip.read(entry(zip, 'd/two.txt'), 'pw1'), true);
            assert.strictEqual((await zip.read(entry(zip, 'd/ignored.txt'), undefined)).toString(), 'pw given but not encrypted');
        });

        it('refuses to encrypt without a password and cleans up', async () => {
            for (const password of [undefined, '']) {
                const err = await rejects(writeZip(file, [fileItem('a', 'a'), fileItem('s', 'x', { encrypt: true, password })], undefined, {}));
                assert.match(err.message, /A password is required for encryption/);
                await assert.rejects(fsp.stat(file));
                assert.deepStrictEqual(await tempFiles(tmp.dir), []);
            }
        });

        it('reports damaged encrypted data as a wrong password (authentication code mismatch)', async () => {
            await writeZip(file, [fileItem('s', randomData(500, 1), { encrypt: true, password: 'pw', compression: 'store' })], undefined, {});
            const raw = await fsp.readFile(file);
            const cp = centralPositions(raw)[0];
            const local = raw.readUInt32LE(cp + 42);
            const dataStart = local + 30 + raw.readUInt16LE(local + 26) + raw.readUInt16LE(local + 28);
            raw[dataStart + 18 + 100] ^= 0x55; // inside the encrypted body
            await fsp.writeFile(file, raw);
            const zip = await ZipArchive.open(file);
            await expectPassword(zip.read(zip.items[0], 'pw'), true);
        });

        it('rejects an unsupported AES strength', async () => {
            await writeZip(file, [fileItem('s', 'abc', { encrypt: true, password: 'pw' })], undefined, {});
            const raw = await fsp.readFile(file);
            const x = findExtra(raw, centralPositions(raw)[0], 0x9901);
            assert.ok(x > 0);
            raw[x + 4] = 4;
            await fsp.writeFile(file, raw);
            const zip = await ZipArchive.open(file);
            assert.strictEqual(zip.items[0].aes?.strength, 4);
            await assert.rejects(zip.read(zip.items[0], 'pw'), /Unsupported AES strength 4/);
        });

        it('checks the CRC of AE-1 entries', async () => {
            const text = textData(30);
            await writeZip(file, [fileItem('s', text, { encrypt: true, password: 'pw' })], undefined, {});
            const raw = await fsp.readFile(file);
            const cp = centralPositions(raw)[0];
            const x = findExtra(raw, cp, 0x9901);
            raw.writeUInt16LE(1, x); // AE-1
            raw.writeUInt32LE(crc32(text), cp + 16);
            await fsp.writeFile(file, raw);
            let zip = await ZipArchive.open(file);
            assert.strictEqual(zip.items[0].aes?.version, 1);
            assert.ok((await zip.read(zip.items[0], 'pw')).equals(text));

            raw.writeUInt32LE((crc32(text) ^ 1) >>> 0, cp + 16);
            await fsp.writeFile(file, raw);
            zip = await ZipArchive.open(file);
            await assert.rejects(zip.read(zip.items[0], 'pw'), /"s": CRC error/);
        });

        it('rejects AES data that is too short', async () => {
            await writeZip(file, [fileItem('s', 'abc', { encrypt: true, password: 'pw' })], undefined, {});
            const raw = await fsp.readFile(file);
            const cp = centralPositions(raw)[0];
            raw.writeUInt32LE(27, cp + 20);
            await fsp.writeFile(file, raw);
            const zip = await ZipArchive.open(file);
            await assert.rejects(zip.read(zip.items[0], 'pw'), /Encrypted entry is too short/);
        });

        it('lists encrypted entries without a password', async () => {
            const zip = await writeAndOpen(file, [fileItem('a.txt', 'aaa', { encrypt: true, password: 'pw' }), fileItem('b.txt', 'bbbbbb', { encrypt: true, password: 'pw' })]);
            assert.deepStrictEqual(zip.items.map(i => [i.path, i.size, i.encrypted]), [['a.txt', 3, true], ['b.txt', 6, true]]);
        });
    });

    describe('traditional PKWARE encryption (ZipCrypto), read only', () => {
        const pw = 'secret';

        async function craft(plain: Buffer, opts: { deflate?: boolean; descriptor?: boolean; password?: string; payload?: Buffer } = {}) {
            const stored = opts.deflate ? zlib.deflateRawSync(plain) : plain;
            const crc = crc32(plain);
            const dosTime = 0x6a3c;
            const check = opts.descriptor ? (dosTime >> 8) & 0xff : crc >>> 24;
            const payload = opts.payload ?? zipCryptoEncrypt(stored, opts.password ?? pw, check);
            await fsp.writeFile(
                file,
                craftZip([
                    {
                        name: 'z.txt',
                        payload,
                        method: opts.deflate ? 8 : 0,
                        flags: 1 | (opts.descriptor ? 8 : 0),
                        crc,
                        size: plain.length,
                        dosTime,
                    },
                ]),
            );
            return { zip: await ZipArchive.open(file), payload, check };
        }

        for (const deflate of [false, true]) {
            for (const descriptor of [false, true]) {
                it(`decrypts ${deflate ? 'deflated' : 'stored'} data ${descriptor ? 'with' : 'without'} a data descriptor`, async () => {
                    const text = textData(200);
                    const { zip } = await craft(text, { deflate, descriptor });
                    const e = zip.items[0];
                    assert.strictEqual(e.encrypted, true);
                    assert.strictEqual(e.aes, undefined);
                    assert.ok((await zip.read(e, pw)).equals(text));
                });
            }
        }

        it('missing password gives wrong === false', async () => {
            const { zip } = await craft(Buffer.from('hello'));
            await expectPassword(zip.read(zip.items[0], undefined), false);
        });

        it('a wrong password fails the check byte', async () => {
            const { zip, payload, check } = await craft(Buffer.from('hello world'));
            // Pick wrong passwords whose check byte differs
            const wrong = ['a', 'b', 'c', 'Secret', 'secret1'].filter(p => zipCryptoCheckByte(payload, p) !== check);
            assert.ok(wrong.length > 0);
            for (const p of wrong) {
                await expectPassword(zip.read(zip.items[0], p), true);
            }
        });

        it('a wrong password that passes the check byte fails the CRC (stored)', async () => {
            const { zip, payload, check } = await craft(textData(20));
            const wrong = collidingPassword(payload, check, pw);
            await expectPassword(zip.read(zip.items[0], wrong), true);
        });

        it('a wrong password that passes the check byte fails decompression or the CRC (deflated)', async () => {
            const { zip, payload, check } = await craft(textData(200), { deflate: true });
            const wrong = collidingPassword(payload, check, pw);
            await expectPassword(zip.read(zip.items[0], wrong), true);
        });

        it('rejects data shorter than the encryption header', async () => {
            const { zip } = await craft(Buffer.from('x'), { payload: Buffer.alloc(11, 1) });
            await assert.rejects(zip.read(zip.items[0], pw), /Encrypted entry is too short/);
        });

        it('decrypts an empty file (header only)', async () => {
            const { zip } = await craft(Buffer.alloc(0));
            assert.strictEqual((await zip.read(zip.items[0], pw)).length, 0);
        });
    });

    describe('PKWARE strong encryption', () => {
        it('is reported as unsupported', async () => {
            await fsp.writeFile(file, craftZip([{ name: 'strong.bin', payload: randomData(100, 1), flags: 1 | 0x40, method: 0 }]));
            const zip = await ZipArchive.open(file);
            assert.strictEqual(zip.items[0].encrypted, true);
            await assert.rejects(zip.read(zip.items[0], 'pw'), /"strong\.bin" uses PKWARE strong encryption, which is not supported/);
        });
    });
});
