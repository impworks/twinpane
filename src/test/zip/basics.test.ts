import * as assert from 'assert';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import * as zlib from 'zlib';
import { ZipFormat } from '../../archive/zip';
import { MIN_VOLUME_SIZE, PasswordRequiredError } from '../../archive/types';
import type { ArchiveFormat, ArchiveReader } from '../../archive/types';
import { crc32, ZipArchive } from '../../archive/zipfile';
import { makeTempDir, rejects } from '../helpers';
import { dirItem, entry, fileItem, randomData, tempFiles } from './zipTestUtil';

describe('zip: crc32', () => {
    const ascii = (s: string) => Buffer.from(s, 'latin1');

    it('returns 0 for empty input', () => {
        assert.strictEqual(crc32(new Uint8Array(0)), 0);
    });
    it('matches the standard check value for "123456789"', () => {
        assert.strictEqual(crc32(ascii('123456789')), 0xcbf43926);
    });
    it('matches other known vectors', () => {
        assert.strictEqual(crc32(ascii('a')), 0xe8b7be43);
        assert.strictEqual(crc32(ascii('abc')), 0x352441c2);
        assert.strictEqual(crc32(ascii('The quick brown fox jumps over the lazy dog')), 0x414fa339);
        assert.strictEqual(crc32(Buffer.alloc(32, 0)), 0x190a55ad);
        assert.strictEqual(crc32(Buffer.alloc(32, 0xff)), 0xff6cab0b);
    });
    it('always returns an unsigned 32-bit number', () => {
        for (let i = 0; i < 50; i++) {
            const c = crc32(randomData(i * 7 + 1, i));
            assert.ok(Number.isInteger(c) && c >= 0 && c <= 0xffffffff, String(c));
        }
    });
    it('can be computed incrementally', () => {
        const data = randomData(10000, 3);
        const whole = crc32(data);
        for (const cut of [0, 1, 4999, 9999, 10000]) {
            assert.strictEqual(crc32(data.subarray(cut), crc32(data.subarray(0, cut))), whole, `cut at ${cut}`);
        }
    });
    it('agrees with zlib.crc32 on random data', function () {
        const zcrc = (zlib as unknown as { crc32?: (d: Uint8Array) => number }).crc32;
        if (!zcrc) {
            this.skip();
        }
        for (let i = 0; i < 20; i++) {
            const d = randomData(i * 997 + 3, 100 + i);
            assert.strictEqual(crc32(d), zcrc(d));
        }
    });
    it('accepts a plain Uint8Array', () => {
        assert.strictEqual(crc32(new Uint8Array([0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39])), 0xcbf43926);
    });
});

describe('zip: types used by the ZIP code', () => {
    it('PasswordRequiredError distinguishes missing and wrong passwords', () => {
        const missing = new PasswordRequiredError(false);
        const wrong = new PasswordRequiredError(true);
        assert.ok(missing instanceof Error && wrong instanceof Error);
        assert.strictEqual(missing.wrong, false);
        assert.strictEqual(wrong.wrong, true);
        assert.strictEqual(missing.message, 'A password is required.');
        assert.strictEqual(wrong.message, 'Wrong password.');
    });
    it('MIN_VOLUME_SIZE is 64 KB', () => {
        assert.strictEqual(MIN_VOLUME_SIZE, 64 * 1024);
    });
});

