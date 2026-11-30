import * as assert from 'assert';
import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { makeTempDir, readTree, writeTree } from '../helpers';
import { closeCurrent, field, messages, PanelHarness, sleep } from './harness';

/* eslint-disable @typescript-eslint/no-explicit-any */

const same = (a: vscode.Uri, b: vscode.Uri) => a.toString().toLowerCase() === b.toString().toLowerCase();

describe('panel: file operations', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let h: PanelHarness;
    let L: string;
    let R: string;

    beforeEach(async () => {
        tmp = await makeTempDir('tp-panel-ops-');
        L = vscode.Uri.file(path.join(tmp.dir, 'left')).fsPath;
        R = vscode.Uri.file(path.join(tmp.dir, 'right')).fsPath;
        await writeTree(tmp.dir, {
            'left/a.txt': 'AAA',
            'left/b.txt': 'BB',
            'left/c.md': 'C',
            'left/dir/x.txt': 'X',
            'left/dir/deep/y.txt': 'Y',
            'right/': '',
        });
        h = await PanelHarness.open(vscode.Uri.file(L), vscode.Uri.file(R));
    });
    afterEach(async () => {
        await h.close();
        await closeCurrent();
        await tmp.cleanup();
    });

    const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
    const exists = (...p: string[]) => fs.existsSync(path.join(...p));

    describe('copy (F5)', () => {
        it('copies the item under the cursor into the other pane', async () => {
            await h.select(0, 'a.txt');
            const [d] = await h.run(() => h.panel.copyOrMove('copy'), {});
            assert.strictEqual(d.spec.title, 'Copy "a.txt"');
            const target = field(d.spec, 'target');
            assert.strictEqual(target.value, R);
            assert.strictEqual(target.required, true);
            assert.strictEqual(field(d.spec, 'conflict').value, 'ask');
            assert.deepStrictEqual(
                field(d.spec, 'conflict').options.map((o: any) => o.value),
                ['ask', 'skip', 'overwrite', 'overwriteNewer', 'rename'],
            );
            assert.strictEqual(field(d.spec, 'filter').disabled, true);
            assert.deepStrictEqual(
                d.spec.buttons.map((b: any) => b.id),
                ['ok', 'cancel'],
            );
            assert.strictEqual(d.spec.buttons[0].label, 'Copy');
            assert.strictEqual(read(R, 'a.txt'), 'AAA');
            assert.strictEqual(read(L, 'a.txt'), 'AAA');
            // The destination cursor goes to the new item, the source selection is cleared
            assert.strictEqual(h.listing(1).focus, 'a.txt');
            assert.ok(h.names(1).includes('a.txt'));
            assert.strictEqual(h.listing(0).clearSelection, true);
        });

        it('copies all selected items, folders recursively', async () => {
            await h.select(0, 'c.md', ['a.txt', 'dir']);
            const [d] = await h.run(() => h.panel.copyOrMove('copy'), {});
            assert.strictEqual(d.spec.title, 'Copy 2 items');
            assert.deepStrictEqual(await readTree(R), ['a.txt', 'dir/', 'dir/deep/', 'dir/deep/y.txt', 'dir/x.txt']);
        });

        it('keeps the modification time', async () => {
            const t = new Date(2020, 1, 2, 3, 4, 5);
            fs.utimesSync(path.join(L, 'a.txt'), t, t);
            await h.select(0, 'a.txt');
            await h.run(() => h.panel.copyOrMove('copy'), {});
            assert.strictEqual(Math.round(fs.statSync(path.join(R, 'a.txt')).mtimeMs / 1000), t.getTime() / 1000);
        });

        it('a single item gets exactly the typed name', async () => {
            await h.select(0, 'a.txt');
            await h.run(() => h.panel.copyOrMove('copy'), { values: { target: path.join(R, 'renamed.txt') } });
            assert.deepStrictEqual(await readTree(R), ['renamed.txt']);
            assert.strictEqual(h.listing(1).focus, 'renamed.txt');
        });

        it('a target ending with a slash is a folder that is created', async () => {
            await h.select(0, 'a.txt');
            await h.run(() => h.panel.copyOrMove('copy'), { values: { target: path.join(R, 'newdir') + '\\' } });
            assert.deepStrictEqual(await readTree(R), ['newdir/', 'newdir/a.txt']);
            // The new folder is focused in the destination pane? No: the cursor goes to the item in the folder it is in
            assert.strictEqual(h.listing(1).focus, undefined);
        });

        it('several items into a missing folder create it', async () => {
            await h.select(0, undefined, ['a.txt', 'b.txt']);
            await h.run(() => h.panel.copyOrMove('copy'), { values: { target: path.join(R, 'multi') } });
            assert.deepStrictEqual(await readTree(R), ['multi/', 'multi/a.txt', 'multi/b.txt']);
        });

        it('a relative target is relative to the source pane', async () => {
            await h.select(0, 'a.txt');
            await h.run(() => h.panel.copyOrMove('copy'), { values: { target: 'dir' } });
            assert.strictEqual(read(L, 'dir', 'a.txt'), 'AAA');
            assert.deepStrictEqual(await readTree(R), []);
        });

        it('Cancel and an empty target do nothing', async () => {
            await h.select(0, 'a.txt');
            await h.run(() => h.panel.copyOrMove('copy'), 'cancel');
            await h.run(() => h.panel.copyOrMove('copy'), { values: { target: '   ' } });
            assert.deepStrictEqual(await readTree(R), []);
        });

        it('shows no dialog without items (cursor on "..")', async () => {
            await h.select(0, '..');
            const mark = h.mark();
            await h.panel.copyOrMove('copy');
            await h.panel.copyOrMove('move');
            assert.deepStrictEqual(h.since(mark), []);
        });

        it('copying an item onto itself fails, and both panes are refreshed anyway', async () => {
            await h.select(0, 'a.txt');
            const mark = h.mark();
            await assert.rejects(
                h.run(() => h.panel.copyOrMove('copy'), { values: { target: L } }),
                /Cannot copy .*a\.txt" onto itself/,
            );
            assert.strictEqual(h.since(mark, 'listing').length, 2);
        });

        it('copying a folder into its own subfolder fails', async () => {
            await h.select(0, 'dir');
            await assert.rejects(
                h.run(() => h.panel.copyOrMove('copy'), { values: { target: path.join(L, 'dir', 'deep') } }),
                /into its own subfolder/,
            );
            assert.deepStrictEqual(fs.readdirSync(path.join(L, 'dir', 'deep')), ['y.txt']);
        });

        it('copies from the right pane to the left one when it is active', async () => {
            fs.writeFileSync(path.join(R, 'r.txt'), 'R');
            await h.panel.refreshAll();
            await h.select(1, 'r.txt');
            const [d] = await h.run(() => h.panel.copyOrMove('copy'), {});
            assert.strictEqual(field(d.spec, 'target').value, L);
            assert.strictEqual(read(L, 'r.txt'), 'R');
            assert.strictEqual(h.listing(0).focus, 'r.txt');
        });
    });

    describe('conflicts', () => {
        beforeEach(async () => {
            await writeTree(R, { 'a.txt': 'old-a', 'b.txt': 'old-b' });
            const old = new Date(2001, 0, 1);
            fs.utimesSync(path.join(R, 'a.txt'), old, old);
            fs.utimesSync(path.join(R, 'b.txt'), old, old);
            await h.panel.refreshAll();
        });

        it('asks per file; Overwrite and Skip', async () => {
            await h.select(0, undefined, ['a.txt', 'b.txt']);
            const dialogs = await h.run(
                () => h.panel.copyOrMove('copy'),
                {},
                { button: 'overwrite' },
                { button: 'skip' },
            );
            const c = dialogs[1].spec;
            assert.strictEqual(c.title, 'Already exists');
            assert.strictEqual(messages(c)[0], path.join(R, 'a.txt'));
            const info = c.fields.find((f: any) => f.kind === 'info');
            assert.strictEqual(info.rows[0][0], 'New');
            assert.ok(/^3 B, \d{4}-/.test(info.rows[0][1]), info.rows[0][1]);
            assert.ok(info.rows[0][1].endsWith('(newer)'), 'the new file is newer');
            assert.strictEqual(info.rows[1][0], 'Existing');
            assert.ok(info.rows[1][1].startsWith('5 B, 2001-01-01'), info.rows[1][1]);
            assert.ok(!info.rows[1][1].includes('newer'));
            assert.deepStrictEqual(
                c.buttons.map((b: any) => b.id),
                ['overwrite', 'skip', 'rename', 'cancel'],
            );
            assert.strictEqual(read(R, 'a.txt'), 'AAA');
            assert.strictEqual(read(R, 'b.txt'), 'old-b');
        });

        it('"Apply to all" answers the remaining conflicts', async () => {
            await h.select(0, undefined, ['a.txt', 'b.txt']);
            await h.run(() => h.panel.copyOrMove('copy'), {}, { button: 'rename', values: { all: true } });
            assert.deepStrictEqual(await readTree(R), ['a (1).txt', 'a.txt', 'b (1).txt', 'b.txt']);
            assert.strictEqual(read(R, 'a (1).txt'), 'AAA');
            assert.strictEqual(read(R, 'a.txt'), 'old-a');
        });

        it('Cancel in the conflict dialog stops the operation without an error', async () => {
            await h.select(0, undefined, ['a.txt', 'b.txt']);
            await h.run(() => h.panel.copyOrMove('copy'), {}, 'cancel').catch(e => {
                assert.strictEqual(e.message, 'Cancelled');
            });
            assert.strictEqual(read(R, 'a.txt'), 'old-a');
            assert.strictEqual(read(R, 'b.txt'), 'old-b');
        });

        for (const [strategy, expectA] of [
            ['overwrite', 'AAA'],
            ['skip', 'old-a'],
            ['overwriteNewer', 'AAA'],
        ] as const) {
            it(`strategy "${strategy}" from the copy dialog needs no further question`, async () => {
                await h.select(0, 'a.txt');
                await h.run(() => h.panel.copyOrMove('copy'), { values: { conflict: strategy } });
                assert.strictEqual(read(R, 'a.txt'), expectA);
            });
        }

        it('strategy "overwriteNewer" keeps a newer existing file', async () => {
            const future = new Date(Date.now() + 86_400_000);
            fs.utimesSync(path.join(R, 'a.txt'), future, future);
            await h.select(0, 'a.txt');
            await h.run(() => h.panel.copyOrMove('copy'), { values: { conflict: 'overwriteNewer' } });
            assert.strictEqual(read(R, 'a.txt'), 'old-a');
        });

        it('strategy "rename" appends a number', async () => {
            await h.select(0, 'a.txt');
            await h.run(() => h.panel.copyOrMove('copy'), { values: { conflict: 'rename' } });
            assert.strictEqual(read(R, 'a (1).txt'), 'AAA');
        });

        it('an empty strategy means "ask"', async () => {
            await h.select(0, 'a.txt');
            await h.run(() => h.panel.copyOrMove('copy'), { values: { conflict: '' } }, { button: 'skip' });
            assert.strictEqual(read(R, 'a.txt'), 'old-a');
        });

        it('folders are merged', async () => {
            await writeTree(R, { 'dir/other.txt': 'o', 'dir/x.txt': 'old-x' });
            await h.select(0, 'dir');
            await h.run(() => h.panel.copyOrMove('copy'), {}, { button: 'overwrite' });
            assert.deepStrictEqual(await readTree(path.join(R, 'dir')), ['deep/', 'deep/y.txt', 'other.txt', 'x.txt']);
            assert.strictEqual(read(R, 'dir', 'x.txt'), 'X');
        });
    });

    describe('move (F6)', () => {
        it('moves items and removes the sources', async () => {
            await h.select(0, 'b.txt', ['a.txt', 'dir']);
            const [d] = await h.run(() => h.panel.copyOrMove('move'), {});
            assert.strictEqual(d.spec.title, 'Move 2 items');
            assert.strictEqual(d.spec.buttons[0].label, 'Move');
            assert.deepStrictEqual(await readTree(R), ['a.txt', 'dir/', 'dir/deep/', 'dir/deep/y.txt', 'dir/x.txt']);
            assert.deepStrictEqual(await readTree(L), ['b.txt', 'c.md']);
            assert.deepStrictEqual(h.names(0), ['b.txt', 'c.md']);
        });

        it('a skipped file keeps its folder in the source', async () => {
            await writeTree(R, { 'dir/x.txt': 'old' });
            await h.select(0, 'dir');
            await h.run(() => h.panel.copyOrMove('move'), {}, { button: 'skip' });
            assert.deepStrictEqual(await readTree(path.join(L, 'dir')), ['x.txt']);
            assert.strictEqual(read(R, 'dir', 'x.txt'), 'old');
            assert.strictEqual(read(R, 'dir', 'deep', 'y.txt'), 'Y');
        });

        it('moving to a new name renames', async () => {
            await h.select(0, 'a.txt');
            await h.run(() => h.panel.copyOrMove('move'), { values: { target: 'moved.txt' } });
            assert.ok(!exists(L, 'a.txt'));
            assert.strictEqual(read(L, 'moved.txt'), 'AAA');
        });
    });

    describe('rename (Shift+F6)', () => {
        it('preselects the name without extension and renames', async () => {
            await h.select(0, 'a.txt');
            const [d] = await h.run(() => h.panel.rename(), { values: { name: 'z.txt' } });
            assert.strictEqual(d.spec.title, 'Rename "a.txt"');
            const f = field(d.spec, 'name');
            assert.strictEqual(f.value, 'a.txt');
            assert.deepStrictEqual(f.select, [0, 1]);
            assert.ok(!exists(L, 'a.txt'));
            assert.strictEqual(read(L, 'z.txt'), 'AAA');
            assert.strictEqual(h.listing(0).focus, 'z.txt');
        });

        it('selects the whole name of dot files and names without extension', async () => {
            await writeTree(L, { '.env': 'e' });
            await h.panel.refreshAll();
            await h.select(0, '.env');
            const [d] = await h.run(() => h.panel.rename(), 'cancel');
            assert.deepStrictEqual(field(d.spec, 'name').select, [0, 4]);
            await h.select(0, 'dir');
            const [d2] = await h.run(() => h.panel.rename(), 'cancel');
            assert.deepStrictEqual(field(d2.spec, 'name').select, [0, 3]);
        });

        it('the same name, an empty name or Cancel change nothing', async () => {
            await h.select(0, 'a.txt');
            const mark = h.mark();
            await h.run(() => h.panel.rename(), {});
            await h.run(() => h.panel.rename(), { values: { name: '  ' } });
            await h.run(() => h.panel.rename(), 'cancel');
            assert.deepStrictEqual(h.since(mark, 'listing'), []);
            assert.ok(exists(L, 'a.txt'));
        });

        it('changes only the case of a name', async () => {
            await h.select(0, 'a.txt');
            await h.run(() => h.panel.rename(), { values: { name: 'A.TXT' } });
            assert.ok(fs.readdirSync(L).includes('A.TXT'));
            assert.ok(!fs.readdirSync(L).includes('a.txt'));
        });

        it('a relative path moves the item into a subfolder', async () => {
            await h.select(0, 'a.txt');
            await h.run(() => h.panel.rename(), { values: { name: 'dir\\a2.txt' } });
            assert.strictEqual(read(L, 'dir', 'a2.txt'), 'AAA');
        });

        it('an existing name asks; Skip keeps both', async () => {
            await h.select(0, 'a.txt');
            const dialogs = await h.run(() => h.panel.rename(), { values: { name: 'b.txt' } }, { button: 'skip' });
            assert.strictEqual(dialogs[1].spec.title, 'Already exists');
            assert.strictEqual(read(L, 'a.txt'), 'AAA');
            assert.strictEqual(read(L, 'b.txt'), 'BB');
        });

        it('does nothing without an item under the cursor', async () => {
            await h.select(0, '..');
            const mark = h.mark();
            await h.panel.rename();
            assert.deepStrictEqual(h.since(mark), []);
        });
    });

    describe('mkdir (F7)', () => {
        it('creates a folder and puts the cursor on it', async () => {
            const [d] = await h.run(() => h.panel.mkdir(), { values: { name: ' new ' } });
            assert.strictEqual(d.spec.title, 'Create folder');
            assert.strictEqual(messages(d.spec)[0], L);
            assert.ok(fs.statSync(path.join(L, 'new')).isDirectory());
            assert.strictEqual(h.listing(0).focus, 'new');
            assert.strictEqual(h.listing(1).pane, 1);
        });

        it('creates nested folders with / or \\ and focuses the first one', async () => {
            await h.run(() => h.panel.mkdir(), { values: { name: 'n1/n2\\n3' } });
            assert.ok(fs.statSync(path.join(L, 'n1', 'n2', 'n3')).isDirectory());
            assert.strictEqual(h.listing(0).focus, 'n1');
        });

        it('creates the folder in the active pane', async () => {
            await h.select(1, undefined);
            await h.run(() => h.panel.mkdir(), { values: { name: 'rightdir' } });
            assert.ok(fs.statSync(path.join(R, 'rightdir')).isDirectory());
        });

        it('an existing folder is fine', async () => {
            await h.run(() => h.panel.mkdir(), { values: { name: 'dir' } });
            assert.ok(exists(L, 'dir', 'x.txt'));
        });

        it('fails if a file of that name exists', async () => {
            await assert.rejects(h.run(() => h.panel.mkdir(), { values: { name: 'a.txt' } }));
            assert.strictEqual(read(L, 'a.txt'), 'AAA');
        });

        it('Cancel and an empty name do nothing', async () => {
            const before = await readTree(L);
            await h.run(() => h.panel.mkdir(), 'cancel');
            await h.run(() => h.panel.mkdir(), { values: { name: '' } });
            assert.deepStrictEqual(await readTree(L), before);
        });
    });

    describe('delete (F8 / Shift+Del)', () => {
        it('deletes permanently after confirmation', async () => {
            await h.select(0, 'a.txt');
            const [d] = await h.run(() => h.panel.delete(true), {});
            assert.strictEqual(d.spec.title, 'Delete permanently');
            assert.deepStrictEqual(messages(d.spec), ['Delete "a.txt"?', 'This cannot be undone.']);
            assert.deepStrictEqual(d.spec.buttons[0], { id: 'ok', label: 'Delete', primary: true, danger: true });
            assert.ok(!exists(L, 'a.txt'));
            assert.strictEqual(h.listing(0).clearSelection, true);
            assert.ok(!h.names(0).includes('a.txt'));
        });

        it('deletes selected folders recursively', async () => {
            await h.select(0, 'a.txt', ['dir', 'b.txt']);
            const [d] = await h.run(() => h.panel.delete(true), {});
            const msgs = messages(d.spec);
            assert.strictEqual(msgs[0], 'Delete 2 items?');
            assert.strictEqual(msgs[1], 'dir\nb.txt');
            assert.deepStrictEqual(await readTree(L), ['a.txt', 'c.md']);
        });

        it('lists at most 8 names', async () => {
            const names = Array.from({ length: 11 }, (_, i) => `f${String(i).padStart(2, '0')}.txt`);
            await writeTree(L, Object.fromEntries(names.map(n => [n, n])));
            await h.panel.refreshAll();
            await h.select(0, undefined, names);
            const [d] = await h.run(() => h.panel.delete(true), 'cancel');
            const list = messages(d.spec)[1].split('\n');
            assert.strictEqual(list.length, 9);
            assert.strictEqual(list[8], '... and 3 more');
            assert.ok(names.every(n => exists(L, n)));
        });

        it('Cancel keeps everything', async () => {
            await h.select(0, 'dir');
            await h.run(() => h.panel.delete(true), 'cancel');
            assert.ok(exists(L, 'dir', 'deep', 'y.txt'));
        });

        it('F8 on local files offers the Recycle Bin', async () => {
            // Only the dialog is checked; the files are not really moved to the Recycle Bin
            await h.select(0, 'a.txt');
            const [d] = await h.run(() => h.panel.delete(false), 'cancel');
            assert.strictEqual(d.spec.title, 'Move to Recycle Bin');
            assert.strictEqual(messages(d.spec)[1], 'Items will be moved to the Recycle Bin / Trash.');
            assert.deepStrictEqual(d.spec.buttons[0], { id: 'ok', label: 'Move to Trash', primary: true, danger: false });
            assert.ok(exists(L, 'a.txt'));
        });

        it('does nothing without items', async () => {
            await h.select(0, undefined);
            const mark = h.mark();
            await h.panel.delete(true);
            assert.deepStrictEqual(h.since(mark), []);
        });

        it('twinPane.deletePermanently runs on the active pane', async () => {
            fs.writeFileSync(path.join(R, 'gone.txt'), 'g');
            await h.panel.refreshAll();
            await h.select(1, 'gone.txt');
            await h.run(() => vscode.commands.executeCommand('twinPane.deletePermanently') as Promise<unknown>, {});
            assert.ok(!exists(R, 'gone.txt'));
            assert.ok(exists(L, 'a.txt'));
        });
    });

    describe('create file (Shift+F4)', () => {
        it('creates an empty file and opens it in an editor', async () => {
            const [d] = await h.run(() => h.panel.createFile(), { values: { name: 'new.txt' } });
            assert.strictEqual(d.spec.title, 'Create file');
            assert.strictEqual(messages(d.spec)[0], L);
            assert.strictEqual(read(L, 'new.txt'), '');
            assert.strictEqual(h.listing(0).focus, 'new.txt');
            const ed = vscode.window.activeTextEditor;
            assert.ok(ed);
            assert.strictEqual(ed.document.uri.fsPath.toLowerCase(), path.join(L, 'new.txt').toLowerCase());
        });

        it('creates missing parent folders', async () => {
            await h.run(() => h.panel.createFile(), { values: { name: 'p/q/r.txt' } });
            assert.strictEqual(read(L, 'p', 'q', 'r.txt'), '');
            assert.strictEqual(h.listing(0).focus, 'p');
        });

        it('opens an existing file without changing it', async () => {
            await h.run(() => h.panel.createFile(), { values: { name: 'a.txt' } });
            assert.strictEqual(read(L, 'a.txt'), 'AAA');
            assert.strictEqual(vscode.window.activeTextEditor?.document.getText(), 'AAA');
        });

        it('fails for a folder', async () => {
            await assert.rejects(h.run(() => h.panel.createFile(), { values: { name: 'dir' } }), /is a folder/);
        });

        it('Cancel and an empty name do nothing', async () => {
            const before = await readTree(L);
            await h.run(() => h.panel.createFile(), 'cancel');
            await h.run(() => h.panel.createFile(), { values: { name: ' ' } });
            assert.deepStrictEqual(await readTree(L), before);
            assert.strictEqual(vscode.window.activeTextEditor, undefined);
        });
    });

    describe('edit (F4)', () => {
        it('opens the file under the cursor in an editor', async () => {
            await h.select(0, 'c.md');
            await h.panel.edit();
            const ed = vscode.window.activeTextEditor;
            assert.ok(ed);
            assert.strictEqual(ed.document.uri.fsPath.toLowerCase(), path.join(L, 'c.md').toLowerCase());
        });

        it('does nothing for folders, ".." and an empty cursor', async () => {
            for (const c of ['dir', '..', undefined]) {
                await h.select(0, c);
                await h.panel.edit();
            }
            await sleep(50);
            assert.strictEqual(vscode.window.activeTextEditor, undefined);
        });
    });

    describe('link (Alt+F6)', () => {
        it('creates a hard link to a file by default', async () => {
            await h.select(0, 'a.txt');
            const [d] = await h.run(() => h.panel.link(), {});
            assert.strictEqual(d.spec.title, 'Create link to "a.txt"');
            assert.strictEqual(field(d.spec, 'type').value, 'hardlink');
            assert.strictEqual(field(d.spec, 'target').value, R);
            const a = fs.statSync(path.join(L, 'a.txt'));
            const b = fs.statSync(path.join(R, 'a.txt'));
            assert.strictEqual(a.ino, b.ino);
            assert.strictEqual(a.nlink, 2);
            assert.strictEqual(h.listing(1).focus, 'a.txt');
        });

        it('defaults to a junction (Windows) or symbolic link for folders only', async () => {
            const win = process.platform === 'win32';
            await h.select(0, undefined, ['dir']);
            const [d] = await h.run(() => h.panel.link(), {});
            assert.strictEqual(field(d.spec, 'type').value, win ? 'junction' : 'symlink');
            assert.deepStrictEqual(
                (field(d.spec, 'type') as { options: { value: string }[] }).options.map(o => o.value),
                win ? ['hardlink', 'junction', 'symlink'] : ['hardlink', 'symlink'],
            );
            assert.ok(fs.lstatSync(path.join(R, 'dir')).isSymbolicLink());
            assert.strictEqual(read(R, 'dir', 'x.txt'), 'X');
            // Remove the link before the cleanup, so the target folder is not touched
            (win ? fs.rmdirSync : fs.unlinkSync)(path.join(R, 'dir'));
            assert.ok(exists(L, 'dir', 'x.txt'));
        });

        it('several items: plural title, links go into the target folder', async () => {
            await h.select(0, undefined, ['a.txt', 'b.txt']);
            const [d] = await h.run(() => h.panel.link(), { values: { target: path.join(R, 'links') } });
            assert.strictEqual(d.spec.title, 'Create links to 2 items');
            assert.deepStrictEqual(await readTree(R), ['links/', 'links/a.txt', 'links/b.txt']);
        });

        it('rejects a link type that does not fit before creating anything', async () => {
            await h.select(0, undefined, ['a.txt', 'dir']);
            await assert.rejects(
                h.run(() => h.panel.link(), {}),
                /"dir": Hard links can only be created for files\./,
            );
            await assert.rejects(
                h.run(() => h.panel.link(), { values: { type: 'junction' } }),
                /"a\.txt": Directory junctions can only be created for folders\./,
            );
            assert.deepStrictEqual(await readTree(R), []);
        });

        it('Cancel and an empty target do nothing; no items, no dialog', async () => {
            await h.select(0, 'a.txt');
            await h.run(() => h.panel.link(), 'cancel');
            await h.run(() => h.panel.link(), { values: { target: '' } });
            assert.deepStrictEqual(await readTree(R), []);
            await h.select(0, '..');
            const mark = h.mark();
            await h.panel.link();
            assert.deepStrictEqual(h.since(mark), []);
        });

        it('an existing target asks like a copy conflict', async () => {
            fs.writeFileSync(path.join(R, 'a.txt'), 'old');
            await h.panel.refreshAll();
            await h.select(0, 'a.txt');
            const dialogs = await h.run(() => h.panel.link(), {}, { button: 'skip' });
            assert.strictEqual(dialogs[1].spec.title, 'Already exists');
            assert.strictEqual(read(R, 'a.txt'), 'old');
        });
    });

    // Regression: refreshing the other pane after its folder was deleted (or moved away) used to
    // report "Cannot read ...: ENOENT" and keep the stale listing.
    it('deleting the folder shown in the other pane moves that pane to the parent folder without an error', async () => {
        await h.close();
        h = await PanelHarness.open(vscode.Uri.file(L), vscode.Uri.file(path.join(L, 'dir')));
        await h.select(0, 'dir');
        await h.run(() => h.panel.delete(true), {});
        assert.ok(!exists(L, 'dir'));
        assert.deepStrictEqual(h.errors(), []);
        assert.ok(same(h.path(1), vscode.Uri.file(L)));
    });
    it('moving away the folder shown in the other pane moves that pane to the parent folder', async () => {
        await h.close();
        h = await PanelHarness.open(vscode.Uri.file(L), vscode.Uri.file(path.join(L, 'dir')));
        await h.select(0, 'dir');
        await h.run(() => h.panel.copyOrMove('move'), { values: { target: R } });
        assert.ok(exists(R, 'dir', 'x.txt'));
        assert.deepStrictEqual(h.errors(), []);
        assert.ok(same(h.path(1), vscode.Uri.file(L)));
    });
    it('a pane showing a subfolder of the deleted folder goes to the nearest existing parent', async () => {
        await h.close();
        h = await PanelHarness.open(vscode.Uri.file(L), vscode.Uri.file(path.join(L, 'dir', 'deep')));
        await h.select(0, 'dir');
        await h.run(() => h.panel.delete(true), {});
        assert.deepStrictEqual(h.errors(), []);
        assert.ok(same(h.path(1), vscode.Uri.file(L)));
        assert.ok(h.names(1).includes('a.txt'));
    });
    it('a folder that exists but cannot be read still reports the error and the pane stays', async function () {
        const locked = path.join(L, 'dir');
        const user = os.userInfo().username;
        if (process.platform === 'win32') {
            cp.execFileSync('icacls', [locked, '/deny', `${user}:(RD)`], { stdio: 'ignore' });
        } else if (process.getuid?.() === 0) {
            this.skip();
        } else {
            fs.chmodSync(locked, 0o000);
        }
        try {
            // Opening the panel there would fall back to the home folder, so put the pane there directly
            h.p.paths[1] = vscode.Uri.file(locked);
            const mark = h.mark();
            await h.panel.refreshAll();
            assert.strictEqual(h.errors().length, 1, JSON.stringify(h.errors()));
            assert.ok(h.errors()[0].startsWith('Cannot read'), h.errors()[0]);
            assert.ok(same(h.path(1), vscode.Uri.file(locked)));
            assert.deepStrictEqual(h.since(mark, 'listing').filter((m: any) => m.pane === 1), []);
        } finally {
            if (process.platform === 'win32') {
                cp.execFileSync('icacls', [locked, '/remove:d', user], { stdio: 'ignore' });
            } else {
                fs.chmodSync(locked, 0o755);
            }
        }
    });
    it('operations in one pane refresh the other pane showing the same folder', async () => {
        await h.close();
        h = await PanelHarness.open(vscode.Uri.file(L), vscode.Uri.file(L));
        await h.select(0, 'a.txt');
        await h.run(() => h.panel.delete(true), {});
        assert.ok(!h.names(1).includes('a.txt'));
        assert.ok(same(h.path(1), vscode.Uri.file(L)));
    });
});
