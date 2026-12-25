import * as assert from 'assert';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { findSevenZip, makeTempDir, writeTree } from '../helpers';
import { formatDate } from '../../util';
import { attributeProvider } from '../../attributes';
import { keyHelp } from '../../keys';
import { closeCurrent, dialogDefaults, field, messages, PanelHarness, sleep, until } from './harness';

/* eslint-disable @typescript-eslint/no-explicit-any */

const isWin = process.platform === 'win32';

describe('panel: settings, attributes and search', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let h: PanelHarness;
    let L: string;
    let R: string;

    beforeEach(async () => {
        tmp = await makeTempDir('tp-panel-dlg-');
        L = vscode.Uri.file(path.join(tmp.dir, 'left')).fsPath;
        R = vscode.Uri.file(path.join(tmp.dir, 'right')).fsPath;
        await writeTree(tmp.dir, {
            'left/a.txt': 'hello Needle',
            'left/b.md': 'nothing',
            'left/dir/x.txt': 'needle inside',
            'left/dir/deep/y.log': 'NEEDLE',
            'right/': '',
        });
        h = await PanelHarness.open(vscode.Uri.file(L), vscode.Uri.file(R));
    });
    afterEach(async () => {
        await h.close();
        await closeCurrent();
        await tmp.cleanup();
    });

    describe('settings (F9)', () => {
        const views = () => vscode.workspace.getConfiguration('twinPane.detailedView');
        const view = () => vscode.workspace.getConfiguration('twinPane.view');
        const integrations = () => vscode.workspace.getConfiguration('twinPane.integrations');

        afterEach(async () => {
            await views().update('dateFormat', undefined, vscode.ConfigurationTarget.Global);
            await views().update('showExtensionColumn', undefined, vscode.ConfigurationTarget.Global);
            await view().update('showHiddenFiles', undefined, vscode.ConfigurationTarget.Global);
            await integrations().update('sevenZipPath', undefined, vscode.ConfigurationTarget.Global);
        });

        it('shows the view options and the external programs', async function () {
            this.timeout(20000);
            const [d] = await h.run(() => h.panel.settings(), 'cancel');
            const s = d.spec;
            assert.strictEqual(s.title, 'Twin Pane settings');
            assert.strictEqual(s.wide, true);
            const tabs = s.fields[0];
            assert.strictEqual(tabs.kind, 'tabs');
            assert.deepStrictEqual(
                tabs.tabs.map((t: any) => t.id),
                ['view', 'shortcuts', 'commands', 'filters', 'integrations', 'servers', 'help'],
            );
            assert.strictEqual(field(s, 'dateFormat').value, 'YYYY-MM-DD HH:mm');
            assert.strictEqual(field(s, 'showExt').value, 'name');
            assert.strictEqual(field(s, 'showHidden').value, 'show');
            if (isWin) {
                assert.ok(/hidden or system attribute/.test(field(s, 'showHidden').info));
            }
            const seven = field(s, 'sevenZip');
            const rar = field(s, 'rar');
            assert.strictEqual(seven.kind, 'status');
            assert.strictEqual(seven.label, '7-Zip');
            assert.strictEqual(rar.label, 'RAR');
            assert.ok(['ok', 'error'].includes(seven.state));
            assert.strictEqual(rar.state, 'error', 'RAR is not installed');
            assert.ok(rar.actions.some((a: any) => a.id === 'browse'));
            assert.ok(rar.actions.some((a: any) => a.id === 'recheck'), 'not found: "Check again"');
            assert.ok(/RAR archives/.test(rar.note));
        });

        it('the Help tab lists the keys of the file manager', async function () {
            this.timeout(20000);
            const [d] = await h.run(() => h.panel.settings({ tab: 'help' }), 'cancel');
            const tabs = d.spec.fields[0];
            assert.strictEqual(tabs.active, 'help');
            const help = tabs.tabs.find((t: any) => t.id === 'help');
            assert.strictEqual(help.label, 'Help');
            assert.deepStrictEqual(
                help.fields.map((f: any) => f.kind),
                ['message', 'keys'],
            );
            const keys = field(d.spec, 'keys');
            assert.deepStrictEqual(keys.groups, keyHelp());
            const rows = keys.groups.flatMap((g: any) => g.rows);
            const actionOf = (key: string) => rows.find((r: any) => r.keys.includes(key))?.action;
            assert.strictEqual(actionOf('F5'), 'Copy to the other pane');
            assert.strictEqual(actionOf('Left Ctrl+2'), 'Detailed view');
            assert.ok(/Settings/.test(actionOf('F9')));
            assert.deepStrictEqual(rows.find((r: any) => r.keys.includes('F8')).keys, ['F8', 'Del']);
        });

        it('the Help tab has no values: OK changes nothing', async function () {
            this.timeout(20000);
            const mark = h.mark();
            const [d] = await h.run(() => h.panel.settings({ tab: 'help' }), {});
            assert.ok(!('keys' in dialogDefaults(d.spec.fields)));
            assert.strictEqual(views().inspect('dateFormat')?.globalValue, undefined);
            assert.deepStrictEqual(h.since(mark, 'config'), []);
        });

        it('OK stores only the changed view options and sends the new config', async function () {
            this.timeout(20000);
            const mark = h.mark();
            await h.run(() => h.panel.settings(), {
                values: { dateFormat: 'YYYY-MM-DD HH:mm:ss', showExt: 'column', showHidden: 'show' },
            });
            assert.strictEqual(views().inspect('dateFormat')?.globalValue, 'YYYY-MM-DD HH:mm:ss');
            assert.strictEqual(views().inspect('showExtensionColumn')?.globalValue, true);
            assert.strictEqual(view().inspect('showHiddenFiles')?.globalValue, undefined, 'unchanged: not written');
            const config = await until(
                () => h.since(mark, 'config').find(c => c.dateFormat === 'YYYY-MM-DD HH:mm:ss' && c.showExt),
                'config message',
            );
            assert.strictEqual(config.showHidden, true);
        });

        it('hiding hidden files is stored as false', async function () {
            this.timeout(20000);
            await h.run(() => h.panel.settings(), { values: { showHidden: 'hide' } });
            assert.strictEqual(view().inspect('showHiddenFiles')?.globalValue, false);
            // The next dialog shows the stored values
            const [d] = await h.run(() => h.panel.settings(), 'cancel');
            assert.strictEqual(field(d.spec, 'showHidden').value, 'hide');
        });

        it('an unknown date format in the answer keeps the current one', async function () {
            this.timeout(20000);
            await h.run(() => h.panel.settings(), { values: { dateFormat: 'nonsense' } });
            assert.strictEqual(views().inspect('dateFormat')?.globalValue, undefined);
        });

        it('Cancel changes nothing', async function () {
            this.timeout(20000);
            await h.run(() => h.panel.settings(), 'cancel');
            assert.strictEqual(views().inspect('dateFormat')?.globalValue, undefined);
            assert.strictEqual(views().inspect('showExtensionColumn')?.globalValue, undefined);
        });

        it('waits until the webview is ready', async function () {
            this.timeout(20000);
            let resolve: () => void = () => undefined;
            h.p.ready = new Promise<void>(r => (resolve = r));
            const mark = h.mark();
            const done = h.panel.settings();
            await sleep(300);
            assert.deepStrictEqual(h.since(mark, 'dialog'), []);
            resolve();
            const d = await h.nextDialog();
            await h.cancel(d);
            await done;
        });

        it('"Check again" shows a busy state, then the result', async function () {
            this.timeout(20000);
            const pending = h.panel.settings();
            const d = await h.nextDialog(15000);
            const mark = h.mark();
            await h.send({ type: 'dialogAction', id: d.id, field: 'rar', action: 'recheck' });
            const updates = h.since(mark, 'dialogUpdate');
            assert.ok(updates.length >= 3, JSON.stringify(updates));
            assert.strictEqual(updates[0].id, d.id);
            assert.strictEqual(updates[0].field.id, 'rar');
            assert.strictEqual(updates[0].field.state, 'busy');
            assert.strictEqual(updates[0].field.text, 'Checking...');
            assert.strictEqual(updates[0].field.note, undefined);
            const last = updates.filter(u => u.field.id === 'rar').pop();
            assert.strictEqual(last.field.state, 'error');
            // Both programs are sent again
            assert.ok(updates.some(u => u.field.id === 'sevenZip'));
            await h.cancel(d);
            await pending;
        });

        it('unknown fields and actions of closed dialogs are ignored', async function () {
            this.timeout(20000);
            const pending = h.panel.settings();
            const d = await h.nextDialog(15000);
            let mark = h.mark();
            await h.send({ type: 'dialogAction', id: d.id, field: 'notATool', action: 'recheck' });
            assert.deepStrictEqual(h.since(mark), []);
            await h.cancel(d);
            await pending;
            mark = h.mark();
            await h.send({ type: 'dialogAction', id: d.id, field: 'rar', action: 'recheck' });
            assert.deepStrictEqual(h.since(mark), []);
        });

        it('"Select..." configures the program; "Use PATH" forgets it', async function () {
            this.timeout(30000);
            const seven = findSevenZip();
            if (!seven) {
                this.skip();
            }
            const w = vscode.window as any;
            let picked: vscode.Uri[] | undefined = [vscode.Uri.file(seven!)];
            let asked: vscode.OpenDialogOptions | undefined;
            h.replace(w, 'showOpenDialog', async (o: vscode.OpenDialogOptions) => {
                asked = o;
                return picked;
            });
            const pending = h.panel.settings();
            const d = await h.nextDialog(15000);
            let mark = h.mark();
            await h.send({ type: 'dialogAction', id: d.id, field: 'sevenZip', action: 'browse' });
            assert.strictEqual(asked?.title, 'Select the 7z executable');
            assert.strictEqual(asked?.canSelectMany, false);
            assert.strictEqual(String(integrations().inspect('sevenZipPath')?.globalValue).toLowerCase(), seven!.toLowerCase());
            let last = h.since(mark, 'dialogUpdate').filter(u => u.field.id === 'sevenZip').pop();
            assert.strictEqual(last.field.state, 'ok');
            assert.ok(/7-Zip .* found/.test(last.field.text), last.field.text);
            assert.ok(last.field.actions.some((a: any) => a.id === 'reset'), 'configured: "Use PATH"');
            // With 7-Zip available, RAR archives are read with it
            const rar = h.since(mark, 'dialogUpdate').filter(u => u.field.id === 'rar').pop();
            assert.ok(/opened with 7-Zip/.test(rar.field.note), rar.field.note);

            // Cancelled file dialog: nothing happens
            picked = undefined;
            mark = h.mark();
            await h.send({ type: 'dialogAction', id: d.id, field: 'sevenZip', action: 'browse' });
            assert.deepStrictEqual(h.since(mark), []);
            assert.ok(asked?.defaultUri, 'starts in the folder of the current program');

            mark = h.mark();
            await h.send({ type: 'dialogAction', id: d.id, field: 'sevenZip', action: 'reset' });
            assert.strictEqual(integrations().inspect('sevenZipPath')?.globalValue, undefined);
            last = h.since(mark, 'dialogUpdate').filter(u => u.field.id === 'sevenZip').pop();
            assert.ok(!last.field.actions.some((a: any) => a.id === 'reset'));
            await h.cancel(d);
            await pending;
        });

        it('a selected file that is not 7-Zip is reported as invalid', async function () {
            this.timeout(30000);
            const fake = path.join(tmp.dir, 'fake7z.exe');
            fs.writeFileSync(fake, 'not a program');
            h.replace(vscode.window as any, 'showOpenDialog', async () => [vscode.Uri.file(fake)]);
            const pending = h.panel.settings();
            const d = await h.nextDialog(15000);
            const mark = h.mark();
            await h.send({ type: 'dialogAction', id: d.id, field: 'sevenZip', action: 'browse' });
            const last = h.since(mark, 'dialogUpdate').filter(u => u.field.id === 'sevenZip').pop();
            assert.strictEqual(last.field.state, 'error');
            assert.ok(/Not supported/.test(last.field.text), last.field.text);
            assert.strictEqual(last.field.detail?.toLowerCase(), fake.toLowerCase());
            await h.cancel(d);
            await pending;
        });

        it('twinPane.settings runs the settings of the current panel', async function () {
            this.timeout(20000);
            const run = vscode.commands.executeCommand('twinPane.settings');
            const d = await h.nextDialog(15000);
            assert.strictEqual(d.spec.title, 'Twin Pane settings');
            await h.cancel(d);
            await run;
        });
    });

    describe('attributes (Ctrl+A)', function () {
        this.timeout(30000);
        before(function () {
            if (!isWin) {
                this.skip();
            }
        });

        /** Opens the dialog and waits until the attributes are loaded. */
        async function openLoaded(): Promise<{ id: number; spec: any; done: Promise<void> }> {
            const done = h.panel.attributes();
            const d = await h.nextDialog();
            assert.strictEqual(d.spec.loading, 'Loading...');
            const rep = await until(() => h.posted.find(m => m.type === 'dialogReplace' && m.id === d.id), 'loaded attributes', 20000);
            return { id: d.id, spec: rep.spec, done };
        }

        it('shows attributes and times of one file', async () => {
            const t = new Date(2021, 4, 6, 7, 8, 9);
            fs.utimesSync(path.join(L, 'a.txt'), t, t);
            await h.select(0, 'a.txt');
            const d = await openLoaded();
            assert.strictEqual(d.spec.title, 'Attributes');
            assert.strictEqual(d.spec.loading, undefined);
            assert.strictEqual(messages(d.spec)[0], '"a.txt"');
            const ids = ['readonly', 'archive', 'hidden', 'system', 'compressed', 'encrypted'];
            for (const id of ids) {
                assert.strictEqual(field(d.spec, `attr.${id}`).kind, 'checkbox');
            }
            assert.strictEqual(field(d.spec, 'attr.hidden').value, false);
            assert.strictEqual(field(d.spec, 'attr.encrypted').disabled, true);
            assert.strictEqual(field(d.spec, 'time.write').value, formatDate(t.getTime()));
            assert.ok(field(d.spec, 'time.write').pattern);
            assert.ok(!allIds(d.spec).includes('recursive'), 'no subfolder option for files');
            await h.cancel(d);
            await d.done;
        });

        it('changes the modification time and the hidden attribute', async () => {
            await h.select(0, 'a.txt');
            const d = await openLoaded();
            const mark = h.mark();
            await h.answer(d, 'ok', { 'time.write': '2020-02-03 04:05:06', 'attr.hidden': true });
            await d.done;
            const st = fs.statSync(path.join(L, 'a.txt'));
            assert.strictEqual(st.mtimeMs, new Date(2020, 1, 3, 4, 5, 6).getTime());
            const [props] = await attributeProvider().read([path.join(L, 'a.txt')]);
            assert.strictEqual(props.attrs.hidden, true);
            // Both panes refreshed; the item is now hidden
            assert.strictEqual(h.since(mark, 'listing').length, 2);
            assert.strictEqual(h.listing(0).entries.find((e: any) => e.name === 'a.txt').hidden, true);
        });

        it('an invalid date is an error, and nothing is changed', async () => {
            const before = fs.statSync(path.join(L, 'a.txt')).mtimeMs;
            await h.select(0, 'a.txt');
            const d = await openLoaded();
            await h.answer(d, 'ok', { 'time.write': '2020-02-30' });
            await assert.rejects(d.done, /"2020-02-30" is not a valid date and time \(modified\)/);
            assert.strictEqual(fs.statSync(path.join(L, 'a.txt')).mtimeMs, before);
        });

        it('OK without changes does nothing', async () => {
            await h.select(0, 'a.txt');
            const d = await openLoaded();
            const mark = h.mark();
            await h.answer(d, 'ok');
            await d.done;
            assert.deepStrictEqual(h.since(mark, 'listing'), []);
        });

        it('several items: summary, "mixed" values and the subfolder option', async () => {
            fs.utimesSync(path.join(L, 'a.txt'), new Date(2001, 1, 1), new Date(2001, 1, 1));
            fs.utimesSync(path.join(L, 'b.md'), new Date(2002, 1, 1), new Date(2002, 1, 1));
            await h.select(0, undefined, ['a.txt', 'b.md', 'dir']);
            const d = await openLoaded();
            assert.strictEqual(messages(d.spec)[0], '2 files, 1 folder');
            const w = field(d.spec, 'time.write');
            assert.strictEqual(w.value, '');
            assert.strictEqual(w.placeholder, 'Different values');
            assert.strictEqual(field(d.spec, 'recursive').kind, 'checkbox');
            await h.cancel(d);
            await d.done;
        });

        it('applies a time to folder contents with "Include subfolders"', async () => {
            await h.select(0, 'dir');
            const d = await openLoaded();
            await h.answer(d, 'ok', { 'time.write': '2019-01-01 00:00:00', recursive: true });
            await d.done;
            const want = new Date(2019, 0, 1).getTime();
            assert.strictEqual(fs.statSync(path.join(L, 'dir', 'x.txt')).mtimeMs, want);
            assert.strictEqual(fs.statSync(path.join(L, 'dir', 'deep', 'y.log')).mtimeMs, want);
        });

        it('Cancel while loading closes the dialog; the late result is dropped', async () => {
            await h.select(0, 'a.txt');
            const done = h.panel.attributes();
            const d = await h.nextDialog();
            await h.cancel(d);
            await done;
            await sleep(2500);
            assert.deepStrictEqual(
                h.posted.filter(m => m.type === 'dialogReplace' && m.id === d.id),
                [],
            );
        });

        it('shows an error dialog when nothing can be read', async () => {
            await h.select(0, 'a.txt');
            fs.unlinkSync(path.join(L, 'a.txt'));
            const d = await openLoaded();
            assert.ok(messages(d.spec).some(t => t.startsWith('Cannot read the attributes: ')), JSON.stringify(messages(d.spec)));
            assert.deepStrictEqual(d.spec.buttons, [{ id: 'cancel', label: 'Close', primary: true }]);
            await h.cancel(d);
            await d.done;
        });

        it('does nothing without items', async () => {
            await h.select(0, '..');
            const mark = h.mark();
            await h.panel.attributes();
            assert.deepStrictEqual(h.since(mark), []);
        });
    });

    describe('find files (Alt+F7)', () => {
        /** A stand-in for the QuickPick that shows the results. */
        class FakeQuickPick {
            items: any[] = [];
            activeItems: any[] = [];
            busy = false;
            title = '';
            placeholder = '';
            matchOnDescription = false;
            shown = false;
            disposed = false;
            private acceptCb?: () => void;
            private hideCb?: () => void;
            onDidAccept(cb: () => void) {
                this.acceptCb = cb;
                return { dispose() {} };
            }
            onDidHide(cb: () => void) {
                this.hideCb = cb;
                return { dispose() {} };
            }
            show() {
                this.shown = true;
            }
            dispose() {
                this.disposed = true;
            }
            accept(item: any) {
                this.activeItems = [item];
                this.acceptCb?.();
            }
            hide() {
                this.hideCb?.();
            }
        }

        let qps: FakeQuickPick[];
        beforeEach(() => {
            qps = [];
            h.replace(vscode.window as any, 'createQuickPick', () => {
                const qp = new FakeQuickPick();
                qps.push(qp);
                return qp;
            });
        });

        /** Runs a search with the given dialog values; `pick` chooses the result to accept. */
        async function find(values: Record<string, string | boolean>, pick?: (items: any[]) => any) {
            const done = h.panel.search();
            const d = await h.nextDialog();
            await h.answer(d, 'ok', values);
            const qp = await until(() => qps[qps.length - 1], 'quick pick');
            await until(() => qp.shown && !qp.busy && qp.placeholder !== 'Searching...' && !qp.placeholder.startsWith('Searching'), 'search finished');
            const labels = qp.items.map(i => i.label);
            if (pick) {
                qp.accept(pick(qp.items));
            } else {
                qp.hide();
            }
            await done;
            return { d, qp, labels };
        }

        it('shows the dialog with defaults, finds by mask in subfolders and navigates to the pick', async () => {
            const { d, qp, labels } = await find({ mask: '*.txt' }, items => items.find(i => i.label.endsWith('x.txt')));
            assert.strictEqual(d.spec.title, 'Find files');
            assert.strictEqual(field(d.spec, 'mask').value, '*.*');
            assert.strictEqual(field(d.spec, 'text').value, '');
            assert.strictEqual(field(d.spec, 'caseSensitive').value, false);
            assert.strictEqual(field(d.spec, 'location').value, 'subfolders');
            assert.deepStrictEqual(labels.sort(), ['$(file) a.txt', '$(file) x.txt']);
            assert.ok(qp.title.startsWith('Find "*.txt" in '));
            assert.ok(qp.disposed);
            assert.strictEqual(h.path(0).fsPath.toLowerCase(), path.join(L, 'dir').toLowerCase());
            assert.strictEqual(h.listing(0).focus, 'x.txt');
            assert.strictEqual(h.listing(0).clearSelection, true);
        });

        it('remembers the last search', async () => {
            await find({ mask: '*.log', text: 'needle', caseSensitive: true, location: 'current' });
            const done = h.panel.search();
            const d = await h.nextDialog();
            assert.strictEqual(field(d.spec, 'mask').value, '*.log');
            assert.strictEqual(field(d.spec, 'text').value, 'needle');
            assert.strictEqual(field(d.spec, 'caseSensitive').value, true);
            assert.strictEqual(field(d.spec, 'location').value, 'current');
            await h.cancel(d);
            await done;
            assert.strictEqual(qps.length, 1, 'Cancel starts no search');
        });

        it('searches text, case-insensitive by default', async () => {
            const { labels, qp } = await find({ mask: '*', text: 'needle' });
            assert.deepStrictEqual(labels.sort(), ['$(file) a.txt', '$(file) x.txt', '$(file) y.log']);
            assert.ok(qp.title.includes('containing "needle"'));
            assert.ok(/3 found/.test(qp.placeholder), qp.placeholder);
        });

        it('searches text case-sensitively', async () => {
            const { labels } = await find({ mask: '*', text: 'NEEDLE', caseSensitive: true });
            assert.deepStrictEqual(labels, ['$(file) y.log']);
        });

        it('"Current folder only" does not descend', async () => {
            const { labels } = await find({ mask: '*', location: 'current' });
            assert.deepStrictEqual(labels.sort(), ['$(file) a.txt', '$(file) b.md', '$(folder) dir']);
        });

        it('"Selected files only" searches the selected items and folders', async () => {
            await h.select(0, undefined, ['b.md', 'dir']);
            const { labels } = await find({ mask: '*', location: 'selected' });
            assert.deepStrictEqual(labels.sort(), ['$(file) b.md', '$(file) x.txt', '$(file) y.log', '$(folder) deep', '$(folder) dir']);
        });

        it('nothing found / dismissed: the pane stays', async () => {
            const { qp } = await find({ mask: '*.none' });
            assert.strictEqual(qp.placeholder, 'Nothing found');
            assert.strictEqual(h.path(0).fsPath, L);
        });
    });
});

function allIds(spec: any): string[] {
    const out: string[] = [];
    const walk = (fields: any[]) => {
        for (const f of fields) {
            if (f.id) {
                out.push(f.id);
            }
            if (f.fields) {
                walk(f.fields);
            }
        }
    };
    walk(spec.fields);
    return out;
}
