import * as assert from 'assert';
import * as vscode from 'vscode';
import * as os from 'os';
import { DrivesSourceProvider, PlacesSourceProvider, SourceItem, SourceProvider, SourceRegistry } from '../../sources';

function provider(id: string, items: SourceItem[] | (() => Promise<SourceItem[]>)): SourceProvider {
    return {
        id,
        label: `Label ${id}`,
        getItems: typeof items === 'function' ? items : async () => items,
    };
}

const item = (label: string): SourceItem => ({ label, uri: vscode.Uri.parse(`mem:/${label}`) });

describe('sources', () => {
    describe('SourceRegistry', () => {
        it('has no groups without providers', async () => {
            assert.deepStrictEqual(await new SourceRegistry().getGroups(), []);
        });
        it('returns one group per provider in registration order', async () => {
            const r = new SourceRegistry();
            r.register(provider('b', [item('b1'), item('b2')]));
            r.register(provider('a', [item('a1')]));
            const groups = await r.getGroups();
            assert.deepStrictEqual(
                groups.map(g => [g.label, g.items.map(i => i.label)]),
                [
                    ['Label b', ['b1', 'b2']],
                    ['Label a', ['a1']],
                ],
            );
        });
        it('keeps the items of a provider unchanged', async () => {
            const r = new SourceRegistry();
            const items = [{ label: 'x', description: 'desc', uri: vscode.Uri.parse('mem:/x') }];
            r.register(provider('p', items));
            const [g] = await r.getGroups();
            assert.strictEqual(g.items[0].description, 'desc');
            assert.strictEqual(g.items[0].uri.toString(), 'mem:/x');
        });
        it('leaves out providers without items', async () => {
            const r = new SourceRegistry();
            r.register(provider('empty', []));
            r.register(provider('full', [item('f')]));
            assert.deepStrictEqual((await r.getGroups()).map(g => g.label), ['Label full']);
        });
        it('leaves out providers that fail, without failing itself', async () => {
            const r = new SourceRegistry();
            r.register(provider('bad', async () => Promise.reject(new Error('offline'))));
            r.register(
                provider('throws', () => {
                    throw new Error('sync');
                }),
            );
            r.register(provider('ok', [item('o')]));
            assert.deepStrictEqual((await r.getGroups()).map(g => g.label), ['Label ok']);
        });
        it('asks providers in parallel and keeps the order', async () => {
            const r = new SourceRegistry();
            const started: string[] = [];
            const slow = provider('slow', async () => {
                started.push('slow');
                await new Promise(res => setTimeout(res, 50));
                return [item('s')];
            });
            const fast = provider('fast', async () => {
                started.push('fast');
                return [item('f')];
            });
            r.register(slow);
            r.register(fast);
            const groups = await r.getGroups();
            assert.deepStrictEqual(started, ['slow', 'fast']);
            assert.deepStrictEqual(groups.map(g => g.label), ['Label slow', 'Label fast']);
        });
        it('asks the providers again on every call', async () => {
            const r = new SourceRegistry();
            let n = 0;
            r.register(provider('count', async () => [item(`call${++n}`)]));
            assert.strictEqual((await r.getGroups())[0].items[0].label, 'call1');
            assert.strictEqual((await r.getGroups())[0].items[0].label, 'call2');
        });
        it('dispose removes exactly that provider; disposing twice is harmless', async () => {
            const r = new SourceRegistry();
            const d1 = r.register(provider('one', [item('1')]));
            r.register(provider('two', [item('2')]));
            d1.dispose();
            assert.deepStrictEqual((await r.getGroups()).map(g => g.label), ['Label two']);
            d1.dispose();
            assert.deepStrictEqual((await r.getGroups()).map(g => g.label), ['Label two']);
        });
        it('the same provider registered twice appears twice and is removed one at a time', async () => {
            const r = new SourceRegistry();
            const p = provider('dup', [item('d')]);
            const d1 = r.register(p);
            r.register(p);
            assert.strictEqual((await r.getGroups()).length, 2);
            d1.dispose();
            assert.strictEqual((await r.getGroups()).length, 1);
        });
    });

    describe('DrivesSourceProvider', function () {
        this.timeout(20000);
        it('has id and label', () => {
            const p = new DrivesSourceProvider();
            assert.strictEqual(p.id, 'drives');
            assert.strictEqual(p.label, 'Drives');
        });
        it('lists existing drive roots with size and free space', async function () {
            if (process.platform !== 'win32') {
                this.skip();
            }
            const items = await new DrivesSourceProvider().getItems();
            const sys = (process.env.SystemDrive ?? 'C:').toUpperCase();
            const c = items.find(i => i.label.toUpperCase() === sys);
            assert.ok(c, `system drive ${sys} missing in ${items.map(i => i.label).join(', ')}`);
            assert.strictEqual(c.uri.scheme, 'file');
            assert.strictEqual(c.uri.fsPath.toUpperCase(), sys + '\\');
            assert.match(c.description ?? '', /^\d+(\.\d)? [KMGT]?B, \d+(\.\d)? [KMGT]?B free$/);
            for (const i of items) {
                assert.match(i.label, /^[A-Z]:$/);
            }
            // Sorted by letter, no duplicates
            const labels = items.map(i => i.label);
            assert.deepStrictEqual(labels, [...new Set(labels)].sort());
        });
        it('lists "/" first on other systems', async function () {
            if (process.platform === 'win32') {
                this.skip();
            }
            const items = await new DrivesSourceProvider().getItems();
            assert.strictEqual(items[0].label, '/');
        });
    });

    describe('PlacesSourceProvider', () => {
        it('has id and label', () => {
            const p = new PlacesSourceProvider();
            assert.strictEqual(p.id, 'places');
            assert.strictEqual(p.label, 'Places');
        });
        it('starts with the home folder, followed by the workspace folders', async () => {
            const items = await new PlacesSourceProvider().getItems();
            assert.strictEqual(items[0].label, 'Home');
            assert.strictEqual(items[0].description, os.homedir());
            assert.strictEqual(items[0].uri.fsPath.toLowerCase(), os.homedir().toLowerCase());
            const folders = vscode.workspace.workspaceFolders ?? [];
            assert.strictEqual(items.length, 1 + folders.length);
            folders.forEach((f, i) => {
                assert.strictEqual(items[i + 1].label, f.name);
                assert.strictEqual(items[i + 1].description, 'Workspace folder');
                assert.strictEqual(items[i + 1].uri.toString(), f.uri.toString());
            });
        });
        it('works inside a SourceRegistry together with drives', async () => {
            const r = new SourceRegistry();
            r.register(new DrivesSourceProvider());
            r.register(new PlacesSourceProvider());
            const labels = (await r.getGroups()).map(g => g.label);
            assert.deepStrictEqual(labels, ['Drives', 'Places']);
        });
    });
});
