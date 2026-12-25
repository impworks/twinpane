// "Run in folder" (Ctrl+Shift+R): the dialog with the predefined commands and the history,
// starting the command in the folder under the cursor, and the "Commands" tab of the settings.
// The command is never really started: the launcher of the panel is replaced.
import * as assert from 'assert';
import * as vscode from 'vscode';
import * as path from 'path';
import { EXTENSION_ID, makeTempDir, writeTree } from '../helpers';
import { FileManagerPanel } from '../../panel';
import { archiveUri } from '../../archive/uri';
import { closeCurrent, Dialog, field, globalState, messages, PanelHarness, sleep, until } from './harness';

/* eslint-disable @typescript-eslint/no-explicit-any */

const COMMANDS_KEY = 'twinPane.runCommands';
const HISTORY_KEY = 'twinPane.runHistory';

describe('panel: run in folder', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let h: PanelHarness;
    let L: string;
    let R: string;
    let launched: { command: string; cwd: string; elevated?: boolean }[];
    /** What the replaced launcher answers. */
    let outcome: () => Promise<boolean>;
    /** Whether VS Code is taken to have administrator rights. */
    let admin: boolean;

    const open = async () => {
        h = await PanelHarness.open(vscode.Uri.file(L), vscode.Uri.file(R));
        h.replace(h.p, 'launcher', (command: string, cwd: string, options?: { elevated?: boolean }) => {
            launched.push({ command, cwd, elevated: options?.elevated });
            return outcome();
        });
        h.replace(h.p, 'elevated', () => Promise.resolve(admin));
    };

    beforeEach(async () => {
        tmp = await makeTempDir('tp-panel-run-');
        L = vscode.Uri.file(path.join(tmp.dir, 'left')).fsPath;
        R = vscode.Uri.file(path.join(tmp.dir, 'right')).fsPath;
        await writeTree(tmp.dir, { 'left/a.txt': 'A', 'left/sub/': '', 'right/r.txt': 'R' });
        launched = [];
        outcome = () => Promise.resolve(true);
        admin = false;
        await open();
    });
    afterEach(async () => {
        await h.close();
        await globalState(h).update(COMMANDS_KEY, undefined);
        await globalState(h).update(HISTORY_KEY, undefined);
        await closeCurrent();
        await tmp.cleanup();
    });

    /** Stored value once it satisfies `ready` (globalState writes are echoed back asynchronously). */
    const stored = async (key: string, ready: (s: any) => boolean) => {
        await FileManagerPanel.saving;
        return until(() => {
            const s = globalState(h).get<any>(key);
            return s && ready(s) ? s : undefined;
        }, `stored ${key}`);
    };

    /** Runs the command of the dialog with the given text. */
    const type = (command: string) => h.run(() => h.panel.runCommand(), { values: { command } });

    const sameFolder = (a: string, b: string) => assert.strictEqual(a.toLowerCase(), b.toLowerCase());

    describe('dialog', () => {
        it('asks for a command and starts it in the folder under the cursor', async () => {
            await h.select(0, 'sub');
            const [d] = await type('  wt -- claude ');
            assert.strictEqual(d.spec.title, 'Run in folder');
            assert.deepStrictEqual(
                messages(d.spec).map(m => m.toLowerCase()),
                [path.join(L, 'sub').toLowerCase()],
            );
            const f = field(d.spec, 'command');
            assert.strictEqual(f.kind, 'run');
            assert.deepStrictEqual(f.presets, []);
            assert.deepStrictEqual(f.history, []);
            assert.deepStrictEqual(
                d.spec.buttons.map((b: any) => [b.id, b.label, !!b.primary]),
                [
                    ['ok', 'Run', true],
                    ['cancel', 'Cancel', false],
                ],
            );
            assert.strictEqual(launched.length, 1);
            assert.strictEqual(launched[0].command, 'wt -- claude');
            sameFolder(launched[0].cwd, path.join(L, 'sub'));
        });

        it('on "..", a file or nothing it is the folder of the active pane', async () => {
            await h.select(1, '..');
            await type('one');
            await h.select(0, 'a.txt');
            await type('two');
            await h.select(1, undefined);
            await type('three');
            await h.select(0, 'gone');
            await type('four');
            assert.deepStrictEqual(
                launched.map(l => [l.command, l.cwd.toLowerCase()]),
                [
                    ['one', R.toLowerCase()],
                    ['two', L.toLowerCase()],
                    ['three', R.toLowerCase()],
                    ['four', L.toLowerCase()],
                ],
            );
        });

        it('Cancel and an empty command start nothing', async () => {
            await h.select(0, 'sub');
            await h.run(() => h.panel.runCommand(), 'cancel');
            await type('   ');
            assert.deepStrictEqual(launched, []);
            assert.deepStrictEqual(h.p.runHistory, []);
        });

        it('folders in archives and on servers are refused without a dialog', async () => {
            h.p.paths[0] = archiveUri(vscode.Uri.file(path.join(tmp.dir, 'x.zip')), '/inner');
            await h.select(0, '..');
            const mark = h.mark();
            await h.panel.runCommand();
            assert.deepStrictEqual(h.since(mark, 'dialog'), []);
            assert.deepStrictEqual(launched, []);
            assert.deepStrictEqual(h.messages, [{ kind: 'info', text: 'Commands can only be run in local folders.' }]);
        });

        it('a command that cannot be started is reported', async () => {
            outcome = () => Promise.reject(new Error('no such thing'));
            await h.select(0, 'sub');
            await h.run(() => Promise.resolve(vscode.commands.executeCommand('twinPane.runCommand')), { values: { command: 'nope' } });
            assert.deepStrictEqual(h.errors(), ['no such thing']);
            assert.deepStrictEqual(h.p.runHistory, []);
        });

        it('Alt+digit belongs to the dialog while it is open, and only then', async () => {
            const contexts: boolean[] = [];
            const orig = vscode.commands.executeCommand;
            h.replace(vscode.commands, 'executeCommand', (id: string, ...args: any[]) => {
                if (id === 'setContext' && args[0] === 'twinPane.runDialog') {
                    contexts.push(args[1]);
                }
                return orig.call(vscode.commands, id, ...args);
            });
            await h.select(0, 'sub');
            await h.run(
                () => h.panel.runCommand(),
                async (d: Dialog) => {
                    assert.deepStrictEqual(contexts, [true]);
                    await h.cancel(d);
                },
            );
            assert.deepStrictEqual(contexts, [true, false]);
            await type('x');
            assert.deepStrictEqual(contexts, [true, false, true, false]);
        });
    });

    describe('run as administrator', () => {
        const isWin = process.platform === 'win32';
        const checkbox = (d: Dialog) => d.spec.fields.find((f: any) => f.id === 'admin');

        (isWin ? it : it.skip)('Windows: the dialog has the checkbox, off by default', async () => {
            await h.select(0, 'sub');
            const [d] = await type('plain');
            const box = checkbox(d);
            assert.strictEqual(box.kind, 'checkbox');
            assert.strictEqual(box.label, 'Run as administrator');
            assert.strictEqual(box.value, false);
            assert.strictEqual(box.disabled, false);
            assert.deepStrictEqual(
                launched.map(l => [l.command, l.elevated]),
                [['plain', false]],
            );
        });

        (isWin ? it : it.skip)('Windows: checked, the command is started with administrator rights', async () => {
            h.p.setRunCommands([{ command: 'wt -- claude' }]);
            await h.select(0, 'sub');
            await h.run(() => h.panel.runCommand(), { values: { command: 'typed', admin: true } });
            // Also a predefined command picked with Alt+N
            await h.run(() => h.panel.runCommand(), { button: 'preset:0', values: { command: 'wt -- claude', admin: true } });
            // The choice is not remembered
            const [d] = await type('again');
            assert.strictEqual(checkbox(d).value, false);
            assert.deepStrictEqual(
                launched.map(l => [l.command, l.elevated]),
                [
                    ['typed', true],
                    ['wt -- claude', true],
                    ['again', false],
                ],
            );
            sameFolder(launched[0].cwd, path.join(L, 'sub'));
            assert.deepStrictEqual(h.p.runHistory, ['again', 'typed']);
        });

        (isWin ? it : it.skip)('Windows: refused rights start nothing and leave the history alone', async () => {
            outcome = () => Promise.resolve(false);
            await h.run(() => h.panel.runCommand(), { values: { command: 'typed', admin: true } });
            assert.deepStrictEqual(h.p.runHistory, []);
            assert.deepStrictEqual(h.messages, []);
        });

        (isWin ? it : it.skip)('Windows: if VS Code has the rights already, the checkbox is set and fixed', async () => {
            admin = true;
            const [d] = await type('x');
            const box = checkbox(d);
            assert.strictEqual(box.value, true);
            assert.strictEqual(box.disabled, true);
            assert.ok(/VS Code runs as administrator/.test(box.title), box.title);
        });

        (isWin ? it.skip : it)('elsewhere there is no checkbox, and nothing is elevated', async () => {
            const [d] = await h.run(() => h.panel.runCommand(), { values: { command: 'x', admin: true } });
            assert.strictEqual(checkbox(d), undefined);
            assert.deepStrictEqual(
                launched.map(l => l.elevated),
                [false],
            );
        });
    });

    describe('history', () => {
        it('typed commands are offered the next time, most recent first, each once', async () => {
            await h.select(0, 'sub');
            await type('first');
            await type('second');
            const [d] = await type('first');
            assert.deepStrictEqual(field(d.spec, 'command').history, ['second', 'first']);
            const [again] = await h.run(() => h.panel.runCommand(), 'cancel');
            assert.deepStrictEqual(field(again.spec, 'command').history, ['first', 'second']);
            assert.deepStrictEqual(await stored(HISTORY_KEY, s => s.length === 2 && s[0] === 'first'), ['first', 'second']);
        });

        it('a command the system could not start stays out of it', async () => {
            outcome = () => Promise.resolve(false);
            await h.select(0, 'sub');
            await type('typo');
            assert.strictEqual(launched.length, 1);
            assert.deepStrictEqual(h.p.runHistory, []);
        });

        it('survives reopening the panel', async () => {
            await h.select(0, 'sub');
            await type('keep me');
            await FileManagerPanel.saving;
            await h.close();
            await open();
            const [d] = await h.run(() => h.panel.runCommand(), 'cancel');
            assert.deepStrictEqual(field(d.spec, 'command').history, ['keep me']);
        });
    });

    describe('predefined commands', () => {
        const PRESETS = [{ command: 'wt -- claude', name: 'Claude Code' }, { command: 'explorer .' }];

        it('are listed in the dialog in the order of their keys', async () => {
            h.p.setRunCommands(PRESETS);
            const [d] = await h.run(() => h.panel.runCommand(), 'cancel');
            assert.deepStrictEqual(field(d.spec, 'command').presets, [
                { command: 'wt -- claude', name: 'Claude Code' },
                { command: 'explorer .', name: '' },
            ]);
        });

        it('one picked with Alt+N is started at once and stays out of the history', async () => {
            h.p.setRunCommands(PRESETS);
            await h.select(0, 'sub');
            // The webview closes the dialog with the index of the command
            await h.run(() => h.panel.runCommand(), { button: 'preset:1', values: { command: 'explorer .' } });
            await h.run(() => h.panel.runCommand(), { button: 'preset:0', values: { command: 'something typed' } });
            assert.deepStrictEqual(
                launched.map(l => l.command),
                ['explorer .', 'wt -- claude'],
            );
            sameFolder(launched[0].cwd, path.join(L, 'sub'));
            assert.deepStrictEqual(h.p.runHistory, []);
        });

        it('a key without a command starts nothing', async () => {
            h.p.setRunCommands(PRESETS);
            await h.run(() => h.panel.runCommand(), { button: 'preset:2', values: { command: 'typed' } });
            assert.deepStrictEqual(launched, []);
        });
    });

    describe('settings tab', () => {
        const edited = (items: { command: string; name: string }[]) => ({ values: { runCommands: JSON.stringify(items) } });

        it('shows the predefined commands and the size of the history', async function () {
            this.timeout(20000);
            h.p.setRunCommands([{ command: 'wt -- claude', name: 'Claude Code' }, { command: 'explorer .' }]);
            h.p.setRunHistory(['a', 'b', 'c']);
            const [d] = await h.run(() => h.panel.settings({ tab: 'commands' }), 'cancel');
            const tabs = d.spec.fields[0];
            assert.strictEqual(tabs.active, 'commands');
            assert.strictEqual(tabs.tabs.find((t: any) => t.id === 'commands').label, 'Commands');
            const f = field(d.spec, 'runCommands');
            assert.strictEqual(f.kind, 'commands');
            assert.strictEqual(f.max, 10);
            assert.deepStrictEqual(f.items, [
                { command: 'wt -- claude', name: 'Claude Code' },
                { command: 'explorer .', name: '' },
            ]);
            const hist = field(d.spec, 'runHistory');
            assert.strictEqual(hist.kind, 'status');
            assert.strictEqual(hist.text, '3 commands');
            assert.deepStrictEqual(
                hist.actions.map((a: any) => a.id),
                ['clear'],
            );
        });

        it('OK stores the edited commands: changed, reordered, removed, named', async function () {
            this.timeout(20000);
            h.p.setRunCommands([{ command: 'a' }, { command: 'b' }, { command: 'c' }]);
            await h.run(
                () => h.panel.settings(),
                edited([
                    { command: ' c --changed ', name: ' Cee ' },
                    { command: 'a', name: '' },
                    { command: '   ', name: 'dropped' },
                ]),
            );
            const expected = [{ command: 'c --changed', name: 'Cee' }, { command: 'a' }];
            assert.deepStrictEqual(h.p.runCommands, expected);
            assert.deepStrictEqual(await stored(COMMANDS_KEY, s => s.length === 2), expected);
            // Offered by the dialog from now on
            const [d] = await h.run(() => h.panel.runCommand(), 'cancel');
            assert.deepStrictEqual(
                field(d.spec, 'command').presets.map((p: any) => p.command),
                ['c --changed', 'a'],
            );
        });

        it('keeps ten commands at most', async function () {
            this.timeout(20000);
            await h.run(() => h.panel.settings(), edited(Array.from({ length: 12 }, (_, i) => ({ command: `c${i}`, name: '' }))));
            assert.strictEqual(h.p.runCommands.length, 10);
            assert.strictEqual(h.p.runCommands[9].command, 'c9');
        });

        it('Cancel and OK without the field change nothing', async function () {
            this.timeout(20000);
            h.p.setRunCommands([{ command: 'a' }]);
            await h.run(() => h.panel.settings(), 'cancel');
            await h.run(() => h.panel.settings(), {});
            assert.deepStrictEqual(h.p.runCommands, [{ command: 'a' }]);
        });

        it('"Clear..." empties the history at once, after a confirmation', async function () {
            this.timeout(30000);
            h.p.setRunHistory(['a', 'b']);
            const pending = h.panel.settings({ tab: 'commands' });
            const d = await h.nextDialog(15000);

            // Not confirmed: kept
            let mark = h.mark();
            let action = h.send({ type: 'dialogAction', id: d.id, field: 'runHistory', action: 'clear' });
            let confirm = await h.nextDialog();
            assert.strictEqual(confirm.spec.title, 'Clear command history');
            assert.ok(messages(confirm.spec)[0].includes('all 2 commands'), messages(confirm.spec)[0]);
            await h.cancel(confirm);
            await action;
            assert.deepStrictEqual(h.p.runHistory, ['a', 'b']);
            assert.deepStrictEqual(h.since(mark, 'dialogUpdate'), []);

            mark = h.mark();
            action = h.send({ type: 'dialogAction', id: d.id, field: 'runHistory', action: 'clear' });
            confirm = await h.nextDialog();
            await h.answer(confirm);
            await action;
            assert.deepStrictEqual(h.p.runHistory, []);
            const updates = h.since(mark, 'dialogUpdate');
            assert.strictEqual(updates.length, 1);
            assert.strictEqual(updates[0].id, d.id);
            assert.strictEqual(updates[0].field.id, 'runHistory');
            assert.strictEqual(updates[0].field.text, 'Empty');
            assert.deepStrictEqual(updates[0].field.actions, []);
            await stored(HISTORY_KEY, s => s.length === 0);

            // Nothing left to clear: no question
            mark = h.mark();
            await h.send({ type: 'dialogAction', id: d.id, field: 'runHistory', action: 'clear' });
            assert.deepStrictEqual(h.since(mark, 'dialog'), []);

            // Cancelling the settings does not bring it back
            await h.cancel(d);
            await pending;
            assert.deepStrictEqual(h.p.runHistory, []);
            const [next] = await h.run(() => h.panel.runCommand(), 'cancel');
            assert.deepStrictEqual(field(next.spec, 'command').history, []);
        });
    });

    describe('keys', () => {
        it('Ctrl+Shift+R is the command; it is ignored while a dialog is open', async () => {
            const ext = vscode.extensions.getExtension(EXTENSION_ID)!;
            const bindings: any[] = ext.packageJSON.contributes.keybindings;
            assert.deepStrictEqual(
                bindings.filter(k => k.key === 'ctrl+shift+r').map(k => [k.command, k.when]),
                [['twinPane.runCommand', 'twinPane.focused']],
            );
            const pending = vscode.commands.executeCommand('twinPane.runCommand');
            const d = await h.nextDialog();
            assert.strictEqual(d.spec.title, 'Run in folder');
            const mark = h.mark();
            await vscode.commands.executeCommand('twinPane.runCommand');
            await sleep(50);
            assert.deepStrictEqual(h.since(mark, 'dialog'), [], 'no second dialog');
            await h.cancel(d);
            await pending;
        });

        it('Alt+0..9 are bound to the no-op command while the dialog is open only', () => {
            const ext = vscode.extensions.getExtension(EXTENSION_ID)!;
            const bindings: any[] = ext.packageJSON.contributes.keybindings;
            for (const d of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
                assert.deepStrictEqual(
                    bindings.filter(k => k.key === `alt+${d}`).map(k => [k.command, k.when]),
                    [['twinPane.panelKey', 'twinPane.focused && twinPane.runDialog']],
                    `alt+${d}`,
                );
            }
        });

        it('the webview loads the run script before main.js', () => {
            const html: string = h.p.panel.webview.html;
            const run = html.indexOf('run.js');
            const main = html.indexOf('main.js');
            assert.ok(run > 0 && main > run);
        });
    });
});

