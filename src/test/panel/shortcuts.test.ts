// Folder shortcuts: Left Ctrl+Shift+N adds, Right Ctrl+N opens (the webview sends
// "addShortcut" / "openShortcut"), the menu of a slot with several folders, and the editor in
// the settings dialog.
import * as assert from 'assert';
import * as vscode from 'vscode';
import * as path from 'path';
import { EXTENSION_ID, makeTempDir, writeTree } from '../helpers';
import { FileManagerPanel } from '../../panel';
import { archiveUri } from '../../archive/uri';
import { closeCurrent, Dialog, field, globalState, PanelHarness, sleep, until } from './harness';

/* eslint-disable @typescript-eslint/no-explicit-any */

const KEY = 'twinPane.folderShortcuts';

describe('panel: folder shortcuts', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let h: PanelHarness;
    let L: string;
    let R: string;
    let A: string;
    let B: string;

    beforeEach(async () => {
        tmp = await makeTempDir('tp-panel-sc-');
        const p = (...parts: string[]) => vscode.Uri.file(path.join(tmp.dir, ...parts)).fsPath;
        L = p('left');
        R = p('right');
        A = p('places', 'a');
        B = p('places', 'b');
        await writeTree(tmp.dir, {
            'left/l.txt': 'L',
            'right/r.txt': 'R',
            'places/a/in-a.txt': 'A',
            'places/b/in-b.txt': 'B',
        });
        h = await PanelHarness.open(vscode.Uri.file(L), vscode.Uri.file(R));
    });
    afterEach(async () => {
        await h.close();
        await globalState(h).update(KEY, undefined);
        await closeCurrent();
        await tmp.cleanup();
    });

    /** Paths of a slot, as the panel has them. */
    const paths = (slot: number) => h.panel.folderShortcuts(slot).map(s => s.uri.fsPath);

    /**
     * Stored value once it satisfies `ready`. VS Code echoes globalState writes (also those of
     * the previous test) back asynchronously, so the value can lag behind for a moment.
     */
    const stored = async (ready: (s: any) => boolean) => {
        await FileManagerPanel.saving;
        return until(() => {
            const s = globalState(h).get<any>(KEY);
            return s && ready(s) ? s : undefined;
        }, 'stored folder shortcuts');
    };

    /** Adds the folder `dir` to `slot` by navigating the active pane there first. */
    const addFolder = async (slot: number, dir: string, pane = 0) => {
        await h.p.navigate(pane, vscode.Uri.file(dir));
        await h.select(pane, undefined);
        await h.send({ type: 'addShortcut', slot });
    };

    const infos = () => h.messages.filter(m => m.kind === 'info').map(m => m.text);

    describe('adding (Left Ctrl+Shift+N)', () => {
        it('adds the folder of the active pane to the end of the slot and stores it', async () => {
            await addFolder(3, A);
            await addFolder(3, B, 1);
            assert.deepStrictEqual(paths(3), [A, B]);
            assert.deepStrictEqual(paths(1), []);
            const s = await stored(x => x['3']?.length === 2);
            assert.deepStrictEqual(Object.keys(s), ['3']);
            assert.deepStrictEqual(
                s['3'].map((x: any) => vscode.Uri.parse(x.uri).fsPath),
                [A, B],
            );
            assert.ok(infos()[0].includes('folder shortcut 3'), infos()[0]);
            assert.ok(infos()[1].includes('now has 2 folders'), infos()[1]);
        });

        it('slot 0 works like the others', async () => {
            await addFolder(0, A);
            assert.deepStrictEqual(paths(0), [A]);
        });

        it('does not add the same folder twice', async () => {
            await addFolder(2, A);
            // Paths differing in case only are the same folder, except on Linux
            await addFolder(2, process.platform === 'linux' ? A : A.toUpperCase());
            assert.strictEqual(paths(2).length, 1);
            assert.ok(/already contains/.test(infos()[1]), infos()[1]);
        });

        it('a folder inside an archive can be added', async () => {
            const inner = archiveUri(vscode.Uri.file(path.join(tmp.dir, 'x.zip')), '/sub');
            h.p.paths[0] = inner;
            await h.select(0, undefined);
            await h.send({ type: 'addShortcut', slot: 4 });
            assert.strictEqual(h.panel.folderShortcuts(4)[0].uri.toString(), inner.toString());
        });

        it('is ignored while a dialog is open, and for invalid slots', async () => {
            await h.send({ type: 'modal', open: true });
            await addFolder(1, A);
            assert.deepStrictEqual(paths(1), []);
            await h.send({ type: 'modal', open: false });
            await h.send({ type: 'addShortcut', slot: 10 });
            await h.send({ type: 'addShortcut', slot: 'x' });
            assert.strictEqual(h.messages.length, 0);
        });

        it('the shortcuts survive reopening the panel', async () => {
            await addFolder(7, B);
            await FileManagerPanel.saving;
            await h.close();
            h = await PanelHarness.open(vscode.Uri.file(L), vscode.Uri.file(R));
            assert.deepStrictEqual(paths(7), [B]);
        });
    });

    describe('opening (Right Ctrl+N)', () => {
        it('an empty slot does nothing', async () => {
            const mark = h.mark();
            await h.send({ type: 'openShortcut', slot: 5 });
            assert.deepStrictEqual(h.since(mark), []);
            assert.strictEqual(h.path(0).fsPath, L);
        });

        it('a single folder is opened at once in the active pane', async () => {
            await addFolder(1, A, 1);
            await h.p.navigate(1, vscode.Uri.file(R));
            await h.select(1, 'r.txt', ['r.txt']);
            const mark = h.mark();
            await h.send({ type: 'openShortcut', slot: 1 });
            assert.strictEqual(h.path(1).fsPath, A);
            assert.strictEqual(h.path(0).fsPath, L, 'other pane unchanged');
            const listing = h.since(mark, 'listing')[0];
            assert.strictEqual(listing.pane, 1);
            assert.strictEqual(listing.clearSelection, true);
            assert.deepStrictEqual(h.since(mark, 'showShortcuts'), []);
        });

        it('several folders are offered in a menu; the chosen one is opened', async () => {
            await addFolder(2, A);
            await addFolder(2, B);
            // A name replaces the path in the menu
            await h.run(() => h.panel.settings(), {
                values: {
                    shortcuts: JSON.stringify([
                        { slot: 2, items: [{ path: A, name: 'Alpha' }, { path: B, name: '' }] },
                    ]),
                },
            });
            await h.p.navigate(0, vscode.Uri.file(L));
            const mark = h.mark();
            await h.send({ type: 'openShortcut', slot: 2 });
            const menu = h.since(mark, 'showShortcuts')[0];
            assert.ok(menu, 'menu posted');
            assert.strictEqual(menu.pane, 0);
            assert.strictEqual(menu.slot, 2);
            assert.deepStrictEqual(menu.items, [
                { label: 'Alpha', title: A },
                { label: B, title: B },
            ]);
            assert.strictEqual(h.path(0).fsPath, L, 'not navigated yet');
            await h.send({ type: 'pickShortcut', pane: 0, slot: 2, index: 1 });
            assert.strictEqual(h.path(0).fsPath, B);
            // A stale pick (other slot, bad index) does nothing
            await h.send({ type: 'pickShortcut', pane: 0, slot: 3, index: 0 });
            await h.send({ type: 'pickShortcut', pane: 0, slot: 2, index: 9 });
            assert.strictEqual(h.path(0).fsPath, B);
        });

        it('a missing folder shows an error and leaves the pane where it is', async () => {
            await addFolder(6, A);
            await h.p.navigate(0, vscode.Uri.file(L));
            await tmp.cleanup().then(() => writeTree(tmp.dir, { 'left/l.txt': 'L' }));
            await h.send({ type: 'openShortcut', slot: 6 });
            assert.strictEqual(h.path(0).fsPath, L);
            await until(() => h.errors().length > 0, 'error message');
            assert.ok(h.errors()[0].includes('Cannot read'), h.errors()[0]);
        });

        it('is ignored while a dialog is open', async () => {
            await addFolder(1, A);
            await h.p.navigate(0, vscode.Uri.file(L));
            await h.send({ type: 'modal', open: true });
            await h.send({ type: 'openShortcut', slot: 1 });
            assert.strictEqual(h.path(0).fsPath, L);
        });

        it('"Edit list..." opens the settings on the folder shortcuts of that slot', async function () {
            this.timeout(20000);
            await addFolder(9, A);
            const [d] = await h.run(() => h.send({ type: 'editShortcuts', slot: 9 }), 'cancel');
            assert.strictEqual(d.spec.fields[0].kind, 'tabs');
            assert.strictEqual(d.spec.fields[0].active, 'shortcuts');
            const f = field(d.spec, 'shortcuts');
            assert.strictEqual(f.kind, 'shortcuts');
            assert.strictEqual(f.slot, 9);
        });
    });

    describe('settings tab', () => {
        it('lists every slot in keyboard order, slot 1 selected by default', async function () {
            this.timeout(20000);
            await addFolder(1, A);
            await addFolder(0, B);
            const [d] = await h.run(() => h.panel.settings(), 'cancel');
            const tabs = d.spec.fields[0];
            assert.strictEqual(tabs.active, undefined, 'opens on the first tab');
            const shortcutsTab = tabs.tabs.find((t: any) => t.id === 'shortcuts');
            assert.strictEqual(shortcutsTab.label, 'Folder Shortcuts');
            const f = field(d.spec, 'shortcuts');
            assert.strictEqual(f.slot, 1);
            assert.deepStrictEqual(
                f.slots.map((s: any) => s.slot),
                [1, 2, 3, 4, 5, 6, 7, 8, 9, 0],
            );
            assert.deepStrictEqual(f.slots[0].items, [{ path: A, name: '' }]);
            assert.deepStrictEqual(f.slots[9].items, [{ path: B, name: '' }]);
        });

        it('OK stores the edited lists: changed, reordered, removed, named', async function () {
            this.timeout(20000);
            await addFolder(1, A);
            await addFolder(1, B);
            await addFolder(2, A);
            await h.p.navigate(0, vscode.Uri.file(L));
            await h.run(() => h.panel.settings(), {
                values: {
                    shortcuts: JSON.stringify([
                        { slot: 1, items: [{ path: B, name: 'Bee' }, { path: A, name: '' }] },
                        { slot: 2, items: [] },
                        { slot: 3, items: [{ path: '  ', name: 'dropped' }, { path: 'a', name: 'relative' }] },
                    ]),
                },
            });
            assert.deepStrictEqual(paths(1), [B, A]);
            assert.strictEqual(h.panel.folderShortcuts(1)[0].name, 'Bee');
            assert.deepStrictEqual(paths(2), []);
            // Relative to the folder of the active pane
            assert.deepStrictEqual(paths(3), [path.join(L, 'a')]);
            const s = await stored(x => x['1']?.[0]?.name === 'Bee');
            assert.deepStrictEqual(Object.keys(s).sort(), ['1', '3']);
            assert.strictEqual(s['1'][0].name, 'Bee');
        });

        it('Cancel and OK without the field change nothing', async function () {
            this.timeout(20000);
            await addFolder(1, A);
            await h.run(() => h.panel.settings(), 'cancel');
            await h.run(() => h.panel.settings(), {});
            assert.deepStrictEqual(paths(1), [A]);
        });

        it('"Browse..." picks a folder and sends its path to the editor', async function () {
            this.timeout(20000);
            const asked: any[] = [];
            h.replace(vscode.window, 'showOpenDialog', (o: any) => {
                asked.push(o);
                return Promise.resolve(asked.length === 1 ? [vscode.Uri.file(B)] : undefined);
            });
            await h.run(
                () => h.panel.settings({ tab: 'shortcuts', slot: 4 }),
                async (d: Dialog) => {
                    let mark = h.mark();
                    await h.send({ type: 'dialogAction', id: d.id, field: 'shortcuts', action: 'browse', value: A });
                    assert.strictEqual(asked[0].canSelectFolders, true);
                    assert.strictEqual(asked[0].canSelectFiles, false);
                    assert.strictEqual(asked[0].defaultUri.fsPath, A, 'starts at the typed path');
                    assert.deepStrictEqual(h.since(mark, 'dialogUpdate'), [
                        { type: 'dialogUpdate', id: d.id, field: { kind: 'shortcuts', id: 'shortcuts', path: B } },
                    ]);
                    // Cancelled: no update; an empty path starts in the folder of the pane
                    mark = h.mark();
                    await h.send({ type: 'dialogAction', id: d.id, field: 'shortcuts', action: 'browse', value: '' });
                    assert.strictEqual(asked[1].defaultUri.fsPath, L);
                    assert.deepStrictEqual(h.since(mark, 'dialogUpdate'), []);
                    await h.cancel(d);
                },
            );
            assert.strictEqual(asked.length, 2);
        });
    });

    describe('keys', () => {
        it('Ctrl+0..9 and Ctrl+Shift+0..9 are bound to the no-op command; the view keys are not keybindings', async () => {
            const ext = vscode.extensions.getExtension(EXTENSION_ID)!;
            const bindings: any[] = ext.packageJSON.contributes.keybindings;
            for (const d of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
                for (const key of [`ctrl+${d}`, `ctrl+shift+${d}`]) {
                    const b = bindings.filter(k => k.key === key);
                    assert.deepStrictEqual(
                        b.map(k => k.command),
                        ['twinPane.panelKey'],
                        key,
                    );
                }
            }
            assert.ok(!bindings.some(k => k.command === 'twinPane.viewBrief' || k.command === 'twinPane.viewDetailed'));
            // Does nothing, also without a panel
            await vscode.commands.executeCommand('twinPane.panelKey');
        });

        it('the webview loads the hotkeys script before main.js', () => {
            const html: string = h.p.panel.webview.html;
            const hk = html.indexOf('hotkeys.js');
            const main = html.indexOf('main.js');
            assert.ok(hk > 0 && main > hk);
        });
    });
});

