// Interoperability with 7-Zip: archives written by 7-Zip are read by ZipArchive, archives
// written by writeZip are tested and extracted by 7-Zip. Skipped if 7-Zip is not installed.
import * as assert from 'assert';
import * as cp from 'child_process';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { ZipFormat } from '../../archive/zip';
import { MIN_VOLUME_SIZE, PasswordRequiredError } from '../../archive/types';
import { writeZip, ZipArchive } from '../../archive/zipfile';
import { makeTempDir, readTree, rejects, writeTree } from '../helpers';
import { dirItem, entry, fileItem, keepItem, must7z, randomData, run7z, SEVEN_ZIP, textData } from './zipTestUtil';

const T0 = new Date(2022, 6, 14, 9, 30, 20).getTime();
/** 7-Zip argument for all files of the current folder, with the separator of the platform. */
const ALL = `.${path.sep}*`;

const TREE: Record<string, string | Buffer> = {
    'a.txt': 'alpha',
    'empty.txt': '',
    'dir/b.txt': 'bravo '.repeat(1000),
    'dir/sub/c.bin': randomData(70000, 1),
    'dir/emptydir/': '',
    'Ümlaut äöü ß/日本.txt': 'unicode',
};

async function setTimes(root: string): Promise<void> {
    for (const rel of await readTree(root)) {
        const full = path.join(root, ...rel.split('/').filter(Boolean));
        await fsp.utimes(full, T0 / 1000, T0 / 1000);
    }
}

/** Runs 7-Zip with data on stdin. */
function run7zStdin(args: string[], cwd: string, input: Buffer): Promise<number> {
    return new Promise((resolve, reject) => {
        const p = cp.spawn(SEVEN_ZIP!, args, { cwd, windowsHide: true });
        p.on('error', reject);
        p.stdout.resume();
        p.stderr.resume();
        p.on('close', code => resolve(code ?? -1));
        p.stdin.end(input);
    });
}

