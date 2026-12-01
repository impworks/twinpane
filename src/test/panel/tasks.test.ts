import * as assert from 'assert';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { Cancelled } from '../../util';
import { makeTempDir, writeTree } from '../helpers';
import { closeCurrent, Dialog, PanelHarness, until } from './harness';

/* eslint-disable @typescript-eslint/no-explicit-any */

describe('panel: running operations (tasks)', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let h: PanelHarness;
    let L: string;
    let R: string;

    beforeEach(async () => {
        tmp = await makeTempDir('tp-panel-tasks-');
        L = vscode.Uri.file(path.join(tmp.dir, 'left')).fsPath;
        R = vscode.Uri.file(path.join(tmp.dir, 'right')).fsPath;
        await writeTree(tmp.dir, {
            'left/a.txt': 'AAA',
            'left/b.txt': 'BB',
            'left/c.md': 'C',
            'right/b.txt': 'old',
            'right/sub/': '',
        });
        h = await PanelHarness.open(vscode.Uri.file(L), vscode.Uri.file(R));
    });
    afterEach(async () => {
        await h.close();
        await closeCurrent();
        await tmp.cleanup();
    });

    const lastTasks = () => [...h.posted].reverse().find(m => m.type === 'tasks');
    const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');

    /**
     * Copies b.txt and c.md to the right pane; b.txt exists there, so the operation waits in
     * the conflict question, which `whileAsked` gets.
     */
    async function copyWithConflict(whileAsked: (d: Dialog) => Promise<void>): Promise<void> {
        await h.select(0, 'b.txt', ['b.txt', 'c.md']);
        await h.run(() => h.panel.copyOrMove('copy'), {}, whileAsked);
    }

    it('lists the task and shows its items as blocked, and the new ones as stubs', async () => {
        await copyWithConflict(async d => {
            assert.strictEqual(d.spec.title, 'Already exists');
            const m = lastTasks();
            assert.deepStrictEqual(
                m.tasks.map((t: any) => t.title),
                ['Copy 2 items'],
            );
            const id = m.tasks[0].id;
            // Sources, and the existing target
            assert.deepStrictEqual(m.panes[0].blocked, { 'b.txt': id, 'c.md': id });
            assert.deepStrictEqual(m.panes[1].blocked, { 'b.txt': id });
            assert.deepStrictEqual(
                m.panes[1].stubs.map((s: any) => [s.name, s.dir, s.size, s.task]),
                [['c.md', false, 1, id]],
            );
            assert.ok(m.panes[1].stubs[0].icon, 'stubs have an icon');
            await h.answer(d, 'overwrite');
        });
        const end = lastTasks();
        assert.deepStrictEqual(end.tasks, []);
        assert.deepStrictEqual(end.panes[0], { blocked: {}, stubs: [] });
        assert.strictEqual(read(R, 'b.txt'), 'BB');
        assert.strictEqual(read(R, 'c.md'), 'C');
    });

    it('blocked items cannot be used: no dialog, not opened', async () => {
        await copyWithConflict(async d => {
            const mark = h.mark();
            await h.select(0, 'c.md');
            await h.panel.rename();
            await h.panel.delete(true);
            await h.send({ type: 'activate', pane: 0, name: 'c.md' });
            // A selection that contains blocked items: only the others are used
            await h.select(0, 'a.txt', ['a.txt', 'c.md']);
            assert.deepStrictEqual(h.p.targetNames(0), ['a.txt']);
            assert.deepStrictEqual(h.since(mark, 'dialog'), []);
            assert.deepStrictEqual(h.opened, []);
            assert.ok(fs.existsSync(path.join(L, 'c.md')));
            await h.answer(d, 'skip');
        });
    });

    it('cancelTask stops the operation after the current item', async () => {
        await assert.rejects(
            copyWithConflict(async d => {
                const id = lastTasks().tasks[0].id;
                await h.send({ type: 'cancelTask', id });
                await h.answer(d, 'overwrite');
            }),
            (e: unknown) => e instanceof Cancelled,
        );
        // The answered item was copied, the next one not
        assert.strictEqual(read(R, 'b.txt'), 'BB');
        assert.ok(!fs.existsSync(path.join(R, 'c.md')));
        assert.deepStrictEqual(h.errors(), []);
        assert.deepStrictEqual(lastTasks().tasks, []);
    });

    it('the panes can be used meanwhile; a pane that moved on stays where it is', async () => {
        await copyWithConflict(async d => {
            await h.send({ type: 'activate', pane: 1, name: 'sub' });
            assert.strictEqual(h.path(1).fsPath.toLowerCase(), path.join(R, 'sub').toLowerCase());
            // The tasks of the new folder: none
            assert.deepStrictEqual(lastTasks().panes[1], { blocked: {}, stubs: [] });
            await h.answer(d, 'overwrite');
        });
        assert.strictEqual(h.path(1).fsPath.toLowerCase(), path.join(R, 'sub').toLowerCase());
        assert.strictEqual(h.listing(1).focus, undefined);
    });

    it('progress is sent twice a second while a task runs', async () => {
        await copyWithConflict(async d => {
            const mark = h.mark();
            await until(() => h.since(mark, 'tasks').length >= 2, 'two updates', 3000);
            await h.answer(d, 'skip');
        });
        const mark = h.mark();
        await new Promise(r => setTimeout(r, 700));
        assert.deepStrictEqual(h.since(mark, 'tasks'), [], 'no updates without tasks');
    });

    it('F10 opens the task list', async () => {
        const mark = h.mark();
        await vscode.commands.executeCommand('twinPane.tasks');
        assert.strictEqual(h.since(mark, 'showTasks').length, 1);
    });

    it('a later navigation wins over an earlier one that finishes late', async () => {
        const p = h.p;
        const sub = vscode.Uri.file(path.join(R, 'sub'));
        // Started first, but the second one starts before it has read the folder
        const first = p.navigate(1, vscode.Uri.file(L));
        const second = p.navigate(1, sub);
        await Promise.all([first, second]);
        assert.strictEqual(h.path(1).fsPath.toLowerCase(), sub.fsPath.toLowerCase());
        assert.strictEqual(h.listing(1).path.toLowerCase(), sub.fsPath.toLowerCase());
    });
});
