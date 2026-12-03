// Operations with filters: the walk (planFiltered), copy / move through transfer(), and
// deleting by filter (deletePlanned), on the local file system and in ZIP archives.
import * as assert from 'assert';
import * as vscode from 'vscode';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { deletePlanned, planFiltered, plannedDeletions, transfer, TransferOptions } from '../../fsops';
import { FileFilter, ItemMatcher } from '../../filters';
import { attributeProvider } from '../../attributes';
import { makeTempDir, readTree, writeTree } from '../helpers';
import { makeZip, progressLog, testArchives, token, zipTree } from './fsTestUtil';

function filter(props: Partial<FileFilter>): FileFilter {
    return { id: 'f', name: 'f', files: true, dirs: true, mask: '', dateKind: 'write', attrs: {}, ...props };
}

const include = (...f: Partial<FileFilter>[]) => new ItemMatcher(f.map(filter), []);
const exclude = (...f: Partial<FileFilter>[]) => new ItemMatcher([], f.map(filter));

describe('fsops with filters', function () {
    this.timeout(20000);
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    const p = (rel: string) => path.join(tmp.dir, ...rel.split('/'));
    const uri = (rel: string) => vscode.Uri.file(p(rel));
    const run = (kind: 'copy' | 'move', sources: string[], target: string, matcher: ItemMatcher, extra: Partial<TransferOptions> = {}) =>
        transfer(
            kind,
            sources.map(uri),
            uri(target),
            true,
            { strategy: 'overwrite', ask: async () => assert.fail('no conflicts expected'), filter: matcher, ...extra },
            progressLog().progress,
            token(),
        );

    beforeEach(async () => {
        tmp = await makeTempDir('tp-filter-');
        await writeTree(tmp.dir, {
            'src/a.txt': 'A',
            'src/b.tmp': 'BB',
            'src/docs/c.txt': 'CCC',
            'src/docs/d.bak': 'DDDD',
            'src/bin/e.txt': 'E',
            'src/bin/f.dll': 'F',
            'src/empty/': '',
            'src/only-tmp/g.tmp': 'G',
            'dst/': '',
        });
    });
    afterEach(async () => {
        await tmp.cleanup();
    });

    describe('copy', () => {
        it('copies the matching files of subfolders, creating only the folders needed', async () => {
            const r = await run('copy', ['src'], 'dst', include({ mask: '*.txt', dirs: false }));
            assert.strictEqual(r.matched, true);
            assert.deepStrictEqual(await readTree(p('dst')), ['src/', 'src/a.txt', 'src/bin/', 'src/bin/e.txt', 'src/docs/', 'src/docs/c.txt']);
            // The source is unchanged
            assert.strictEqual((await readTree(p('src'))).length, 11);
        });

        it('skips an excluded folder with its contents and keeps the other folders, also empty ones', async () => {
            await run('copy', ['src'], 'dst', exclude({ mask: 'bin', files: false }, { mask: '*.tmp;*.bak' }));
            assert.deepStrictEqual(await readTree(p('dst')), [
                'src/',
                'src/a.txt',
                'src/docs/',
                'src/docs/c.txt',
                'src/empty/',
                'src/only-tmp/',
            ]);
        });

        it('applies a folder-only exclude filter to folders only', async () => {
            await writeTree(tmp.dir, { 'src/bin.txt': 'x' });
            await run('copy', ['src'], 'dst', exclude({ mask: 'bin*', files: false }));
            const tree = await readTree(p('dst'));
            assert.ok(tree.includes('src/bin.txt'));
            assert.ok(!tree.includes('src/bin/'));
        });

        it('selects files by size; folders are only containers then', async () => {
            await run('copy', ['src'], 'dst', include({ minSize: 3, maxSize: 3 }));
            assert.deepStrictEqual(await readTree(p('dst')), ['src/', 'src/docs/', 'src/docs/c.txt']);
        });

        it('selects files by date and keeps their modification times', async () => {
            const old = new Date(2020, 0, 1).getTime();
            await fsp.utimes(p('src/docs/c.txt'), new Date(old), new Date(old));
            await run('copy', ['src'], 'dst', include({ dateTo: '2020-12-31', dirs: false }));
            assert.deepStrictEqual(await readTree(p('dst')), ['src/', 'src/docs/', 'src/docs/c.txt']);
            assert.strictEqual((await fsp.stat(p('dst/src/docs/c.txt'))).mtimeMs, old);
        });

        it('tests the selected items themselves', async () => {
            const r = await run('copy', ['src/a.txt', 'src/b.tmp'], 'dst', include({ mask: '*.tmp' }));
            assert.strictEqual(r.done, 1);
            assert.deepStrictEqual(await readTree(p('dst')), ['b.tmp']);
        });

        it('reports when nothing matches', async () => {
            const r = await run('copy', ['src'], 'dst', include({ mask: '*.none', dirs: false }));
            assert.strictEqual(r.matched, false);
            assert.deepStrictEqual(await readTree(p('dst')), []);
        });

        it('handles conflicts per file', async () => {
            await writeTree(tmp.dir, { 'dst/src/a.txt': 'old' });
            const asked: string[] = [];
            await run('copy', ['src'], 'dst', include({ mask: '*.txt', dirs: false }), {
                strategy: 'ask',
                ask: async c => {
                    asked.push(path.basename(c.dest.fsPath));
                    return { action: 'skip', all: false };
                },
            });
            assert.deepStrictEqual(asked, ['a.txt']);
            assert.strictEqual(await fsp.readFile(p('dst/src/a.txt'), 'utf8'), 'old');
            assert.strictEqual(await fsp.readFile(p('dst/src/docs/c.txt'), 'utf8'), 'CCC');
        });

        it('refuses to copy a folder into itself', async () => {
            await assert.rejects(
                transfer('copy', [uri('src')], uri('src/docs'), true, { strategy: 'overwrite', ask: async () => undefined, filter: include({ mask: '*.txt' }) }, progressLog().progress, token()),
                /into its own subfolder/,
            );
        });
    });

    describe('move', () => {
        it('moves the matching files and removes the folders it emptied', async () => {
            await run('move', ['src'], 'dst', include({ mask: '*.tmp', dirs: false }));
            assert.deepStrictEqual(await readTree(p('dst')), ['src/', 'src/b.tmp', 'src/only-tmp/', 'src/only-tmp/g.tmp']);
            const left = await readTree(p('src'));
            assert.ok(!left.includes('only-tmp/'), 'emptied folder removed');
            assert.ok(left.includes('empty/'), 'a folder without matching items stays');
            assert.ok(left.includes('docs/d.bak'));
            assert.ok(!left.includes('b.tmp'));
        });

        it('keeps a folder whose items were not all moved', async () => {
            await run('move', ['src'], 'dst', exclude({ mask: '*.dll' }));
            assert.deepStrictEqual(await readTree(p('src')), ['bin/', 'bin/f.dll']);
            assert.ok((await readTree(p('dst'))).includes('src/empty/'));
        });
    });

    describe('archives', () => {
        it('adds only the matching files to an archive', async () => {
            const zip = vscode.Uri.file(p('out.zip'));
            const root = await makeZip(zip, {});
            const archives = testArchives();
            await archives.batch(() =>
                transfer(
                    'copy',
                    [uri('src')],
                    root,
                    true,
                    { strategy: 'overwrite', ask: async () => undefined, archives, filter: exclude({ mask: '*.tmp;*.bak;*.dll' }) },
                    progressLog().progress,
                    token(),
                ),
            );
            assert.deepStrictEqual(await zipTree(zip), [
                'src/',
                'src/a.txt',
                'src/bin/',
                'src/bin/e.txt',
                'src/docs/',
                'src/docs/c.txt',
                'src/empty/',
                'src/only-tmp/',
            ]);
        });

        it('does not match attribute filters inside archives', async () => {
            const zip = vscode.Uri.file(p('in.zip'));
            const root = await makeZip(zip, { 'x.txt': 'x' });
            const plans = await planFiltered([root], include({ attrs: { hidden: false } }), token());
            assert.deepStrictEqual(plans[0].files, []);
        });
    });

    describe('delete by filter', () => {
        it('deletes the matching files and the folders left empty', async () => {
            const plans = await planFiltered([uri('src')], include({ mask: '*.tmp;*.bak', dirs: false }), token());
            assert.deepStrictEqual(plannedDeletions(plans), { files: 3, dirs: 1, bytes: 2 + 4 + 1 });
            await deletePlanned(plans, false, progressLog().progress, token());
            assert.deepStrictEqual(await readTree(p('src')), ['a.txt', 'bin/', 'bin/e.txt', 'bin/f.dll', 'docs/', 'docs/c.txt', 'empty/']);
        });

        it('deletes everything but the excluded items', async () => {
            const plans = await planFiltered([uri('src')], exclude({ mask: 'docs', files: false }), token());
            await deletePlanned(plans, false, progressLog().progress, token());
            assert.deepStrictEqual(await readTree(p('src')), ['docs/', 'docs/c.txt', 'docs/d.bak']);
        });

        it('deletes matching files inside an archive', async () => {
            const zip = vscode.Uri.file(p('del.zip'));
            const root = await makeZip(zip, { 'a.txt': 'a', 'b.tmp': 'b', 'sub/c.tmp': 'c' });
            const archives = testArchives();
            const plans = await planFiltered([root], include({ mask: '*.tmp', dirs: false }), token());
            await archives.batch(() => deletePlanned(plans, false, progressLog().progress, token(), archives));
            assert.deepStrictEqual(await zipTree(zip), ['a.txt']);
        });
    });

    describe('attributes', function () {
        before(function () {
            if (!attributeProvider().attributes.some(a => a.id === 'hidden')) {
                this.skip();
            }
        });

        it('reads the attributes of the whole tree once and matches them', async () => {
            await attributeProvider().write([p('src/docs/c.txt')], { attrs: { hidden: true }, times: {}, recursive: false });
            const plans = await planFiltered([uri('src')], include({ attrs: { hidden: true } }), token());
            assert.deepStrictEqual(
                plans[0].files.map(f => f.rel),
                ['docs/c.txt'],
            );
            const visible = await planFiltered([uri('src')], include({ attrs: { hidden: false }, dirs: false }), token());
            assert.ok(!visible[0].files.some(f => f.rel === 'docs/c.txt'));
            assert.ok(visible[0].files.some(f => f.rel === 'a.txt'));
        });
    });
});
