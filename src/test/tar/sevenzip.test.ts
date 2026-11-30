// Interoperability with 7-Zip: archives written by 7-Zip are read, archives written by
// writeTar are listed, tested and extracted by 7-Zip.
import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { isCompressionAvailable, TarArchive, TarCompression, writeTar } from '../../archive/tarfile';
import type { WriteItem } from '../../archive/types';
import { findSevenZip, makeTempDir, readTree, writeTree } from '../helpers';
import { dirItem, MTIME, newItem, readAll, run, sevenZipList } from './tarTestUtil';

const LONG = 'l'.repeat(130);
const TREE: Record<string, string | Buffer> = {
    'a.txt': 'hello',
    'empty.bin': Buffer.alloc(0),
    'emptydir/': '',
    [`${'p'.repeat(120)}/`]: '',
    'sub/': '',
    'sub/deeper/': '',
    'sub/deeper/b.bin': crypto.randomBytes(5000),
    [`sub/${LONG}.txt`]: 'long name',
    [`${'p'.repeat(120)}/${'q'.repeat(90)}.txt`]: 'prefix candidate',
    'sub/Umlaute äöüß.txt': 'unicode',
    '日本語.txt': 'japanese',
};

describe('tarfile interoperability with 7-Zip', function () {
    this.timeout(60000);
    const sevenZip = findSevenZip();
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let hasZstd: boolean | undefined;
    /** 7-Zip reads zstd only in newer versions (not e.g. 23.01, the Ubuntu 24.04 package). */
    const sevenZipHasZstd = async () => {
        if (hasZstd === undefined) {
            const r = await run(sevenZip!, ['i']);
            hasZstd = /\bzstd\b/i.test(r.stdout);
        }
        return hasZstd;
    };

    before(function () {
        if (!sevenZip) {
            this.skip();
        }
    });
    beforeEach(async () => {
        tmp = await makeTempDir('tar-7z-');
    });
    afterEach(async () => {
        await tmp?.cleanup();
    });

    const z = async (args: string[], cwd?: string) => {
        const r = await run(sevenZip!, args, cwd);
        assert.strictEqual(r.code, 0, `7z ${args.join(' ')}\n${r.stdout}\n${r.stderr}`);
        return r;
    };

    async function check(file: string, c: TarCompression) {
        const m = await readAll(file, c);
        const expected = Object.keys(TREE)
            .map(k => k.replace(/\/$/, ''))
            .sort();
        assert.deepStrictEqual([...m.keys()].sort(), expected);
        for (const [k, v] of Object.entries(TREE)) {
            if (k.endsWith('/')) {
                assert.strictEqual(m.get(k.slice(0, -1)), null, k);
            } else {
                assert.ok(m.get(k)!.equals(Buffer.from(v)), k);
            }
        }
    }

    async function make7zTar(extra: string[]): Promise<string> {
        const src = path.join(tmp.dir, 'src');
        await writeTree(src, TREE);
        const f = path.join(tmp.dir, 'by7z.tar');
        await z(['a', '-ttar', ...extra, f, '*'], src);
        return f;
    }

    for (const [label, extra] of [
        ['default (GNU)', []],
        ['pax', ['-mm=pax']],
        ['posix', ['-mm=posix']],
    ] as [string, string[]][]) {
        it(`reads a TAR written by 7-Zip, ${label} format`, async () => {
            await check(await make7zTar(extra), 'none');
        });
    }

    it('reads timestamps written by 7-Zip', async () => {
        const src = path.join(tmp.dir, 'src');
        await writeTree(src, { 'f.txt': 'x' });
        const t = new Date(Date.UTC(2020, 5, 1, 8, 9, 10));
        await fsp.utimes(path.join(src, 'f.txt'), t, t);
        const f = path.join(tmp.dir, 't.tar');
        await z(['a', '-ttar', f, '*'], src);
        const a = await TarArchive.open(f, 'none');
        assert.strictEqual(a.items[0].mtime, t.getTime());
    });

    it('reads a TAR.GZ written by 7-Zip', async () => {
        const tar = await make7zTar([]);
        const gz = path.join(tmp.dir, 'by7z.tar.gz');
        await z(['a', '-tgzip', gz, tar]);
        await check(gz, 'gzip');
    });

    it('reads a TAR.GZ written by 7-Zip at maximum compression', async () => {
        const tar = await make7zTar(['-mm=pax']);
        const gz = path.join(tmp.dir, 'by7z.tgz');
        await z(['a', '-tgzip', '-mx=9', gz, tar]);
        await check(gz, 'gzip');
    });

    function items(): WriteItem[] {
        const out: WriteItem[] = [];
        for (const [k, v] of Object.entries(TREE)) {
            out.push(k.endsWith('/') ? dirItem(k.slice(0, -1)) : newItem(k, v));
        }
        return out;
    }

    for (const c of ['none', 'gzip', 'zstd'] as TarCompression[]) {
        it(`7-Zip tests, lists and extracts what writeTar wrote (${c})`, async function () {
            if (!isCompressionAvailable(c) || (c === 'zstd' && !(await sevenZipHasZstd()))) {
                this.skip();
            }
            const ext = { none: '.tar', gzip: '.tar.gz', zstd: '.tar.zst' }[c];
            const f = path.join(tmp.dir, 'ours' + ext);
            await writeTar(f, items(), undefined, { compression: c, level: 'best' });
            await z(['t', f]);

            // Unpack the compression layer with 7-Zip, then check the TAR itself
            let tar = f;
            if (c !== 'none') {
                const outer = path.join(tmp.dir, 'outer');
                await z(['x', f, `-o${outer}`, '-y']);
                const inner = await fsp.readdir(outer);
                assert.strictEqual(inner.length, 1);
                tar = path.join(outer, inner[0]);
            }
            await z(['t', '-ttar', tar]);
            const listed = await sevenZipList(sevenZip!, tar, ['-ttar']);
            const expected = new Map<string, number>();
            for (const [k, v] of Object.entries(TREE)) {
                expected.set(k, k.endsWith('/') ? 0 : Buffer.from(v).length);
            }
            assert.deepStrictEqual(new Map([...listed].sort()), new Map([...expected].sort()));

            const out = path.join(tmp.dir, 'extracted');
            await z(['x', '-ttar', tar, `-o${out}`, '-y']);
            assert.deepStrictEqual(await readTree(out), Object.keys(TREE).sort());
            for (const [k, v] of Object.entries(TREE)) {
                if (!k.endsWith('/')) {
                    assert.ok((await fsp.readFile(path.join(out, k))).equals(Buffer.from(v)), k);
                    // 7-Zip restores the timestamp of files
                    assert.strictEqual((await fsp.stat(path.join(out, k))).mtimeMs, MTIME, k);
                }
            }
        });
    }

    it('7-Zip reads long PAX names around record length boundaries', async () => {
        const names: string[] = [];
        for (const len of [86, 87, 88, 89, 90, 985, 986, 987, 988, 989]) {
            names.push('ü' + 'u'.repeat(len));
        }
        // Long ASCII paths (Windows MAX_PATH does not matter for listing)
        names.push('a'.repeat(101), `${'p'.repeat(155)}/${'n'.repeat(100)}`, `${'p'.repeat(156)}/${'n'.repeat(100)}`);
        const f = path.join(tmp.dir, 'names.tar');
        await writeTar(f, names.map(n => newItem(n, n)), undefined, { compression: 'none' });
        await z(['t', f]);
        const listed = await sevenZipList(sevenZip!, f);
        assert.deepStrictEqual([...listed.keys()].sort(), [...names].sort());
        for (const n of names) {
            assert.strictEqual(listed.get(n), Buffer.byteLength(n), n);
        }
    });

    it('7-Zip reads timestamps before 1970 (PAX mtime) written by writeTar', async () => {
        const f = path.join(tmp.dir, 'old.tar');
        await writeTar(f, [newItem('old.txt', 'old', Date.UTC(1960, 0, 1)), newItem('new.txt', 'new', Date.UTC(2030, 0, 1))], undefined, { compression: 'none' });
        await z(['t', f]);
        const r = await z(['l', '-slt', f]);
        assert.match(r.stdout, /Path = old\.txt[\s\S]*?Modified = 19(59|60)-/);
        assert.match(r.stdout, /Path = new\.txt[\s\S]*?Modified = 20(29|30)-/);
    });
});
