// StateStore: values written to globalState arrive although VS Code can revert them.
// The store is tested against a model of globalState whose round trip is stepped by the test,
// so nothing depends on timing; the real globalState is covered in panel/state.test.ts.
import * as assert from 'assert';
import * as vscode from 'vscode';
import { StateStore } from '../../state';

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * globalState as VS Code implements it (ExtensionMemento, MainThreadStorage, Storage):
 * - the extension host keeps one object for all keys; update() changes it and sends the
 *   whole object a moment later;
 * - the window keeps what arrives and reports it back when it differs from what it had;
 * - flush() passes the state of the window on to the main process (VS Code: after 100 ms);
 * - broadcast() announces the state of the main process to the window (VS Code: after another
 *   100 ms), which takes it over and reports it to the extension host when it differs.
 */
class FakeGlobalState implements vscode.Memento {
    private value: Record<string, unknown> = {};
    private windowState = '{}';
    private mainState = '{}';
    private unsent: (() => void)[] | undefined;
    /** Called once, right before the next write is sent. */
    beforeSend: (() => void) | undefined;
    /** Number of states sent to the window. */
    sends = 0;

    keys(): readonly string[] {
        return Object.keys(this.value).filter(k => this.value[k] !== undefined);
    }

    get<T>(key: string, defaultValue?: T): T {
        const v = this.value[key];
        return (v === undefined ? defaultValue : v) as T;
    }

    update(key: string, value: unknown): Thenable<void> {
        this.value[key] = value === undefined ? undefined : JSON.parse(JSON.stringify(value));
        return new Promise<void>(resolve => {
            if (!this.unsent) {
                this.unsent = [];
                setTimeout(() => this.send(), 0);
            }
            this.unsent.push(resolve);
        });
    }

    private send(): void {
        const waiting = this.unsent ?? [];
        this.unsent = undefined;
        const hook = this.beforeSend;
        this.beforeSend = undefined;
        hook?.();
        this.sends++;
        const sent = JSON.stringify(this.value);
        // The answer takes a moment as well
        setTimeout(() => {
            this.accept(sent);
            waiting.forEach(resolve => resolve());
        }, 0);
    }

    private accept(state: string): void {
        if (state !== this.windowState) {
            this.windowState = state;
            this.value = JSON.parse(state);
        }
    }

    flush(): void {
        this.mainState = this.windowState;
    }

    broadcast(): void {
        this.accept(this.mainState);
    }

    /** Another window has stored `value`. */
    external(key: string, value: unknown): void {
        this.flush();
        this.mainState = JSON.stringify({ ...JSON.parse(this.mainState), [key]: value });
        this.broadcast();
    }

    /** What the next start of VS Code would read. */
    kept(): Record<string, unknown> {
        this.flush();
        return JSON.parse(this.mainState);
    }
}

