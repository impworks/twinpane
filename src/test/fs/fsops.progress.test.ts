import * as assert from 'assert';
import * as vscode from 'vscode';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { deleteItems, measure, transfer, TransferOptions } from '../../fsops';
import { OpProgress, TaskUnit } from '../../tasks';
import { Cancelled } from '../../util';
import { makeTempDir, readTree, rejects, writeTree } from '../helpers';
import { token } from './fsTestUtil';

/** Records the amount of work an operation reports. */
function recorder(onAdvance?: (done: number) => void) {
    const r = {
        totals: [] as [number | undefined, TaskUnit][],
        done: 0,
        messages: [] as string[],
        progress: {
            report(v: { message?: string }) {
                if (v.message !== undefined) {
                    r.messages.push(v.message);
                }
            },
            total(amount: number | undefined, unit: TaskUnit) {
                r.totals.push([amount, unit]);
                r.done = 0;
            },
            advance(amount: number) {
                r.done += amount;
                onAdvance?.(r.done);
            },
        } as OpProgress,
    };
    return r;
}

const opts: TransferOptions = { strategy: 'overwrite', ask: async () => undefined };

describe('fsops: progress of operations', function () {
    this.timeout(30000);
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    const p = (rel: string) => path.join(tmp.dir, ...rel.split('/'));
    const uri = (rel: string) => vscode.Uri.file(p(rel));

    beforeEach(async () => {
        tmp = await makeTempDir('tp-progress-');
    });
    afterEach(async () => {
        await tmp.cleanup();
    });

    it('measure() adds up the file sizes of a tree', async () => {
        await writeTree(tmp.dir, { 'a.txt': 'AAA', 'd/b.txt': 'BB', 'd/e/c.txt': 'C', 'd/empty/': '' });
        assert.strictEqual(await measure([uri('a.txt'), uri('d')], token()), 6);
        assert.strictEqual(await measure([uri('missing')], token()), 0);
    });

    it('a copy reports its total in bytes and reaches it', async () => {
        await writeTree(tmp.dir, { 'src/a.txt': 'AAA', 'src/d/b.txt': 'BB', 'dst/': '' });
        const r = recorder();
        await transfer('copy', [uri('src/a.txt'), uri('src/d')], uri('dst'), true, opts, r.progress, token());
        assert.deepStrictEqual(r.totals, [
            [undefined, 'bytes'],
            [5, 'bytes'],
        ]);
        assert.strictEqual(r.done, 5);
        assert.ok(r.messages.includes('Counting...'));
    });

    it('skipped files count as done', async () => {
        await writeTree(tmp.dir, { 'src/a.txt': 'AAA', 'src/b.txt': 'BB', 'dst/a.txt': 'old' });
        const r = recorder();
        await transfer(
            'copy',
            [uri('src/a.txt'), uri('src/b.txt')],
            uri('dst'),
            true,
            { strategy: 'skip', ask: async () => undefined },
            r.progress,
            token(),
        );
        assert.strictEqual(r.done, 5);
        assert.strictEqual(await fsp.readFile(p('dst/a.txt'), 'utf8'), 'old');
    });

    it('a move on the same drive is a rename, counted in items', async () => {
        await writeTree(tmp.dir, { 'src/a.txt': 'A', 'src/b.txt': 'B', 'dst/': '' });
        const r = recorder();
        await transfer('move', [uri('src/a.txt'), uri('src/b.txt')], uri('dst'), true, opts, r.progress, token());
        assert.deepStrictEqual(r.totals, [[2, 'items']]);
        assert.strictEqual(r.done, 2);
        assert.deepStrictEqual(await readTree(p('dst')), ['a.txt', 'b.txt']);
    });

    it('a single renamed item has no total (indeterminate)', async () => {
        await writeTree(tmp.dir, { 'a.txt': 'A' });
        const r = recorder();
        await transfer('move', [uri('a.txt')], uri('b.txt'), false, opts, r.progress, token());
        assert.deepStrictEqual(r.totals, [[undefined, 'items']]);
    });

    it('a large file is copied as a stream: progress in steps, same content and time', async () => {
        const size = 9 * 1024 * 1024 + 123;
        const data = Buffer.alloc(size);
        for (let i = 0; i < size; i++) {
            data[i] = i % 251;
        }
        await fsp.writeFile(p('big.bin'), data);
        const mtime = new Date('2020-05-06T07:08:09Z');
        await fsp.utimes(p('big.bin'), mtime, mtime);
        await fsp.mkdir(p('dst'));
        const steps: number[] = [];
        const r = recorder(done => steps.push(done));
        await transfer('copy', [uri('big.bin')], uri('dst'), true, opts, r.progress, token());
        assert.strictEqual(r.done, size);
        assert.ok(steps.length > 2, `progress in steps (${steps.length})`);
        assert.ok((await fsp.readFile(p('dst/big.bin'))).equals(data));
        const st = await fsp.stat(p('dst/big.bin'));
        assert.strictEqual(Math.round(st.mtimeMs / 1000), Math.round(mtime.getTime() / 1000));
    });

    it('cancelling in the middle of a large file stops at once and removes the partial copy', async () => {
        await fsp.writeFile(p('big.bin'), Buffer.alloc(32 * 1024 * 1024, 7));
        await fsp.mkdir(p('dst'));
        const cts = new vscode.CancellationTokenSource();
        const r = recorder(done => {
            if (done >= 2 * 1024 * 1024) {
                cts.cancel();
            }
        });
        const e = await rejects(transfer('copy', [uri('big.bin')], uri('dst'), true, opts, r.progress, cts.token));
        assert.ok(e instanceof Cancelled, String(e));
        assert.ok(r.done < 32 * 1024 * 1024, 'stopped before the end');
        assert.deepStrictEqual(await readTree(p('dst')), []);
        assert.ok(await fsp.stat(p('big.bin')), 'source kept');
    });

    it('deleting permanently counts files and folders', async () => {
        await writeTree(tmp.dir, { 'd/a.txt': '', 'd/e/b.txt': '', 'c.txt': '' });
        const r = recorder();
        await deleteItems([uri('d'), uri('c.txt')], false, r.progress, token());
        // d, d/a.txt, d/e, d/e/b.txt, c.txt
        assert.deepStrictEqual(r.totals.at(-1), [5, 'items']);
        assert.strictEqual(r.done, 5);
        assert.deepStrictEqual(await readTree(tmp.dir), []);
    });

    it('cancelling a permanent delete stops inside a folder', async () => {
        const tree: Record<string, string> = {};
        for (let i = 0; i < 20; i++) {
            tree[`d/f${i}.txt`] = '';
        }
        await writeTree(tmp.dir, tree);
        const cts = new vscode.CancellationTokenSource();
        const r = recorder(done => {
            if (done === 3) {
                cts.cancel();
            }
        });
        await rejects(deleteItems([uri('d')], false, r.progress, cts.token));
        const left = await readTree(p('d'));
        assert.strictEqual(left.length, 17);
    });

    it('a read-only file is deleted permanently as well', async () => {
        await writeTree(tmp.dir, { 'ro.txt': 'x' });
        await fsp.chmod(p('ro.txt'), 0o444);
        await deleteItems([uri('ro.txt')], false, recorder().progress, token());
        assert.deepStrictEqual(await readTree(tmp.dir), []);
    });
});
