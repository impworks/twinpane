import * as assert from 'assert';
import * as vscode from 'vscode';
import { Task, TaskManager } from '../../tasks';
import { Cancelled } from '../../util';

const f = (p: string) => vscode.Uri.file(p);

describe('tasks', () => {
    let tasks: TaskManager;
    beforeEach(() => {
        tasks = new TaskManager();
    });
    afterEach(() => tasks.dispose());

    /** Starts a task that runs until the returned function is called. */
    function hold(spec: Parameters<TaskManager['run']>[0]): { task: Promise<Task>; finish: () => void; done: Promise<void> } {
        let finish!: () => void;
        let started!: (t: Task) => void;
        const task = new Promise<Task>(r => (started = r));
        const done = tasks.run(spec, t => {
            started(t);
            return new Promise<void>(r => (finish = r));
        });
        return { task, finish: () => finish(), done };
    }

    it('lists a task while it runs and announces start and end', async () => {
        let changes = 0;
        tasks.onDidChange(() => changes++);
        const h = hold({ title: 'Copy a.txt' });
        const t = await h.task;
        assert.deepStrictEqual(
            tasks.list().map(x => x.title),
            ['Copy a.txt'],
        );
        assert.strictEqual(changes, 1);
        h.finish();
        await h.done;
        assert.strictEqual(tasks.size, 0);
        assert.strictEqual(changes, 2);
        assert.ok(t);
    });

    it('removes a task that fails, and passes the error on', async () => {
        await assert.rejects(
            tasks.run({ title: 'x' }, async () => {
                throw new Error('boom');
            }),
            /boom/,
        );
        assert.strictEqual(tasks.size, 0);
    });

    it('cancel() cancels the token; check() throws Cancelled then', async () => {
        const h = hold({ title: 'x' });
        const t = await h.task;
        assert.doesNotThrow(() => t.check());
        tasks.cancel(t.id);
        assert.strictEqual(t.token.isCancellationRequested, true);
        assert.throws(() => t.check(), Cancelled);
        h.finish();
        await h.done;
    });

    it('blocks the locked items, everything inside them and the stubs', async () => {
        const h = hold({ title: 'x', locks: [f('/data/src')], stubs: [{ uri: f('/data/dst/new'), dir: true }] });
        const t = await h.task;
        assert.strictEqual(tasks.blocking(f('/data/src')), t);
        assert.strictEqual(tasks.blocking(f('/data/src/inner/file.txt')), t);
        assert.strictEqual(tasks.blocking(f('/data/dst/new')), t);
        assert.strictEqual(tasks.blocking(f('/data/dst/new/child')), t);
        assert.strictEqual(tasks.blocking(f('/data/srcx')), undefined);
        assert.strictEqual(tasks.blocking(f('/data')), undefined);
        h.finish();
        await h.done;
        assert.strictEqual(tasks.blocking(f('/data/src')), undefined);
    });

    it('folder(): blocked names, stubs of items that do not exist yet, or the whole folder', async () => {
        const h = hold({
            title: 'x',
            locks: [f('/d/a.txt'), f('/d/sub/deep.txt')],
            stubs: [
                { uri: f('/d/new.txt'), dir: false, size: 5 },
                { uri: f('/d/b.txt'), dir: false },
            ],
        });
        const t = await h.task;
        const listed = new Set(['a.txt', 'b.txt', 'sub']);
        const r = tasks.folder(f('/d'), n => (listed.has(n) ? n : undefined));
        assert.strictEqual(r.all, undefined);
        // deep.txt is not in this folder; b.txt exists, so it is blocked instead of a stub
        assert.deepStrictEqual(r.blocked, { 'a.txt': t.id, 'b.txt': t.id });
        assert.deepStrictEqual(r.stubs, [{ name: 'new.txt', dir: false, size: 5, task: t.id }]);
        // Inside a locked folder everything is blocked
        assert.strictEqual(tasks.folder(f('/d/a.txt/x'), () => undefined).all, t.id);
        h.finish();
        await h.done;
    });

    it('folder() uses the name as listed (case may differ)', async () => {
        const h = hold({ title: 'x', locks: [f('/d/readme.md')] });
        const t = await h.task;
        const r = tasks.folder(f('/d'), n => (n.toLowerCase() === 'readme.md' ? 'README.md' : undefined));
        assert.deepStrictEqual(r.blocked, { 'README.md': t.id });
        h.finish();
        await h.done;
    });

    it('view(): percent of a known total, none while unknown, and the speed of bytes', async () => {
        const h = hold({ title: 'Copy big' });
        const t = await h.task;
        t.report({ message: 'C:\\big.iso' });
        assert.strictEqual(t.view().percent, undefined);
        t.total(1000, 'bytes');
        assert.strictEqual(t.view(0).percent, 0);
        t.advance(250);
        const v = t.view(1000);
        assert.strictEqual(v.percent, 25);
        assert.strictEqual(v.detail, 'C:\\big.iso');
        // 250 bytes in 1 s
        assert.strictEqual(v.speed, 250);
        t.total(4, 'items');
        t.advance(1);
        const items = t.view(2000);
        assert.strictEqual(items.percent, 25);
        assert.strictEqual(items.speed, undefined, 'no speed for items');
        t.total(0, 'bytes');
        assert.strictEqual(t.view(3000).percent, 100);
        h.finish();
        await h.done;
    });

    it('dispose() cancels the running tasks', async () => {
        const h = hold({ title: 'x' });
        const t = await h.task;
        tasks.dispose();
        assert.strictEqual(t.cancelled, true);
        h.finish();
        await h.done;
        tasks = new TaskManager();
    });
});
