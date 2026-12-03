// Filters in the panel: the Filters tab of the settings, the filter picker of copy / move,
// "Edit filters..." from the picker, and delete by filter (Alt+F8).
import * as assert from 'assert';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { makeTempDir, readTree, writeTree } from '../helpers';
import { closeCurrent, field, globalState, messages, PanelHarness, until } from './harness';
import type { FileFilter } from '../../filters';

/* eslint-disable @typescript-eslint/no-explicit-any */

function filter(props: Partial<FileFilter>): FileFilter {
    return { id: 'f', name: 'f', files: true, dirs: true, mask: '', dateKind: 'write', attrs: {}, ...props };
}

const TMP = filter({ id: 'tmp', name: 'Temporary', mask: '*.tmp;*.bak', dirs: false });
const BIN = filter({ id: 'bin', name: 'build output', mask: 'bin;obj', files: false });
const sel = (include: string[], exclude: string[] = []) => JSON.stringify({ include, exclude });

describe('panel: filters', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let h: PanelHarness;
    let L: string;
    let R: string;

    beforeEach(async () => {
        tmp = await makeTempDir('tp-panel-filters-');
        L = path.join(tmp.dir, 'left');
        R = path.join(tmp.dir, 'right');
        await writeTree(tmp.dir, {
            'left/proj/a.txt': 'A',
            'left/proj/b.tmp': 'B',
            'left/proj/bin/c.dll': 'C',
            'left/proj/src/d.txt': 'D',
            'left/proj/src/e.bak': 'E',
            'left/old.tmp': 'O',
            'right/': '',
        });
        h = await PanelHarness.open(vscode.Uri.file(L), vscode.Uri.file(R));
        h.p.setFilters([TMP, BIN]);
    });
    afterEach(async () => {
        h.p.setFilters([]);
        await h.close();
        await closeCurrent();
        await tmp.cleanup();
    });

    const stored = () => globalState(h).get<any[]>('twinPane.filters') ?? [];

    describe('settings tab', () => {
        it('lists the filters alphabetically by name', async () => {
            const [d] = await h.run(() => h.panel.settings({ tab: 'filters' }), 'cancel');
            const tabs = d.spec.fields.find((f: any) => f.kind === 'tabs');
            assert.strictEqual(tabs.active, 'filters');
            const list = field(d.spec, 'filters');
            assert.strictEqual(list.kind, 'list');
            assert.deepStrictEqual(
                list.items.map((i: any) => i.label),
                ['build output', 'Temporary'],
            );
            assert.ok(list.items.every((i: any) => i.description === undefined));
            assert.deepStrictEqual(
                list.itemActions.map((a: any) => a.id),
                ['edit', 'delete'],
            );
        });

        it('adds a filter, asking again while the input is invalid', async () => {
            const pending = h.panel.settings({ tab: 'filters' });
            const d = await h.nextDialog(15000);
            const action = h.send({ type: 'dialogAction', id: d.id, field: 'filters', action: 'add' });

            const add = await h.nextDialog();
            assert.strictEqual(add.spec.title, 'Add filter');
            assert.strictEqual(field(add.spec, 'files').value, true);
            assert.strictEqual(field(add.spec, 'dirs').value, true);
            assert.deepStrictEqual(field(add.spec, 'minSize').when, [{ id: 'files', in: [true] }]);
            assert.strictEqual(field(add.spec, 'dateKind').value, 'write');
            if (process.platform === 'win32') {
                const hidden = field(add.spec, 'attr.hidden');
                assert.strictEqual(hidden.value, 'mixed');
                assert.strictEqual(hidden.tristate, true);
            }
            // Neither files nor folders
            await h.answer(add, 'ok', { name: 'Logs', files: false, dirs: false, mask: '*.log' });
            const again = await h.nextDialog();
            assert.ok(messages(again.spec).some(m => /Files.*Folders/.test(m)), messages(again.spec).join('|'));
            assert.strictEqual(field(again.spec, 'name').value, 'Logs', 'typed values are kept');
            // A name that exists
            await h.answer(again, 'ok', { name: 'temporary', files: true, dirs: false, mask: '*.log' });
            const third = await h.nextDialog();
            assert.ok(messages(third.spec).some(m => /already exists/.test(m)));
            // Sizes the wrong way round
            await h.answer(third, 'ok', { name: 'Logs', files: true, dirs: false, mask: '*.log', minSize: '2MB', maxSize: '1MB' });
            const fourth = await h.nextDialog();
            assert.ok(messages(fourth.spec).some(m => /larger/.test(m)));
            const values: Record<string, string | boolean> = {
                name: 'Logs',
                files: true,
                dirs: false,
                mask: '*.log',
                minSize: '1KB',
                maxSize: '',
                dateKind: 'creation',
                dateFrom: '2026-01-01',
                dateTo: '',
            };
            if (process.platform === 'win32') {
                values['attr.hidden'] = false;
                values['attr.system'] = 'mixed';
            }
            await h.answer(fourth, 'ok', values);
            await action;

            const update = h.posted.filter(m => m.type === 'dialogUpdate' && m.field.id === 'filters').pop();
            assert.deepStrictEqual(
                update.field.items.map((i: any) => i.label),
                ['build output', 'Logs', 'Temporary'],
            );
            await h.cancel(d);
            await pending;
            const saved = h.p.filters.find((f: FileFilter) => f.name === 'Logs');
            assert.strictEqual(saved.minSize, 1024);
            assert.strictEqual(saved.dateKind, 'creation');
            assert.strictEqual(saved.dateFrom, '2026-01-01');
            assert.deepStrictEqual(saved.attrs, process.platform === 'win32' ? { hidden: false } : {});
            await until(() => stored().some(f => f.name === 'Logs'), 'saved filters');
        });

        it('edits and deletes a filter', async () => {
            h.p.setFilters([filter({ ...TMP, minSize: 2048, attrs: { readonly: true } }), BIN]);
            const pending = h.panel.settings({ tab: 'filters' });
            const d = await h.nextDialog(15000);
            let action = h.send({ type: 'dialogAction', id: d.id, field: 'filters', action: 'edit:tmp' });
            const edit = await h.nextDialog();
            assert.strictEqual(edit.spec.title, 'Edit filter');
            assert.strictEqual(field(edit.spec, 'name').value, 'Temporary');
            assert.strictEqual(field(edit.spec, 'minSize').value, '2KB');
            if (process.platform === 'win32') {
                assert.strictEqual(field(edit.spec, 'attr.readonly').value, true);
                assert.strictEqual(field(edit.spec, 'attr.hidden').value, 'mixed');
            }
            await h.answer(edit, 'ok', { name: 'Scratch' });
            await action;
            assert.strictEqual(h.p.filters.find((f: FileFilter) => f.id === 'tmp').name, 'Scratch');

            action = h.send({ type: 'dialogAction', id: d.id, field: 'filters', action: 'delete:bin' });
            const confirm = await h.nextDialog();
            assert.ok(messages(confirm.spec)[0].includes('build output'));
            await h.answer(confirm);
            await action;
            assert.deepStrictEqual(
                h.p.filters.map((f: FileFilter) => f.id),
                ['tmp'],
            );
            await h.cancel(d);
            await pending;
        });
    });

    describe('copy and move', () => {
        it('offers the filters in the picker and copies only what matches', async () => {
            await h.select(0, 'proj');
            const [d] = await h.run(() => h.panel.copyOrMove('copy'), { values: { filter: sel([], ['tmp', 'bin']) } });
            const picker = field(d.spec, 'filter');
            assert.strictEqual(picker.kind, 'filter');
            assert.deepStrictEqual(
                picker.filters.map((f: any) => f.name),
                ['build output', 'Temporary'],
            );
            assert.deepStrictEqual(await readTree(R), ['proj/', 'proj/a.txt', 'proj/src/', 'proj/src/d.txt']);
        });

        it('moves only what matches and tells when nothing does', async () => {
            await h.select(0, 'proj', ['proj', 'old.tmp']);
            await h.run(() => h.panel.copyOrMove('move'), { values: { filter: sel(['tmp']) } });
            assert.deepStrictEqual(await readTree(R), ['old.tmp', 'proj/', 'proj/b.tmp', 'proj/src/', 'proj/src/e.bak']);
            assert.deepStrictEqual(await readTree(L), ['proj/', 'proj/a.txt', 'proj/bin/', 'proj/bin/c.dll', 'proj/src/', 'proj/src/d.txt']);

            await h.select(0, 'proj');
            await h.run(() => h.panel.copyOrMove('copy'), { values: { filter: sel(['tmp']) } });
            assert.ok(h.messages.some(m => m.text === 'Nothing matches the filter.'));
        });

        it('copies everything without a chosen filter', async () => {
            await h.select(0, 'proj');
            await h.run(() => h.panel.copyOrMove('copy'), { values: { filter: sel([]) } });
            assert.strictEqual((await readTree(path.join(R, 'proj'))).length, 7);
        });

        it('"Edit filters..." opens the settings on the Filters tab and updates the picker', async () => {
            await h.select(0, 'proj');
            const pending = h.panel.copyOrMove('copy');
            const d = await h.nextDialog();
            const action = h.send({ type: 'dialogAction', id: d.id, field: 'filter', action: 'edit' });
            const settings = await h.nextDialog(15000);
            assert.strictEqual(settings.spec.title, 'Twin Pane settings');
            assert.strictEqual(settings.spec.fields.find((f: any) => f.kind === 'tabs').active, 'filters');
            h.p.setFilters([BIN]);
            await h.cancel(settings);
            await action;
            const update = h.posted.filter(m => m.type === 'dialogUpdate' && m.id === d.id).pop();
            assert.strictEqual(update.field.kind, 'filter');
            assert.deepStrictEqual(
                update.field.filters.map((f: any) => f.id),
                ['bin'],
            );
            await h.cancel(d);
            await pending;
        });
    });

    describe('delete by filter (Alt+F8)', () => {
        it('requires a filter, confirms with the number of items and deletes them', async () => {
            await h.select(0, 'proj');
            const [d, confirm] = await h.run(
                () => h.panel.deleteFiltered(),
                { values: { filter: sel(['tmp']), trash: false } },
                {},
            );
            assert.strictEqual(d.spec.title, 'Delete by filter');
            assert.strictEqual(field(d.spec, 'filter').required, true);
            assert.strictEqual(field(d.spec, 'trash').value, true);
            assert.strictEqual(confirm.spec.title, 'Delete permanently');
            assert.ok(messages(confirm.spec)[0].startsWith('Delete 2 files'), messages(confirm.spec)[0]);
            const list = messages(confirm.spec)[1].split('\n');
            assert.deepStrictEqual(list.map(l => l.replace(/\\/g, '/')).sort(), ['proj/b.tmp', 'proj/src/e.bak']);
            assert.deepStrictEqual(await readTree(L), ['old.tmp', 'proj/', 'proj/a.txt', 'proj/bin/', 'proj/bin/c.dll', 'proj/src/', 'proj/src/d.txt']);
        });

        it('deletes nothing when the confirmation is cancelled', async () => {
            await h.select(0, 'proj');
            await h.run(() => h.panel.deleteFiltered(), { values: { filter: sel(['tmp']), trash: false } }, 'cancel');
            assert.ok(fs.existsSync(path.join(L, 'proj', 'b.tmp')));
        });

        it('works on all items of the folder from ".." and removes emptied folders', async () => {
            await writeTree(tmp.dir, { 'left/junk/x.tmp': 'x' });
            await h.p.refresh(0);
            await h.select(0, '..');
            const [d] = await h.run(() => h.panel.deleteFiltered(), { values: { filter: sel(['tmp']), trash: false } }, {});
            assert.ok(messages(d.spec)[0].includes('all items of the folder'));
            assert.deepStrictEqual(await readTree(L), ['proj/', 'proj/a.txt', 'proj/bin/', 'proj/bin/c.dll', 'proj/src/', 'proj/src/d.txt']);
        });

        it('tells when nothing matches', async () => {
            await h.select(0, 'proj', ['proj']);
            await h.run(() => h.panel.deleteFiltered(), { values: { filter: sel([], ['bin']), trash: false } }, {});
            // Everything but bin matches; nothing left to compare, so try an empty match
            await h.select(0, 'old.tmp');
            await h.run(() => h.panel.deleteFiltered(), { values: { filter: sel(['bin']), trash: false } });
            assert.ok(h.messages.some(m => m.text === 'Nothing matches the filter.'));
            assert.deepStrictEqual(await readTree(path.join(L, 'proj')), ['bin/', 'bin/c.dll']);
        });
    });
});
