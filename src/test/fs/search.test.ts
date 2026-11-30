import * as assert from 'assert';
import * as vscode from 'vscode';
import * as path from 'path';
import { compileMask, searchFiles, SearchOptions, SearchScope } from '../../search';
import { makeTempDir, writeTree } from '../helpers';
import { makeZip, testArchives } from './fsTestUtil';

describe('search', () => {
    describe('compileMask', () => {
        const m = (mask: string, ...names: string[]) => names.map(n => compileMask(mask)(n));

        it('an empty mask (or only separators / spaces) matches everything', () => {
            for (const mask of ['', '   ', ';', ',', ' ; , ;; ']) {
                assert.deepStrictEqual(m(mask, 'a', '', '.x', 'file.txt'), [true, true, true, true], `mask "${mask}"`);
            }
        });
        it('"*" matches any name including the empty one', () => {
            assert.deepStrictEqual(m('*', 'a', '', 'a.b.c', ' '), [true, true, true, true]);
        });
        it('"*.*" matches names without a dot too (Far semantics)', () => {
            assert.deepStrictEqual(m('*.*', 'Makefile', 'a.txt', '.hidden'), [true, true, true]);
        });
        it('"*.ext" is anchored at the end', () => {
            assert.deepStrictEqual(m('*.txt', 'a.txt', 'A.TXT', 'a.txt.bak', 'atxt', '.txt'), [true, true, false, false, true]);
        });
        it('"prefix*" is anchored at the start', () => {
            assert.deepStrictEqual(m('ab*', 'abc', 'ab', 'xab', 'AB.txt'), [true, true, false, true]);
        });
        it('"?" stands for exactly one character', () => {
            assert.deepStrictEqual(m('a?c', 'abc', 'aXc', 'ac', 'abbc', 'a.c'), [true, true, false, false, true]);
            assert.deepStrictEqual(m('??', 'ab', 'a', 'abc'), [true, false, false]);
            assert.deepStrictEqual(m('file?.txt', 'file1.txt', 'file.txt', 'file12.txt'), [true, false, false]);
        });
        it('"*" and "?" can be combined', () => {
            assert.deepStrictEqual(m('*.?s', 'a.ts', 'b.js', 'c.css', 'd.s'), [true, true, false, false]);
            assert.deepStrictEqual(m('a*b?c', 'abxc', 'a123b4c', 'abc'), [true, true, false]);
        });
        it('a mask without wildcards matches as a substring', () => {
            assert.deepStrictEqual(m('port', 'report.doc', 'PORT', 'Import.ts', 'pot'), [true, true, true, false]);
        });
        it('is case-insensitive', () => {
            assert.deepStrictEqual(m('*.TxT', 'a.txt', 'B.TXT'), [true, true]);
            assert.deepStrictEqual(m('ÄBC', 'äbc.txt'), [true]);
        });
        it('several masks separated by ";" or "," match any of them', () => {
            assert.deepStrictEqual(m('*.ts;*.json', 'a.ts', 'b.json', 'c.js'), [true, true, false]);
            assert.deepStrictEqual(m('*.ts,*.json', 'a.ts', 'b.json', 'c.js'), [true, true, false]);
            assert.deepStrictEqual(m(' *.ts ; *.md , readme ', 'x.ts', 'y.md', 'README.txt', 'z.js'), [true, true, true, false]);
        });
        it('empty parts between separators are ignored', () => {
            assert.deepStrictEqual(m('*.ts;;,', 'a.ts', 'b.js'), [true, false]);
        });
        it('treats regular expression characters literally', () => {
            assert.deepStrictEqual(m('a+b.txt', 'a+b.txt', 'aab.txt', 'aaab.txt'), [true, false, false]);
            assert.deepStrictEqual(m('(1)*', '(1) copy', '1 copy'), [true, false]);
            assert.deepStrictEqual(m('[ab]*', '[ab]x', 'ax'), [true, false]);
            assert.deepStrictEqual(m('^x$*', '^x$1', 'x1'), [true, false]);
            assert.deepStrictEqual(m('{a}*', '{a}', 'a'), [true, false]);
            assert.deepStrictEqual(m('a\\b*', 'a\\b', 'ab'), [true, false]);
            assert.deepStrictEqual(m('a.c*', 'a.c', 'abc'), [true, false]);
            assert.deepStrictEqual(m('$*', '$x', 'x'), [true, false]);
        });
        it('does not support exclusion masks ("|" is a literal character)', () => {
            // Far uses "include|exclude"; here "|" is escaped and only matches itself
            assert.deepStrictEqual(m('*.txt|a*', 'b.txt', 'b.txt|a'), [false, true]);
        });
        it('the returned function can be reused', () => {
            const f = compileMask('*.log');
            assert.ok(f('a.log'));
            assert.ok(!f('a.txt'));
            assert.ok(f('b.LOG'));
        });
    });

    describe('searchFiles (driven through a captured QuickPick)', function () {
        this.timeout(20000);
        let tmp: Awaited<ReturnType<typeof makeTempDir>>;
        const realCreate = vscode.window.createQuickPick;
        let captured: vscode.QuickPick<vscode.QuickPickItem & { uri: vscode.Uri }>[] = [];
        let patched = false;

        before(async function () {
            try {
                (vscode.window as { createQuickPick: unknown }).createQuickPick = function (this: unknown) {
                    const qp = realCreate.call(vscode.window) as vscode.QuickPick<vscode.QuickPickItem & { uri: vscode.Uri }>;
                    captured.push(qp);
                    return qp;
                };
                patched = vscode.window.createQuickPick !== realCreate;
            } catch {
                patched = false;
            }
            if (!patched) {
                this.skip();
            }
            tmp = await makeTempDir('tp-search-');
            await writeTree(tmp.dir, {
                'a.txt': 'hello world',
                'b.TXT': 'Hello World',
                'c.md': 'nothing',
                'utf16.txt': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('needle here', 'utf16le')]),
                'sub/d.txt': 'deep hello',
                'sub/e.log': 'log',
                'sub/inner/f.txt': 'deeper',
                'match.dir/': '',
            });
        });
        after(async () => {
            if (patched) {
                (vscode.window as { createQuickPick: unknown }).createQuickPick = realCreate;
            }
            await tmp?.cleanup();
        });
        beforeEach(() => {
            captured = [];
        });

        /** Runs a search until it is finished, returns the result names and closes it. */
        async function run(scope: SearchScope, opts: SearchOptions, root = tmp.uri) {
            captured = [];
            const promise = searchFiles(root, scope, opts);
            assert.strictEqual(captured.length, 1);
            const qp = captured[0];
            const deadline = Date.now() + 10000;
            while (qp.busy && Date.now() < deadline) {
                await new Promise(r => setTimeout(r, 20));
            }
            assert.strictEqual(qp.busy, false, 'search did not finish');
            const items = qp.items.map(i => ({ label: i.label, description: i.description, uri: i.uri }));
            const placeholder = qp.placeholder;
            const title = qp.title;
            qp.hide();
            const picked = await promise;
            return { items, placeholder, title, picked, names: items.map(i => path.basename(i.uri.fsPath)).sort() };
        }

        it('lists matching files of a folder (not recursive)', async () => {
            const r = await run({ items: [], dirs: [tmp.uri], recursive: false }, { mask: '*.txt', text: '', caseSensitive: false });
            assert.deepStrictEqual(r.names, ['a.txt', 'b.TXT', 'utf16.txt']);
            assert.strictEqual(r.placeholder, '3 found - type to filter');
            assert.strictEqual(r.picked, undefined, 'hiding resolves with undefined');
            assert.ok(r.items.every(i => i.description === '.'));
            assert.ok(r.items.every(i => i.label.startsWith('$(file) ')));
            assert.ok(r.title!.startsWith('Find "*.txt" in '));
        });
        it('descends into subfolders when recursive and shows relative locations', async () => {
            const r = await run({ items: [], dirs: [tmp.uri], recursive: true }, { mask: '*.txt', text: '', caseSensitive: false });
            assert.deepStrictEqual(r.names, ['a.txt', 'b.TXT', 'd.txt', 'f.txt', 'utf16.txt']);
            const f = r.items.find(i => i.uri.fsPath.endsWith('f.txt'))!;
            assert.strictEqual(f.description, path.join('sub', 'inner'));
        });
        it('reports folders too, with a folder icon', async () => {
            const r = await run({ items: [], dirs: [tmp.uri], recursive: false }, { mask: 'match', text: '', caseSensitive: false });
            assert.deepStrictEqual(r.names, ['match.dir']);
            assert.ok(r.items[0].label.startsWith('$(folder) '));
        });
        it('searches text case-insensitively and skips folders', async () => {
            const r = await run({ items: [], dirs: [tmp.uri], recursive: true }, { mask: '*', text: 'HELLO', caseSensitive: false });
            assert.deepStrictEqual(r.names, ['a.txt', 'b.TXT', 'd.txt']);
            assert.ok(r.title!.includes('containing "HELLO"'));
        });
        it('searches text case-sensitively', async () => {
            const r = await run({ items: [], dirs: [tmp.uri], recursive: true }, { mask: '*', text: 'Hello', caseSensitive: true });
            assert.deepStrictEqual(r.names, ['b.TXT']);
        });
        it('finds text in UTF-16 LE files with BOM', async () => {
            const r = await run({ items: [], dirs: [tmp.uri], recursive: true }, { mask: '*.txt', text: 'needle', caseSensitive: true });
            assert.deepStrictEqual(r.names, ['utf16.txt']);
        });
        it('checks selected items themselves', async () => {
            const scope: SearchScope = {
                items: [
                    { uri: vscode.Uri.file(path.join(tmp.dir, 'c.md')), dir: false },
                    { uri: vscode.Uri.file(path.join(tmp.dir, 'sub')), dir: true },
                ],
                dirs: [],
                recursive: false,
            };
            const r = await run(scope, { mask: '', text: '', caseSensitive: false });
            assert.deepStrictEqual(r.names, ['c.md', 'sub']);
        });
        it('says "Nothing found" when nothing matches', async () => {
            const r = await run({ items: [], dirs: [tmp.uri], recursive: true }, { mask: '*.none', text: '', caseSensitive: false });
            assert.deepStrictEqual(r.items, []);
            assert.strictEqual(r.placeholder, 'Nothing found');
        });
        it('skips folders that cannot be listed', async () => {
            const scope: SearchScope = { items: [], dirs: [vscode.Uri.file(path.join(tmp.dir, 'missing')), tmp.uri], recursive: false };
            const r = await run(scope, { mask: 'c.md', text: '', caseSensitive: false });
            assert.deepStrictEqual(r.names, ['c.md']);
        });
        it('resolves with the accepted item', async () => {
            const promise = searchFiles(tmp.uri, { items: [], dirs: [tmp.uri], recursive: false }, { mask: 'c.md', text: '', caseSensitive: false });
            const qp = captured[0];
            while (qp.busy) {
                await new Promise(r => setTimeout(r, 20));
            }
            qp.activeItems = [qp.items[0]];
            await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
            const picked = await promise;
            assert.ok(picked);
            assert.strictEqual(path.basename(picked.fsPath), 'c.md');
        });
        it('searches inside archives (virtual file systems)', async () => {
            testArchives();
            const zip = vscode.Uri.file(path.join(tmp.dir, 'arch.zip'));
            const root = await makeZip(zip, { 'x.txt': 'zip hello', 'dir/y.txt': 'other', 'dir/z.bin': 'hello' });
            try {
                const r = await run({ items: [], dirs: [root], recursive: true }, { mask: '*.txt', text: 'hello', caseSensitive: false }, root);
                assert.deepStrictEqual(
                    r.items.map(i => i.uri.path),
                    ['/x.txt'],
                );
                const r2 = await run({ items: [], dirs: [root], recursive: true }, { mask: '*.txt', text: '', caseSensitive: false }, root);
                const y = r2.items.find(i => i.uri.path === '/dir/y.txt')!;
                assert.strictEqual(y.description, 'dir');
            } finally {
                // the zip lives in tmp and is removed with it
            }
        });
    });
});