describe('zip: 7-Zip interoperability', function () {
    this.timeout(60000);
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let src: string;
    let work: string;

    before(function () {
        if (!SEVEN_ZIP) {
            this.skip();
        }
    });
    beforeEach(async () => {
        tmp = await makeTempDir('zip-7z-');
        src = path.join(tmp.dir, 'src');
        work = path.join(tmp.dir, 'work');
        await fsp.mkdir(work);
        await writeTree(src, TREE);
        await setTimes(src);
    });
    afterEach(async () => {
        await tmp?.cleanup();
    });

    async function checkTree(zip: ZipArchive, password?: string): Promise<void> {
        const files = Object.keys(TREE).filter(k => !k.endsWith('/'));
        for (const f of files) {
            const e = entry(zip, f);
            assert.strictEqual(e.dir, false, f);
            const want = TREE[f];
            const got = await zip.read(e, password);
            assert.ok(got.equals(typeof want === 'string' ? Buffer.from(want) : want), f);
        }
        assert.strictEqual(entry(zip, 'dir/emptydir').dir, true);
        assert.strictEqual(entry(zip, 'dir').dir, true);
    }

    describe('reading archives written by 7-Zip', () => {
        it('reads the default (Deflate) archive with folders, empty and unicode names', async () => {
            const f = path.join(work, 'd.zip');
            await must7z(['a', '-tzip', '-mcu=on', f, ALL], src);
            const zip = await ZipArchive.open(f);
            await checkTree(zip);
            assert.strictEqual(entry(zip, 'dir/b.txt').method, 8);
        });

        it('reads the exact modification time from the NTFS extra field', async () => {
            const f = path.join(work, 't.zip');
            await must7z(['a', '-tzip', f, 'a.txt'], src);
            const zip = await ZipArchive.open(f);
            assert.strictEqual(zip.items[0].mtime, T0);
        });

        it('decodes code page 437 names (-mcp=437)', async function () {
            const f = path.join(work, 'cp.zip');
            await writeTree(src, { 'Grüße.txt': 'cp437' });
            await must7z(['a', '-tzip', '-mcp=437', f, 'Grüße.txt'], src);
            const zip = await ZipArchive.open(f);
            if (process.platform !== 'win32' && zip.items[0].flags & 0x800) {
                this.skip(); // 7-Zip for Linux / macOS ignores -mcp and writes UTF-8 names
            }
            assert.strictEqual(zip.items[0].path, 'Grüße.txt');
            assert.strictEqual(zip.items[0].flags & 0x800, 0);
            assert.strictEqual((await zip.read(zip.items[0], undefined)).toString(), 'cp437');
        });

        for (const [label, args, method] of [
            ['stored (-mx=0)', ['-mx=0'], 0],
            ['fastest (-mx=1)', ['-mx=1'], 8],
            ['ultra (-mx=9)', ['-mx=9'], 8],
        ] as const) {
            it(`reads ${label} archives`, async () => {
                const f = path.join(work, 'm.zip');
                await must7z(['a', '-tzip', '-mcu=on', ...args, f, ALL], src);
                const zip = await ZipArchive.open(f);
                await checkTree(zip);
                assert.strictEqual(entry(zip, 'dir/b.txt').method, method);
            });
        }

        for (const [m, name, id] of [
            ['Deflate64', 'Deflate64', 9],
            ['BZip2', 'BZip2', 12],
            ['LZMA', 'LZMA', 14],
            ['PPMd', 'PPMd', 98],
        ] as const) {
            it(`lists ${m} archives but reports the method as unsupported when reading`, async () => {
                const f = path.join(work, 'u.zip');
                await must7z(['a', '-tzip', `-mm=${m}`, f, path.join('dir', 'b.txt')], src);
                const zip = await ZipArchive.open(f);
                const e = entry(zip, 'dir/b.txt');
                assert.strictEqual(e.method, id);
                const err = await rejects(zip.read(e, undefined));
                assert.strictEqual(err.message, `"dir/b.txt": compression method ${name} is not supported.`);
            });
        }

        it('reads ZipCrypto archives with right, wrong and missing password', async () => {
            const f = path.join(work, 'zc.zip');
            await must7z(['a', '-tzip', '-mcu=on', '-ppass', f, ALL], src);
            const zip = await ZipArchive.open(f);
            const e = entry(zip, 'dir/b.txt');
            assert.strictEqual(e.encrypted, true);
            assert.strictEqual(e.aes, undefined);
            await checkTree(zip, 'pass');
            const missing = await rejects(zip.read(e, undefined));
            assert.ok(missing instanceof PasswordRequiredError && !missing.wrong);
            const wrong = await rejects(zip.read(e, 'wrong'));
            assert.ok(wrong instanceof PasswordRequiredError && wrong.wrong);
        });

        for (const bits of [128, 192, 256]) {
            it(`reads AES-${bits} archives with right, wrong and missing password`, async () => {
                const f = path.join(work, `aes${bits}.zip`);
                await must7z(['a', '-tzip', '-mcu=on', '-ppass', `-mem=AES${bits}`, f, ALL], src);
                const zip = await ZipArchive.open(f);
                const e = entry(zip, 'dir/sub/c.bin');
                assert.strictEqual(e.encrypted, true);
                assert.strictEqual(e.aes?.strength, bits / 64 - 1);
                await checkTree(zip, 'pass');
                const missing = await rejects(zip.read(e, undefined));
                assert.ok(missing instanceof PasswordRequiredError && !missing.wrong);
                const wrong = await rejects(zip.read(e, 'wrong'));
                assert.ok(wrong instanceof PasswordRequiredError && wrong.wrong);
            });
        }

        it('reads streamed entries with data descriptors (-si), also encrypted', async () => {
            const data = textData(3000);
            for (const pw of [undefined, 'pw']) {
                const f = path.join(work, `si${pw ?? ''}.zip`);
                const code = await run7zStdin(['a', '-tzip', '-sistream.txt', ...(pw ? [`-p${pw}`] : []), f], work, data);
                assert.strictEqual(code, 0);
                const zip = await ZipArchive.open(f);
                const e = zip.items[0];
                assert.strictEqual(e.path, 'stream.txt');
                if (pw) {
                    // 7-Zip streams encrypted entries with a data descriptor (check byte from the time)
                    assert.strictEqual(e.flags & 8, 8, 'data descriptor');
                }
                assert.ok((await zip.read(e, pw)).equals(data));
                if (pw) {
                    const wrong = await rejects(zip.read(e, 'nope'));
                    assert.ok(wrong instanceof PasswordRequiredError && wrong.wrong);
                }
            }
        });

        it('7-Zip "-v" volumes are byte-split .zip.001 files: not opened directly, readable when joined', async () => {
            const f = path.join(work, 'v.zip');
            await writeTree(src, { 'big.bin': randomData(250 * 1024, 3) });
            await must7z(['a', '-tzip', '-v100k', f, 'big.bin', 'a.txt'], src);
            const parts = (await fsp.readdir(work)).filter(n => n.startsWith('v.zip.')).sort();
            assert.deepStrictEqual(parts, ['v.zip.001', 'v.zip.002', 'v.zip.003']);
            const fmt = new ZipFormat();
            assert.ok(!fmt.canOpen(vscode.Uri.file(path.join(work, parts[0]))));
            const joined = path.join(work, 'joined.zip');
            await fsp.writeFile(joined, Buffer.concat(await Promise.all(parts.map(p => fsp.readFile(path.join(work, p))))));
            const zip = await ZipArchive.open(joined);
            assert.ok((await zip.read(entry(zip, 'big.bin'), undefined)).equals(randomData(250 * 1024, 3)));
            assert.strictEqual((await zip.read(entry(zip, 'a.txt'), undefined)).toString(), 'alpha');
            // The last part alone is not a usable archive
            await assert.rejects(ZipArchive.open(path.join(work, parts[2])).then(z => z.read(entry(z, 'big.bin'), undefined)));
        });

        it('keeps entries of a 7-Zip archive (ZipCrypto with descriptor, AES, plain) and 7-Zip accepts the result', async () => {
            const zc = path.join(work, 'zc.zip');
            const code = await run7zStdin(['a', '-tzip', '-sistream.txt', '-ppw', zc], work, textData(500));
            assert.strictEqual(code, 0);
            const aes = path.join(work, 'aes.zip');
            await must7z(['a', '-tzip', '-ppw', '-mem=AES256', aes, path.join('dir', 'b.txt')], src);
            const plain = path.join(work, 'plain.zip');
            await must7z(['a', '-tzip', plain, 'a.txt', path.join('dir', 'sub', 'c.bin')], src);

            // Rewrite each archive, keeping and renaming everything, and adding one entry
            for (const f of [zc, aes, plain]) {
                const s = await ZipArchive.open(f);
                // Parallel reads: the rewrite below must not be blocked by a leaked handle
                const before = await Promise.all(s.items.filter(i => !i.dir).map(i => s.read(i, 'pw')));
                await writeZip(f, [...s.items.map(i => keepItem(i, `kept/${i.path}`)), fileItem('added.txt', 'added')], s, {});
                const r = await ZipArchive.open(f);
                const after: Buffer[] = [];
                for (const i of r.items.filter(i => !i.dir && i.path !== 'added.txt')) {
                    after.push(await r.read(i, 'pw'));
                }
                assert.strictEqual(after.length, before.length);
                after.forEach((b, i) => assert.ok(b.equals(before[i]), f));
                await must7z(['t', '-ppw', f]);
                const out = path.join(work, `x-${path.basename(f, '.zip')}`);
                await must7z(['x', '-ppw', `-o${out}`, f]);
                assert.strictEqual(await fsp.readFile(path.join(out, 'added.txt'), 'utf8'), 'added');
            }
            const stream = path.join(work, 'x-zc', 'kept', 'stream.txt');
            if (process.platform !== 'win32') {
                // 7-Zip 23 stores stdin entries with Unix mode 0000 (kept as it is), so its extracted file is unreadable
                await fsp.chmod(stream, 0o644);
            }
            assert.ok((await fsp.readFile(stream)).equals(textData(500)));
            assert.ok((await fsp.readFile(path.join(work, 'x-aes', 'kept', 'dir', 'b.txt'))).equals(Buffer.from(TREE['dir/b.txt'] as string)));
        });
    });

    describe('7-Zip reading archives written by writeZip', () => {
        async function extractAndCompare(f: string, expected: Record<string, Buffer | string | null>, password?: string): Promise<void> {
            await must7z(['t', ...(password ? [`-p${password}`] : []), f]);
            const out = path.join(work, 'x' + Math.random().toString(36).slice(2));
            await must7z(['x', ...(password ? [`-p${password}`] : []), `-o${out}`, f]);
            const tree = await readTree(out);
            const want = Object.keys(expected).map(k => (expected[k] === null && !k.endsWith('/') ? k + '/' : k));
            assert.deepStrictEqual(tree.filter(t => !t.endsWith('/')).sort(), want.filter(t => !t.endsWith('/')).sort());
            for (const w of want.filter(t => t.endsWith('/'))) {
                assert.ok(tree.includes(w), w);
            }
            for (const [k, v] of Object.entries(expected)) {
                if (v !== null) {
                    const got = await fsp.readFile(path.join(out, ...k.split('/')));
                    assert.ok(got.equals(typeof v === 'string' ? Buffer.from(v) : v), k);
                }
            }
        }

        it('tests and extracts plain archives with all compression levels', async () => {
            const f = path.join(work, 'w.zip');
            const text = textData(5000);
            const rnd = randomData(100000, 4);
            await writeZip(
                f,
                [
                    dirItem('d'),
                    dirItem('d/empty'),
                    fileItem('d/store.txt', text, { compression: 'store' }),
                    fileItem('d/fast.txt', text, { compression: 'fastest' }),
                    fileItem('normal.txt', text, { compression: 'normal' }),
                    fileItem('best.txt', text, { compression: 'best' }),
                    fileItem('random.bin', rnd, { compression: 'best' }),
                    fileItem('empty.txt', ''),
                    fileItem('Ümlaut äöü/日本 😀.txt', 'unicode'),
                ],
                undefined,
                {},
            );
            await extractAndCompare(f, {
                'd/': null,
                'd/empty/': null,
                'd/store.txt': text,
                'd/fast.txt': text,
                'normal.txt': text,
                'best.txt': text,
                'random.bin': rnd,
                'empty.txt': '',
                'Ümlaut äöü/日本 😀.txt': 'unicode',
            });
        });

        // Note: only ASCII passwords here. writeZip encodes passwords as UTF-8; 7-Zip refuses to
        // create ZIP archives with non-ASCII passwords and reports "Wrong password" for ours.
        it('tests and extracts AES-256 encrypted entries (large, small, empty, stored)', async () => {
            const f = path.join(work, 'aes.zip');
            const big = randomData(300 * 1024 + 7, 5);
            const text = textData(4000);
            await writeZip(
                f,
                [
                    fileItem('big.bin', big, { encrypt: true, password: 'p@ss word!' }),
                    fileItem('text.txt', text, { encrypt: true, password: 'p@ss word!' }),
                    fileItem('stored.txt', text, { encrypt: true, password: 'p@ss word!', compression: 'store' }),
                    fileItem('empty.txt', '', { encrypt: true, password: 'p@ss word!' }),
                    fileItem('plain.txt', 'not encrypted'),
                ],
                undefined,
                {},
            );
            await extractAndCompare(f, { 'big.bin': big, 'text.txt': text, 'stored.txt': text, 'empty.txt': '', 'plain.txt': 'not encrypted' }, 'p@ss word!');
            const slt = await must7z(['l', '-slt', '-pp@ss word!', f]);
            assert.match(slt, /Method = AES-256 Deflate/);
            const bad = await run7z(['t', '-pwrong', f]);
            assert.notStrictEqual(bad.code, 0, 'a wrong password must fail');
        });

        it('shows the archive comment', async () => {
            const f = path.join(work, 'c.zip');
            await writeZip(f, [fileItem('a.txt', 'a')], undefined, { comment: 'Hello from writeZip' });
            const out = await must7z(['l', f]);
            assert.match(out, /Hello from writeZip/);
        });

        it('keeps file times visible to 7-Zip', async () => {
            const f = path.join(work, 't.zip');
            await writeZip(f, [fileItem('a.txt', 'a', { mtime: T0 })], undefined, {});
            const out = path.join(work, 'tx');
            await must7z(['x', `-o${out}`, f]);
            const st = await fsp.stat(path.join(out, 'a.txt'));
            assert.strictEqual(Math.round(st.mtimeMs / 1000), T0 / 1000);
        });

        it('tests a split archive written by writeZip', async () => {
            const f = path.join(work, 's.zip');
            const big = randomData(250 * 1024, 6);
            await writeZip(f, [fileItem('big.bin', big), fileItem('t.txt', textData(100), { encrypt: true, password: 'pw' })], undefined, { volumeSize: MIN_VOLUME_SIZE });
            await extractAndCompare(f, { 'big.bin': big, 't.txt': textData(100) }, 'pw');
        });

        it('tests a "single segment" archive (volume size given, but everything fits)', async () => {
            const f = path.join(work, 'one.zip');
            await writeZip(f, [fileItem('a.txt', 'tiny')], undefined, { volumeSize: MIN_VOLUME_SIZE });
            await extractAndCompare(f, { 'a.txt': 'tiny' });
        });

        it('tests an archive without entries', async () => {
            const f = path.join(work, 'empty.zip');
            await writeZip(f, [], undefined, {});
            await must7z(['t', f]);
        });

        it('writes Zip64 end records for 65535 entries and both 7-Zip and the reader accept them', async function () {
            this.timeout(240000);
            const f = path.join(work, 'many.zip');
            const items = Array.from({ length: 0xffff }, (_, i) => fileItem(`f${i}`, i % 1000 === 0 ? `content ${i}` : '', { compression: 'store' }));
            await writeZip(f, items, undefined, {});
            const raw = await fsp.readFile(f);
            assert.ok(raw.includes(Buffer.from([0x50, 0x4b, 0x06, 0x06])), 'Zip64 end record');
            assert.ok(raw.includes(Buffer.from([0x50, 0x4b, 0x06, 0x07])), 'Zip64 locator');
            const e = raw.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
            assert.strictEqual(raw.readUInt16LE(e + 10), 0xffff);
            const zip = await ZipArchive.open(f);
            assert.strictEqual(zip.items.length, 0xffff);
            assert.strictEqual((await zip.read(entry(zip, 'f65000'), undefined)).toString(), 'content 65000');
            assert.strictEqual(zip.items[0xfffe].path, 'f65534');
            await must7z(['t', f]);

            // A self-extractor prefix in front of a Zip64 archive is tolerated
            const sfx = path.join(work, 'many-sfx.zip');
            await fsp.writeFile(sfx, Buffer.concat([randomData(5000, 1), raw]));
            const z2 = await ZipArchive.open(sfx);
            assert.strictEqual(z2.items.length, 0xffff);
            assert.strictEqual((await z2.read(entry(z2, 'f1000'), undefined)).toString(), 'content 1000');
        });

        it('round-trips through 7-Zip: writeZip -> 7-Zip update -> reader', async () => {
            const f = path.join(work, 'u.zip');
            await writeZip(f, [fileItem('mine.txt', 'mine'), fileItem('sec.txt', 'secret', { encrypt: true, password: 'pw' })], undefined, {});
            await must7z(['a', '-tzip', f, 'a.txt'], src);
            const r = await ZipArchive.open(f);
            assert.deepStrictEqual(r.items.map(i => i.path).sort(), ['a.txt', 'mine.txt', 'sec.txt']);
            assert.strictEqual((await r.read(entry(r, 'a.txt'), undefined)).toString(), 'alpha');
            assert.strictEqual((await r.read(entry(r, 'mine.txt'), undefined)).toString(), 'mine');
            assert.strictEqual((await r.read(entry(r, 'sec.txt'), 'pw')).toString(), 'secret');
        });
    });
});
