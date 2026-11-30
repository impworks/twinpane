import * as assert from 'assert';
import * as vscode from 'vscode';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { createDirectoryAny, ConflictStrategy, deleteItems, readAny, transfer, TransferOptions, writeFileAny } from '../../fsops';
import { archiveUri } from '../../archive/uri';
import { displayPath } from '../../uriUtil';
import { makeTempDir, readTree, rejects, writeTree } from '../helpers';
import { makeZip, progressLog, testArchives, token, zipRead, zipTree } from './fsTestUtil';

/** ZIP stores DOS times (2 s resolution) - compare with that tolerance. */
function assertTimeClose(actual: number, expected: number, what: string): void {
    assert.ok(Math.abs(actual - expected) <= 2000, `${what}: ${new Date(actual).toISOString()} vs ${new Date(expected).toISOString()}`);
}

describe('fsops with archive:// (ZIP)', function () {
    this.timeout(30000);
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    const p = (rel: string) => path.join(tmp.dir, ...rel.split('/'));
    const uri = (rel: string) => vscode.Uri.file(p(rel));
    const archives = testArchives();
    const opts = (strategy: ConflictStrategy, ask?: TransferOptions['ask']): TransferOptions => ({
        strategy,
        archives,
        ask: ask ?? (async () => assert.fail('unexpected ask')),
    });
    const exists = (rel: string) =>
        fsp.stat(p(rel)).then(
            () => true,
            () => false,
        );

    beforeEach(async () => {
        tmp = await makeTempDir('tp-farch-');
    });
    afterEach(async () => {
        await tmp.cleanup();
    });

    describe('readAny / writeFileAny / createDirectoryAny', () => {
        it('work on local files', async () => {
            await createDirectoryAny(uri('a/b'));
            await writeFileAny(uri('a/b/f.txt'), Buffer.from('local'));
            const b = await readAny(uri('a/b/f.txt'));
            assert.ok(Buffer.isBuffer(b));
            assert.strictEqual(b.toString(), 'local');
            await writeFileAny(uri('a/b/f.txt'), Buffer.from('again'));
            assert.strictEqual((await readAny(uri('a/b/f.txt'))).toString(), 'again');
            // an existing folder is fine
            await createDirectoryAny(uri('a/b'));
        });
        it('work inside archives (written immediately outside a batch)', async () => {
            const root = await makeZip(uri('t.zip'), { 'x.txt': 'x' });
            await createDirectoryAny(vscode.Uri.joinPath(root, 'n1/n2'), archives);
            await writeFileAny(vscode.Uri.joinPath(root, 'n1/n2/f.txt'), Buffer.from('in zip'), archives);
            assert.strictEqual((await readAny(vscode.Uri.joinPath(root, 'n1/n2/f.txt'), archives)).toString(), 'in zip');
            assert.deepStrictEqual(await zipTree(uri('t.zip')), ['n1/', 'n1/n2/', 'n1/n2/f.txt', 'x.txt']);
            await writeFileAny(vscode.Uri.joinPath(root, 'x.txt'), Buffer.from('replaced'), archives);
            assert.strictEqual(await zipRead(uri('t.zip'), 'x.txt'), 'replaced');
        });
        it('creating a folder where a file exists in an archive fails', async () => {
            const root = await makeZip(uri('t.zip'), { 'x': 'file' });
            await rejects(createDirectoryAny(vscode.Uri.joinPath(root, 'x'), archives));
        });
        it('fail without an ArchiveManager', async () => {
            const root = await makeZip(uri('t.zip'), { 'x.txt': 'x' });
            const msg = /Archive support is not available/;
            assert.match((await rejects(readAny(vscode.Uri.joinPath(root, 'x.txt')))).message, msg);
            assert.match((await rejects(writeFileAny(vscode.Uri.joinPath(root, 'y.txt'), Buffer.from('')))).message, msg);
            assert.match((await rejects(createDirectoryAny(vscode.Uri.joinPath(root, 'd')))).message, msg);
        });
        it('readAny of a missing entry or folder rejects', async () => {
            const root = await makeZip(uri('t.zip'), { 'd/x.txt': 'x' });
            await rejects(readAny(vscode.Uri.joinPath(root, 'nope'), archives));
            await rejects(readAny(vscode.Uri.joinPath(root, 'd'), archives));
            await rejects(readAny(uri('missing.txt')));
        });
        it('writeFileAny to the archive root fails', async () => {
            const root = await makeZip(uri('t.zip'), { 'x.txt': 'x' });
            await rejects(writeFileAny(root, Buffer.from('x'), archives));
        });
    });

    describe('transfer file system -> archive', () => {
        it('copies a file into the archive root and keeps its modification time', async () => {
            await writeTree(tmp.dir, { 'f.txt': 'data' });
            const mtime = Date.UTC(2019, 5, 6, 7, 8, 10);
            await fsp.utimes(p('f.txt'), new Date(mtime), new Date(mtime));
            const root = await makeZip(uri('t.zip'), { 'old.txt': 'o' });
            const r = await transfer('copy', [uri('f.txt')], root, true, opts('ask'), progressLog().progress, token());
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            assert.deepStrictEqual(await zipTree(uri('t.zip')), ['f.txt', 'old.txt']);
            assert.strictEqual(await zipRead(uri('t.zip'), 'f.txt'), 'data');
            const st = await archives.stat(vscode.Uri.joinPath(root, 'f.txt'));
            assertTimeClose(st.mtime, mtime, 'entry time');
            assert.ok(await exists('f.txt'));
        });
        it('copies folders recursively into a subfolder of the archive', async () => {
            await writeTree(tmp.dir, { 'd/a.txt': 'A', 'd/sub/b.txt': 'B', 'd/empty/': '' });
            const root = await makeZip(uri('t.zip'), { 'in/': '' });
            await transfer('copy', [uri('d')], vscode.Uri.joinPath(root, 'in'), true, opts('ask'), progressLog().progress, token());
            assert.deepStrictEqual(await zipTree(uri('t.zip')), ['in/', 'in/d/', 'in/d/a.txt', 'in/d/empty/', 'in/d/sub/', 'in/d/sub/b.txt']);
            assert.strictEqual(await zipRead(uri('t.zip'), 'in/d/sub/b.txt'), 'B');
        });
        it('moves a file into an archive (source deleted)', async () => {
            await writeTree(tmp.dir, { 'f.txt': 'data' });
            const root = await makeZip(uri('t.zip'), {});
            await transfer('move', [uri('f.txt')], root, true, opts('ask'), progressLog().progress, token());
            assert.deepStrictEqual(await zipTree(uri('t.zip')), ['f.txt']);
            assert.strictEqual(await exists('f.txt'), false);
        });
        it('inside a batch the sources of a move are deleted only after the archive was written', async () => {
            await writeTree(tmp.dir, { 'd/a.txt': 'A', 'b.txt': 'B' });
            const root = await makeZip(uri('t.zip'), {});
            let duringBatch: string[] = [];
            await archives.batch(async () => {
                await transfer('move', [uri('d'), uri('b.txt')], root, true, opts('ask'), progressLog().progress, token());
                duringBatch = await readTree(tmp.dir);
                // not written yet
                assert.deepStrictEqual(await zipTree(uri('t.zip')), []);
            });
            assert.ok(duringBatch.includes('b.txt') && duringBatch.includes('d/a.txt'), duringBatch.join(','));
            assert.deepStrictEqual(await zipTree(uri('t.zip')), ['b.txt', 'd/', 'd/a.txt']);
            assert.deepStrictEqual(await readTree(tmp.dir), ['t.zip']);
        });
        it('handles conflicts in the archive: skip, overwrite, rename', async () => {
            await writeTree(tmp.dir, { 'src/a.txt': 'new' });
            const root = await makeZip(uri('t.zip'), { 'a.txt': 'old' });
            let r = await transfer('copy', [uri('src/a.txt')], root, true, opts('skip'), progressLog().progress, token());
            assert.deepStrictEqual(r, { done: 0, skipped: 1 });
            assert.strictEqual(await zipRead(uri('t.zip'), 'a.txt'), 'old');
            r = await transfer('copy', [uri('src/a.txt')], root, true, opts('rename'), progressLog().progress, token());
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            assert.deepStrictEqual(await zipTree(uri('t.zip')), ['a (1).txt', 'a.txt']);
            r = await transfer('copy', [uri('src/a.txt')], root, true, opts('overwrite'), progressLog().progress, token());
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            assert.strictEqual(await zipRead(uri('t.zip'), 'a.txt'), 'new');
        });
        it('asks with the stat of the archive entry', async () => {
            await writeTree(tmp.dir, { 'src/a.txt': 'new!' });
            const entryTime = Date.UTC(2001, 0, 1, 0, 0, 0);
            const root = await makeZip(uri('t.zip'), { 'a.txt': 'old' }, entryTime);
            let destStat: vscode.FileStat | undefined;
            await transfer(
                'copy',
                [uri('src/a.txt')],
                root,
                true,
                opts('ask', async c => {
                    destStat = c.destStat;
                    assert.strictEqual(c.dest.scheme, 'archive');
                    return { action: 'skip', all: false };
                }),
                progressLog().progress,
                token(),
            );
            assert.ok(destStat);
            assert.strictEqual(destStat.size, 3);
            assertTimeClose(destStat.mtime, entryTime, 'entry time');
        });
        it('overwriteNewer compares with the entry time', async () => {
            await writeTree(tmp.dir, { 'src/a.txt': 'new' });
            const root = await makeZip(uri('t.zip'), { 'a.txt': 'old' }, Date.UTC(2001, 0, 1));
            const r = await transfer('copy', [uri('src/a.txt')], root, true, opts('overwriteNewer'), progressLog().progress, token());
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            assert.strictEqual(await zipRead(uri('t.zip'), 'a.txt'), 'new');
        });
        it('merges a folder with an existing archive folder; move removes the emptied source', async () => {
            await writeTree(tmp.dir, { 'd/a.txt': 'A', 'd/s/b.txt': 'B' });
            const root = await makeZip(uri('t.zip'), { 'd/old.txt': 'O', 'd/s/': '' });
            const r = await transfer('move', [uri('d')], root, true, opts('ask'), progressLog().progress, token());
            assert.deepStrictEqual(r, { done: 2, skipped: 0 });
            assert.deepStrictEqual(await zipTree(uri('t.zip')), ['d/', 'd/a.txt', 'd/old.txt', 'd/s/', 'd/s/b.txt']);
            assert.deepStrictEqual(await readTree(tmp.dir), ['t.zip']);
        });
        it('merge + move inside a batch also removes the emptied source folders', async () => {
            await writeTree(tmp.dir, { 'd/a.txt': 'A', 'd/s/b.txt': 'B' });
            const root = await makeZip(uri('t.zip'), { 'd/s/': '' });
            await archives.batch(() => transfer('move', [uri('d')], root, true, opts('ask'), progressLog().progress, token()));
            assert.deepStrictEqual(await zipTree(uri('t.zip')), ['d/', 'd/a.txt', 'd/s/', 'd/s/b.txt']);
            assert.deepStrictEqual(await readTree(tmp.dir), ['t.zip']);
        });
        it('fails without an ArchiveManager', async () => {
            await writeTree(tmp.dir, { 'f.txt': 'x' });
            const root = await makeZip(uri('t.zip'), {});
            const e = await rejects(
                transfer('copy', [uri('f.txt')], root, true, { strategy: 'ask', ask: async () => undefined }, progressLog().progress, token()),
            );
            assert.match(e.message, /Archive support is not available/);
        });
        it('reports archive paths in the progress', async () => {
            const root = await makeZip(uri('t.zip'), { 'x.txt': 'x' });
            const log = progressLog();
            await transfer('copy', [vscode.Uri.joinPath(root, 'x.txt')], tmp.uri, true, opts('ask'), log.progress, token());
            assert.deepStrictEqual(log.messages, [displayPath(vscode.Uri.joinPath(root, 'x.txt'))]);
            assert.ok(log.messages[0].endsWith(' > /x.txt'));
        });
    });

    describe('transfer archive -> file system', () => {
        it('extracts a file and keeps the entry time', async () => {
            const mtime = Date.UTC(2015, 3, 4, 5, 6, 8);
            const root = await makeZip(uri('t.zip'), { 'in/x.txt': 'content' }, mtime);
            await fsp.mkdir(p('out'));
            const r = await transfer('copy', [vscode.Uri.joinPath(root, 'in/x.txt')], uri('out'), true, opts('ask'), progressLog().progress, token());
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            assert.strictEqual(await fsp.readFile(p('out/x.txt'), 'utf8'), 'content');
            assertTimeClose((await fsp.stat(p('out/x.txt'))).mtimeMs, mtime, 'file time');
            assert.deepStrictEqual(await zipTree(uri('t.zip')), ['in/', 'in/x.txt']);
        });
        it('extracts folders recursively', async () => {
            const root = await makeZip(uri('t.zip'), { 'd/a.txt': 'A', 'd/s/b.txt': 'B', 'd/e/': '' });
            await transfer('copy', [vscode.Uri.joinPath(root, 'd')], tmp.uri, true, opts('ask'), progressLog().progress, token());
            assert.deepStrictEqual(await readTree(p('d')), ['a.txt', 'e/', 's/', 's/b.txt']);
        });
        it('extracts to an exact name (intoDir false)', async () => {
            const root = await makeZip(uri('t.zip'), { 'x.txt': 'X' });
            await transfer('copy', [vscode.Uri.joinPath(root, 'x.txt')], uri('renamed.txt'), false, opts('ask'), progressLog().progress, token());
            assert.strictEqual(await fsp.readFile(p('renamed.txt'), 'utf8'), 'X');
        });
        it('moves out of the archive (entry deleted)', async () => {
            const root = await makeZip(uri('t.zip'), { 'd/a.txt': 'A', 'keep.txt': 'K' });
            await transfer('move', [vscode.Uri.joinPath(root, 'd')], tmp.uri, true, opts('ask'), progressLog().progress, token());
            assert.deepStrictEqual(await readTree(p('d')), ['a.txt']);
            assert.deepStrictEqual(await zipTree(uri('t.zip')), ['keep.txt']);
        });
        it('overwrite replaces an existing local file and an existing local folder is merged', async () => {
            await writeTree(tmp.dir, { 'x.txt': 'old', 'd/keep.txt': 'K', 'd/a.txt': 'old' });
            const root = await makeZip(uri('t.zip'), { 'x.txt': 'new', 'd/a.txt': 'new', 'd/b.txt': 'B' });
            const r = await transfer(
                'copy',
                [vscode.Uri.joinPath(root, 'x.txt'), vscode.Uri.joinPath(root, 'd')],
                tmp.uri,
                true,
                opts('overwrite'),
                progressLog().progress,
                token(),
            );
            assert.deepStrictEqual(r, { done: 3, skipped: 0 });
            assert.strictEqual(await fsp.readFile(p('x.txt'), 'utf8'), 'new');
            assert.deepStrictEqual(await readTree(p('d')), ['a.txt', 'b.txt', 'keep.txt']);
            assert.strictEqual(await fsp.readFile(p('d/a.txt'), 'utf8'), 'new');
        });
        it('overwriting a local folder with an archive file replaces the folder', async () => {
            await writeTree(tmp.dir, { 'x/inner.txt': 'I' });
            const root = await makeZip(uri('t.zip'), { 'x': 'file' });
            const r = await transfer('copy', [vscode.Uri.joinPath(root, 'x')], tmp.uri, true, opts('overwrite'), progressLog().progress, token());
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            assert.strictEqual(await fsp.readFile(p('x'), 'utf8'), 'file');
        });
        it('cancellation while extracting a folder stops at the next child', async () => {
            const root = await makeZip(uri('t.zip'), { 'd/1.txt': '1', 'd/2.txt': '2' });
            const cts = new vscode.CancellationTokenSource();
            const progress = {
                report(v: { message?: string }) {
                    // cancel as soon as the folder is announced, before its children are copied
                    if (v.message) {
                        cts.cancel();
                    }
                },
            };
            const e = await rejects(transfer('copy', [vscode.Uri.joinPath(root, 'd')], tmp.uri, true, opts('ask'), progress, cts.token));
            assert.strictEqual(e.message, 'Cancelled');
            assert.deepStrictEqual(await readTree(p('d')), []);
        });
    });

    describe('transfer inside and between archives', () => {
        it('copies inside the same archive', async () => {
            const root = await makeZip(uri('t.zip'), { 'a.txt': 'A', 'd/': '' });
            await transfer('copy', [vscode.Uri.joinPath(root, 'a.txt')], vscode.Uri.joinPath(root, 'd'), true, opts('ask'), progressLog().progress, token());
            assert.deepStrictEqual(await zipTree(uri('t.zip')), ['a.txt', 'd/', 'd/a.txt']);
        });
        it('moves (renames) inside the same archive', async () => {
            const root = await makeZip(uri('t.zip'), { 'a.txt': 'A', 'f/x': 'X' });
            await transfer('move', [vscode.Uri.joinPath(root, 'a.txt')], vscode.Uri.joinPath(root, 'b.txt'), false, opts('ask'), progressLog().progress, token());
            await transfer('move', [vscode.Uri.joinPath(root, 'f')], vscode.Uri.joinPath(root, 'g'), false, opts('ask'), progressLog().progress, token());
            assert.deepStrictEqual(await zipTree(uri('t.zip')), ['b.txt', 'g/', 'g/x']);
            assert.strictEqual(await zipRead(uri('t.zip'), 'g/x'), 'X');
        });
        it('move inside the same archive with overwrite replaces the target', async () => {
            const root = await makeZip(uri('t.zip'), { 'a.txt': 'A', 'b.txt': 'B' });
            await transfer('move', [vscode.Uri.joinPath(root, 'a.txt')], vscode.Uri.joinPath(root, 'b.txt'), false, opts('overwrite'), progressLog().progress, token());
            assert.deepStrictEqual(await zipTree(uri('t.zip')), ['b.txt']);
            assert.strictEqual(await zipRead(uri('t.zip'), 'b.txt'), 'A');
        });
        it('copies and moves between two archives', async () => {
            const a = await makeZip(uri('a.zip'), { 'x.txt': 'X', 'd/y.txt': 'Y' });
            const b = await makeZip(uri('b.zip'), { 'x.txt': 'old' });
            let r = await transfer('copy', [vscode.Uri.joinPath(a, 'x.txt')], b, true, opts('overwrite'), progressLog().progress, token());
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            assert.strictEqual(await zipRead(uri('b.zip'), 'x.txt'), 'X');
            r = await transfer('move', [vscode.Uri.joinPath(a, 'd')], b, true, opts('ask'), progressLog().progress, token());
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            assert.deepStrictEqual(await zipTree(uri('a.zip')), ['x.txt']);
            assert.deepStrictEqual(await zipTree(uri('b.zip')), ['d/', 'd/y.txt', 'x.txt']);
        });
        it('copying an archive entry onto itself fails', async () => {
            const root = await makeZip(uri('t.zip'), { 'a.txt': 'A' });
            const e = await rejects(transfer('copy', [vscode.Uri.joinPath(root, 'a.txt')], root, true, opts('overwrite'), progressLog().progress, token()));
            assert.match(e.message, /onto itself/);
        });
        it('copying an archive folder into its own subfolder fails', async () => {
            const root = await makeZip(uri('t.zip'), { 'd/s/x': 'x' });
            const e = await rejects(
                transfer('copy', [vscode.Uri.joinPath(root, 'd')], vscode.Uri.joinPath(root, 'd/s'), true, opts('ask'), progressLog().progress, token()),
            );
            assert.match(e.message, /into its own subfolder/);
        });
        it('archive paths are case-sensitive: a case-only difference is another entry', async () => {
            const root = await makeZip(uri('t.zip'), { 'a.txt': 'A' });
            const r = await transfer('copy', [vscode.Uri.joinPath(root, 'a.txt')], vscode.Uri.joinPath(root, 'A.txt'), false, opts('ask'), progressLog().progress, token());
            assert.deepStrictEqual(r, { done: 1, skipped: 0 });
            assert.deepStrictEqual(await zipTree(uri('t.zip')), ['A.txt', 'a.txt']);
        });
        it('an archive file itself can be copied into its own contents', async () => {
            // The .zip file is a file of the local file system, not a folder of the archive
            await writeTree(tmp.dir, {});
            const root = await makeZip(uri('t.zip'), { 'a.txt': 'A' });
            const size = (await fsp.stat(p('t.zip'))).size;
            await transfer('copy', [uri('t.zip')], root, true, opts('ask'), progressLog().progress, token());
            const tree = await zipTree(uri('t.zip'));
            assert.deepStrictEqual(tree, ['a.txt', 't.zip']);
            assert.ok(size > 0);
        });
    });

    describe('deleteItems in archives', () => {
        it('deletes files and folders recursively from an archive', async () => {
            const root = await makeZip(uri('t.zip'), { 'a.txt': 'A', 'd/s/x': 'X', 'keep': 'K' });
            const log = progressLog();
            await deleteItems([vscode.Uri.joinPath(root, 'a.txt'), vscode.Uri.joinPath(root, 'd')], false, log.progress, token(), archives);
            assert.deepStrictEqual(await zipTree(uri('t.zip')), ['keep']);
            assert.strictEqual(log.messages.length, 2);
            assert.ok(log.messages[1].endsWith(' > /d'));
        });
        it('the archive root cannot be deleted', async () => {
            const root = await makeZip(uri('t.zip'), { 'a.txt': 'A' });
            await rejects(deleteItems([root], false, progressLog().progress, token(), archives));
            assert.deepStrictEqual(await zipTree(uri('t.zip')), ['a.txt']);
        });
        it('fails for archives without an ArchiveManager', async () => {
            const root = await makeZip(uri('t.zip'), { 'a.txt': 'A' });
            const e = await rejects(deleteItems([vscode.Uri.joinPath(root, 'a.txt')], false, progressLog().progress, token()));
            assert.match(e.message, /Archive support is not available/);
        });
        it('a missing entry rejects', async () => {
            const root = await makeZip(uri('t.zip'), { 'a.txt': 'A' });
            await rejects(deleteItems([archiveUri(uri('t.zip'), '/nope')], false, progressLog().progress, token(), archives));
            assert.ok(root);
        });
    });
});