describe('panel: folder shortcuts menu (live webview)', function () {
    this.timeout(30000);
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let h: PanelHarness;

    beforeEach(async () => {
        tmp = await makeTempDir('tp-panel-sc-live-');
        await writeTree(tmp.dir, { 'left/': '', 'right/': '', 'a/': '', 'b/': '' });
        h = await PanelHarness.open(vscode.Uri.file(path.join(tmp.dir, 'left')), vscode.Uri.file(path.join(tmp.dir, 'right')), {
            live: true,
        });
    });
    afterEach(async () => {
        await h.close();
        await globalState(h).update(KEY, undefined);
        await closeCurrent();
        await tmp.cleanup();
    });

    it('the menu makes the webview modal; keys and commands are ignored then', async () => {
        for (const dir of ['a', 'b']) {
            await h.p.navigate(0, vscode.Uri.file(path.join(tmp.dir, dir)));
            h.panel.addShortcut(1);
        }
        await h.p.navigate(0, vscode.Uri.file(path.join(tmp.dir, 'left')));
        const mark = h.inbound.length;
        await h.panel.openShortcut(1);
        const modal = await until(() => h.inbound.slice(mark).find(m => m.type === 'modal'), 'modal message', 15000);
        assert.strictEqual(modal.open, true);
        await until(() => h.panel.modal, 'host modal');
        const before = h.posted.length;
        await h.send({ type: 'openShortcut', slot: 1 });
        await h.send({ type: 'addShortcut', slot: 2 });
        await sleep(100);
        assert.strictEqual(h.posted.length, before);
        assert.deepStrictEqual(h.panel.folderShortcuts(2), []);
    });
});