describe('state store', () => {
    let fake: FakeGlobalState;
    let store: StateStore;

    /** A store whose check is run by the test (see `check`), not by its timer. */
    const manual = () => (store = new StateStore(fake, 3_600_000));
    /** What the store does once nothing was written for a while. */
    const check = () => (store as any).check();
    /** The write the store is busy with. */
    const written = () => (store as any).queue as Promise<void>;

    beforeEach(() => {
        fake = new FakeGlobalState();
        manual();
    });
    afterEach(() => {
        store.dispose();
    });

    describe('the model of globalState', () => {
        it('loses a value when an older state is announced before the next write, like VS Code', async () => {
            await fake.update('a', 1);
            fake.flush();
            await fake.update('b', 2);
            // The announcement of the first write: made before the second one was passed on
            fake.broadcast();
            assert.strictEqual(fake.get('b'), undefined);
            await fake.update('c', 3);
            assert.deepStrictEqual(fake.kept(), { a: 1, c: 3 });
        });

        it('loses a write that an older state replaces before it is sent, like VS Code', async () => {
            await fake.update('list', ['a', 'b']);
            fake.flush();
            await fake.update('other', 1);
            fake.beforeSend = () => fake.broadcast();
            await fake.update('list', []);
            assert.deepStrictEqual(fake.kept(), { list: ['a', 'b'] });
        });
    });

    describe('reading and writing', () => {
        it('returns a written value at once and passes it on to globalState', async () => {
            assert.strictEqual(store.get('a'), undefined);
            const done = store.update('a', { n: 1 });
            assert.deepStrictEqual(store.get('a'), { n: 1 });
            assert.strictEqual(fake.get('a'), undefined);
            await done;
            assert.deepStrictEqual(fake.get('a'), { n: 1 });
            assert.deepStrictEqual(fake.kept(), { a: { n: 1 } });
        });

        it('reads what globalState holds for keys it has not written', async () => {
            await fake.update('old', 'value');
            assert.strictEqual(store.get('old'), 'value');
        });

        it('undefined removes the key', async () => {
            await store.update('a', 1);
            const done = store.update('a', undefined);
            assert.strictEqual(store.get('a'), undefined);
            await done;
            assert.deepStrictEqual(fake.kept(), {});
        });

        it('keeps a copy: changing the value afterwards changes nothing', async () => {
            const list = ['a'];
            const done = store.update('list', list);
            list.push('b');
            await done;
            assert.deepStrictEqual(store.get('list'), ['a']);
            assert.deepStrictEqual(fake.get('list'), ['a']);
        });

        it('values written in a row are sent as one state; the last one of a key counts', async () => {
            void store.update('a', 1);
            void store.update('b', 2);
            await store.update('a', 3);
            assert.strictEqual(fake.sends, 1);
            assert.deepStrictEqual(fake.kept(), { a: 3, b: 2 });
        });
    });

    describe('states announced late', () => {
        it('an older state does not hide a written value, and the next write does not lose it', async () => {
            await store.update('a', 1);
            fake.flush();
            await store.update('b', 2);
            fake.broadcast();
            // Gone from globalState for the moment
            assert.strictEqual(fake.get('b'), undefined);
            assert.strictEqual(store.get('b'), 2);
            await store.update('c', 3);
            assert.deepStrictEqual(fake.kept(), { a: 1, b: 2, c: 3 });
        });

        it('a write replaced before it was sent is found by the check and written again', async () => {
            await store.update('list', ['a', 'b']);
            fake.flush();
            await store.update('other', 1);
            fake.beforeSend = () => fake.broadcast();
            await store.update('list', []);
            // Lost: globalState is back at the older state
            assert.deepStrictEqual(fake.get('list'), ['a', 'b']);
            assert.strictEqual(fake.get('other'), undefined);
            assert.deepStrictEqual(store.get('list'), []);
            assert.strictEqual(store.get('other'), 1);

            check();
            await written();
            assert.deepStrictEqual(fake.kept(), { list: [], other: 1 });
        });
    });

    describe('settling', () => {
        it('"settled" resolves once the check has found everything stored', async () => {
            let settled = false;
            await store.settled;
            await store.update('a', 1);
            void store.settled.then(() => (settled = true));
            await written();
            assert.strictEqual(settled, false);
            check();
            await store.settled;
            assert.strictEqual(settled, true);
        });

        it('a stored value is read from globalState again, so changes of another window are seen', async () => {
            await store.update('a', 'mine');
            check();
            await store.settled;
            fake.external('a', 'theirs');
            assert.strictEqual(store.get('a'), 'theirs');
            // And not written back
            check();
            await written();
            assert.deepStrictEqual(fake.kept(), { a: 'theirs' });
        });

        it('a value that keeps being replaced is given up after three more writes', async () => {
            await store.update('a', 'mine');
            let rounds = 0;
            for (; rounds < 10; rounds++) {
                fake.external('a', 'theirs');
                const before = fake.sends;
                check();
                await written();
                if (fake.sends === before) {
                    break;
                }
                assert.strictEqual(fake.get('a'), 'mine');
            }
            assert.strictEqual(rounds, 3);
            await store.settled;
            assert.strictEqual(store.get('a'), 'theirs');
        });

        it('checks by itself once nothing was written for the given time', async () => {
            store.dispose();
            store = new StateStore(fake, 20);
            // Not passed on yet, so the state announced below is an older one
            await fake.update('unsaved', 1);
            fake.beforeSend = () => fake.broadcast();
            await store.update('a', 1);
            assert.strictEqual(fake.get('a'), undefined);
            await store.settled;
            assert.deepStrictEqual(fake.kept(), { a: 1 });
        });

        it('dispose stops checking and releases whoever waits', async () => {
            await store.update('a', 1);
            const settled = store.settled;
            store.dispose();
            await settled;
        });
    });
});
