// The state store against the real globalState of VS Code; its logic is tested in
// core/state.test.ts with a model of globalState.
import * as assert from 'assert';
import * as vscode from 'vscode';
import { makeTempDir } from '../helpers';
import { closeCurrent, PanelHarness, savedState, sleep } from './harness';

describe('panel: stored state', () => {
    const KEYS = [1, 2, 3, 4, 5, 6].map(n => `twinPane.test.state${n}`);
    /** Written again with every other key. */
    const LAST = 'twinPane.test.stateLast';
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let h: PanelHarness;

    beforeEach(async () => {
        tmp = await makeTempDir('tp-panel-state-');
        h = await PanelHarness.open(tmp.uri, tmp.uri);
    });
    afterEach(async () => {
        await h.close();
        for (const key of [...KEYS, LAST]) {
            void savedState(h).update(key, undefined);
        }
        await closeCurrent();
        await tmp.cleanup();
    });

    it('values written at the pace at which VS Code reverts them are all in globalState in the end', async function () {
        this.timeout(60000);
        const store = savedState(h);
        const real: vscode.Memento = h.services.context.globalState;
        // VS Code announces a write about 0.2 s later; values written shortly before that
        // are the ones an announcement reverts
        for (const [i, key] of KEYS.entries()) {
            void store.update(key, { n: i, list: ['a', 'b'] });
            void store.update(LAST, key);
            assert.deepStrictEqual(store.get(key), { n: i, list: ['a', 'b'] });
            assert.strictEqual(store.get(LAST), key);
            await sleep(40 + i * 40);
        }
        await store.settled;
        for (const [i, key] of KEYS.entries()) {
            assert.deepStrictEqual(real.get(key), { n: i, list: ['a', 'b'] }, key);
        }
        assert.strictEqual(real.get(LAST), KEYS[KEYS.length - 1]);
    });
});
