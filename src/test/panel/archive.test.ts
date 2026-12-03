import * as assert from 'assert';
import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { findSevenZip, makeTempDir, readTree, writeTree } from '../helpers';
import { archiveUri } from '../../archive/uri';
import { closeCurrent, field, messages, PanelHarness } from './harness';

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Relative paths inside an archive (folders with a trailing "/"), through the archive:// file system. */
async function archiveTree(file: string): Promise<string[]> {
    const out: string[] = [];
    const walk = async (inner: string) => {
        for (const [name, type] of await vscode.workspace.fs.readDirectory(archiveUri(vscode.Uri.file(file), inner))) {
            const rel = (inner === '/' ? '' : inner.slice(1) + '/') + name;
            if (type & vscode.FileType.Directory) {
                out.push(rel + '/');
                await walk('/' + rel);
            } else {
                out.push(rel);
            }
        }
    };
    await walk('/');
    return out.sort();
}

async function archiveText(file: string, inner: string): Promise<string> {
    return Buffer.from(await vscode.workspace.fs.readFile(archiveUri(vscode.Uri.file(file), inner))).toString('utf8');
}

describe('panel: archives', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let h: PanelHarness;
    let L: string;
    let R: string;

    beforeEach(async () => {
        tmp = await makeTempDir('tp-panel-arc-');
        L = vscode.Uri.file(path.join(tmp.dir, 'left')).fsPath;
        R = vscode.Uri.file(path.join(tmp.dir, 'right')).fsPath;
        await writeTree(tmp.dir, {
            'left/a.txt': 'AAA',
            'left/b.txt': 'BB',
            'left/dir/x.txt': 'X',
            'right/': '',
        });
        h = await PanelHarness.open(vscode.Uri.file(L), vscode.Uri.file(R));
    });
    afterEach(async () => {
        await h.close();
        await closeCurrent();
        await tmp.cleanup();
    });

    /** Packs items of the left pane into `name` (in the left folder) with default options. */
    async function pack(names: string[], name: string, values: Record<string, string | boolean> = {}) {
        await h.select(0, names[0], names);
        await h.run(() => h.panel.createArchive(), { values: { name, ...values } });
        return path.join(L, name);
    }

    describe('create archive (Shift+F1)', () => {
        it('offers a name and the formats, then creates a ZIP', async () => {
            await h.select(0, 'a.txt');
            const [d] = await h.run(() => h.panel.createArchive(), {});
            assert.strictEqual(d.spec.title, 'Create archive');
            assert.strictEqual(messages(d.spec)[0], 'Pack "a.txt"');
            const name = field(d.spec, 'name');
            assert.strictEqual(name.value, 'a.txt.zip');
            assert.deepStrictEqual(name.select, [0, 5]);
            assert.strictEqual(name.extensionFrom.id, 'format');
            assert.strictEqual(name.extensionFrom.map.zip, '.zip');
            assert.strictEqual(name.extensionFrom.map.tgz, '.tar.gz');
            const format = field(d.spec, 'format');
            assert.strictEqual(format.value, 'zip');
            const ids = format.options.map((o: any) => o.value);
            for (const id of ['zip', 'tar', 'tgz', 'tzst', '7z', 'rar']) {
                assert.ok(ids.includes(id), id);
            }
            const rar = format.options.find((o: any) => o.value === 'rar');
            assert.strictEqual(rar.disabled, true, 'RAR needs WinRAR');
            assert.ok(rar.label.endsWith('(not available)'));
            assert.ok(typeof format.info === 'string' && format.info.length > 0);
            // Dependent options
            assert.deepStrictEqual(field(d.spec, 'compression').allowed.map.zip, ['store', 'fastest', 'normal', 'best']);
            assert.deepStrictEqual(field(d.spec, 'encryption').allowed.map.tar, ['none']);
            assert.deepStrictEqual(field(d.spec, 'password').when, [{ id: 'encryption', notIn: ['none'] }]);
            assert.ok(field(d.spec, 'split').when[0].in.includes('zip'));
            assert.strictEqual(field(d.spec, 'volumeSize').value, '100MB');
            assert.strictEqual(field(d.spec, 'filter').kind, 'filter');

            const file = path.join(L, 'a.txt.zip');
            assert.ok(fs.statSync(file).size > 0);
            assert.deepStrictEqual(await archiveTree(file), ['a.txt']);
            assert.strictEqual(await archiveText(file, '/a.txt'), 'AAA');
            assert.strictEqual(h.listing(0).focus, 'a.txt.zip');
        });

        it('several items: named after the folder, folders packed recursively', async () => {
            await h.select(0, 'a.txt', ['a.txt', 'dir']);
            const [d] = await h.run(() => h.panel.createArchive(), {});
            assert.strictEqual(field(d.spec, 'name').value, 'left.zip');
            assert.strictEqual(messages(d.spec)[0], 'Pack 2 items');
            assert.deepStrictEqual(await archiveTree(path.join(L, 'left.zip')), ['a.txt', 'dir/', 'dir/x.txt']);
        });

        it('creates TAR.GZ and TAR archives', async () => {
            const tgz = await pack(['a.txt', 'b.txt'], 'p.tar.gz', { format: 'tgz', compression: 'best' });
            assert.deepStrictEqual(await archiveTree(tgz), ['a.txt', 'b.txt']);
            const gz = fs.readFileSync(tgz);
            assert.strictEqual(gz[0], 0x1f);
            assert.strictEqual(gz[1], 0x8b);
            const tar = await pack(['dir'], 'p.tar', { format: 'tar' });
            assert.deepStrictEqual(await archiveTree(tar), ['dir/', 'dir/x.txt']);
        });

        it('an unknown compression level falls back to the format default', async () => {
            const file = await pack(['a.txt'], 'c.zip', { compression: 'ultra-bogus' });
            assert.strictEqual(await archiveText(file, '/a.txt'), 'AAA');
        });

        it('an encryption the format does not support is ignored', async () => {
            const file = await pack(['a.txt'], 'e.tar', { format: 'tar', encryption: 'files', password: '' });
            assert.deepStrictEqual(await archiveTree(file), ['a.txt']);
        });

        it('a relative name with a folder creates the archive there', async () => {
            await pack(['a.txt'], 'dir\\in.zip');
            assert.deepStrictEqual(await archiveTree(path.join(L, 'dir', 'in.zip')), ['a.txt']);
        });

        it('an existing archive: "Add to it" keeps the old entries', async () => {
            const file = await pack(['a.txt'], 'x.zip');
            await h.panel.refreshAll();
            await h.select(0, 'b.txt');
            const dialogs = await h.run(() => h.panel.createArchive(), { values: { name: 'x.zip' } }, { button: 'add' });
            const c = dialogs[1].spec;
            assert.strictEqual(c.title, 'Archive already exists');
            assert.strictEqual(messages(c)[0], file);
            assert.deepStrictEqual(
                c.buttons.map((b: any) => [b.id, !!b.primary]),
                [
                    ['add', true],
                    ['replace', false],
                    ['cancel', false],
                ],
            );
            assert.deepStrictEqual(await archiveTree(file), ['a.txt', 'b.txt']);
        });

        it('an existing archive: "Replace" starts a new one', async () => {
            const file = await pack(['a.txt'], 'x.zip');
            await h.panel.refreshAll();
            await h.select(0, 'b.txt');
            await h.run(() => h.panel.createArchive(), { values: { name: 'x.zip' } }, { button: 'replace' });
            assert.deepStrictEqual(await archiveTree(file), ['b.txt']);
        });

        it('an existing archive: Cancel leaves it alone', async () => {
            const file = await pack(['a.txt'], 'x.zip');
            const before = fs.readFileSync(file);
            await h.panel.refreshAll();
            await h.select(0, 'b.txt');
            await h.run(() => h.panel.createArchive(), { values: { name: 'x.zip' } }, 'cancel');
            assert.deepStrictEqual(fs.readFileSync(file), before);
        });

        it('an existing file that is no archive can only be replaced', async () => {
            await h.select(0, 'b.txt');
            const dialogs = await h.run(() => h.panel.createArchive(), { values: { name: 'a.txt' } }, { button: 'replace' });
            assert.deepStrictEqual(
                dialogs[1].spec.buttons.map((b: any) => [b.id, !!b.primary]),
                [
                    ['replace', true],
                    ['cancel', false],
                ],
            );
            // The file is now a ZIP archive containing b.txt
            assert.strictEqual(fs.readFileSync(path.join(L, 'a.txt')).subarray(0, 2).toString(), 'PK');
        });

        it('rejects invalid input', async () => {
            await h.select(0, 'a.txt');
            await assert.rejects(h.run(() => h.panel.createArchive(), { values: { name: 'dir' } }), /is a folder/);
            await assert.rejects(
                h.run(() => h.panel.createArchive(), { values: { name: 'e.zip', encryption: 'files', password: '' } }),
                /Enter a password for the encryption/,
            );
            await assert.rejects(
                h.run(() => h.panel.createArchive(), { values: { name: 's.zip', split: true, volumeSize: 'lots' } }),
                /"lots" is not a valid size/,
            );
            await assert.rejects(
                h.run(() => h.panel.createArchive(), { values: { name: 's.zip', split: true, volumeSize: '1KB' } }),
                /at least 64\.0 KB/,
            );
            await assert.rejects(
                h.run(() => h.panel.createArchive(), { values: { name: 'r.rar', format: 'rar' } }),
                /RAR/,
            );
            await assert.rejects(
                h.run(() => h.panel.createArchive(), { values: { name: 'other://host/x.zip' } }),
                /only be created on the local file system/,
            );
            assert.deepStrictEqual(await readTree(L), ['a.txt', 'b.txt', 'dir/', 'dir/x.txt']);
        });

        it('an unknown format id falls back to the default format', async () => {
            const file = await pack(['a.txt'], 'f.zip', { format: 'nope' });
            assert.strictEqual(fs.readFileSync(file).subarray(0, 2).toString(), 'PK');
        });

        it('split into volumes is ignored when not ticked', async () => {
            const file = await pack(['a.txt'], 'v.zip', { split: false, volumeSize: 'garbage' });
            assert.deepStrictEqual(await archiveTree(file), ['a.txt']);
        });

        it('Cancel, an empty name or no items create nothing', async () => {
            await h.select(0, 'a.txt');
            await h.run(() => h.panel.createArchive(), 'cancel');
            await h.run(() => h.panel.createArchive(), { values: { name: ' ' } });
            await h.select(0, '..');
            const mark = h.mark();
            await h.panel.createArchive();
            assert.deepStrictEqual(h.since(mark), []);
            assert.deepStrictEqual(await readTree(L), ['a.txt', 'b.txt', 'dir/', 'dir/x.txt']);
        });

        it('creates a 7Z archive when 7-Zip is configured', async function () {
            this.timeout(30000);
            const seven = findSevenZip();
            if (!seven) {
                this.skip();
            }
            const cfg = vscode.workspace.getConfiguration('twinPane.integrations');
            await cfg.update('sevenZipPath', seven, vscode.ConfigurationTarget.Global);
            try {
                await h.select(0, 'a.txt', ['a.txt', 'dir']);
                const [d] = await h.run(() => h.panel.createArchive(), { values: { name: 's.7z', format: '7z' } });
                const opt = field(d.spec, 'format').options.find((o: any) => o.value === '7z');
                assert.ok(!opt.disabled, '7z enabled');
                assert.deepStrictEqual(await archiveTree(path.join(L, 's.7z')), ['a.txt', 'dir/', 'dir/x.txt']);
            } finally {
                await cfg.update('sevenZipPath', undefined, vscode.ConfigurationTarget.Global);
            }
        });
    });

    describe('inside an archive', () => {
        let zip: string;
        beforeEach(async () => {
            zip = await pack(['a.txt', 'dir'], 'z.zip');
            await h.panel.refreshAll();
            await h.select(0, 'z.zip');
            await h.panel.enterArchive();
        });

        it('enterArchive shows the archive root', async () => {
            const l = h.listing(0);
            assert.strictEqual(h.path(0).scheme, 'archive');
            assert.strictEqual(l.path, `${zip} > /`);
            assert.strictEqual(l.isRoot, false);
            assert.strictEqual(l.clearSelection, true);
            assert.deepStrictEqual(h.names(0), ['dir', 'a.txt']);
        });

        it('folders inside the archive and ".." work, leaving it at the root', async () => {
            await h.send({ type: 'activate', pane: 0, name: 'dir' });
            assert.strictEqual(h.listing(0).path, `${zip} > /dir/`);
            assert.deepStrictEqual(h.names(0), ['x.txt']);
            await h.send({ type: 'activate', pane: 0, name: '..' });
            assert.strictEqual(h.listing(0).path, `${zip} > /`);
            assert.strictEqual(h.listing(0).focus, 'dir');
            await h.send({ type: 'up', pane: 0 });
            assert.strictEqual(h.listing(0).path, L);
            assert.strictEqual(h.listing(0).focus, 'z.zip');
        });

        it('enterArchive on a folder or ".." navigates like Enter', async () => {
            await h.select(0, 'dir');
            await h.panel.enterArchive();
            assert.strictEqual(h.listing(0).path, `${zip} > /dir/`);
            await h.select(0, '..');
            await h.panel.enterArchive();
            assert.strictEqual(h.listing(0).path, `${zip} > /`);
        });

        it('copies a file from the other pane into the archive', async () => {
            fs.writeFileSync(path.join(R, 'r.txt'), 'R');
            await h.panel.refreshAll();
            await h.select(1, 'r.txt');
            const [d] = await h.run(() => h.panel.copyOrMove('copy'), {});
            assert.strictEqual(d.spec.title, 'Add files to archive');
            assert.strictEqual(messages(d.spec)[0], 'Copy "r.txt"');
            const target = field(d.spec, 'target');
            assert.strictEqual(target.readonly, true);
            assert.strictEqual(target.value, `${zip} > /`);
            assert.strictEqual(d.spec.buttons[0].label, 'Add');
            // Single format: options are disabled per capability, no "allowed" map
            const enc = field(d.spec, 'encryption');
            assert.strictEqual(enc.allowed, undefined);
            assert.strictEqual(enc.options.find((o: any) => o.value === 'filesAndHeader').disabled, true);
            assert.strictEqual(enc.title, 'AES-256');
            assert.ok(!allIds(d.spec).includes('split'), 'no volumes when adding');
            assert.deepStrictEqual(await archiveTree(zip), ['a.txt', 'dir/', 'dir/x.txt', 'r.txt']);
            assert.ok(fs.existsSync(path.join(R, 'r.txt')));
            assert.strictEqual(h.listing(0).focus, 'r.txt');
        });

        it('moves a file into the archive', async () => {
            fs.writeFileSync(path.join(R, 'm.txt'), 'M');
            await h.panel.refreshAll();
            await h.select(1, 'm.txt');
            const [d] = await h.run(() => h.panel.copyOrMove('move'), {});
            assert.strictEqual(d.spec.buttons[0].label, 'Move');
            assert.strictEqual(messages(d.spec)[0], 'Move "m.txt"');
            assert.strictEqual(await archiveText(zip, '/m.txt'), 'M');
            assert.ok(!fs.existsSync(path.join(R, 'm.txt')));
        });

        it('adding to the archive asks for conflicts', async () => {
            fs.writeFileSync(path.join(R, 'a.txt'), 'new');
            await h.panel.refreshAll();
            await h.select(1, 'a.txt');
            await h.run(() => h.panel.copyOrMove('copy'), {}, { button: 'overwrite' });
            assert.strictEqual(await archiveText(zip, '/a.txt'), 'new');
        });

        it('Cancel in the add dialog changes nothing', async () => {
            fs.writeFileSync(path.join(R, 'r.txt'), 'R');
            await h.panel.refreshAll();
            await h.select(1, 'r.txt');
            const before = fs.readFileSync(zip);
            await h.run(() => h.panel.copyOrMove('copy'), 'cancel');
            assert.deepStrictEqual(fs.readFileSync(zip), before);
        });

        it('copies out of the archive into a folder', async () => {
            await h.select(0, 'a.txt', ['a.txt', 'dir']);
            await h.run(() => h.panel.copyOrMove('copy'), {});
            assert.deepStrictEqual(await readTree(R), ['a.txt', 'dir/', 'dir/x.txt']);
            assert.strictEqual(fs.readFileSync(path.join(R, 'a.txt'), 'utf8'), 'AAA');
        });

        it('deletes from the archive (F8 and Shift+F8 alike)', async () => {
            await h.select(0, 'a.txt');
            const [d] = await h.run(() => h.panel.delete(false), {});
            assert.strictEqual(d.spec.title, 'Delete from archive');
            assert.deepStrictEqual(messages(d.spec), ['Delete "a.txt" from the archive?', 'This cannot be undone.']);
            assert.strictEqual(d.spec.buttons[0].label, 'Delete');
            assert.deepStrictEqual(await archiveTree(zip), ['dir/', 'dir/x.txt']);
            await h.select(0, 'dir');
            await h.run(() => h.panel.delete(true), {});
            assert.deepStrictEqual(h.names(0), []);
        });

        it('deleting the folder shown in the other pane moves that pane to the nearest existing folder in the archive', async () => {
            await h.run(() => h.panel.mkdir(), { values: { name: 'dir/sub/deep' } });
            assert.ok(await h.p.navigate(1, archiveUri(vscode.Uri.file(zip), '/dir/sub/deep')));
            await h.select(0, 'dir');
            await h.send({ type: 'activate', pane: 0, name: 'dir' });
            await h.select(0, 'sub');
            await h.run(() => h.panel.delete(true), {});
            assert.deepStrictEqual(await archiveTree(zip), ['a.txt', 'dir/', 'dir/x.txt']);
            assert.deepStrictEqual(h.errors(), []);
            assert.strictEqual(h.listing(1).path, `${zip} > /dir/`);
            assert.deepStrictEqual(h.names(1), ['x.txt']);
        });

        it('creates folders and renames inside the archive', async () => {
            await h.run(() => h.panel.mkdir(), { values: { name: 'n1/n2' } });
            assert.strictEqual(h.listing(0).focus, 'n1');
            await h.select(0, 'a.txt');
            await h.run(() => h.panel.rename(), { values: { name: 'renamed.txt' } });
            const tree = await archiveTree(zip);
            assert.ok(tree.includes('n1/n2/'), JSON.stringify(tree));
            assert.ok(tree.includes('renamed.txt'));
            assert.ok(!tree.includes('a.txt'));
        });

        it('creates a file inside the archive and opens it', async () => {
            await h.run(() => h.panel.createFile(), { values: { name: 'new.txt' } });
            assert.ok((await archiveTree(zip)).includes('new.txt'));
            assert.strictEqual(vscode.window.activeTextEditor?.document.uri.scheme, 'archive');
        });

        it('edit (F4) opens a file of the archive in an editor', async () => {
            await h.select(0, 'a.txt');
            await h.panel.edit();
            const doc = vscode.window.activeTextEditor?.document;
            assert.strictEqual(doc?.uri.scheme, 'archive');
            assert.strictEqual(doc?.getText(), 'AAA');
        });

        it('Enter on a file extracts it to a temporary file for the system application', async () => {
            await h.send({ type: 'activate', pane: 0, name: 'a.txt' });
            assert.strictEqual(h.opened.length, 1);
            const file = h.opened[0].fsPath;
            try {
                assert.ok(file.toLowerCase().startsWith(path.join(os.tmpdir(), 'twin-pane-open').toLowerCase()), file);
                assert.strictEqual(path.basename(file), 'a.txt');
                assert.strictEqual(fs.readFileSync(file, 'utf8'), 'AAA');
            } finally {
                fs.rmSync(path.dirname(file), { recursive: true, force: true });
            }
        });

        it('Shift+Enter does nothing inside archives', async () => {
            await h.send({ type: 'openExternal', pane: 0, name: 'dir' });
            await h.send({ type: 'openExternal', pane: 0, name: '..' });
            assert.deepStrictEqual(h.opened, []);
        });

        it('Ctrl+Enter and Ctrl+Shift+T are refused inside archives', async () => {
            let calls = 0;
            h.replace(vscode.window, 'createTerminal', () => {
                calls++;
                return { show: () => undefined };
            });
            await h.select(0, 'dir');
            await h.panel.openTerminal();
            await h.select(0, '..');
            await h.panel.openFolderInVsCode(false);
            assert.strictEqual(calls, 0);
            assert.strictEqual(h.messages.filter(m => m.kind === 'info' && /Only local folders/.test(m.text)).length, 2);
        });

        it('links and attributes are refused inside archives', async () => {
            await h.select(0, 'a.txt');
            await assert.rejects(h.panel.link(), /Links can only be created on the local file system/);
            await h.panel.attributes();
            assert.ok(h.messages.some(m => m.kind === 'info' && /only be shown for local files/.test(m.text)));
        });

        it('createArchive from inside an archive puts the new one next to it', async () => {
            await h.select(0, 'a.txt', ['a.txt', 'dir']);
            const [d] = await h.run(() => h.panel.createArchive(), { values: { name: 'from-inside.zip' } });
            // Several items at the archive root: named after the archive
            assert.strictEqual(field(d.spec, 'name').value, 'z.zip');
            assert.deepStrictEqual(await archiveTree(path.join(L, 'from-inside.zip')), ['a.txt', 'dir/', 'dir/x.txt']);
        });

        it('createArchive of a single item inside an archive folder is named after the item', async () => {
            await h.send({ type: 'activate', pane: 0, name: 'dir' });
            await h.select(0, undefined, ['x.txt']);
            const [d] = await h.run(() => h.panel.createArchive(), 'cancel');
            assert.strictEqual(field(d.spec, 'name').value, 'x.txt.zip');
        });

        it('the sources popup marks the source containing the archive', async () => {
            const mark = h.mark();
            await h.panel.showSources();
            const m = h.since(mark, 'showSources')[0];
            assert.ok(m.current >= 0);
        });
    });

    describe('enterArchive (Ctrl+PageDown) on plain files', () => {
        it('says that the file is not an archive', async () => {
            await h.select(0, 'a.txt');
            await h.panel.enterArchive();
            assert.deepStrictEqual(h.messages, [{ kind: 'info', text: '"a.txt" is not a supported archive.' }]);
            assert.strictEqual(h.path(0).scheme, 'file');
        });

        it('does nothing without a cursor', async () => {
            await h.select(0, undefined);
            const mark = h.mark();
            await h.panel.enterArchive();
            assert.deepStrictEqual(h.since(mark), []);
        });

        it('fails for a damaged archive', async () => {
            fs.writeFileSync(path.join(L, 'bad.zip'), 'this is no zip');
            await h.panel.refreshAll();
            await h.select(0, 'bad.zip');
            await assert.rejects(h.panel.enterArchive());
            assert.strictEqual(h.path(0).scheme, 'file');
        });
    });

    describe('encrypted archives', () => {
        let zip: string;
        beforeEach(function () {
            const seven = findSevenZip();
            if (!seven) {
                this.skip();
            }
            zip = path.join(L, 'enc.zip');
            cp.execFileSync(seven!, ['a', '-tzip', '-mem=AES256', '-psecret', zip, path.join(L, 'a.txt')], { stdio: 'ignore' });
        });

        it('asks for the password with the panel dialog when a file is read', async () => {
            await h.panel.refreshAll();
            await h.select(0, 'enc.zip');
            await h.panel.enterArchive();
            assert.deepStrictEqual(h.names(0), ['a.txt']);
            await h.select(0, 'a.txt');
            const dialogs = await h.run(
                () => h.send({ type: 'activate', pane: 0, name: 'a.txt' }),
                { values: { password: 'wrong' } },
                { values: { password: 'secret' } },
            );
            assert.strictEqual(dialogs[0].spec.title, 'Password required');
            assert.strictEqual(messages(dialogs[0].spec)[0], zip);
            assert.strictEqual(field(dialogs[0].spec, 'password').kind, 'password');
            assert.ok(messages(dialogs[1].spec).includes('Wrong password, please try again.'));
            assert.strictEqual(h.opened.length, 1);
            try {
                assert.strictEqual(fs.readFileSync(h.opened[0].fsPath, 'utf8'), 'AAA');
            } finally {
                fs.rmSync(path.dirname(h.opened[0].fsPath), { recursive: true, force: true });
            }
        });

        it('Cancel in the password dialog opens nothing', async () => {
            await h.panel.refreshAll();
            await h.select(0, 'enc.zip');
            await h.panel.enterArchive();
            await h.run(() => h.send({ type: 'activate', pane: 0, name: 'a.txt' }).catch(() => undefined), 'cancel');
            assert.deepStrictEqual(h.opened, []);
        });

        it('adding to an encrypted archive proposes encryption and takes the password from the dialog', async () => {
            await h.panel.refreshAll();
            await h.select(0, 'enc.zip');
            await h.panel.enterArchive();
            fs.writeFileSync(path.join(R, 'r.txt'), 'R');
            await h.panel.refreshAll();
            await h.select(1, 'r.txt');
            const [d] = await h.run(() => h.panel.copyOrMove('copy'), { values: { password: 'secret' } });
            assert.strictEqual(field(d.spec, 'encryption').value, 'files');
            // No separate password prompt was needed
            const tree = await archiveTree(zip);
            assert.deepStrictEqual(tree, ['a.txt', 'r.txt']);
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
