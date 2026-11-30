// Folder shortcuts: up to ten slots (keys 1..9 and 0), each with any number of folders.
// Right Ctrl+N opens the folder of slot N (or a menu if it has several), Left Ctrl+Shift+N
// adds the current folder to it. The keys are handled by the webview (media/hotkeys.js).
import * as vscode from 'vscode';
import * as u from './uriUtil';
import { archiveUri } from './archive/uri';

/** Slots in keyboard order: 1..9, then 0. */
export const SLOTS: readonly number[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 0];

export interface FolderShortcut {
    uri: vscode.Uri;
    /** Shown instead of the path if set. */
    name?: string;
}

/** Folders per slot; index = digit of the slot. */
export type ShortcutSlots = FolderShortcut[][];

/** As stored in globalState: slot digit -> folders. */
type StoredSlots = Record<string, { uri: string; name?: string }[]>;

/** As exchanged with the settings dialog: paths as the user sees and edits them. */
export interface EditedSlot {
    slot: number;
    items: { path: string; name: string }[];
}

export function isSlot(n: unknown): n is number {
    return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 9;
}

export function emptySlots(): ShortcutSlots {
    return Array.from({ length: 10 }, () => []);
}

/** Reads the stored value; anything malformed is skipped. */
export function fromStored(raw: unknown): ShortcutSlots {
    const slots = emptySlots();
    if (!raw || typeof raw !== 'object') {
        return slots;
    }
    for (const [key, list] of Object.entries(raw as Record<string, unknown>)) {
        const slot = Number(key);
        if (!isSlot(slot) || !Array.isArray(list)) {
            continue;
        }
        for (const item of list) {
            if (!item || typeof item.uri !== 'string' || !item.uri) {
                continue;
            }
            try {
                const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : undefined;
                slots[slot].push({ uri: vscode.Uri.parse(item.uri, true), name });
            } catch {
                // not a valid URI: dropped
            }
        }
    }
    return slots;
}

export function toStored(slots: ShortcutSlots): StoredSlots {
    const out: StoredSlots = {};
    slots.forEach((list, slot) => {
        if (list.length) {
            out[String(slot)] = list.map(s => (s.name ? { uri: s.uri.toString(), name: s.name } : { uri: s.uri.toString() }));
        }
    });
    return out;
}

/** Path as shown and edited in the settings; parseShortcutPath reads it back. */
export function shortcutPath(uri: vscode.Uri): string {
    return u.displayPath(uri);
}

/** Text of the shortcut in the menu: its name, otherwise its path. */
export function shortcutLabel(s: FolderShortcut): string {
    return s.name || shortcutPath(s.uri);
}

/**
 * Parses a path typed in the settings: like parseUserPath, plus folders inside archives as
 * displayPath writes them ("C:\x\file.zip > /inner/path", also nested).
 */
export function parseShortcutPath(text: string, base: vscode.Uri): vscode.Uri {
    const s = text.trim();
    // Greedy: the last " > /" separates the innermost archive
    const m = /^(.*\S)\s+>\s+(\/.*)$/.exec(s);
    if (m) {
        const inner = m[2].replace(/\/+$/, '') || '/';
        return archiveUri(parseShortcutPath(m[1], base), inner);
    }
    return u.parseUserPath(s, base);
}

/** Slots for the settings dialog. */
export function toEdited(slots: ShortcutSlots): EditedSlot[] {
    return SLOTS.map(slot => ({
        slot,
        items: slots[slot].map(s => ({ path: shortcutPath(s.uri), name: s.name ?? '' })),
    }));
}

/**
 * Reads the value of the settings dialog (JSON of EditedSlot[]). Items without a path are
 * dropped; relative paths are resolved against `base`. Slots missing in the value are kept.
 */
export function fromEdited(json: string, base: vscode.Uri, current: ShortcutSlots): ShortcutSlots {
    let edited: unknown;
    try {
        edited = JSON.parse(json);
    } catch {
        return current;
    }
    if (!Array.isArray(edited)) {
        return current;
    }
    const slots = current.map(list => list.slice());
    for (const e of edited as Partial<EditedSlot>[]) {
        if (!e || !isSlot(e.slot) || !Array.isArray(e.items)) {
            continue;
        }
        const list: FolderShortcut[] = [];
        for (const item of e.items) {
            const p = typeof item?.path === 'string' ? item.path.trim() : '';
            if (!p) {
                continue;
            }
            let uri: vscode.Uri;
            try {
                uri = parseShortcutPath(p, base);
            } catch {
                throw new Error(`"${p}" is not a valid folder path (folder shortcut ${e.slot}).`);
            }
            const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : undefined;
            list.push({ uri, name });
        }
        slots[e.slot] = list;
    }
    return slots;
}

export function sameSlots(a: ShortcutSlots, b: ShortcutSlots): boolean {
    return JSON.stringify(toStored(a)) === JSON.stringify(toStored(b));
}
