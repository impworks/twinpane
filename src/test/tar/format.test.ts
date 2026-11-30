import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { TarFormat } from '../../archive/tar';
import { isCompressionAvailable, TarArchive } from '../../archive/tarfile';
import type { ArchiveFormat, ArchiveReader } from '../../archive/types';
import { makeTempDir } from '../helpers';
import { dirItem, find, keepItem, MTIME, newItem } from './tarTestUtil';

function format(id: string): TarFormat & ArchiveFormat {
    const f = TarFormat.all().find(x => x.id === id);
    if (!f) {
        throw new Error(`no format ${id}`);
    }
    return f;
}

describe('TarFormat', () => {
    describe('all()', () => {
        it('lists TAR and TAR.GZ, and TAR.ZST when Zstandard is available', () => {
            const ids = TarFormat.all().map(f => f.id);
            assert.deepStrictEqual(ids, isCompressionAvailable('zstd') ? ['tar', 'tgz', 'tzst'] : ['tar', 'tgz']);
        });

        it('returns new instances on each call', () => {
            assert.notStrictEqual(TarFormat.all()[0], TarFormat.all()[0]);
        });

        it('has labels and default extensions', () => {
            const m = Object.fromEntries(TarFormat.all().map(f => [f.id, [f.label, f.extension]]));
            assert.deepStrictEqual(m.tar, ['TAR', '.tar']);
            assert.deepStrictEqual(m.tgz, ['TAR.GZ', '.tar.gz']);
            if (isCompressionAvailable('zstd')) {
                assert.deepStrictEqual(m.tzst, ['TAR.ZST', '.tar.zst']);
            }
        });

        it('has capabilities per compression', () => {
            assert.deepStrictEqual(format('tar').capabilities, { compression: [], encryption: ['none'], volumes: false });
            assert.deepStrictEqual(format('tgz').capabilities, {
                compression: ['store', 'fastest', 'normal', 'best'],
                encryption: ['none'],
                volumes: false,
            });
            if (isCompressionAvailable('zstd')) {
                assert.deepStrictEqual(format('tzst').capabilities, {
                    compression: ['fastest', 'normal', 'best'],
                    encryption: ['none'],
                    volumes: false,
                });
            }
        });

        it('can write', () => {
            for (const f of TarFormat.all()) {
                assert.strictEqual(typeof f.write, 'function');
                assert.strictEqual((f as ArchiveFormat).writeUnavailable, undefined);
            }
        });
    });

    describe('canOpen', () => {
        const cases: [string, string | undefined][] = [
            ['/x/a.tar', 'tar'],
            ['/x/A.TAR', 'tar'],
            ['/x/a.b.tar', 'tar'],
            ['/x/a.tar.gz', 'tgz'],
            ['/x/a.TAR.GZ', 'tgz'],
            ['/x/a.tgz', 'tgz'],
            ['/x/a.TGZ', 'tgz'],
            ['/x/a.tar.zst', 'tzst'],
            ['/x/a.tzst', 'tzst'],
            ['/x/a.Tar.Zst', 'tzst'],
            ['/x/a.gz', undefined],
            ['/x/a.zst', undefined],
            ['/x/a.tar.bz2', undefined],
            ['/x/a.tar.xz', undefined],
            ['/x/a.zip', undefined],
            ['/x/tar', undefined],
            ['/x/atar', undefined],
            ['/x/a.tar.gz.bak', undefined],
            ['/x/a.tar/inner.txt', undefined],
            ['/x/a.tar.', undefined],
        ];
        for (const [p, id] of cases) {
            it(`${p} -> ${id ?? 'none'}`, function () {
                if (id === 'tzst' && !isCompressionAvailable('zstd')) {
                    this.skip();
                }
                const uri = vscode.Uri.file(p);
                const matches = TarFormat.all()
                    .filter(f => f.canOpen(uri))
                    .map(f => f.id);
                assert.deepStrictEqual(matches, id ? [id] : []);
            });
        }

        it('decides by the path of non-file URIs too', () => {
            const uri = vscode.Uri.parse('twinpane-archive:/some/where/a.tgz?x=1#frag');
            assert.ok(format('tgz').canOpen(uri));
            assert.ok(!format('tar').canOpen(uri));
        });
    });

    describe('open / write', () => {
        let tmp: Awaited<ReturnType<typeof makeTempDir>>;

        beforeEach(async () => {
            tmp = await makeTempDir('tar-fmt-');
        });
        afterEach(async () => {
            await tmp?.cleanup();
        });

        for (const id of ['tar', 'tgz', 'tzst']) {
            it(`${id}: writes, opens and rewrites through the ArchiveFormat interface`, async function () {
                if (id === 'tzst' && !isCompressionAvailable('zstd')) {
                    this.skip();
                }
                const fmt = format(id);
                const uri = vscode.Uri.file(path.join(tmp.dir, 'f' + fmt.extension));
                await fmt.write(uri, [dirItem('d'), newItem('d/a.txt', 'A'), newItem('b.txt', 'B')], undefined, {});
                const r: ArchiveReader = await fmt.open(uri, undefined);
                assert.ok((r as unknown) instanceof TarArchive);
                assert.strictEqual((r as TarArchive).compression, { tar: 'none', tgz: 'gzip', tzst: 'zstd' }[id]);
                assert.deepStrictEqual(r.items.map(i => i.path), ['d', 'd/a.txt', 'b.txt']);
                assert.strictEqual(r.volumeSize, undefined);
                assert.strictEqual(r.headerEncrypted, undefined);
                assert.strictEqual(r.comment, undefined);
                assert.strictEqual((await r.read(r.items[1], undefined)).toString(), 'A');

                // Rewrite: keep and rename, drop b.txt
                const ta = r as TarArchive;
                await fmt.write(uri, [keepItem('renamed.txt', find(ta, 'd/a.txt')), newItem('c.txt', 'C')], r, { compression: fmt.capabilities.compression[0] });
                await r.dispose!();
                const r2 = await fmt.open(uri, undefined);
                assert.deepStrictEqual(r2.items.map(i => i.path), ['renamed.txt', 'c.txt']);
                assert.strictEqual((await r2.read(r2.items[0], undefined)).toString(), 'A');
                assert.strictEqual(r2.items[0].mtime, MTIME);
                await r2.dispose!();
                assert.deepStrictEqual(await fsp.readdir(tmp.dir), ['f' + fmt.extension]);
            });
        }

        it('writes with the compression level of the options', async () => {
            const fmt = format('tgz');
            const data = Buffer.from('compressible '.repeat(5000));
            const sizes: Record<string, number> = {};
            for (const level of fmt.capabilities.compression) {
                const uri = vscode.Uri.file(path.join(tmp.dir, `${level}.tar.gz`));
                await fmt.write(uri, [newItem('d', data)], undefined, { compression: level });
                sizes[level] = (await fsp.stat(uri.fsPath)).size;
            }
            assert.ok(sizes.store > data.length);
            assert.ok(sizes.best < data.length / 10);
        });

        it('opening a gzip archive with the plain TAR format fails', async () => {
            const uri = vscode.Uri.file(path.join(tmp.dir, 'g.tar.gz'));
            await format('tgz').write(uri, [newItem('a', crypto.randomBytes(4096))], undefined, {});
            await assert.rejects(format('tar').open(uri, undefined), /Not a TAR archive\./);
        });

        it('rejects a source that is not a TAR archive', async () => {
            const uri = vscode.Uri.file(path.join(tmp.dir, 'x.tar'));
            const foreign: ArchiveReader = { items: [], read: async () => Buffer.alloc(0) };
            // write() throws synchronously instead of returning a rejected promise
            assert.throws(() => format('tar').write(uri, [], foreign, {}), /The source of a TAR archive must be a TAR archive\./);
        });

        it('accepts a TAR archive of another compression as source', async () => {
            const src = vscode.Uri.file(path.join(tmp.dir, 's.tar'));
            await format('tar').write(src, [newItem('a.txt', 'from plain')], undefined, {});
            const r = await format('tar').open(src, undefined);
            const dst = vscode.Uri.file(path.join(tmp.dir, 'd.tgz'));
            await format('tgz').write(dst, [keepItem('a.txt', (r as TarArchive).items[0])], r, { compression: 'best' });
            await r.dispose!();
            const r2 = await format('tgz').open(dst, undefined);
            assert.strictEqual((await r2.read(r2.items[0], undefined)).toString(), 'from plain');
            await r2.dispose!();
        });
    });
});
