import * as assert from 'assert';
import * as vscode from 'vscode';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { ConflictAnswer, ConflictInfo, createLinks, deleteItems, LINK_TYPE_LABELS, LINK_TYPES, LinkType, linkTypeProblem } from '../../fsops';
import { Cancelled } from '../../util';
import { makeTempDir, readTree, rejects, writeTree } from '../helpers';
import { progressLog, token } from './fsTestUtil';

const win = process.platform === 'win32';
const SYMLINK_REFUSED = /Windows refused to create the symbolic link/;

describe('fsops (delete, links)', function () {
    this.timeout(20000);
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    const p = (rel: string) => path.join(tmp.dir, ...rel.split('/'));
    const uri = (rel: string) => vscode.Uri.file(p(rel));
    const read = (rel: string) => fsp.readFile(p(rel), 'utf8');

    beforeEach(async () => {
        tmp = await makeTempDir('tp-misc-');
    });
    afterEach(async () => {
        await tmp.cleanup();
    });

    describe('deleteItems (local)', () => {
        it('deletes files and folders recursively, permanently', async () => {
            await writeTree(tmp.dir, { 'a.txt': '', 'd/s/x.txt': '', 'keep.txt': '' });
            const log = progressLog();
            await deleteItems([uri('a.txt'), uri('d')], false, log.progress, token());
            assert.deepStrictEqual(await readTree(tmp.dir), ['keep.txt']);
            assert.deepStrictEqual(log.messages.map(m => m.toLowerCase()), [p('a.txt'), p('d')].map(m => m.toLowerCase()));
            assert.deepStrictEqual(log.increments, [50, 50]);
        });
        it('does nothing for an empty list', async () => {
            const log = progressLog();
            await deleteItems([], false, log.progress, token());
            assert.deepStrictEqual(log.messages, []);
        });
        it('ignores items that are already gone (recursive delete) and deletes the others', async () => {
            await writeTree(tmp.dir, { 'a.txt': '', 'b.txt': '' });
            await deleteItems([uri('a.txt'), uri('missing'), uri('b.txt')], false, progressLog().progress, token());
            assert.deepStrictEqual(await readTree(tmp.dir), []);
        });
        it('a cancelled token stops before anything is deleted', async () => {
            await writeTree(tmp.dir, { 'a.txt': '' });
            const e = await rejects(deleteItems([uri('a.txt')], false, progressLog().progress, token(true)));
            assert.ok(e instanceof Cancelled);
            assert.deepStrictEqual(await readTree(tmp.dir), ['a.txt']);
        });
        it('cancelling stops before the next item', async () => {
            await writeTree(tmp.dir, { 'a.txt': '', 'b.txt': '' });
            const cts = new vscode.CancellationTokenSource();
            const progress = {
                report(v: { increment?: number }) {
                    if (v.increment) {
                        cts.cancel();
                    }
                },
            };
            await rejects(deleteItems([uri('a.txt'), uri('b.txt')], false, progress, cts.token));
            assert.deepStrictEqual(await readTree(tmp.dir), ['b.txt']);
        });
        it('deletes a junction without touching its target', async function () {
            if (!win) {
                this.skip();
            }
            await writeTree(tmp.dir, { 'target/inner.txt': 'I' });
            await fsp.symlink(p('target'), p('jn'), 'junction');
            await deleteItems([uri('jn')], false, progressLog().progress, token());
            assert.deepStrictEqual(await readTree(tmp.dir), ['target/', 'target/inner.txt']);
        });
        it('moves one tiny file to the trash', async function () {
            await writeTree(tmp.dir, { 'trash-me-twin-pane-test.txt': 'x' });
            try {
                await deleteItems([uri('trash-me-twin-pane-test.txt')], true, progressLog().progress, token());
            } catch (e) {
                // No trash available in this environment
                if (/trash|recycle/i.test((e as Error).message)) {
                    this.skip();
                }
                throw e;
            }
            assert.deepStrictEqual(await readTree(tmp.dir), []);
        });
    });

    describe('LINK_TYPE_LABELS / linkTypeProblem', () => {
        it('has a label for every link type', () => {
            assert.deepStrictEqual(LINK_TYPE_LABELS, {
                hardlink: 'Hard link',
                junction: 'Directory junction',
                symlink: 'Symbolic link',
            });
        });
        it('hard links only for files, junctions only for folders, symlinks for both', () => {
            assert.strictEqual(linkTypeProblem('hardlink', false), undefined);
            assert.strictEqual(linkTypeProblem('hardlink', true), 'Hard links can only be created for files.');
            assert.strictEqual(linkTypeProblem('junction', true), win ? undefined : 'Directory junctions are not available on this system.');
            assert.strictEqual(linkTypeProblem('junction', false), 'Directory junctions can only be created for folders.');
            assert.strictEqual(linkTypeProblem('symlink', true), undefined);
            assert.strictEqual(linkTypeProblem('symlink', false), undefined);
        });
        it('offers directory junctions only on Windows', () => {
            assert.deepStrictEqual(LINK_TYPES, win ? ['hardlink', 'junction', 'symlink'] : ['hardlink', 'symlink']);
        });
    });

    describe('createLinks', () => {
        type Ask = (c: ConflictInfo) => Promise<ConflictAnswer | undefined>;
        const noAsk: Ask = async () => assert.fail('ask must not be called');
        const link = (type: LinkType, sources: string[], target: string, intoDir: boolean, ask: Ask = noAsk, tok = token()) =>
            createLinks(type, sources.map(uri), uri(target), intoDir, ask, progressLog().progress, tok);

        /** Runs a symlink test; skips when Windows does not allow symbolic links. */
        async function orSkip<T>(ctx: Mocha.Context, fn: () => Promise<T>): Promise<T> {
            try {
                return await fn();
            } catch (e) {
                if (SYMLINK_REFUSED.test((e as Error).message)) {
                    ctx.skip();
                }
                throw e;
            }
        }

        describe('hard links', () => {
            it('creates a hard link into a folder: same content, changes are shared', async () => {
                await writeTree(tmp.dir, { 'a.txt': 'one', 'dst/': '' });
                const r = await link('hardlink', ['a.txt'], 'dst', true);
                assert.deepStrictEqual(r, { done: 1, skipped: 0 });
                assert.strictEqual(await read('dst/a.txt'), 'one');
                await fsp.writeFile(p('a.txt'), 'two');
                assert.strictEqual(await read('dst/a.txt'), 'two');
                assert.strictEqual((await fsp.stat(p('a.txt'))).nlink, 2);
                const ls = await fsp.lstat(p('dst/a.txt'));
                assert.strictEqual(ls.isSymbolicLink(), false);
            });
            it('creates a hard link with an exact name (intoDir false)', async () => {
                await writeTree(tmp.dir, { 'a.txt': 'one' });
                await link('hardlink', ['a.txt'], 'b.txt', false);
                assert.deepStrictEqual(await readTree(tmp.dir), ['a.txt', 'b.txt']);
            });
            it('creates several links and reports progress', async () => {
                await writeTree(tmp.dir, { 'a': '1', 'b': '2', 'dst/': '' });
                const log = progressLog();
                const r = await createLinks('hardlink', [uri('a'), uri('b')], uri('dst'), true, noAsk, log.progress, token());
                assert.deepStrictEqual(r, { done: 2, skipped: 0 });
                assert.deepStrictEqual(log.messages.map(m => m.toLowerCase()), [p('dst/a'), p('dst/b')].map(m => m.toLowerCase()));
                assert.deepStrictEqual(log.increments, [50, 50]);
            });
            it('refuses folders', async () => {
                await writeTree(tmp.dir, { 'd/': '', 'dst/': '' });
                const e = await rejects(link('hardlink', ['d'], 'dst', true));
                assert.match(e.message, /Hard links can only be created for files\./);
                assert.deepStrictEqual(await readTree(p('dst')), []);
            });
            it('rejects for a missing source', async () => {
                await writeTree(tmp.dir, { 'dst/': '' });
                await rejects(link('hardlink', ['missing'], 'dst', true));
            });
            it('rejects when the target folder does not exist', async () => {
                await writeTree(tmp.dir, { 'a.txt': '' });
                await rejects(link('hardlink', ['a.txt'], 'nope', true));
            });
        });

        describe('junctions', () => {
            before(function () {
                if (!win) {
                    this.skip();
                }
            });
            it('creates a junction to a folder', async () => {
                await writeTree(tmp.dir, { 'target/inner.txt': 'I', 'dst/': '' });
                const r = await link('junction', ['target'], 'dst', true);
                assert.deepStrictEqual(r, { done: 1, skipped: 0 });
                assert.strictEqual(await read('dst/target/inner.txt'), 'I');
                assert.ok((await fsp.lstat(p('dst/target'))).isSymbolicLink());
                assert.strictEqual(path.resolve(await fsp.readlink(p('dst/target'))).toLowerCase(), p('target').toLowerCase());
            });
            it('refuses files', async () => {
                await writeTree(tmp.dir, { 'a.txt': '', 'dst/': '' });
                const e = await rejects(link('junction', ['a.txt'], 'dst', true));
                assert.match(e.message, /Directory junctions can only be created for folders\./);
            });
        });

        describe('symbolic links', () => {
            it('creates a file symlink', async function () {
                await writeTree(tmp.dir, { 'a.txt': 'S', 'dst/': '' });
                const r = await orSkip(this, () => link('symlink', ['a.txt'], 'dst', true));
                assert.deepStrictEqual(r, { done: 1, skipped: 0 });
                assert.ok((await fsp.lstat(p('dst/a.txt'))).isSymbolicLink());
                assert.strictEqual(await read('dst/a.txt'), 'S');
            });
            it('creates a folder symlink', async function () {
                await writeTree(tmp.dir, { 'd/x': 'X', 'dst/': '' });
                await orSkip(this, () => link('symlink', ['d'], 'dst', true));
                assert.ok((await fsp.lstat(p('dst/d'))).isSymbolicLink());
                assert.strictEqual(await read('dst/d/x'), 'X');
            });
        });

        describe('existing targets', () => {
            beforeEach(async () => {
                await writeTree(tmp.dir, { 'src/a.txt': 'new', 'src/b.txt': 'newB', 'dst/a.txt': 'old', 'dst/b.txt': 'oldB' });
            });
            it('passes both stats to the callback', async () => {
                let seen: ConflictInfo | undefined;
                await link('hardlink', ['src/a.txt'], 'dst', true, async c => ((seen = c), { action: 'skip', all: false }));
                assert.ok(seen);
                assert.strictEqual(seen.srcStat.size, 3);
                assert.strictEqual(seen.destStat.size, 3);
                assert.strictEqual(seen.srcStat.type, vscode.FileType.File);
                assert.strictEqual(seen.dest.fsPath.toLowerCase(), p('dst/a.txt').toLowerCase());
            });
            it('skip leaves the target alone', async () => {
                const r = await link('hardlink', ['src/a.txt'], 'dst', true, async () => ({ action: 'skip', all: false }));
                assert.deepStrictEqual(r, { done: 0, skipped: 1 });
                assert.strictEqual(await read('dst/a.txt'), 'old');
            });
            it('overwrite replaces a file with the link', async () => {
                const r = await link('hardlink', ['src/a.txt'], 'dst', true, async () => ({ action: 'overwrite', all: false }));
                assert.deepStrictEqual(r, { done: 1, skipped: 0 });
                await fsp.writeFile(p('src/a.txt'), 'changed');
                assert.strictEqual(await read('dst/a.txt'), 'changed');
            });
            it('rename creates "name (1).ext"', async () => {
                const r = await link('hardlink', ['src/a.txt'], 'dst', true, async () => ({ action: 'rename', all: false }));
                assert.deepStrictEqual(r, { done: 1, skipped: 0 });
                assert.deepStrictEqual(await readTree(p('dst')), ['a (1).txt', 'a.txt', 'b.txt']);
                assert.strictEqual(await read('dst/a (1).txt'), 'new');
            });
            it('"all" remembers the answer', async () => {
                let n = 0;
                const r = await link('hardlink', ['src/a.txt', 'src/b.txt'], 'dst', true, async () => (n++, { action: 'skip', all: true }));
                assert.strictEqual(n, 1);
                assert.deepStrictEqual(r, { done: 0, skipped: 2 });
            });
            it('without "all" every conflict is asked', async () => {
                let n = 0;
                const r = await link('hardlink', ['src/a.txt', 'src/b.txt'], 'dst', true, async () => (n++, { action: 'overwrite', all: false }));
                assert.strictEqual(n, 2);
                assert.deepStrictEqual(r, { done: 2, skipped: 0 });
            });
            it('undefined from the callback cancels', async () => {
                const e = await rejects(link('hardlink', ['src/a.txt'], 'dst', true, async () => undefined));
                assert.ok(e instanceof Cancelled);
                assert.strictEqual(await read('dst/a.txt'), 'old');
            });
            it('a real folder is never replaced by a link', async function () {
                if (!win) {
                    this.skip();
                }
                await writeTree(tmp.dir, { 'tgt/x': 'X', 'dst/tgt/keep.txt': 'K' });
                const e = await rejects(link('junction', ['tgt'], 'dst', true, async () => ({ action: 'overwrite', all: false })));
                assert.match(e.message, /is a folder and will not be replaced by a link/);
                assert.strictEqual(await read('dst/tgt/keep.txt'), 'K');
            });
            it('an existing junction is replaced (only the link, not its target)', async function () {
                if (!win) {
                    this.skip();
                }
                await writeTree(tmp.dir, { 'one/x': '1', 'two/y': '2', 'dst2/': '' });
                await fsp.symlink(p('one'), p('dst2/two'), 'junction');
                const r = await link('junction', ['two'], 'dst2', true, async () => ({ action: 'overwrite', all: false }));
                assert.deepStrictEqual(r, { done: 1, skipped: 0 });
                assert.strictEqual(await read('dst2/two/y'), '2');
                assert.strictEqual(await read('one/x'), '1');
            });
            it('rename of a conflicting junction target creates "name (1)"', async function () {
                if (!win) {
                    this.skip();
                }
                await writeTree(tmp.dir, { 'tgt/x': 'X', 'dst3/tgt/': '' });
                await link('junction', ['tgt'], 'dst3', true, async () => ({ action: 'rename', all: false }));
                assert.strictEqual(await read('dst3/tgt (1)/x'), 'X');
            });
            it('linking an item onto itself fails', async () => {
                const e = await rejects(link('hardlink', ['src/a.txt'], 'src', true, async () => ({ action: 'overwrite', all: false })));
                assert.match(e.message, /Cannot link ".*a\.txt" onto itself\./);
                assert.strictEqual(await read('src/a.txt'), 'new');
            });
        });

        describe('errors and cancellation', () => {
            it('only local files are supported', async () => {
                await writeTree(tmp.dir, { 'a.txt': '' });
                const e = await rejects(
                    createLinks('hardlink', [uri('a.txt')], vscode.Uri.parse('mem:/x'), true, noAsk, progressLog().progress, token()),
                );
                assert.strictEqual(e.message, 'Links can only be created on the local file system.');
                const e2 = await rejects(
                    createLinks('hardlink', [vscode.Uri.parse('mem:/a')], tmp.uri, true, noAsk, progressLog().progress, token()),
                );
                assert.strictEqual(e2.message, 'Links can only be created on the local file system.');
            });
            it('a cancelled token stops before anything is created', async () => {
                await writeTree(tmp.dir, { 'a.txt': '', 'dst/': '' });
                const e = await rejects(link('hardlink', ['a.txt'], 'dst', true, noAsk, token(true)));
                assert.ok(e instanceof Cancelled);
                assert.deepStrictEqual(await readTree(p('dst')), []);
            });
            it('cancelling stops before the next source', async () => {
                await writeTree(tmp.dir, { 'a.txt': '', 'b.txt': '', 'dst/a.txt': '' });
                const cts = new vscode.CancellationTokenSource();
                const e = await rejects(
                    createLinks(
                        'hardlink',
                        [uri('a.txt'), uri('b.txt')],
                        uri('dst'),
                        true,
                        async () => (cts.cancel(), { action: 'skip', all: false }),
                        progressLog().progress,
                        cts.token,
                    ),
                );
                assert.ok(e instanceof Cancelled);
                assert.deepStrictEqual(await readTree(p('dst')), ['a.txt']);
            });
        });
    });
});
