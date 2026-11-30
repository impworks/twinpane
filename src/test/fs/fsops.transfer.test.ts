import * as assert from 'assert';
import * as vscode from 'vscode';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { ConflictAnswer, ConflictInfo, ConflictStrategy, transfer, TransferOptions } from '../../fsops';
import { Cancelled } from '../../util';
import { makeTempDir, readTree, rejects, writeTree } from '../helpers';
import { progressLog, token } from './fsTestUtil';

type Ask = (c: ConflictInfo) => Promise<ConflictAnswer | undefined>;

function options(strategy: ConflictStrategy, ask?: Ask): TransferOptions {
    return {
        strategy,
        ask: ask ?? (async () => assert.fail('ask must not be called for strategy ' + strategy)),
    };
}

describe('fsops.transfer (local file system)', function () {
    this.timeout(20000);
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    const p = (rel: string) => path.join(tmp.dir, ...rel.split('/'));
    const uri = (rel: string) => vscode.Uri.file(p(rel));
    const read = (rel: string) => fsp.readFile(p(rel), 'utf8');
    const exists = (rel: string) =>
        fsp.stat(p(rel)).then(
            () => true,
            () => false,
        );
    const setMtime = (rel: string, ms: number) => fsp.utimes(p(rel), new Date(ms), new Date(ms));
    const run = (kind: 'copy' | 'move', sources: string[], target: string, intoDir: boolean, opts: TransferOptions, tok = token()) =>
        transfer(kind, sources.map(uri), uri(target), intoDir, opts, progressLog().progress, tok);

    beforeEach(async () => {
        tmp = await makeTempDir('tp-xfer-');
    });
    afterEach(async () => {
        await tmp.cleanup();
    });

    describe('copy and move without conflicts', () => {
        it('copies a file into a folder', async () => {
            await writeTree(tmp.dir, { 'src/a.txt': 'A', 'dst/': '' });
            const r = await run('copy', ['src/a.txt'], 'dst', true, options('ask'));
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            assert.strictEqual(await read('dst/a.txt'), 'A');
            assert.strictEqual(await read('src/a.txt'), 'A');
        });
        it('copies a file to an exact target name (intoDir false)', async () => {
            await writeTree(tmp.dir, { 'a.txt': 'A' });
            const r = await run('copy', ['a.txt'], 'b.txt', false, options('ask'));
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            assert.deepStrictEqual(await readTree(tmp.dir), ['a.txt', 'b.txt']);
        });
        it('moves a file (source is gone)', async () => {
            await writeTree(tmp.dir, { 'src/a.txt': 'A', 'dst/': '' });
            const r = await run('move', ['src/a.txt'], 'dst', true, options('ask'));
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            assert.deepStrictEqual(await readTree(tmp.dir), ['dst/', 'dst/a.txt', 'src/']);
        });
        it('renames a file in place (move, intoDir false)', async () => {
            await writeTree(tmp.dir, { 'old.txt': 'x' });
            await run('move', ['old.txt'], 'new.txt', false, options('ask'));
            assert.deepStrictEqual(await readTree(tmp.dir), ['new.txt']);
        });
        it('copies folders recursively', async () => {
            await writeTree(tmp.dir, { 'src/d/a.txt': 'A', 'src/d/sub/b.txt': 'B', 'src/d/empty/': '', 'dst/': '' });
            const r = await run('copy', ['src/d'], 'dst', true, options('ask'));
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            assert.deepStrictEqual(await readTree(p('dst')), ['d/', 'd/a.txt', 'd/empty/', 'd/sub/', 'd/sub/b.txt']);
            assert.strictEqual(await read('dst/d/sub/b.txt'), 'B');
            assert.ok(await exists('src/d/sub/b.txt'));
        });
        it('moves folders recursively', async () => {
            await writeTree(tmp.dir, { 'src/d/a.txt': 'A', 'src/d/sub/b.txt': 'B', 'dst/': '' });
            await run('move', ['src/d'], 'dst', true, options('ask'));
            assert.deepStrictEqual(await readTree(tmp.dir), ['dst/', 'dst/d/', 'dst/d/a.txt', 'dst/d/sub/', 'dst/d/sub/b.txt', 'src/']);
        });
        it('handles several sources and reports progress', async () => {
            await writeTree(tmp.dir, { 'a.txt': '1', 'b.txt': '2', 'c/x': '3', 'dst/': '' });
            const log = progressLog();
            const r = await transfer('copy', ['a.txt', 'b.txt', 'c'].map(uri), uri('dst'), true, options('ask'), log.progress, token());
            assert.deepStrictEqual(r, { done: 3, skipped: 0 });
            assert.deepStrictEqual(await readTree(p('dst')), ['a.txt', 'b.txt', 'c/', 'c/x']);
            assert.deepStrictEqual(log.messages.map(m => m.toLowerCase()), [p('a.txt'), p('b.txt'), p('c')].map(m => m.toLowerCase()));
            assert.strictEqual(log.increments.length, 3);
            assert.ok(Math.abs(log.increments.reduce((a, b) => a + b, 0) - 100) < 1e-9);
        });
        it('does nothing for an empty source list', async () => {
            const log = progressLog();
            const r = await transfer('copy', [], tmp.uri, true, options('ask'), log.progress, token());
            assert.deepStrictEqual(r, { done: 0, skipped: 0 });
            assert.deepStrictEqual(log.increments, []);
        });
        it('keeps the modification times of a copied folder and its content', async () => {
            await writeTree(tmp.dir, { 'src/d/sub/x.txt': 'x', 'src/d/y.txt': 'y', 'dst/': '' });
            const t = new Date(2020, 1, 2, 3, 4, 6);
            for (const rel of ['src/d/sub/x.txt', 'src/d/y.txt', 'src/d/sub', 'src/d']) {
                await fsp.utimes(p(rel), t, t);
            }
            await run('copy', ['src/d'], 'dst', true, options('ask'));
            for (const rel of ['dst/d/sub/x.txt', 'dst/d/y.txt', 'dst/d/sub', 'dst/d']) {
                assert.strictEqual(Math.round((await fsp.stat(p(rel))).mtimeMs / 1000), t.getTime() / 1000, rel);
            }
        });
        it('keeps names with spaces, unicode and special characters', async () => {
            const name = 'ä ö ü ß #%&{}[] 日本.txt';
            await writeTree(tmp.dir, { [`src/${name}`]: 'u', 'dst/': '' });
            await run('copy', [`src/${name}`], 'dst', true, options('ask'));
            assert.strictEqual(await read(`dst/${name}`), 'u');
        });
        it('rejects for a missing source', async () => {
            await writeTree(tmp.dir, { 'dst/': '' });
            const e = await rejects(run('copy', ['missing.txt'], 'dst', true, options('ask')));
            assert.ok(e instanceof vscode.FileSystemError || /exist|not found|ENOENT/i.test(e.message), e.message);
        });
    });

    describe('conflict strategies (files)', () => {
        beforeEach(async () => {
            await writeTree(tmp.dir, { 'src/a.txt': 'new', 'dst/a.txt': 'old' });
        });
        it('skip keeps the existing file', async () => {
            const r = await run('copy', ['src/a.txt'], 'dst', true, options('skip'));
            assert.deepStrictEqual(r, { done: 0, skipped: 1 });
            assert.strictEqual(await read('dst/a.txt'), 'old');
        });
        it('skip on move keeps the source', async () => {
            const r = await run('move', ['src/a.txt'], 'dst', true, options('skip'));
            assert.deepStrictEqual(r, { done: 0, skipped: 1 });
            assert.strictEqual(await read('src/a.txt'), 'new');
        });
        it('overwrite replaces the existing file', async () => {
            const r = await run('copy', ['src/a.txt'], 'dst', true, options('overwrite'));
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            assert.strictEqual(await read('dst/a.txt'), 'new');
        });
        it('overwrite on move replaces the file and removes the source', async () => {
            await run('move', ['src/a.txt'], 'dst', true, options('overwrite'));
            assert.strictEqual(await read('dst/a.txt'), 'new');
            assert.strictEqual(await exists('src/a.txt'), false);
        });
        it('overwriteNewer overwrites only older targets', async () => {
            await setMtime('src/a.txt', Date.UTC(2020, 0, 2));
            await setMtime('dst/a.txt', Date.UTC(2020, 0, 1));
            let r = await run('copy', ['src/a.txt'], 'dst', true, options('overwriteNewer'));
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            assert.strictEqual(await read('dst/a.txt'), 'new');

            await fsp.writeFile(p('dst/a.txt'), 'newest');
            await setMtime('dst/a.txt', Date.UTC(2021, 0, 1));
            r = await run('copy', ['src/a.txt'], 'dst', true, options('overwriteNewer'));
            assert.deepStrictEqual(r, { done: 0, skipped: 1 });
            assert.strictEqual(await read('dst/a.txt'), 'newest');
        });
        it('overwriteNewer skips when both have the same time', async () => {
            await setMtime('src/a.txt', Date.UTC(2020, 0, 1));
            await setMtime('dst/a.txt', Date.UTC(2020, 0, 1));
            const r = await run('copy', ['src/a.txt'], 'dst', true, options('overwriteNewer'));
            assert.deepStrictEqual(r, { done: 0, skipped: 1 });
        });
        it('rename picks "name (1).ext", then "name (2).ext"', async () => {
            let r = await run('copy', ['src/a.txt'], 'dst', true, options('rename'));
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            r = await run('copy', ['src/a.txt'], 'dst', true, options('rename'));
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            assert.deepStrictEqual(await readTree(p('dst')), ['a (1).txt', 'a (2).txt', 'a.txt']);
            assert.strictEqual(await read('dst/a.txt'), 'old');
            assert.strictEqual(await read('dst/a (2).txt'), 'new');
        });
        it('rename fills the first free number', async () => {
            await writeTree(tmp.dir, { 'dst/a (2).txt': '' });
            await run('copy', ['src/a.txt'], 'dst', true, options('rename'));
            await run('copy', ['src/a.txt'], 'dst', true, options('rename'));
            assert.deepStrictEqual(await readTree(p('dst')), ['a (1).txt', 'a (2).txt', 'a (3).txt', 'a.txt']);
        });
        it('rename on move moves to the free name', async () => {
            await run('move', ['src/a.txt'], 'dst', true, options('rename'));
            assert.deepStrictEqual(await readTree(tmp.dir), ['dst/', 'dst/a (1).txt', 'dst/a.txt', 'src/']);
        });
    });

    describe('rename strategy name forms', () => {
        const cases: [string, string][] = [
            ['README', 'README (1)'],
            ['.env', '.env (1)'],
            ['archive.tar.gz', 'archive.tar (1).gz'],
        ];
        for (const [name, expected] of cases) {
            it(`"${name}" becomes "${expected}"`, async () => {
                await writeTree(tmp.dir, { [`src/${name}`]: 'n', [`dst/${name}`]: 'o' });
                await run('copy', [`src/${name}`], 'dst', true, options('rename'));
                assert.ok(await exists(`dst/${expected}`), (await readTree(p('dst'))).join(', '));
            });
        }
        // Regression: the new name used to depend on the kind of the EXISTING item, not of the item
        // that is written ("x.txt (1)" for a file, "v1 (1).0" for a folder).
        it('rename of a file that conflicts with a folder keeps the extension at the end', async () => {
            await writeTree(tmp.dir, { 'src/x.txt': 'file', 'dst/x.txt/': '' });
            await run('copy', ['src/x.txt'], 'dst', true, options('rename'));
            assert.strictEqual(await read('dst/x (1).txt'), 'file');
        });
        it('rename of a folder that conflicts with a file does not split at the dot', async () => {
            await writeTree(tmp.dir, { 'src/v1.0/f': 'n', 'dst/v1.0': 'a file' });
            await run('copy', ['src/v1.0'], 'dst', true, options('rename'));
            assert.ok(await exists('dst/v1.0 (1)/f'));
        });
    });

    describe('strategy "ask"', () => {
        beforeEach(async () => {
            await writeTree(tmp.dir, { 'src/a.txt': 'A', 'src/b.txt': 'B', 'src/c.txt': 'C', 'dst/a.txt': 'a', 'dst/b.txt': 'b', 'dst/c.txt': 'c' });
        });
        const all = ['src/a.txt', 'src/b.txt', 'src/c.txt'];

        it('passes source, target and both stats to the callback', async () => {
            await setMtime('src/a.txt', Date.UTC(2019, 0, 1));
            await setMtime('dst/a.txt', Date.UTC(2018, 0, 1));
            const seen: ConflictInfo[] = [];
            await run('copy', ['src/a.txt'], 'dst', true, options('ask', async c => (seen.push(c), { action: 'skip', all: false })));
            assert.strictEqual(seen.length, 1);
            const c = seen[0];
            assert.strictEqual(c.src.fsPath.toLowerCase(), p('src/a.txt').toLowerCase());
            assert.strictEqual(c.dest.fsPath.toLowerCase(), p('dst/a.txt').toLowerCase());
            assert.strictEqual(c.srcStat.mtime, Date.UTC(2019, 0, 1));
            assert.strictEqual(c.destStat.mtime, Date.UTC(2018, 0, 1));
            assert.strictEqual(c.srcStat.size, 1);
        });
        it('asks for every conflict when "all" is false and applies each answer', async () => {
            const answers: ConflictAnswer[] = [
                { action: 'overwrite', all: false },
                { action: 'skip', all: false },
                { action: 'rename', all: false },
            ];
            let n = 0;
            const r = await run('copy', all, 'dst', true, options('ask', async () => answers[n++]));
            assert.strictEqual(n, 3);
            assert.deepStrictEqual(r, { done: 2, skipped: 1 });
            assert.strictEqual(await read('dst/a.txt'), 'A');
            assert.strictEqual(await read('dst/b.txt'), 'b');
            assert.strictEqual(await read('dst/c.txt'), 'c');
            assert.strictEqual(await read('dst/c (1).txt'), 'C');
        });
        for (const action of ['overwrite', 'skip', 'rename'] as const) {
            it(`remembers "${action}" for all remaining conflicts`, async () => {
                let n = 0;
                const r = await run('copy', all, 'dst', true, options('ask', async () => (n++, { action, all: true })));
                assert.strictEqual(n, 1);
                if (action === 'skip') {
                    assert.deepStrictEqual(r, { done: 0, skipped: 3 });
                } else {
                    assert.deepStrictEqual(r, { done: 3, skipped: 0 });
                }
                const tree = await readTree(p('dst'));
                if (action === 'rename') {
                    assert.deepStrictEqual(tree, ['a (1).txt', 'a.txt', 'b (1).txt', 'b.txt', 'c (1).txt', 'c.txt']);
                } else {
                    assert.strictEqual(await read('dst/c.txt'), action === 'overwrite' ? 'C' : 'c');
                }
            });
        }
        it('does not ask when there is no conflict', async () => {
            await writeTree(tmp.dir, { 'src/new.txt': 'N' });
            const r = await run('copy', ['src/new.txt'], 'dst', true, options('ask'));
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
        });
        it('cancels the whole operation when the callback returns undefined; earlier items stay done', async () => {
            await writeTree(tmp.dir, { 'src/0first.txt': 'F' });
            const e = await rejects(run('copy', ['src/0first.txt', ...all], 'dst', true, options('ask', async () => undefined)));
            assert.ok(e instanceof Cancelled);
            assert.strictEqual(await read('dst/0first.txt'), 'F');
            assert.strictEqual(await read('dst/a.txt'), 'a');
            assert.strictEqual(await read('dst/b.txt'), 'b');
        });
        it('propagates errors thrown by the callback', async () => {
            const e = await rejects(
                run(
                    'copy',
                    all,
                    'dst',
                    true,
                    options('ask', async () => {
                        throw new Error('dialog failed');
                    }),
                ),
            );
            assert.strictEqual(e.message, 'dialog failed');
        });
    });

    describe('folders that exist in the target are merged', () => {
        beforeEach(async () => {
            await writeTree(tmp.dir, {
                'src/d/a.txt': 'A',
                'src/d/same.txt': 'S-new',
                'src/d/sub/b.txt': 'B',
                'dst/d/same.txt': 'S-old',
                'dst/d/keep.txt': 'K',
                'dst/d/sub/': '',
            });
        });
        it('copy merges and counts the files, not the folders', async () => {
            const r = await run('copy', ['src/d'], 'dst', true, options('skip'));
            assert.deepStrictEqual(r, { done: 2, skipped: 1 });
            assert.deepStrictEqual(await readTree(p('dst')), ['d/', 'd/a.txt', 'd/keep.txt', 'd/same.txt', 'd/sub/', 'd/sub/b.txt']);
            assert.strictEqual(await read('dst/d/same.txt'), 'S-old');
        });
        it('asks about conflicts deep inside merged folders', async () => {
            const asked: string[] = [];
            const r = await run(
                'copy',
                ['src/d'],
                'dst',
                true,
                options('ask', async c => (asked.push(path.basename(c.dest.fsPath)), { action: 'overwrite', all: false })),
            );
            assert.deepStrictEqual(asked, ['same.txt']);
            assert.deepStrictEqual(r, { done: 2 + 1, skipped: 0 });
            assert.strictEqual(await read('dst/d/same.txt'), 'S-new');
        });
        it('move removes the source folder when everything was moved', async () => {
            const r = await run('move', ['src/d'], 'dst', true, options('overwrite'));
            assert.deepStrictEqual(r, { done: 3, skipped: 0 });
            assert.deepStrictEqual(await readTree(p('src')), []);
            assert.strictEqual(await read('dst/d/same.txt'), 'S-new');
            assert.strictEqual(await read('dst/d/keep.txt'), 'K');
        });
        it('move keeps the source folder with the skipped items', async () => {
            const r = await run('move', ['src/d'], 'dst', true, options('skip'));
            assert.deepStrictEqual(r, { done: 2, skipped: 1 });
            assert.deepStrictEqual(await readTree(p('src')), ['d/', 'd/same.txt']);
        });
        it('a file conflicting with a folder is a normal conflict (skip)', async () => {
            await writeTree(tmp.dir, { 'src2/d': 'I am a file' });
            const r = await run('copy', ['src2/d'], 'dst', true, options('skip'));
            assert.deepStrictEqual(r, { done: 0, skipped: 1 });
            assert.ok((await fsp.stat(p('dst/d'))).isDirectory());
        });
        it('a file conflicting with a folder can be renamed', async () => {
            await writeTree(tmp.dir, { 'src2/d': 'I am a file' });
            const r = await run('copy', ['src2/d'], 'dst', true, options('rename'));
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            assert.strictEqual(await read('dst/d (1)'), 'I am a file');
        });
    });

    describe('onto itself / into itself', () => {
        it('copying a file onto itself fails', async () => {
            await writeTree(tmp.dir, { 'a.txt': 'A' });
            const e = await rejects(run('copy', ['a.txt'], '', true, options('overwrite')));
            assert.match(e.message, /Cannot copy ".*a\.txt" onto itself\./);
            assert.strictEqual(await read('a.txt'), 'A');
        });
        it('moving a file onto itself fails (also with another case of the same path)', async () => {
            await writeTree(tmp.dir, { 'a.txt': 'A' });
            const e = await rejects(run('move', ['a.txt'], 'a.txt', false, options('overwrite')));
            assert.match(e.message, /Cannot move .* onto itself/);
            assert.strictEqual(await read('a.txt'), 'A');
        });
        it('moving to a name that differs only in case renames it (case-insensitive file system)', async function () {
            if (process.platform === 'linux') {
                this.skip();
            }
            await writeTree(tmp.dir, { 'a.txt': 'A', 'dir/': '' });
            let r = await run('move', ['a.txt'], 'A.TXT', false, options('ask'));
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            r = await run('move', ['dir'], 'DIR', false, options('ask'));
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            assert.deepStrictEqual(await readTree(tmp.dir), ['A.TXT', 'DIR/']);
        });
        it('copying to a name that differs only in case fails', async function () {
            if (process.platform === 'linux') {
                this.skip();
            }
            await writeTree(tmp.dir, { 'a.txt': 'A' });
            const e = await rejects(run('copy', ['a.txt'], 'A.txt', false, options('ask')));
            assert.match(e.message, /onto itself/);
        });
        it('copying a folder into itself fails', async () => {
            await writeTree(tmp.dir, { 'd/x.txt': '' });
            const e = await rejects(run('copy', ['d'], 'd', true, options('ask')));
            assert.match(e.message, /Cannot copy ".*d" into its own subfolder\./);
            assert.deepStrictEqual(await readTree(tmp.dir), ['d/', 'd/x.txt']);
        });
        it('moving a folder into its own subfolder fails', async () => {
            await writeTree(tmp.dir, { 'd/sub/x.txt': '' });
            const e = await rejects(run('move', ['d'], 'd/sub', true, options('ask')));
            assert.match(e.message, /Cannot move .* into its own subfolder/);
            assert.deepStrictEqual(await readTree(tmp.dir), ['d/', 'd/sub/', 'd/sub/x.txt']);
        });
        it('a folder into its own subfolder with another case still fails', async function () {
            if (process.platform === 'linux') {
                this.skip();
            }
            await writeTree(tmp.dir, { 'd/sub/': '' });
            const e = await rejects(run('copy', ['d'], 'D/SUB', true, options('ask')));
            assert.match(e.message, /into its own subfolder/);
        });
        it('a sibling folder with the same prefix is not "inside"', async () => {
            await writeTree(tmp.dir, { 'd/x.txt': 'x', 'd2/': '' });
            const r = await run('copy', ['d'], 'd2', true, options('ask'));
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            assert.ok(await exists('d2/d/x.txt'));
        });
        it('copying a file into its own folder with "rename" is still refused', async () => {
            await writeTree(tmp.dir, { 'a.txt': 'A' });
            await rejects(run('copy', ['a.txt'], '', true, options('rename')));
            assert.deepStrictEqual(await readTree(tmp.dir), ['a.txt']);
        });
    });

    describe('cancellation', () => {
        it('a cancelled token stops before anything is done', async () => {
            await writeTree(tmp.dir, { 'a.txt': 'A', 'dst/': '' });
            const e = await rejects(run('copy', ['a.txt'], 'dst', true, options('ask'), token(true)));
            assert.ok(e instanceof Cancelled);
            assert.deepStrictEqual(await readTree(p('dst')), []);
        });
        it('cancelling during the operation stops before the next item', async () => {
            await writeTree(tmp.dir, { 'a.txt': 'A', 'b.txt': 'B', 'c.txt': 'C', 'dst/a.txt': 'a' });
            const cts = new vscode.CancellationTokenSource();
            const ask: Ask = async () => {
                cts.cancel();
                return { action: 'overwrite', all: false };
            };
            const e = await rejects(
                transfer('copy', ['a.txt', 'b.txt', 'c.txt'].map(uri), uri('dst'), true, options('ask', ask), progressLog().progress, cts.token),
            );
            assert.ok(e instanceof Cancelled);
            assert.deepStrictEqual(await readTree(p('dst')), ['a.txt']);
            assert.strictEqual(await read('dst/a.txt'), 'A');
        });
        it('cancelling during a folder merge stops before the next child', async () => {
            await writeTree(tmp.dir, { 'src/d/1.txt': '1', 'src/d/2.txt': '2', 'src/d/3.txt': '3', 'dst/d/1.txt': 'x' });
            const cts = new vscode.CancellationTokenSource();
            const e = await rejects(
                transfer(
                    'copy',
                    [uri('src/d')],
                    uri('dst'),
                    true,
                    options('ask', async () => (cts.cancel(), { action: 'skip', all: false })),
                    progressLog().progress,
                    cts.token,
                ),
            );
            assert.ok(e instanceof Cancelled);
            assert.deepStrictEqual(await readTree(p('dst')), ['d/', 'd/1.txt']);
        });
    });
});
