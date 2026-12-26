import * as assert from 'assert';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { activateExtension, makeTempDir, writeTree } from '../helpers';
import { FileManagerPanel } from '../../panel';
import { SourceProvider } from '../../sources';
import { closeCurrent, globalState, origInitialPaths, PanelHarness, sleep, until } from './harness';

/* eslint-disable @typescript-eslint/no-explicit-any */

const same = (a: vscode.Uri, b: vscode.Uri) => a.toString().toLowerCase() === b.toString().toLowerCase();

describe('panel: messages and navigation', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let h: PanelHarness | undefined;
    let api: { registerSourceProvider(p: SourceProvider): vscode.Disposable };

    before(async () => {
        api = (await activateExtension()).exports as typeof api;
    });
    beforeEach(async () => {
        tmp = await makeTempDir('tp-panel-nav-');
        await writeTree(tmp.dir, {
            'left/b.txt': 'BB',
            'left/A.txt': 'A',
            'left/.hidden': 'h',
            'left/zdir/inner.txt': 'i',
            'left/adir/': '',
            'right/r.txt': 'r',
        });
    });
    afterEach(async () => {
        await h?.close();
        h = undefined;
        await closeCurrent();
        await tmp.cleanup();
    });

    const left = () => vscode.Uri.file(path.join(tmp.dir, 'left'));
    const right = () => vscode.Uri.file(path.join(tmp.dir, 'right'));

    describe('ready', () => {
        it('sends config, view state, icons, both listings and the active pane, in this order', async () => {
            h = await PanelHarness.open(left(), right());
            const types = h.posted.map(m => m.type);
            assert.deepStrictEqual(types, ['config', 'viewState', 'icons', 'listing', 'listing', 'setActive']);
            const config = h.posted[0];
            assert.strictEqual(typeof config.showExt, 'boolean');
            assert.strictEqual(typeof config.showHidden, 'boolean');
            assert.ok(['YYYY-MM-DD', 'YYYY-MM-DD HH:mm', 'YYYY-MM-DD HH:mm:ss'].includes(config.dateFormat));
            const icons = h.posted[2];
            assert.strictEqual(typeof icons.css, 'string');
            assert.ok(icons.folder && icons.file);
            assert.deepStrictEqual(h.posted[5], { type: 'setActive', pane: 0 });
        });

        it('lists folders first, then files, sorted naturally and case-insensitively', async () => {
            h = await PanelHarness.open(left(), right());
            const l = h.listing(0);
            assert.deepStrictEqual(l.entries.map((e: any) => e.name), ['adir', 'zdir', '.hidden', 'A.txt', 'b.txt']);
            assert.strictEqual(l.path, left().fsPath);
            assert.strictEqual(l.isRoot, false);
            const b = l.entries.find((e: any) => e.name === 'b.txt');
            assert.strictEqual(b.dir, false);
            assert.strictEqual(b.size, 2);
            assert.ok(b.mtime > 0);
            assert.strictEqual(typeof b.icon, 'string');
            const dir = l.entries.find((e: any) => e.name === 'zdir');
            assert.strictEqual(dir.dir, true);
            assert.strictEqual(dir.size, undefined);
            assert.strictEqual(l.entries.find((e: any) => e.name === '.hidden').hidden, true);
            assert.strictEqual(b.hidden, false);
            assert.deepStrictEqual(h.names(1), ['r.txt']);
        });

        it('falls back to the home folder if a saved folder cannot be read', async () => {
            const missing = vscode.Uri.file(path.join(tmp.dir, 'missing'));
            h = await PanelHarness.open(missing, right());
            assert.strictEqual(h.path(0).fsPath.toLowerCase(), os.homedir().toLowerCase());
            assert.ok(same(h.path(1), right()));
            // Silent: no error message for the saved folder
            assert.deepStrictEqual(h.errors(), []);
        });

        it('a second "ready" (webview reloaded) cancels open dialogs and the modal state', async () => {
            h = await PanelHarness.open(left(), right());
            await h.send({ type: 'modal', open: true });
            const pending = h.panel.mkdir();
            await h.nextDialog();
            assert.ok(h.panel.modal);
            await h.send({ type: 'ready' });
            await pending;
            assert.strictEqual(h.panel.modal, false);
            assert.deepStrictEqual(fs.readdirSync(left().fsPath).sort(), ['.hidden', 'A.txt', 'adir', 'b.txt', 'zdir']);
        });

        it('saves the folders of both panes and starts there next time', async () => {
            h = await PanelHarness.open(left(), right());
            await h.select(0, 'zdir');
            await h.send({ type: 'activate', pane: 0, name: 'zdir' });
            await until(() => globalState(h!).get<string[]>('twinPane.paths')?.[0]?.includes('zdir'), 'saved paths');
            const saved = globalState(h).get<string[]>('twinPane.paths')!;
            assert.ok(same(vscode.Uri.parse(saved[0]), vscode.Uri.joinPath(left(), 'zdir')));
            assert.ok(same(vscode.Uri.parse(saved[1]), right()));
        });

        it('initialPaths reads the saved folders, or falls back to the home folder', async () => {
            h = await PanelHarness.open(left(), right());
            const state = globalState(h);
            // The panel saved its paths on "ready"; a write of the test made while that one is in
            // flight would be reverted by its echo
            await FileManagerPanel.saving;
            const saved = state.get<string[]>('twinPane.paths');
            try {
                await state.update('twinPane.paths', [right().toString(), left().toString()]);
                let paths = origInitialPaths.call(h.panel);
                assert.ok(same(paths[0], right()) && same(paths[1], left()));
                await state.update('twinPane.paths', [right().toString()]);
                paths = origInitialPaths.call(h.panel);
                assert.ok(same(paths[0], right()));
                assert.strictEqual(paths[1].fsPath.toLowerCase(), os.homedir().toLowerCase());
                await state.update('twinPane.paths', undefined);
                paths = origInitialPaths.call(h.panel);
                assert.ok(paths.every(p => p.fsPath.toLowerCase() === os.homedir().toLowerCase()));
            } finally {
                await state.update('twinPane.paths', saved);
            }
        });
    });

    describe('state / viewState / focus / modal', () => {
        it('"state" sets the active pane, cursor and selection used by commands', async () => {
            h = await PanelHarness.open(left(), right());
            await h.setUi(1, [{ cursor: 'b.txt' }, { cursor: 'r.txt', selected: [] }]);
            assert.strictEqual(h.p.active, 1);
            assert.deepStrictEqual(h.p.targetNames(1), ['r.txt']);
            assert.deepStrictEqual(h.p.targetNames(0), ['b.txt']);
        });

        it('targetNames prefers the selection, ignores ".." and names that are not listed', async () => {
            h = await PanelHarness.open(left(), right());
            await h.select(0, 'b.txt', ['..', 'A.txt', 'gone.txt', 'zdir']);
            assert.deepStrictEqual(h.p.targetNames(0), ['A.txt', 'zdir']);
            await h.select(0, '..', []);
            assert.deepStrictEqual(h.p.targetNames(0), []);
            await h.select(0, 'gone.txt', []);
            assert.deepStrictEqual(h.p.targetNames(0), []);
            await h.select(0, undefined, []);
            assert.deepStrictEqual(h.p.targetNames(0), []);
        });

        it('an active pane other than 1 counts as the left pane', async () => {
            h = await PanelHarness.open(left(), right());
            await h.send({ type: 'state', state: { active: 7, panes: [{ selected: [] }, { selected: [] }] } });
            assert.strictEqual(h.p.active, 0);
        });

        it('"viewState" is stored and sent back on the next start', async () => {
            h = await PanelHarness.open(left(), right());
            const views = [
                { view: 'brief', sortKey: 'size', sortDesc: true },
                { view: 'detailed', sortKey: 'mtime', sortDesc: false },
            ];
            await h.send({ type: 'viewState', panes: views });
            await until(() => globalState(h!).get('twinPane.views'), 'stored view state');
            assert.deepStrictEqual(globalState(h).get('twinPane.views'), views);
            await h.close();
            h = await PanelHarness.open(left(), right());
            assert.deepStrictEqual(h.posted.find(m => m.type === 'viewState').panes, views);
            await FileManagerPanel.saving;
            await globalState(h).update('twinPane.views', undefined);
        });

        it('"focus" and "modal" update the panel state', async () => {
            h = await PanelHarness.open(left(), right());
            await h.send({ type: 'focus', focused: true });
            assert.strictEqual(h.p.focused, true);
            await h.send({ type: 'focus', focused: false });
            assert.strictEqual(h.p.focused, false);
            assert.strictEqual(h.panel.modal, false);
            await h.send({ type: 'modal', open: true });
            assert.strictEqual(h.panel.modal, true);
            await h.send({ type: 'modal', open: false });
            assert.strictEqual(h.panel.modal, false);
        });

        it('unknown message types are ignored', async () => {
            h = await PanelHarness.open(left(), right());
            const mark = h.mark();
            await h.send({ type: 'nonsense' });
            assert.deepStrictEqual(h.since(mark), []);
        });
    });

    describe('activate (Enter)', () => {
        it('enters a folder and clears the selection', async () => {
            h = await PanelHarness.open(left(), right());
            await h.send({ type: 'activate', pane: 0, name: 'zdir' });
            const l = h.listing(0);
            assert.ok(same(h.path(0), vscode.Uri.joinPath(left(), 'zdir')));
            assert.strictEqual(l.clearSelection, true);
            assert.deepStrictEqual(h.names(0), ['inner.txt']);
        });

        it('".." goes up and puts the cursor on the folder it came from', async () => {
            h = await PanelHarness.open(vscode.Uri.joinPath(left(), 'zdir'), right());
            await h.send({ type: 'activate', pane: 0, name: '..' });
            assert.ok(same(h.path(0), left()));
            assert.strictEqual(h.listing(0).focus, 'zdir');
            assert.strictEqual(h.listing(0).clearSelection, true);
        });

        it('opens a file with the system application (openExternal)', async () => {
            h = await PanelHarness.open(left(), right());
            await h.send({ type: 'activate', pane: 0, name: 'b.txt' });
            assert.strictEqual(h.opened.length, 1);
            assert.strictEqual(h.opened[0].fsPath.toLowerCase(), path.join(left().fsPath, 'b.txt').toLowerCase());
        });

        it('ignores names that are not in the listing', async () => {
            h = await PanelHarness.open(left(), right());
            const mark = h.mark();
            await h.send({ type: 'activate', pane: 0, name: 'nope' });
            assert.deepStrictEqual(h.since(mark), []);
            assert.deepStrictEqual(h.opened, []);
        });

        it('pane numbers other than 1 mean the left pane', async () => {
            h = await PanelHarness.open(left(), right());
            await h.send({ type: 'activate', pane: 5, name: 'zdir' });
            assert.ok(same(h.path(0), vscode.Uri.joinPath(left(), 'zdir')));
            assert.ok(same(h.path(1), right()));
        });

        it('acts on the right pane for pane 1', async () => {
            await writeTree(tmp.dir, { 'right/rd/x.txt': 'x' });
            h = await PanelHarness.open(left(), right());
            await h.send({ type: 'activate', pane: 1, name: 'rd' });
            assert.ok(same(h.path(1), vscode.Uri.joinPath(right(), 'rd')));
            assert.deepStrictEqual(h.names(1), ['x.txt']);
        });

        it('shows an error and stays if the folder disappeared', async () => {
            h = await PanelHarness.open(left(), right());
            fs.rmSync(path.join(left().fsPath, 'adir'), { recursive: true });
            await h.send({ type: 'activate', pane: 0, name: 'adir' });
            assert.ok(same(h.path(0), left()));
            assert.ok(h.errors().some(e => e.startsWith('Cannot read ')), JSON.stringify(h.messages));
        });
    });

    describe('openExternal (Shift+Enter)', () => {
        it('opens a folder in the system file manager', async () => {
            h = await PanelHarness.open(left(), right());
            await h.send({ type: 'openExternal', pane: 0, name: 'zdir' });
            assert.strictEqual(h.opened[0].fsPath.toLowerCase(), path.join(left().fsPath, 'zdir').toLowerCase());
        });

        it('opens the current folder for ".."', async () => {
            h = await PanelHarness.open(left(), right());
            await h.send({ type: 'openExternal', pane: 1, name: '..' });
            assert.strictEqual(h.opened[0].fsPath.toLowerCase(), right().fsPath.toLowerCase());
        });

        it('does nothing for files and unknown names', async () => {
            h = await PanelHarness.open(left(), right());
            await h.send({ type: 'openExternal', pane: 0, name: 'b.txt' });
            await h.send({ type: 'openExternal', pane: 0, name: 'nope' });
            assert.deepStrictEqual(h.opened, []);
        });
    });

    describe('open folder in VS Code / terminal in the folder (Ctrl+Enter, Ctrl+Shift+Enter, Ctrl+Shift+T)', () => {
        let folders: { uri: vscode.Uri; options: any }[];
        let terminals: string[];

        beforeEach(async () => {
            h = await PanelHarness.open(left(), right());
            folders = [];
            terminals = [];
            // Never reload the test window or start a real shell
            const exec = vscode.commands.executeCommand;
            h.replace(vscode.commands, 'executeCommand', (id: string, ...args: any[]) => {
                if (id === 'vscode.openFolder') {
                    folders.push({ uri: args[0], options: args[1] });
                    return Promise.resolve();
                }
                return exec(id, ...args);
            });
            h.replace(vscode.window, 'createTerminal', (o: vscode.TerminalOptions) => {
                terminals.push(String(o.cwd));
                return { show: () => undefined };
            });
        });

        it('opens the folder under the cursor in this window', async () => {
            await h!.select(0, 'zdir');
            await h!.panel.openFolderInVsCode(false);
            assert.strictEqual(folders.length, 1);
            assert.ok(same(folders[0].uri, vscode.Uri.joinPath(left(), 'zdir')));
            assert.strictEqual(folders[0].options.forceNewWindow, false);
        });

        it('opens the current folder for ".." in a new window', async () => {
            await h!.select(1, '..');
            await h!.panel.openFolderInVsCode(true);
            assert.strictEqual(folders.length, 1);
            assert.ok(same(folders[0].uri, right()));
            assert.strictEqual(folders[0].options.forceNewWindow, true);
        });

        it('opens a terminal in the folder of the active pane, wherever the cursor is', async () => {
            for (const cursor of ['zdir', 'b.txt', '..', 'nope', undefined]) {
                await h!.select(0, cursor);
                await h!.panel.openTerminal();
            }
            await h!.select(1, 'r.txt');
            await h!.panel.openTerminal();
            const l = left().fsPath.toLowerCase();
            assert.deepStrictEqual(
                terminals.map(t => t.toLowerCase()),
                [l, l, l, l, l, right().fsPath.toLowerCase()],
            );
        });

        it('opening in VS Code does nothing for files and unknown names', async () => {
            await h!.select(0, 'b.txt');
            await h!.panel.openFolderInVsCode(false);
            await h!.select(0, 'nope');
            await h!.panel.openFolderInVsCode(true);
            assert.deepStrictEqual(folders, []);
            assert.deepStrictEqual(h!.messages, []);
        });
    });

    describe('up', () => {
        it('"up" message goes to the parent folder', async () => {
            h = await PanelHarness.open(left(), right());
            await h.send({ type: 'up', pane: 1 });
            assert.ok(same(h.path(1), tmp.uri));
            assert.strictEqual(h.listing(1).focus, 'right');
        });

        it('going up again before the parent folder is shown leads one level further', async () => {
            await writeTree(tmp.dir, { 'left/zdir/deep/x.txt': 'x' });
            const deep = vscode.Uri.joinPath(left(), 'zdir', 'deep');
            h = await PanelHarness.open(deep, right());
            const mark = h.mark();
            // ".." double-clicked twice in a row, then Backspace: none waits for the one before
            await Promise.all([
                h.send({ type: 'activate', pane: 0, name: '..' }),
                h.send({ type: 'activate', pane: 0, name: '..' }),
                h.send({ type: 'up', pane: 0 }),
            ]);
            assert.ok(same(h.path(0), tmp.uri));
            // Only the last folder is shown, with the cursor on the folder it was reached from
            const listings = h.since(mark, 'listing');
            assert.strictEqual(listings.length, 1);
            assert.strictEqual(listings[0].focus, 'left');
        });

        it('a folder being opened that is not a parent does not change where ".." leads', async () => {
            h = await PanelHarness.open(left(), right());
            await Promise.all([h.send({ type: 'activate', pane: 0, name: 'zdir' }), h.send({ type: 'up', pane: 0 })]);
            assert.ok(same(h.path(0), tmp.uri));
        });

        it('"up" at a drive root does nothing', async () => {
            const root = vscode.Uri.file(path.parse(tmp.dir).root);
            h = await PanelHarness.open(root, right());
            assert.strictEqual(h.listing(0).isRoot, true);
            const mark = h.mark();
            await h.send({ type: 'up', pane: 0 });
            assert.deepStrictEqual(h.since(mark), []);
        });

        it('up() (Ctrl+PageUp) goes up, and shows the sources popup at a root', async () => {
            const root = vscode.Uri.file(path.parse(tmp.dir).root);
            h = await PanelHarness.open(left(), root);
            await h.select(0, undefined);
            await h.panel.up();
            assert.ok(same(h.path(0), tmp.uri));
            await h.select(1, undefined);
            const mark = h.mark();
            await h.panel.up();
            const popup = h.since(mark, 'showSources');
            assert.strictEqual(popup.length, 1);
            assert.strictEqual(popup[0].pane, 1);
            assert.ok(same(h.path(1), root));
        });
    });

    describe('sources popup', () => {
        it('marks the source with the longest matching prefix as current', async () => {
            const deep = vscode.Uri.joinPath(left(), 'zdir');
            const reg = api.registerSourceProvider({
                id: 'nav-test',
                label: 'Nav test',
                getItems: async () => [
                    { label: 'tmp', uri: tmp.uri },
                    { label: 'left', uri: left() },
                    { label: 'right', uri: right() },
                ],
            });
            try {
                h = await PanelHarness.open(deep, right());
                await h.select(0, undefined);
                const mark = h.mark();
                await h.panel.showSources();
                const m = h.since(mark, 'showSources')[0];
                assert.strictEqual(m.pane, 0);
                assert.strictEqual(m.items[m.current].label, 'left');
                assert.strictEqual(m.items[m.current].group, 'Nav test');
                // Items without description get an empty one
                assert.strictEqual(m.items[m.current].description, '');

                // Picking an item navigates the pane given in the message
                const idx = m.items.findIndex((i: any) => i.label === 'right' && i.group === 'Nav test');
                await h.send({ type: 'pickSource', pane: 0, index: idx });
                assert.ok(same(h.path(0), right()));
                assert.strictEqual(h.listing(0).clearSelection, true);

                // Out of range: ignored
                const before = h.mark();
                await h.send({ type: 'pickSource', pane: 0, index: 999 });
                assert.deepStrictEqual(h.since(before), []);
            } finally {
                reg.dispose();
            }
        });

        it('no source is current when the pane is outside all of them', async () => {
            const reg = api.registerSourceProvider({
                id: 'nav-test2',
                label: 'Nav test 2',
                getItems: async () => [{ label: 'right', uri: right() }],
            });
            // Only this provider: unregister the built-in ones is not possible, so check the item
            try {
                h = await PanelHarness.open(left(), right());
                await h.select(0, undefined);
                const mark = h.mark();
                await h.panel.showSources();
                const m = h.since(mark, 'showSources')[0];
                const current = m.items[m.current];
                // The left folder is inside a drive, so the drive (or home) is current, never "right"
                assert.ok(!current || current.label !== 'right' || current.group !== 'Nav test 2');
            } finally {
                reg.dispose();
            }
        });

        it('Alt+F1 / Alt+F2 open it on the left / right pane, whichever pane is active', async () => {
            h = await PanelHarness.open(left(), right());
            await h.select(1, undefined);
            let mark = h.mark();
            await vscode.commands.executeCommand('twinPane.sourcesLeft');
            assert.deepStrictEqual(h.since(mark, 'showSources').map(m => m.pane), [0]);
            await h.select(0, undefined);
            mark = h.mark();
            await vscode.commands.executeCommand('twinPane.sourcesRight');
            assert.deepStrictEqual(h.since(mark, 'showSources').map(m => m.pane), [1]);
        });

        it('Alt+F1 / Alt+F2 work over an open popup, but not over a dialog', async () => {
            h = await PanelHarness.open(left(), right());
            // The source list of the left pane is open
            await h.send({ type: 'modal', open: true, dialog: false });
            assert.strictEqual(h.panel.modal, true);
            let mark = h.mark();
            await vscode.commands.executeCommand('twinPane.sourcesRight');
            assert.deepStrictEqual(h.since(mark, 'showSources').map(m => m.pane), [1]);
            // Other commands are still ignored
            mark = h.mark();
            await vscode.commands.executeCommand('twinPane.sources');
            assert.deepStrictEqual(h.since(mark, 'showSources'), []);
            // A dialog of the webview
            await h.send({ type: 'modal', open: true, dialog: true });
            await vscode.commands.executeCommand('twinPane.sourcesLeft');
            assert.deepStrictEqual(h.since(mark, 'showSources'), []);
        });

        it('includes the built-in drive and places groups', async () => {
            h = await PanelHarness.open(left(), right());
            const mark = h.mark();
            await h.panel.showSources();
            const m = h.since(mark, 'showSources')[0];
            const groups = new Set(m.items.map((i: any) => i.group));
            assert.ok(groups.has('Drives'));
            assert.ok(groups.has('Places'));
            const home = m.items.find((i: any) => i.group === 'Places' && i.label === 'Home');
            assert.strictEqual(home.description, os.homedir());
            const drive = path.parse(tmp.dir).root.slice(0, 2).toUpperCase();
            const drives = m.items.filter((i: any) => i.group === 'Drives').map((i: any) => i.label.toUpperCase());
            assert.ok(drives.includes(drive), JSON.stringify(drives));
            // The temp folder is on that drive or below home: something is current
            assert.ok(m.current >= 0);
        });
    });

    describe('view and refresh', () => {
        it('setView posts the view to the webview', async () => {
            h = await PanelHarness.open(left(), right());
            const mark = h.mark();
            h.panel.setView('brief');
            h.panel.setView('detailed');
            assert.deepStrictEqual(h.since(mark), [
                { type: 'setView', view: 'brief' },
                { type: 'setView', view: 'detailed' },
            ]);
        });

        it('refreshAll picks up changes on disk in both panes', async () => {
            h = await PanelHarness.open(left(), right());
            fs.unlinkSync(path.join(left().fsPath, 'b.txt'));
            fs.writeFileSync(path.join(right().fsPath, 's.txt'), 's');
            await h.panel.refreshAll();
            assert.ok(!h.names(0).includes('b.txt'));
            assert.deepStrictEqual(h.names(1), ['r.txt', 's.txt']);
        });

        it('a change of a twinPane setting sends the new config', async () => {
            h = await PanelHarness.open(left(), right());
            const cfg = vscode.workspace.getConfiguration('twinPane.detailedView');
            const mark = h.mark();
            try {
                await cfg.update('showExtensionColumn', true, vscode.ConfigurationTarget.Global);
                const m = await until(() => h!.since(mark, 'config').find(c => c.showExt === true), 'config message');
                assert.strictEqual(m.showExt, true);
            } finally {
                await cfg.update('showExtensionColumn', undefined, vscode.ConfigurationTarget.Global);
            }
        });

        it('an invalid date format setting is sent as the default', async () => {
            h = await PanelHarness.open(left(), right());
            const cfg = vscode.workspace.getConfiguration('twinPane.detailedView');
            const mark = h.mark();
            try {
                await cfg.update('dateFormat', 'DD.MM.YYYY', vscode.ConfigurationTarget.Global);
                const m = await until(() => h!.since(mark, 'config')[0], 'config message');
                assert.strictEqual(m.dateFormat, 'YYYY-MM-DD HH:mm');
            } finally {
                await cfg.update('dateFormat', undefined, vscode.ConfigurationTarget.Global);
            }
        });

        it('changing the icon theme sends new icons and listings', async function () {
            this.timeout(20000);
            h = await PanelHarness.open(left(), right());
            const cfg = vscode.workspace.getConfiguration('workbench');
            const before = cfg.inspect<string>('iconTheme')?.globalValue;
            const mark = h.mark();
            try {
                await cfg.update('iconTheme', 'vs-minimal', vscode.ConfigurationTarget.Global);
                await until(() => h!.since(mark, 'listing').length >= 2, 'listings after icon theme change');
                assert.strictEqual(h.since(mark, 'icons').length, 1);
                // Every entry got an icon class
                for (const e of h.listing(0).entries) {
                    assert.strictEqual(typeof e.icon, 'string');
                }
            } finally {
                const again = h.mark();
                await cfg.update('iconTheme', before, vscode.ConfigurationTarget.Global);
                await until(() => h!.since(again, 'listing').length >= 2, 'listings after restoring the icon theme');
            }
        });
    });

    describe('dispose', () => {
        it('resolves open dialogs with Cancel and frees FileManagerPanel.current', async () => {
            h = await PanelHarness.open(left(), right());
            const pending = h.panel.mkdir();
            await h.nextDialog();
            h.p.panel.dispose();
            await pending;
            assert.strictEqual(FileManagerPanel.current, undefined);
            assert.deepStrictEqual(fs.readdirSync(left().fsPath).sort(), ['.hidden', 'A.txt', 'adir', 'b.txt', 'zdir']);
        });

        it('registers its password prompt with the archive manager and removes it again', async () => {
            h = await PanelHarness.open(left(), right());
            const archives = h.services.archives;
            assert.strictEqual(archives.passwordPrompt, h.p.askPassword);
            h.p.panel.dispose();
            await until(() => !FileManagerPanel.current, 'disposed');
            assert.strictEqual(archives.passwordPrompt, undefined);
        });

        it('dialog answers for unknown ids and actions of closed dialogs are ignored', async () => {
            h = await PanelHarness.open(left(), right());
            const mark = h.mark();
            await h.send({ type: 'dialogResult', id: 12345, result: { button: 'ok', values: {} } });
            await h.send({ type: 'dialogAction', id: 12345, field: 'sevenZip', action: 'recheck' });
            assert.deepStrictEqual(h.since(mark), []);
            assert.strictEqual(h.panel.modal, false);
        });
    });
});
