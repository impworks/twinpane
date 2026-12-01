// Long-running operations (copy, move, delete, extract...) that run in the background while
// the panes stay usable. Each task blocks the items it works on and announces the items it
// creates ("stubs"), so the panes can show them with the progress of the task.

import * as vscode from 'vscode';
import * as u from './uriUtil';
import { Cancelled } from './util';

/** What a task is measured in: bytes of file data (with speed) or a number of items. */
export type TaskUnit = 'bytes' | 'items';

/**
 * Progress of an operation, as passed to the functions of fsops. `report` is the usual VS Code
 * progress (message: the current item); the optional methods give the amount of work.
 */
export interface OpProgress extends vscode.Progress<{ message?: string; increment?: number }> {
    /** The amount of work once known; undefined: unknown (indeterminate). */
    total?(amount: number | undefined, unit: TaskUnit): void;
    /** Work done since the last call, in the unit given to total(). */
    advance?(amount: number): void;
}

/** An item created by a task, shown in its folder (blocked) before it exists. */
export interface StubSpec {
    uri: vscode.Uri;
    dir: boolean;
    size?: number;
}

export interface TaskSpec {
    /** e.g. "Copy foo.dat", "Delete 3 items". */
    title: string;
    /** Items the task reads or changes: they and everything inside them are blocked. */
    locks?: vscode.Uri[];
    /** Items the task creates. */
    stubs?: StubSpec[];
}

/** A task as the webview shows it in the task list (F10). */
export interface TaskView {
    id: number;
    title: string;
    /** The current item, or what the task waits for. */
    detail?: string;
    /** 0..100; undefined: indeterminate. */
    percent?: number;
    /** Bytes per second; only for tasks measured in bytes. */
    speed?: number;
}

/** How long the speed is averaged over (ms). */
const SPEED_WINDOW = 3000;

export class Task implements OpProgress {
    private readonly cts = new vscode.CancellationTokenSource();
    private amount: number | undefined;
    private done = 0;
    private unit: TaskUnit = 'items';
    private detail: string | undefined;
    /** [time, done] pairs within SPEED_WINDOW, for the speed. */
    private samples: [number, number][] = [];
    readonly locks: vscode.Uri[];
    readonly stubs: StubSpec[];

    constructor(
        readonly id: number,
        readonly title: string,
        spec: TaskSpec,
    ) {
        this.locks = spec.locks ?? [];
        this.stubs = spec.stubs ?? [];
    }

    get token(): vscode.CancellationToken {
        return this.cts.token;
    }

    get cancelled(): boolean {
        return this.cts.token.isCancellationRequested;
    }

    cancel(): void {
        this.cts.cancel();
    }

    /** Throws Cancelled once the task was cancelled. */
    check(): void {
        if (this.cancelled) {
            throw new Cancelled();
        }
    }

    report(value: { message?: string; increment?: number }): void {
        if (value.message !== undefined) {
            this.detail = value.message;
        }
    }

    total(amount: number | undefined, unit: TaskUnit): void {
        this.amount = amount;
        this.unit = unit;
        this.done = 0;
        this.samples = [];
    }

    advance(amount: number): void {
        this.done += amount;
    }

    /** The state for the webview; called twice a second, which also samples the speed. */
    view(now = Date.now()): TaskView {
        const v: TaskView = { id: this.id, title: this.title, detail: this.detail };
        if (this.amount !== undefined && this.amount > 0) {
            v.percent = Math.max(0, Math.min(100, (this.done / this.amount) * 100));
        } else if (this.amount === 0) {
            v.percent = 100;
        }
        if (this.unit === 'bytes') {
            this.samples.push([now, this.done]);
            while (this.samples.length > 2 && now - this.samples[0][0] > SPEED_WINDOW) {
                this.samples.shift();
            }
            const [t0, d0] = this.samples[0];
            if (now - t0 >= 400) {
                v.speed = Math.max(0, ((this.done - d0) / (now - t0)) * 1000);
            }
        }
        return v;
    }

    dispose(): void {
        this.cts.dispose();
    }
}

/** How the items of one folder are affected by the running tasks. */
export interface FolderTasks {
    /** All items are blocked by this task: the folder itself is being moved, deleted... */
    all?: number;
    /** Blocked items by name, with the id of the task. */
    blocked: Record<string, number>;
    /** Items being created that do not exist yet (or not under this name). */
    stubs: { name: string; dir: boolean; size?: number; task: number }[];
}

export class TaskManager implements vscode.Disposable {
    private readonly tasks = new Map<number, Task>();
    private seq = 0;
    private readonly changed = new vscode.EventEmitter<void>();
    /** A task started or ended. */
    readonly onDidChange = this.changed.event;

    /** Runs `fn` as a task: it is listed and its items are blocked until it ends. */
    async run<T>(spec: TaskSpec, fn: (task: Task) => Promise<T>): Promise<T> {
        const task = new Task(++this.seq, spec.title, spec);
        this.tasks.set(task.id, task);
        this.changed.fire();
        try {
            return await fn(task);
        } finally {
            this.tasks.delete(task.id);
            task.dispose();
            this.changed.fire();
        }
    }

    get size(): number {
        return this.tasks.size;
    }

    list(): Task[] {
        return [...this.tasks.values()];
    }

    cancel(id: number): void {
        this.tasks.get(id)?.cancel();
    }

    cancelAll(): void {
        this.tasks.forEach(t => t.cancel());
    }

    /** The task that blocks `uri`: it works on the item or a folder containing it, or creates it. */
    blocking(uri: vscode.Uri): Task | undefined {
        for (const t of this.tasks.values()) {
            const covers = (l: vscode.Uri) => u.isSame(l, uri) || u.isInside(uri, l);
            if (t.locks.some(covers) || t.stubs.some(s => covers(s.uri))) {
                return t;
            }
        }
        return undefined;
    }

    /**
     * What the tasks change in folder `dir`, for its listing. `find` returns the name of an
     * item of the listing (which may differ in case on Windows), or undefined if it is not there.
     */
    folder(dir: vscode.Uri, find: (name: string) => string | undefined): FolderTasks {
        const result: FolderTasks = { blocked: {}, stubs: [] };
        for (const t of this.tasks.values()) {
            for (const item of [...t.locks.map(uri => ({ uri, stub: undefined })), ...t.stubs.map(s => ({ uri: s.uri, stub: s }))]) {
                if (u.isSame(item.uri, dir) || u.isInside(dir, item.uri)) {
                    result.all ??= t.id;
                    continue;
                }
                const parent = u.parentOf(item.uri);
                if (!parent || !u.isSame(parent, dir)) {
                    continue;
                }
                const name = u.basename(item.uri);
                const listed = find(name);
                if (listed !== undefined) {
                    result.blocked[listed] ??= t.id;
                } else if (item.stub && !result.stubs.some(s => s.name === name)) {
                    result.stubs.push({ name, dir: item.stub.dir, size: item.stub.size, task: t.id });
                }
            }
        }
        return result;
    }

    dispose(): void {
        this.cancelAll();
        this.changed.dispose();
    }
}