describe('panel: run in folder (live webview)', function () {
    this.timeout(30000);
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let h: PanelHarness;
    let launched: string[];

    beforeEach(async () => {
        tmp = await makeTempDir('tp-panel-run-live-');
        await writeTree(tmp.dir, { 'left/': '', 'right/': '' });
        h = await PanelHarness.open(vscode.Uri.file(path.join(tmp.dir, 'left')), vscode.Uri.file(path.join(tmp.dir, 'right')), {
            live: true,
        });
        launched = [];
        h.replace(h.p, 'launcher', (command: string) => {
            launched.push(command);
            return Promise.resolve(true);
        });
        h.p.setRunCommands([{ command: 'wt -- claude', name: 'Claude Code' }, { command: 'explorer .' }]);
        h.p.setRunHistory(['git status', 'wt']);
    });
    afterEach(async () => {
        await h.close();
        await globalState(h).update(COMMANDS_KEY, undefined);
        await globalState(h).update(HISTORY_KEY, undefined);
        await closeCurrent();
        await tmp.cleanup();
    });

    // The webview only reports a dialog as open once all of its fields were built
    const dialogShown = (mark: number) =>
        until(() => h.inbound.slice(mark).find(m => m.type === 'modal' && m.open && m.dialog), 'dialog shown by the webview', 15000);

    it('the webview shows the dialog with predefined commands and history', async () => {
        const mark = h.inbound.length;
        const pending = h.panel.runCommand();
        await dialogShown(mark);
        assert.strictEqual(h.panel.modal, true);
        // Simulates the webview closing the dialog with Alt+2
        const d = await h.nextDialog();
        await h.answer(d, 'preset:1', { command: 'explorer .' });
        await pending;
        assert.deepStrictEqual(launched, ['explorer .']);
    });

    it('the webview shows the "Commands" tab of the settings', async () => {
        const mark = h.inbound.length;
        const pending = h.panel.settings({ tab: 'commands' });
        await dialogShown(mark);
        const d = await h.nextDialog();
        await h.cancel(d);
        await pending;
    });
});
