import * as vscode from 'vscode';

/**
 * How long after the last write VS Code can still echo an older state back. The echo of a
 * write takes about 0.2 s (see StateStore); the rest is reserve for a busy computer.
 */
const SETTLE_MS = 2000;

/** How often a value that did not arrive is written again before it is given up. */
const MAX_REPAIRS = 3;

interface Unconfirmed {
    /** As it will be read back: a copy without anything JSON cannot hold. */
    value: unknown;
    /** JSON of the value; undefined when the key is removed. */
    json: string | undefined;
    /** Checks that found another value stored. */
    repairs: number;
}

/**
 * The globalState of the extension, with writes that cannot be lost.
 *
 * VS Code keeps all values of an extension as one object: every write sends the whole object,
 * and every change it reports back ("echo") replaces the whole object in the extension host.
 * A write is echoed a second time about 0.2 s later, after the window has passed it on to
 * the main process and that one has announced it to all windows. A value written in between
 * is missing in this late echo, so the memento falls back to the older state:
 * - for a moment, until the echo of the newer write arrives: reading returns the old value;
 * - for good, when anything is written in that moment: the write sends the old values along,
 *   or is replaced by them itself before it is sent.
 *
 * So the values written here are kept until they have arrived:
 * - get() returns them, whatever the memento holds at the moment;
 * - every write sends all of them again, so none goes out in an older version;
 * - once nothing was written for a while and all echoes are through, they are compared with
 *   the memento and written again when they differ.
 * A value that has arrived is read from the memento again, so changes made by another window
 * are seen.
 *
 * Everything that reads or writes globalState must use the one store of the extension:
 * a write that bypasses it would be undone by the next check.
 */
export class StateStore {
    private readonly unconfirmed = new Map<string, Unconfirmed>();
    /** Writes run one at a time: the echo of one must not hit the next before it is sent. */
    private queue: Promise<void> = Promise.resolve();
    private unsent = false;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private waiting: (() => void)[] = [];
    private disposed = false;

    constructor(
        private readonly memento: vscode.Memento,
        private readonly settleMs = SETTLE_MS,
    ) {}

    /** The value written last, also while VS Code has not stored it yet. */
    get<T>(key: string): T | undefined {
        const own = this.unconfirmed.get(key);
        return (own ? own.value : this.memento.get(key)) as T | undefined;
    }

    /**
     * Stores `value` (undefined removes the key). It is returned by get() at once; the promise
     * resolves when VS Code has taken the write.
     */
    update(key: string, value: unknown): Promise<void> {
        const json = JSON.stringify(value) as string | undefined;
        this.unconfirmed.set(key, { value: json === undefined ? undefined : JSON.parse(json), json, repairs: 0 });
        return this.send();
    }

    /** Resolves when everything written has arrived and stayed. */
    get settled(): Promise<void> {
        if (!this.unconfirmed.size) {
            return Promise.resolve();
        }
        return new Promise(resolve => this.waiting.push(resolve));
    }

    dispose(): void {
        this.disposed = true;
        this.stopTimer();
        this.unconfirmed.clear();
        this.wake();
    }

    private send(): Promise<void> {
        this.unsent = true;
        this.stopTimer();
        this.queue = this.queue.then(() => this.write());
        return this.queue;
    }

    private async write(): Promise<void> {
        // Sent already by an earlier round, which takes all values there are
        if (!this.unsent || this.disposed) {
            return;
        }
        this.unsent = false;
        try {
            // Without a pause in between, so VS Code sends them as one state
            await Promise.all([...this.unconfirmed].map(([key, u]) => this.memento.update(key, u.value)));
        } catch {
            // Stays unconfirmed: found by the check
        }
        // Otherwise the next round, which is queued already, starts the timer
        if (!this.unsent && !this.disposed) {
            this.stopTimer();
            this.timer = setTimeout(() => this.check(), this.settleMs);
        }
    }

    /** All echoes are through: what the memento holds now is what VS Code has stored. */
    private check(): void {
        this.timer = undefined;
        let repair = false;
        for (const [key, u] of this.unconfirmed) {
            // Given up after a few attempts: another window may insist on its own value
            if (JSON.stringify(this.memento.get(key)) === u.json || u.repairs >= MAX_REPAIRS) {
                this.unconfirmed.delete(key);
            } else {
                u.repairs++;
                repair = true;
            }
        }
        if (repair) {
            void this.send();
        } else {
            this.wake();
        }
    }

    private stopTimer(): void {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
    }

    private wake(): void {
        const waiting = this.waiting;
        this.waiting = [];
        waiting.forEach(resolve => resolve());
    }
}
