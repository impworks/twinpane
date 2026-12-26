// Test harness for the file manager panel.
//
// The panel talks to its webview through two seams which are patched on the prototype:
// - post(message): every message to the webview is recorded; in "isolated" mode it is not
//   forwarded, so the real webview stays inert and cannot interfere.
// - onMessage(message): messages coming from the real webview are recorded; in isolated mode
//   they are dropped. Tests simulate the webview by calling the original onMessage directly.
// initialPaths() is patched too, so the panes never start in the user's home folder.
import * as assert from 'assert';
import * as vscode from 'vscode';
import { FileManagerPanel } from '../../panel';
import { StateStore } from '../../state';
import { activateExtension } from '../helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */

const proto = FileManagerPanel.prototype as any;
const origPost: (m: unknown) => void = proto.post;
const origOnMessage: (m: unknown) => Promise<void> = proto.onMessage;
export const origInitialPaths: () => vscode.Uri[] = proto.initialPaths;

/** Shared recorder; reset by PanelHarness.open. */
const rec = {
    posted: [] as any[],
    inbound: [] as any[],
    live: false,
    initial: undefined as vscode.Uri[] | undefined,
};

proto.post = function (this: unknown, m: unknown) {
    rec.posted.push(m);
    if (rec.live) {
        origPost.call(this, m);
    }
};
proto.onMessage = function (this: unknown, m: unknown) {
    rec.inbound.push(m);
    return rec.live ? origOnMessage.call(this, m) : Promise.resolve();
};
proto.initialPaths = function (this: unknown) {
    return rec.initial ? rec.initial.map(u => u) : origInitialPaths.call(this);
};

export interface Dialog {
    id: number;
    spec: any;
}

export interface UserMessage {
    kind: 'error' | 'info' | 'warning';
    text: string;
}

export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Polls `fn` until it returns a truthy value. */
export async function until<T>(fn: () => T | undefined | false | null, what: string, timeoutMs = 8000): Promise<T> {
    const end = Date.now() + timeoutMs;
    for (;;) {
        const v = fn();
        if (v) {
            return v;
        }
        if (Date.now() > end) {
            throw new Error(`Timed out waiting for ${what}`);
        }
        await sleep(15);
    }
}

/** Default values of all inputs of a dialog spec, as the webview returns them on OK. */
export function dialogDefaults(fields: any[]): Record<string, string | boolean> {
    const out: Record<string, string | boolean> = {};
    for (const f of fields) {
        switch (f.kind) {
            case 'text':
            case 'password':
                out[f.id] = f.value ?? '';
                break;
            case 'select':
                out[f.id] = f.value;
                break;
            case 'checkbox':
                out[f.id] = f.value ?? false;
                break;
            case 'group':
            case 'row':
                Object.assign(out, dialogDefaults(f.fields));
                break;
            case 'tabs':
                for (const t of f.tabs) {
                    Object.assign(out, dialogDefaults(t.fields));
                }
                break;
        }
    }
    return out;
}

/** All fields of a spec, flattened through groups, rows and tabs. */
export function allFields(fields: any[]): any[] {
    const out: any[] = [];
    for (const f of fields) {
        out.push(f);
        if (f.kind === 'group' || f.kind === 'row') {
            out.push(...allFields(f.fields));
        } else if (f.kind === 'tabs') {
            for (const t of f.tabs) {
                out.push(...allFields(t.fields));
            }
        }
    }
    return out;
}

export function field(spec: any, id: string): any {
    const f = allFields(spec.fields).find(x => x.id === id);
    assert.ok(f, `field ${id} in dialog "${spec.title}"`);
    return f;
}

export function messages(spec: any): string[] {
    return allFields(spec.fields)
        .filter(f => f.kind === 'message')
        .map(f => f.text);
}

let activated = false;

export class PanelHarness {
    readonly messages: UserMessage[] = [];
    readonly opened: vscode.Uri[] = [];
    private lastDialog = 0;
    private readonly restore: (() => void)[] = [];

    private constructor(readonly panel: FileManagerPanel) {}

    /** The panel with its private members. */
    get p(): any {
        return this.panel as any;
    }

    get posted(): any[] {
        return rec.posted;
    }

    get inbound(): any[] {
        return rec.inbound;
    }

    get services(): any {
        return this.p.services;
    }

    /** Opens the panel with the two panes in the given folders. */
    static async open(left: vscode.Uri, right: vscode.Uri, opts: { live?: boolean } = {}): Promise<PanelHarness> {
        if (!activated) {
            await activateExtension();
            activated = true;
        }
        await closeCurrent();
        rec.posted = [];
        rec.inbound = [];
        rec.live = !!opts.live;
        rec.initial = [left, right];
        await vscode.commands.executeCommand('twinPane.open');
        const panel = FileManagerPanel.current;
        assert.ok(panel, 'panel opened');
        const h = new PanelHarness(panel);
        h.installStubs();
        if (opts.live) {
            await until(() => rec.posted.some(m => m.type === 'setActive'), 'webview ready', 15000);
        } else {
            await h.send({ type: 'ready' });
        }
        return h;
    }

    private stub(obj: any, key: string, value: unknown): void {
        const orig = obj[key];
        obj[key] = value;
        this.restore.push(() => (obj[key] = orig));
    }

