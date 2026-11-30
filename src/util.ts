import * as vscode from 'vscode';

/** Thrown when the user cancels an operation; never shown as an error. */
export class Cancelled extends Error {
    constructor() {
        super('Cancelled');
    }
}

let stateWrites: Promise<void> = Promise.resolve();

/**
 * Writes to globalState one at a time. VS Code echoes every write back and replaces the
 * whole local state with it, so a write made while an earlier one is still in flight can
 * be reverted by the stale echo. `value` is read when the write starts, so it is current.
 */
export function queueStateWrite(state: vscode.Memento, key: string, value: () => unknown): Promise<void> {
    stateWrites = stateWrites.then(() => state.update(key, value())).catch(() => undefined);
    return stateWrites;
}

/** Resolves when all queued globalState writes are done. */
export function pendingStateWrites(): Promise<void> {
    return stateWrites;
}

export function errorMessage(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}

export function showError(e: unknown): void {
    if (!(e instanceof Cancelled)) {
        void vscode.window.showErrorMessage(errorMessage(e));
    }
}

export function formatBytes(n: number): string {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < units.length - 1) {
        n /= 1024;
        i++;
    }
    return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
    return Promise.race([p, new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), ms))]);
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** YYYY-MM-DD HH:mm:ss in local time. */
export function formatDate(ms: number): string {
    const d = new Date(ms);
    return (
        `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
        `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
    );
}

/** Accepted by parseDate: YYYY-MM-DD, optionally with HH:mm or HH:mm:ss. */
export const DATE_PATTERN = '^\\s*\\d{4}-\\d{2}-\\d{2}( \\d{2}:\\d{2}(:\\d{2})?)?\\s*$';

/** Parses a local time as written by formatDate (seconds and time optional); undefined if invalid. */
export function parseDate(text: string): number | undefined {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(text.trim());
    if (!m) {
        return undefined;
    }
    const [y, mo, d, h, mi, s] = m.slice(1).map(v => Number(v ?? 0));
    const date = new Date(y, mo - 1, d, h, mi, s);
    // Date rolls invalid values over (2026-02-30 becomes March 2nd)
    const valid =
        date.getFullYear() === y &&
        date.getMonth() === mo - 1 &&
        date.getDate() === d &&
        date.getHours() === h &&
        date.getMinutes() === mi &&
        date.getSeconds() === s;
    return valid ? date.getTime() : undefined;
}

/** Removes comments and trailing commas so JSONC files (icon themes) can go through JSON.parse. */
export function stripJsonc(text: string): string {
    return scanJson(scanJson(text, false), true);
}

/** One string-aware pass: drops comments, or (second pass) commas directly before } or ]. */
function scanJson(text: string, commas: boolean): string {
    let out = '';
    let i = 0;
    while (i < text.length) {
        const c = text[i];
        if (c === '"') {
            let j = i + 1;
            while (j < text.length && text[j] !== '"') {
                j += text[j] === '\\' ? 2 : 1;
            }
            out += text.slice(i, j + 1);
            i = j + 1;
        } else if (!commas && c === '/' && text[i + 1] === '/') {
            while (i < text.length && text[i] !== '\n') {
                i++;
            }
        } else if (!commas && c === '/' && text[i + 1] === '*') {
            const end = text.indexOf('*/', i + 2);
            i = end < 0 ? text.length : end + 2;
        } else if (commas && c === ',') {
            let j = i + 1;
            while (j < text.length && /\s/.test(text[j])) {
                j++;
            }
            if (text[j] !== '}' && text[j] !== ']') {
                out += c;
            }
            i++;
        } else {
            out += c;
            i++;
        }
    }
    return out;
}
