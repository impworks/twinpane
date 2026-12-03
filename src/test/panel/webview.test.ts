// End-to-end tests with the real webview script (media/main.js): the host messages are
// forwarded to the webview, and what the webview sends back is checked.
import * as assert from 'assert';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { makeTempDir, writeTree } from '../helpers';
import { closeCurrent, globalState, PanelHarness, sleep, until } from './harness';

/* eslint-disable @typescript-eslint/no-explicit-any */

describe('panel: webview script (live)', function () {
    this.timeout(30000);
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let h: PanelHarness;
    let L: string;
    let R: string;

    beforeEach(async () => {
        tmp = await makeTempDir('tp-panel-live-');
        L = vscode.Uri.file(path.join(tmp.dir, 'left')).fsPath;
        R = vscode.Uri.file(path.join(tmp.dir, 'right')).fsPath;
        await writeTree(tmp.dir, {
            'left/a.txt': 'A',
            'left/b.txt': 'BB',
            'left/c.txt': 'CCC',
            'left/.hidden': 'h',
            'left/sub/': '',
            'right/r.txt': 'r',
        });
        h = await PanelHarness.open(vscode.Uri.file(L), vscode.Uri.file(R), { live: true });
    });
    afterEach(async () => {
        await h.close();
        await globalState(h).update('twinPane.views', undefined);
        await closeCurrent();
        await tmp.cleanup();
    });

    /** Waits for the next "state" message from the webview after `mark` (index into inbound). */
    const nextState = (mark: number, pred: (s: any) => boolean = () => true) =>
        until(
            () =>
                h.inbound
                    .slice(mark)
                    .filter(m => m.type === 'state')
                    .map(m => m.state)
                    .reverse()
                    .find(pred),
            'state from the webview',
            15000,
        );

    it('the webview starts with "ready" and reports cursor and selection after the listings', async () => {
        assert.ok(h.inbound.some(m => m.type === 'ready'));
        const s = await nextState(0, st => st.panes[0].cursor !== undefined && st.panes[1].cursor !== undefined);
        assert.strictEqual(s.active, 0);
        // Not at a root: the first row is ".."
        assert.strictEqual(s.panes[0].cursor, '..');
        assert.deepStrictEqual(s.panes[0].selected, []);
        // The host uses the reported state
        await until(() => h.p.ui.panes[0].cursor === '..', 'host state');
    });

    it('puts the cursor on the focused item, matching case-insensitively', async () => {
        await nextState(0, st => st.panes[0].cursor === '..');
        const mark = h.inbound.length;
        await h.p.refresh(0, { focus: 'B.TXT' });
        const s = await nextState(mark, st => st.panes[0].cursor !== '..');
        assert.strictEqual(s.panes[0].cursor, 'b.txt');
        // Commands now act on it
        await until(() => h.p.targetNames(0)[0] === 'b.txt', 'host cursor');
    });

    it('keeps the cursor near its position when the item disappears', async () => {
        await nextState(0, st => st.panes[0].cursor === '..');
        let mark = h.inbound.length;
        await h.p.refresh(0, { focus: 'b.txt' });
        await nextState(mark, st => st.panes[0].cursor === 'b.txt');
        fs.unlinkSync(path.join(L, 'b.txt'));
        mark = h.inbound.length;
        await h.p.refresh(0);
        const s = await nextState(mark);
        assert.strictEqual(s.panes[0].cursor, 'c.txt');
    });

    it('going up puts the cursor on the folder it came from', async () => {
        await nextState(0, st => st.panes[0].cursor === '..');
        let mark = h.inbound.length;
        await h.p.refresh(0, { focus: 'c.txt' });
        await nextState(mark, st => st.panes[0].cursor === 'c.txt');
        mark = h.inbound.length;
        await h.send({ type: 'up', pane: 0 });
        const s = await nextState(mark);
        assert.strictEqual(s.panes[0].cursor, 'left');
    });

    it('"setActive" switches the active pane', async () => {
        await nextState(0, st => st.panes[1].cursor !== undefined);
        const mark = h.inbound.length;
        (h.p as any).post({ type: 'setActive', pane: 1 });
        const s = await nextState(mark, st => st.active === 1);
        assert.strictEqual(s.active, 1);
        await until(() => h.p.active === 1, 'host active pane');
    });

    it('"setView" changes the view of the active pane and the webview stores it', async () => {
        await nextState(0);
        const mark = h.inbound.length;
        await vscode.commands.executeCommand('twinPane.viewBrief');
        const vs = await until(() => h.inbound.slice(mark).find(m => m.type === 'viewState'), 'viewState', 15000);
        assert.strictEqual(vs.panes[0].view, 'brief');
        assert.strictEqual(vs.panes[1].view, 'detailed');
        assert.strictEqual(vs.panes[0].sortKey, 'name');
        await until(() => (globalState(h).get<any[]>('twinPane.views') ?? [])[0]?.view === 'brief', 'stored view');
        // Setting the same view again sends nothing
        const again = h.inbound.length;
        await vscode.commands.executeCommand('twinPane.viewBrief');
        await sleep(300);
        assert.ok(!h.inbound.slice(again).some(m => m.type === 'viewState'));
    });

    it('hiding hidden files moves the cursor off a hidden item', async () => {
        await nextState(0, st => st.panes[0].cursor === '..');
        let mark = h.inbound.length;
        await h.p.refresh(0, { focus: '.hidden' });
        await nextState(mark, st => st.panes[0].cursor === '.hidden');
        mark = h.inbound.length;
        (h.p as any).post({ type: 'config', showExt: false, dateFormat: 'YYYY-MM-DD', showHidden: false });
        const s = await nextState(mark, st => st.panes[0].cursor !== '.hidden');
        assert.notStrictEqual(s.panes[0].cursor, '.hidden');
    });

    it('a host dialog makes the webview modal, so keybinding commands are ignored', async () => {
        await nextState(0);
        const mark = h.inbound.length;
        const pending = h.panel.mkdir();
        const modal = await until(() => h.inbound.slice(mark).find(m => m.type === 'modal'), 'modal message', 15000);
        assert.strictEqual(modal.open, true);
        assert.strictEqual(h.panel.modal, true);
        // Simulates the webview closing the dialog with OK
        const d = await h.nextDialog();
        await h.answer(d, 'ok', { name: 'fromlive' });
        await pending;
        assert.ok(fs.statSync(path.join(L, 'fromlive')).isDirectory());
        // The real webview still shows its dialog: still modal until it reports otherwise
        assert.strictEqual(h.panel.modal, true);
    });

    it('the source popup makes the webview modal', async () => {
        await nextState(0);
        const mark = h.inbound.length;
        await vscode.commands.executeCommand('twinPane.sources');
        const modal = await until(() => h.inbound.slice(mark).find(m => m.type === 'modal'), 'modal message', 15000);
        assert.strictEqual(modal.open, true);
        await until(() => h.panel.modal, 'host modal');
        // Ignored now
        const before = h.posted.length;
        await vscode.commands.executeCommand('twinPane.viewBrief');
        assert.strictEqual(h.posted.length, before);
    });

    it('Alt+F2 over the source list of the left pane moves it to the right pane', async () => {
        await nextState(0);
        let mark = h.inbound.length;
        await vscode.commands.executeCommand('twinPane.sourcesLeft');
        await until(() => h.inbound.slice(mark).find(m => m.type === 'modal' && m.open && !m.dialog), 'popup open', 15000);
        await until(() => h.panel.modal, 'host modal');
        mark = h.inbound.length;
        await vscode.commands.executeCommand('twinPane.sourcesRight');
        // The popup moves to the right pane, which becomes active
        const state = await until(() => h.inbound.slice(mark).find(m => m.type === 'state' && m.state.active === 1), 'right pane active', 15000);
        assert.ok(state);
        assert.strictEqual(h.panel.modal, true);
        assert.strictEqual(h.panel.dialogOpen, false);
    });

    it('sending "ready" again resets the modal state', async () => {
        await nextState(0);
        await vscode.commands.executeCommand('twinPane.sources');
        await until(() => h.panel.modal, 'host modal');
        await h.send({ type: 'ready' });
        assert.strictEqual(h.panel.modal, false);
    });
});