    private installStubs(): void {
        const w = vscode.window as any;
        const record = (kind: UserMessage['kind']) => (text: string) => {
            this.messages.push({ kind, text });
            return Promise.resolve(undefined);
        };
        this.stub(w, 'showErrorMessage', record('error'));
        this.stub(w, 'showInformationMessage', record('info'));
        this.stub(w, 'showWarningMessage', record('warning'));
        // Never start a real program for "open with the default application"
        this.stub(vscode.env as any, 'openExternal', (uri: vscode.Uri) => {
            this.opened.push(uri);
            return Promise.resolve(true);
        });
    }

    /** Replaces a property for the lifetime of this harness. */
    replace(obj: any, key: string, value: unknown): void {
        this.stub(obj, key, value);
    }

    /** Simulates a message from the webview. */
    send(m: unknown): Promise<void> {
        return origOnMessage.call(this.panel, m);
    }

    /** Simulates cursor and selection of the webview. */
    async setUi(active: number, panes: { cursor?: string; selected?: string[] }[]): Promise<void> {
        await this.send({
            type: 'state',
            state: { active, panes: [0, 1].map(i => ({ cursor: panes[i]?.cursor, selected: panes[i]?.selected ?? [] })) },
        });
    }

    /** Puts the cursor (and selection) on the given items of pane `pane` and makes it active. */
    async select(pane: number, cursor: string | undefined, selected: string[] = []): Promise<void> {
        const panes: { cursor?: string; selected?: string[] }[] = [{}, {}];
        panes[pane] = { cursor, selected };
        await this.setUi(pane, panes);
    }

    path(pane: number): vscode.Uri {
        return this.p.paths[pane];
    }

    /** The last listing posted for a pane. */
    listing(pane: number): any {
        const l = [...rec.posted].reverse().find(m => m.type === 'listing' && m.pane === pane);
        assert.ok(l, `listing of pane ${pane}`);
        return l;
    }

    names(pane: number): string[] {
        return this.listing(pane).entries.map((e: any) => e.name);
    }

    mark(): number {
        return rec.posted.length;
    }

    since(mark: number, type?: string): any[] {
        return rec.posted.slice(mark).filter(m => !type || m.type === type);
    }

    /** Waits for the next dialog the host shows. */
    async nextDialog(timeoutMs = 8000): Promise<Dialog> {
        const m = await until(
            () => rec.posted.find(x => x.type === 'dialog' && x.id > this.lastDialog),
            'a dialog',
            timeoutMs,
        );
        this.lastDialog = m.id;
        return { id: m.id, spec: m.spec };
    }

    /** Presses a button of the dialog; values are the defaults of the spec plus `values`. */
    async answer(d: Dialog, button = 'ok', values: Record<string, string | boolean> = {}): Promise<void> {
        await this.send({ type: 'dialogResult', id: d.id, result: { button, values: { ...dialogDefaults(d.spec.fields), ...values } } });
    }

    /** Escape / Cancel. */
    async cancel(d: Dialog): Promise<void> {
        await this.send({ type: 'dialogResult', id: d.id });
    }

    /** Runs `op`, answering the dialogs it shows in order with `answers`; returns the dialogs. */
    async run(
        op: () => Promise<unknown>,
        ...answers: (((d: Dialog) => Promise<void> | void) | { button?: string; values?: Record<string, string | boolean> } | 'cancel')[]
    ): Promise<Dialog[]> {
        const done = op();
        let failure: unknown;
        let finished = false;
        done.then(
            () => (finished = true),
            e => {
                finished = true;
                failure = e;
            },
        );
        const seen: Dialog[] = [];
        for (const a of answers) {
            const m = await until(
                () => finished || rec.posted.find(x => x.type === 'dialog' && x.id > this.lastDialog),
                `dialog #${seen.length + 1}`,
            );
            if (m === true) {
                break;
            }
            this.lastDialog = m.id;
            const d = { id: m.id, spec: m.spec };
            seen.push(d);
            if (a === 'cancel') {
                await this.cancel(d);
            } else if (typeof a === 'function') {
                await a(d);
            } else {
                await this.answer(d, a.button ?? 'ok', a.values ?? {});
            }
        }
        await done.catch(() => undefined);
        if (failure) {
            throw failure;
        }
        assert.strictEqual(seen.length, answers.length, 'number of dialogs');
        return seen;
    }

    errors(): string[] {
        return this.messages.filter(m => m.kind === 'error').map(m => m.text);
    }

    async close(): Promise<void> {
        await closeCurrent();
        this.restore.reverse().forEach(r => r());
        this.restore.length = 0;
        rec.live = false;
        rec.initial = undefined;
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    }
}

export async function closeCurrent(): Promise<void> {
    const cur = FileManagerPanel.current as any;
    if (cur) {
        cur.panel.dispose();
        await until(() => !FileManagerPanel.current, 'panel disposed');
    }
}

/**
 * What the extension keeps between sessions (paths, views, ...). Tests read and write it
 * through the store of the extension like the panel does: what was written last is read at
 * once, however long VS Code takes to store it (see StateStore).
 */
export function savedState(h: PanelHarness): StateStore {
    return h.services.state;
}