describe('zip: ZipFormat', () => {
    const fmt = new ZipFormat();
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;

    beforeEach(async () => {
        tmp = await makeTempDir('zip-format-');
    });
    afterEach(async () => {
        await tmp.cleanup();
    });

    it('has id, label and extension', () => {
        assert.strictEqual(fmt.id, 'zip');
        assert.strictEqual(fmt.label, 'ZIP');
        assert.strictEqual(fmt.extension, '.zip');
        assert.strictEqual((fmt as ArchiveFormat).writeUnavailable, undefined);
        assert.strictEqual(typeof fmt.write, 'function');
    });

    it('declares its capabilities', () => {
        assert.deepStrictEqual(fmt.capabilities, {
            compression: ['store', 'fastest', 'normal', 'best'],
            encryption: ['none', 'files'],
            volumes: true,
            encryptionMethod: 'AES-256',
        });
        assert.ok(!fmt.capabilities.encryption.includes('filesAndHeader'));
    });

    it('canOpen accepts ZIP and ZIP-based extensions in any case', () => {
        for (const n of ['a.zip', 'A.ZIP', 'x.Zip', 'lib.jar', 'app.war', 'app.ear', 'app.apk', 'ext.vsix', 'pkg.nupkg', 'addon.xpi', 'book.epub', 'my.archive.zip']) {
            assert.ok(fmt.canOpen(vscode.Uri.file(path.join(tmp.dir, n))), n);
        }
    });

    it('canOpen rejects other files', () => {
        for (const n of ['a.7z', 'a.rar', 'a.tar', 'a.tar.gz', 'zip', 'a.zip.001', 'a.z01', 'a.zipx', 'azip', 'a.zip.bak', 'a.docx']) {
            assert.ok(!fmt.canOpen(vscode.Uri.file(path.join(tmp.dir, n))), n);
        }
    });

    it('canOpen looks at the path, also for non-file URIs', () => {
        assert.ok(fmt.canOpen(vscode.Uri.parse('untitled:/foo/bar.zip')));
        assert.ok(!fmt.canOpen(vscode.Uri.parse('https://example.com/a.zip?x=1').with({ path: '/a.php' })));
    });

    it('write and open round-trip through URIs', async () => {
        const uri = vscode.Uri.file(path.join(tmp.dir, 'f.zip'));
        await fmt.write(uri, [dirItem('d'), fileItem('d/a.txt', 'hello')], undefined, {});
        const r = await fmt.open(uri);
        assert.ok(r instanceof ZipArchive);
        assert.deepStrictEqual(r.items.map(i => [i.path, i.dir]), [['d', true], ['d/a.txt', false]]);
        assert.strictEqual((await r.read(r.items[1], undefined)).toString(), 'hello');
        assert.strictEqual(r.comment, undefined);
        assert.strictEqual(r.volumeSize, undefined);
    });

    it('write passes the comment and the volume size on', async () => {
        const uri = vscode.Uri.file(path.join(tmp.dir, 'v.zip'));
        const big = randomData(200 * 1024, 5);
        await fmt.write(uri, [fileItem('big.bin', big)], undefined, { volumeSize: MIN_VOLUME_SIZE, comment: 'Kommentar äöü' });
        const r = await fmt.open(uri);
        assert.strictEqual(r.comment, 'Kommentar äöü');
        assert.strictEqual(r.volumeSize, MIN_VOLUME_SIZE);
        assert.ok(await fsp.stat(path.join(tmp.dir, 'v.z01')));
        assert.ok((await r.read(r.items[0], undefined)).equals(big));
    });

    it('write ignores options it does not support (header password, source password, compression)', async () => {
        const uri = vscode.Uri.file(path.join(tmp.dir, 'h.zip'));
        await fmt.write(uri, [fileItem('a.txt', 'x')], undefined, { headerPassword: 'pw', sourcePassword: 'pw', compression: 'best' });
        const r = await fmt.open(uri);
        assert.strictEqual(r.headerEncrypted, undefined);
        assert.strictEqual(r.items[0].encrypted, false);
    });

    it('write keeps entries of a source ZipArchive', async () => {
        const uri = vscode.Uri.file(path.join(tmp.dir, 'k.zip'));
        await fmt.write(uri, [fileItem('a.txt', 'one'), fileItem('b.txt', 'two')], undefined, {});
        const src = await fmt.open(uri);
        await fmt.write(uri, [{ kind: 'keep', path: 'renamed.txt', item: entry(src as ZipArchive, 'b.txt') }], src, {});
        const r = await fmt.open(uri);
        assert.deepStrictEqual(r.items.map(i => i.path), ['renamed.txt']);
        assert.strictEqual((await r.read(r.items[0], undefined)).toString(), 'two');
    });

    it('write refuses a source that is not a ZIP archive', async () => {
        const uri = vscode.Uri.file(path.join(tmp.dir, 'n.zip'));
        const fake: ArchiveReader = { items: [], read: async () => Buffer.alloc(0) };
        const err = await rejects((async () => fmt.write(uri, [], fake, {}))());
        assert.match(err.message, /source of a ZIP archive must be a ZIP archive/);
        await assert.rejects(fsp.stat(uri.fsPath));
        assert.deepStrictEqual(await tempFiles(tmp.dir), []);
    });

    it('open rejects a file that is not a ZIP archive', async () => {
        const uri = vscode.Uri.file(path.join(tmp.dir, 'fake.zip'));
        await fsp.writeFile(uri.fsPath, 'this is not a zip archive at all');
        await assert.rejects(fmt.open(uri), /Not a ZIP archive/);
    });

    it('open rejects a missing file', async () => {
        const uri = vscode.Uri.file(path.join(tmp.dir, 'missing.zip'));
        await assert.rejects(fmt.open(uri), (e: NodeJS.ErrnoException) => e.code === 'ENOENT');
    });
});
