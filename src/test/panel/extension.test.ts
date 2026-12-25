import * as assert from 'assert';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { activateExtension, EXTENSION_ID, makeTempDir, writeTree } from '../helpers';
import { FileManagerPanel } from '../../panel';
import { ArchiveFormat, ArchiveReader } from '../../archives';
import { SourceProvider } from '../../sources';
import { closeCurrent, PanelHarness, sleep, until } from './harness';

/* eslint-disable @typescript-eslint/no-explicit-any */

interface Api {
    registerSourceProvider(p: SourceProvider): vscode.Disposable;
    registerArchiveFormat(f: ArchiveFormat): vscode.Disposable;
}

const PANEL_COMMANDS = [
    'edit',
    'createFile',
    'copy',
    'move',
    'link',
    'rename',
    'mkdir',
    'delete',
    'deletePermanently',
    'deleteFiltered',
    'sources',
    'sourcesLeft',
    'sourcesRight',
    'search',
    'enterArchive',
    'createArchive',
    'up',
    'refresh',
    'attributes',
    'viewBrief',
    'viewDetailed',
    'openFolder',
    'openFolderNewWindow',
    'openTerminal',
    'runCommand',
];

describe('extension', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let h: PanelHarness | undefined;
    let api: Api;

    before(async () => {
        const ext = await activateExtension();
        api = ext.exports as Api;
    });
    beforeEach(async () => {
        tmp = await makeTempDir('tp-panel-ext-');
        await writeTree(tmp.dir, { 'left/a.txt': 'A', 'left/b.txt': 'BB', 'left/sub/': '', 'right/': '' });
    });
    afterEach(async () => {
        await h?.close();
        h = undefined;
        await closeCurrent();
        await tmp.cleanup();
    });

    const left = () => vscode.Uri.file(path.join(tmp.dir, 'left'));
    const right = () => vscode.Uri.file(path.join(tmp.dir, 'right'));

    describe('activate', () => {
        it('returns the public API', () => {
            assert.strictEqual(typeof api.registerSourceProvider, 'function');
            assert.strictEqual(typeof api.registerArchiveFormat, 'function');
        });

        it('registers every command contributed in package.json', async () => {
            const ext = vscode.extensions.getExtension(EXTENSION_ID)!;
            const contributed: string[] = ext.packageJSON.contributes.commands.map((c: any) => c.command);
            const all = new Set(await vscode.commands.getCommands(true));
            for (const id of contributed) {
                assert.ok(all.has(id), id);
            }
            for (const id of PANEL_COMMANDS) {
                assert.ok(contributed.includes(`twinPane.${id}`), id);
            }
            assert.ok(contributed.includes('twinPane.open'));
            assert.ok(contributed.includes('twinPane.settings'));
        });

        it('every keybinding refers to a contributed command and needs the focus context', () => {
            const ext = vscode.extensions.getExtension(EXTENSION_ID)!;
            const contributed = new Set(ext.packageJSON.contributes.commands.map((c: any) => c.command));
            for (const k of ext.packageJSON.contributes.keybindings) {
                assert.ok(contributed.has(k.command), k.command);
                // Alt+digit only while "Run in folder" is open, see run.test.ts
                const when = /^alt\+\d$/.test(k.key) ? 'twinPane.focused && twinPane.runDialog' : 'twinPane.focused';
                assert.strictEqual(k.when, when, `${k.command} (${k.key})`);
            }
        });

        it('the webview buttons only use existing commands', () => {
            const ext = vscode.extensions.getExtension(EXTENSION_ID)!;
            const contributed = new Set(ext.packageJSON.contributes.commands.map((c: any) => c.command));
            // the F1..F10 labels and commands per modifier layer live in keyLayers of main.js
            const src = fs.readFileSync(path.join(ext.extensionPath, 'media', 'main.js'), 'utf8');
            const cmds = [...src.matchAll(/F\d+: \['[^']+', '(\w+)'\]/g)].map(m => m[1]);
            assert.ok(cmds.length >= 10, 'buttons found');
            // "sources" is sent as a command id; the webview path header also uses it
            for (const c of [...cmds, 'sources']) {
                assert.ok(contributed.has(`twinPane.${c}`), c);
            }
        });
    });

    describe('twinPane.open', () => {
        it('creates FileManagerPanel.current and reuses it on the second call', async () => {
            h = await PanelHarness.open(left(), right());
            const first = FileManagerPanel.current;
            assert.ok(first);
            await vscode.commands.executeCommand('twinPane.open');
            assert.strictEqual(FileManagerPanel.current, first);
        });

        it('clears FileManagerPanel.current when the tab is closed', async () => {
            h = await PanelHarness.open(left(), right());
            h.p.panel.dispose();
            await until(() => !FileManagerPanel.current, 'disposed');
            assert.strictEqual(FileManagerPanel.current, undefined);
        });
    });

    describe('panel commands', () => {
        it('do nothing without an open panel', async () => {
            await closeCurrent();
            for (const id of PANEL_COMMANDS) {
                await vscode.commands.executeCommand(`twinPane.${id}`);
            }
            assert.strictEqual(FileManagerPanel.current, undefined);
        });

        it('run against FileManagerPanel.current', async () => {
            h = await PanelHarness.open(left(), right());
            const mark = h.mark();
            await vscode.commands.executeCommand('twinPane.viewBrief');
            await vscode.commands.executeCommand('twinPane.viewDetailed');
            assert.deepStrictEqual(
                h.since(mark, 'setView').map(m => m.view),
                ['brief', 'detailed'],
            );
            // A dialog command: answer it, then the folder exists
            const run = vscode.commands.executeCommand('twinPane.mkdir');
            const d = await h.nextDialog();
            assert.strictEqual(d.spec.title, 'Create folder');
            await h.answer(d, 'ok', { name: 'made' });
            await run;
            assert.ok(fs.statSync(path.join(left().fsPath, 'made')).isDirectory());
        });

        it('twinPane.refresh lists both panes again', async () => {
            h = await PanelHarness.open(left(), right());
            fs.writeFileSync(path.join(right().fsPath, 'new.txt'), 'x');
            const mark = h.mark();
            await vscode.commands.executeCommand('twinPane.refresh');
            const listings = h.since(mark, 'listing');
            assert.deepStrictEqual(listings.map(l => l.pane), [0, 1]);
            assert.deepStrictEqual(h.names(1), ['new.txt']);
        });

        it('are ignored while the webview reports a modal dialog', async () => {
            h = await PanelHarness.open(left(), right());
            await h.select(0, 'a.txt');
            // Over a popup (dialog: false) Alt+F1 / Alt+F2 still work, see navigation.test.ts
            await h.send({ type: 'modal', open: true, dialog: true });
            assert.strictEqual(h.panel.modal, true);
            const mark = h.mark();
            for (const id of PANEL_COMMANDS) {
                await vscode.commands.executeCommand(`twinPane.${id}`);
            }
            await vscode.commands.executeCommand('twinPane.settings');
            await sleep(50);
            assert.deepStrictEqual(h.since(mark), [], 'nothing posted');
            assert.ok(fs.existsSync(path.join(left().fsPath, 'a.txt')));

            await h.send({ type: 'modal', open: false });
            assert.strictEqual(h.panel.modal, false);
            await vscode.commands.executeCommand('twinPane.viewBrief');
            assert.strictEqual(h.since(mark, 'setView').length, 1);
        });

        it('are ignored while a host dialog is open (keys typed in a dialog)', async () => {
            h = await PanelHarness.open(left(), right());
            await h.select(0, 'a.txt');
            const pending = h.panel.mkdir();
            const d = await h.nextDialog();
            assert.strictEqual(h.panel.modal, true);
            const mark = h.mark();
            await vscode.commands.executeCommand('twinPane.deletePermanently');
            await vscode.commands.executeCommand('twinPane.copy');
            await sleep(50);
            assert.deepStrictEqual(h.since(mark, 'dialog'), [], 'no second dialog');
            await h.cancel(d);
            await pending;
            assert.strictEqual(h.panel.modal, false);
            assert.ok(fs.existsSync(path.join(left().fsPath, 'a.txt')));
        });

        it('show errors of the operation as error messages', async () => {
            h = await PanelHarness.open(left(), right());
            await h.select(0, 'a.txt');
            const run = vscode.commands.executeCommand('twinPane.copy');
            const d = await h.nextDialog();
            // Onto itself
            await h.answer(d, 'ok', { target: path.join(left().fsPath, 'a.txt') });
            await run;
            assert.ok(
                h.errors().some(e => /onto itself/.test(e)),
                JSON.stringify(h.messages),
            );
        });

        it('a cancelled operation is not shown as an error', async () => {
            fs.writeFileSync(path.join(right().fsPath, 'a.txt'), 'old');
            h = await PanelHarness.open(left(), right());
            await h.select(0, 'a.txt');
            await h.run(() => vscode.commands.executeCommand('twinPane.copy') as Promise<unknown>, {}, 'cancel');
            assert.deepStrictEqual(h.errors(), []);
            assert.strictEqual(fs.readFileSync(path.join(right().fsPath, 'a.txt'), 'utf8'), 'old');
        });
    });

    describe('"command" message from the webview', () => {
        it('runs twinPane.<id>', async () => {
            h = await PanelHarness.open(left(), right());
            const mark = h.mark();
            await h.send({ type: 'command', id: 'viewBrief' });
            assert.strictEqual(h.since(mark, 'setView')[0]?.view, 'brief');
        });

        it('is ignored while modal', async () => {
            h = await PanelHarness.open(left(), right());
            await h.send({ type: 'modal', open: true });
            const mark = h.mark();
            await h.send({ type: 'command', id: 'viewBrief' });
            assert.deepStrictEqual(h.since(mark), []);
        });
    });

    describe('twinPane.settings', () => {
        it('opens the file manager first if needed, then shows the settings dialog', async function () {
            this.timeout(30000);
            await closeCurrent();
            // Live: the real webview must send "ready" before the dialog is shown
            const tmpH = await PanelHarness.open(left(), right(), { live: true });
            await closeCurrent();
            const mark = tmpH.mark();
            const run = vscode.commands.executeCommand('twinPane.settings');
            await until(() => FileManagerPanel.current, 'panel');
            const d = await until(() => tmpH.since(mark, 'dialog')[0], 'settings dialog', 15000);
            assert.strictEqual(d.spec.title, 'Twin Pane settings');
            await (FileManagerPanel.current as any).onMessage.call(FileManagerPanel.current, { type: 'dialogResult', id: d.id });
            await run;
            await tmpH.close();
        });

        it('is ignored while the panel is modal', async () => {
            h = await PanelHarness.open(left(), right());
            await h.send({ type: 'modal', open: true });
            const mark = h.mark();
            await vscode.commands.executeCommand('twinPane.settings');
            await sleep(100);
            assert.deepStrictEqual(h.since(mark, 'dialog'), []);
        });
    });

    describe('registerSourceProvider', () => {
        it('adds a group to the source popup and removes it on dispose', async () => {
            const target = left();
            const provider: SourceProvider = {
                id: 'test',
                label: 'Test sources',
                getItems: async () => [{ label: 'Left folder', description: 'desc', uri: target }],
            };
            const reg = api.registerSourceProvider(provider);
            try {
                h = await PanelHarness.open(right(), right());
                let mark = h.mark();
                await vscode.commands.executeCommand('twinPane.sources');
                const shown = h.since(mark, 'showSources')[0];
                assert.ok(shown);
                const idx = shown.items.findIndex((i: any) => i.group === 'Test sources');
                assert.ok(idx >= 0);
                assert.deepStrictEqual(shown.items[idx], { group: 'Test sources', label: 'Left folder', description: 'desc' });
                // Picking it navigates the pane
                await h.send({ type: 'pickSource', pane: 0, index: idx });
                assert.strictEqual(h.path(0).fsPath.toLowerCase(), target.fsPath.toLowerCase());
                reg.dispose();
                mark = h.mark();
                await vscode.commands.executeCommand('twinPane.sources');
                assert.ok(!h.since(mark, 'showSources')[0].items.some((i: any) => i.group === 'Test sources'));
            } finally {
                reg.dispose();
            }
        });

        it('a failing or empty provider does not break the popup', async () => {
            const regs = [
                api.registerSourceProvider({ id: 'bad', label: 'Bad', getItems: () => Promise.reject(new Error('boom')) }),
                api.registerSourceProvider({ id: 'empty', label: 'Empty', getItems: async () => [] }),
            ];
            try {
                h = await PanelHarness.open(left(), right());
                const mark = h.mark();
                await vscode.commands.executeCommand('twinPane.sources');
                const shown = h.since(mark, 'showSources')[0];
                assert.ok(shown.items.length > 0, 'built-in sources still listed');
                assert.ok(!shown.items.some((i: any) => i.group === 'Bad' || i.group === 'Empty'));
                assert.deepStrictEqual(h.errors(), []);
            } finally {
                regs.forEach(r => r.dispose());
            }
        });
    });

    describe('registerArchiveFormat', () => {
        it('makes the panel enter files of the new format, until disposed', async () => {
            fs.writeFileSync(path.join(left().fsPath, 'x.tpfake'), 'not really an archive');
            const reader: ArchiveReader = {
                items: [
                    { path: 'inner', dir: true, size: 0, mtime: 1_700_000_000_000, encrypted: false },
                    { path: 'inner/hello.txt', dir: false, size: 5, mtime: 1_700_000_000_000, encrypted: false },
                ],
                read: async () => Buffer.from('hello'),
            };
            const format: ArchiveFormat = {
                id: 'tpfake',
                label: 'FAKE',
                extension: '.tpfake',
                capabilities: { compression: [], encryption: ['none'], volumes: false },
                canOpen: f => f.path.endsWith('.tpfake'),
                open: async () => reader,
            };
            h = await PanelHarness.open(left(), right());
            await h.select(0, 'x.tpfake');
            await h.panel.enterArchive();
            assert.ok(h.messages.some(m => m.kind === 'info' && /not a supported archive/.test(m.text)));

            const reg = api.registerArchiveFormat(format);
            try {
                await h.panel.enterArchive();
                assert.strictEqual(h.path(0).scheme, 'archive');
                assert.deepStrictEqual(h.names(0), ['inner']);
                assert.ok(h.listing(0).path.endsWith('x.tpfake > /'), h.listing(0).path);
                // Read-only format: copying into it is refused
                await h.select(1, undefined);
                fs.writeFileSync(path.join(right().fsPath, 'r.txt'), 'r');
                await h.send({ type: 'pickSource', pane: 1, index: 0 }); // no source items loaded: ignored
                await h.panel.refreshAll();
                await h.select(1, 'r.txt');
                await assert.rejects(h.panel.copyOrMove('copy'), /FAKE archives cannot be changed/);
            } finally {
                reg.dispose();
            }
            // Leave the archive, then the format is gone
            await h.send({ type: 'up', pane: 0 });
            await h.select(0, 'x.tpfake');
            h.messages.length = 0;
            const tmpFile = path.join(left().fsPath, 'y.tpfake');
            fs.writeFileSync(tmpFile, 'other');
            await h.panel.refreshAll();
            await h.select(0, 'y.tpfake');
            await h.panel.enterArchive();
            assert.ok(h.messages.some(m => m.kind === 'info' && /not a supported archive/.test(m.text)));
        });
    });
});
