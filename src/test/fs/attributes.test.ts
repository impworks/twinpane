import * as assert from 'assert';
import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { attributeProvider, ItemProps } from '../../attributes';
import { makeTempDir, writeTree } from '../helpers';

const win = process.platform === 'win32';

/** Raw Windows attribute letters of a file as "attrib" shows them. */
function attribLetters(file: string): string {
    const out = cp.execFileSync('attrib', [file], { windowsHide: true, encoding: 'utf8' });
    return out.slice(0, out.toLowerCase().indexOf(file.slice(0, 3).toLowerCase())).replace(/\s/g, '');
}

describe('attributes (Windows)', function () {
    this.timeout(60000);
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    const p = (rel: string) => path.join(tmp.dir, rel);

    before(function () {
        if (!win) {
            this.skip();
        }
    });
    beforeEach(async () => {
        tmp = await makeTempDir('tp-attr-');
    });
    afterEach(async () => {
        // Read-only, hidden and system would block or complicate the cleanup
        try {
            cp.execSync(`attrib -r -h -s "${tmp.dir}\\*" /s /d`, { windowsHide: true, stdio: 'ignore' });
        } catch {
            // nothing to clear
        }
        await tmp.cleanup();
    });

    it('is a singleton', () => {
        assert.strictEqual(attributeProvider(), attributeProvider());
    });

    it('declares the Windows attributes and times', () => {
        const prov = attributeProvider();
        assert.deepStrictEqual(
            prov.attributes.map(a => [a.id, a.editable]),
            [
                ['readonly', true],
                ['archive', true],
                ['hidden', true],
                ['system', true],
                ['compressed', true],
                ['encrypted', false],
            ],
        );
        assert.ok(prov.attributes.find(a => a.id === 'encrypted')!.title);
        assert.deepStrictEqual(
            prov.times.map(t => [t.id, t.editable]),
            [
                ['creation', true],
                ['write', true],
                ['access', true],
            ],
        );
        for (const a of [...prov.attributes, ...prov.times]) {
            assert.ok(a.label.length > 0);
        }
    });

    describe('read', () => {
        it('reads all attributes and times of a file and a folder', async () => {
            await writeTree(tmp.dir, { 'f.txt': 'x', 'd/': '' });
            const [f, d] = await attributeProvider().read([p('f.txt'), p('d')]);
            assert.strictEqual(f.path, p('f.txt'));
            assert.strictEqual(f.dir, false);
            assert.strictEqual(f.error, undefined);
            assert.deepStrictEqual(Object.keys(f.attrs).sort(), ['archive', 'compressed', 'encrypted', 'hidden', 'readonly', 'system']);
            assert.strictEqual(f.attrs.readonly, false);
            assert.strictEqual(f.attrs.hidden, false);
            assert.strictEqual(f.attrs.system, false);
            const st = await fsp.stat(p('f.txt'));
            assert.ok(Math.abs(f.times.write! - st.mtimeMs) < 2, `write ${f.times.write} vs ${st.mtimeMs}`);
            assert.ok(Math.abs(f.times.creation! - st.birthtimeMs) < 2);
            assert.strictEqual(typeof f.times.access, 'number');
            assert.strictEqual(d.dir, true);
            assert.strictEqual(d.error, undefined);
        });
        it('reads attributes set with attrib', async () => {
            await writeTree(tmp.dir, { 'f.txt': '' });
            cp.execFileSync('attrib', ['+r', '+h', '+s', '-a', p('f.txt')], { windowsHide: true });
            const [f] = await attributeProvider().read([p('f.txt')]);
            assert.deepStrictEqual(
                { r: f.attrs.readonly, h: f.attrs.hidden, s: f.attrs.system, a: f.attrs.archive },
                { r: true, h: true, s: true, a: false },
            );
        });
        it('returns an error entry for a missing path and still reads the others', async () => {
            await writeTree(tmp.dir, { 'ok.txt': '' });
            const res = await attributeProvider().read([p('missing.txt'), p('ok.txt')]);
            assert.strictEqual(res.length, 2);
            assert.strictEqual(res[0].path, p('missing.txt'));
            assert.ok(res[0].error && res[0].error.length > 0, 'error text');
            assert.deepStrictEqual(res[0].attrs, {});
            assert.deepStrictEqual(res[0].times, {});
            assert.strictEqual(res[1].error, undefined);
        });
        it('returns an empty list for no paths', async () => {
            assert.deepStrictEqual(await attributeProvider().read([]), []);
        });
        it('handles names with quotes, dollar signs and non-ASCII characters', async () => {
            const name = "it's $(x) `q` ä日本 %TEMP%.txt";
            await writeTree(tmp.dir, { [name]: '' });
            const [r] = await attributeProvider().read([p(name)]);
            assert.strictEqual(r.error, undefined);
            assert.strictEqual(r.path, p(name));
        });
    });

    describe('write', () => {
        const read1 = async (file: string): Promise<ItemProps> => (await attributeProvider().read([file]))[0];

        it('sets and clears read-only, hidden, system and archive', async () => {
            await writeTree(tmp.dir, { 'f.txt': '' });
            const prov = attributeProvider();
            let r = await prov.write([p('f.txt')], { attrs: { readonly: true, hidden: true, system: true, archive: false }, times: {}, recursive: false });
            assert.deepStrictEqual(r, { changed: 1, errors: [] });
            let a = (await read1(p('f.txt'))).attrs;
            assert.deepStrictEqual([a.readonly, a.hidden, a.system, a.archive], [true, true, true, false]);
            assert.strictEqual(attribLetters(p('f.txt')), 'SHR');

            r = await prov.write([p('f.txt')], { attrs: { readonly: false, hidden: false, system: false, archive: true }, times: {}, recursive: false });
            assert.deepStrictEqual(r, { changed: 1, errors: [] });
            a = (await read1(p('f.txt'))).attrs;
            assert.deepStrictEqual([a.readonly, a.hidden, a.system, a.archive], [false, false, false, true]);
        });
        it('leaves attributes that are not mentioned unchanged', async () => {
            await writeTree(tmp.dir, { 'f.txt': '' });
            cp.execFileSync('attrib', ['+h', '+a', p('f.txt')], { windowsHide: true });
            await attributeProvider().write([p('f.txt')], { attrs: { readonly: true }, times: {}, recursive: false });
            const a = (await read1(p('f.txt'))).attrs;
            assert.deepStrictEqual([a.readonly, a.hidden, a.system, a.archive], [true, true, false, true]);
        });
        it('clearing everything leaves a "normal" file', async () => {
            await writeTree(tmp.dir, { 'f.txt': '' });
            await attributeProvider().write([p('f.txt')], { attrs: { readonly: false, hidden: false, system: false, archive: false }, times: {}, recursive: false });
            const a = (await read1(p('f.txt'))).attrs;
            assert.deepStrictEqual([a.readonly, a.hidden, a.system, a.archive], [false, false, false, false]);
        });
        it('sets creation, modification and access times exactly (ms)', async () => {
            await writeTree(tmp.dir, { 'f.txt': 'x' });
            const creation = Date.UTC(2001, 1, 3, 4, 5, 6, 789);
            const write = Date.UTC(2010, 11, 31, 23, 59, 58, 123);
            const access = Date.UTC(2015, 6, 15, 12, 0, 0, 1);
            const r = await attributeProvider().write([p('f.txt')], { attrs: {}, times: { creation, write, access }, recursive: false });
            assert.deepStrictEqual(r, { changed: 1, errors: [] });
            const t = (await read1(p('f.txt'))).times;
            assert.deepStrictEqual(t, { creation, write, access });
            const st = await fsp.stat(p('f.txt'));
            assert.strictEqual(Math.round(st.mtimeMs), write);
            assert.strictEqual(Math.round(st.birthtimeMs), creation);
        });
        it('changes only the given time', async () => {
            await writeTree(tmp.dir, { 'f.txt': 'x' });
            const before = (await read1(p('f.txt'))).times;
            const write = Date.UTC(2005, 0, 1);
            await attributeProvider().write([p('f.txt')], { attrs: {}, times: { write }, recursive: false });
            const after = (await read1(p('f.txt'))).times;
            assert.strictEqual(after.write, write);
            assert.strictEqual(after.creation, before.creation);
        });
        it('changes times of a read-only file and keeps it read-only', async () => {
            await writeTree(tmp.dir, { 'f.txt': 'x' });
            cp.execFileSync('attrib', ['+r', p('f.txt')], { windowsHide: true });
            const write = Date.UTC(2003, 3, 3);
            const r = await attributeProvider().write([p('f.txt')], { attrs: {}, times: { write }, recursive: false });
            assert.deepStrictEqual(r, { changed: 1, errors: [] });
            const props = await read1(p('f.txt'));
            assert.strictEqual(props.times.write, write);
            assert.strictEqual(props.attrs.readonly, true);
        });
        it('changes times of a file that has only the read-only attribute', async () => {
            // Clearing read-only temporarily then leaves no attribute at all (0)
            await writeTree(tmp.dir, { 'f.txt': 'x' });
            cp.execFileSync('attrib', ['-a', '+r', p('f.txt')], { windowsHide: true });
            const write = Date.UTC(2004, 4, 4);
            const r = await attributeProvider().write([p('f.txt')], { attrs: {}, times: { write }, recursive: false });
            assert.deepStrictEqual(r, { changed: 1, errors: [] });
            const props = await read1(p('f.txt'));
            assert.strictEqual(props.times.write, write);
            assert.strictEqual(props.attrs.readonly, true);
            assert.strictEqual(props.attrs.archive, false);
        });
        it('sets read-only and times in one call', async () => {
            await writeTree(tmp.dir, { 'f.txt': 'x' });
            const write = Date.UTC(2006, 6, 6);
            await attributeProvider().write([p('f.txt')], { attrs: { readonly: true }, times: { write }, recursive: false });
            const props = await read1(p('f.txt'));
            assert.strictEqual(props.attrs.readonly, true);
            assert.strictEqual(props.times.write, write);
        });
        it('changes a folder only, or recursively everything inside', async () => {
            await writeTree(tmp.dir, { 'd/a.txt': '', 'd/sub/b.txt': '' });
            const prov = attributeProvider();
            let r = await prov.write([p('d')], { attrs: { hidden: true }, times: {}, recursive: false });
            assert.deepStrictEqual(r, { changed: 1, errors: [] });
            let res = await prov.read([p('d'), p('d/a.txt'), p('d/sub'), p('d/sub/b.txt')]);
            assert.deepStrictEqual(res.map(x => x.attrs.hidden), [true, false, false, false]);
            assert.strictEqual(res[0].dir, true);

            const write = Date.UTC(2012, 0, 2, 3, 4, 5);
            r = await prov.write([p('d')], { attrs: { hidden: false, system: true }, times: { write }, recursive: true });
            assert.deepStrictEqual(r, { changed: 4, errors: [] });
            res = await prov.read([p('d'), p('d/a.txt'), p('d/sub'), p('d/sub/b.txt')]);
            assert.deepStrictEqual(res.map(x => [x.attrs.hidden, x.attrs.system, x.times.write]), [
                [false, true, write],
                [false, true, write],
                [false, true, write],
                [false, true, write],
            ]);
        });
        it('does not enter junctions when recursive, but changes the junction itself', async () => {
            await writeTree(tmp.dir, { 'outside/x.txt': '', 'd/': '' });
            await fsp.symlink(p('outside'), p('d/jn'), 'junction');
            const r = await attributeProvider().write([p('d')], { attrs: { hidden: true }, times: {}, recursive: true });
            assert.deepStrictEqual(r, { changed: 2, errors: [] });
            const res = await attributeProvider().read([p('outside/x.txt'), p('outside')]);
            assert.deepStrictEqual(res.map(x => x.attrs.hidden), [false, false]);
            const [jn] = await attributeProvider().read([p('d/jn')]);
            assert.strictEqual(jn.attrs.hidden, true);
        });
        it('reports errors for missing paths and continues with the others', async () => {
            await writeTree(tmp.dir, { 'ok.txt': '' });
            const r = await attributeProvider().write([p('missing.txt'), p('ok.txt')], { attrs: { hidden: true }, times: {}, recursive: false });
            assert.strictEqual(r.changed, 1);
            assert.strictEqual(r.errors.length, 1);
            assert.ok(r.errors[0].startsWith(p('missing.txt') + ': '), r.errors[0]);
            assert.strictEqual((await read1(p('ok.txt'))).attrs.hidden, true);
        });
        it('does nothing visible for an empty change', async () => {
            await writeTree(tmp.dir, { 'f.txt': '' });
            const before = await read1(p('f.txt'));
            const r = await attributeProvider().write([p('f.txt')], { attrs: {}, times: {}, recursive: false });
            assert.deepStrictEqual(r, { changed: 1, errors: [] });
            const after = await read1(p('f.txt'));
            assert.deepStrictEqual(after.attrs, before.attrs);
            assert.strictEqual(after.times.write, before.times.write);
        });
        it('compresses and uncompresses (NTFS)', async function () {
            await writeTree(tmp.dir, { 'c.txt': 'compress me '.repeat(1000) });
            const prov = attributeProvider();
            const r = await prov.write([p('c.txt')], { attrs: { compressed: true }, times: {}, recursive: false });
            if (r.errors.length) {
                this.skip(); // file system without compression support
            }
            assert.strictEqual((await read1(p('c.txt'))).attrs.compressed, true);
            const r2 = await prov.write([p('c.txt')], { attrs: { compressed: false }, times: {}, recursive: false });
            assert.deepStrictEqual(r2, { changed: 1, errors: [] });
            assert.strictEqual((await read1(p('c.txt'))).attrs.compressed, false);
        });
        it('ignores "encrypted" (shown only)', async () => {
            await writeTree(tmp.dir, { 'f.txt': '' });
            const r = await attributeProvider().write([p('f.txt')], { attrs: { encrypted: true }, times: {}, recursive: false });
            assert.deepStrictEqual(r, { changed: 1, errors: [] });
            assert.strictEqual((await read1(p('f.txt'))).attrs.encrypted, false);
        });
        it('rejects with a CancellationError when the token is cancelled', async () => {
            await writeTree(tmp.dir, { 'f.txt': '' });
            const cts = new vscode.CancellationTokenSource();
            cts.cancel();
            await assert.rejects(
                attributeProvider().write([p('f.txt')], { attrs: { hidden: true }, times: {}, recursive: false }, cts.token),
                (e: unknown) => e instanceof vscode.CancellationError,
            );
        });
    });

    describe('hiddenNames', () => {
        it('returns names hidden by attribute (hidden or system), not dot names', async () => {
            await writeTree(tmp.dir, { 'h.txt': '', 's.txt': '', '.dot': '', 'plain': '', 'hd/': '' });
            cp.execFileSync('attrib', ['+h', p('h.txt')], { windowsHide: true });
            cp.execFileSync('attrib', ['+s', p('s.txt')], { windowsHide: true });
            cp.execFileSync('attrib', ['+h', p('hd')], { windowsHide: true });
            const names = await attributeProvider().hiddenNames(tmp.dir);
            assert.deepStrictEqual([...names!].sort(), ['h.txt', 'hd', 's.txt']);
        });
        it('returns an empty set when nothing is hidden', async () => {
            await writeTree(tmp.dir, { 'a': '' });
            const names = await attributeProvider().hiddenNames(tmp.dir);
            assert.ok(names);
            assert.strictEqual(names.size, 0);
        });
        it('does not fail for a missing folder', async () => {
            const names = await attributeProvider().hiddenNames(p('missing'));
            assert.ok(names === undefined || names.size === 0);
        });
    });
});
