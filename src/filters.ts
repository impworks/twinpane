// Filters: named sets of conditions that decide which files and folders a mass operation
// (copy, move, add to archive, delete by filter) works on. They are edited in the settings
// (F9, "Filters") and chosen per operation in the filter picker of its dialog.
import * as crypto from 'crypto';
import type { AttrId, TimeId } from './attributes';
import { parseDate } from './util';

export interface FileFilter {
    id: string;
    /** Shown in the filter picker; required. */
    name: string;
    /** The kinds of items the filter can match; at least one is true. */
    files: boolean;
    dirs: boolean;
    /** Semicolon-separated name masks with * and ?; empty: any name. */
    mask: string;
    /** Bytes, inclusive; files only. */
    minSize?: number;
    maxSize?: number;
    /** As typed (YYYY-MM-DD, optionally HH:mm or HH:mm:ss, local time), inclusive. */
    dateFrom?: string;
    dateTo?: string;
    dateKind: TimeId;
    /** true: the item must have the attribute, false: it must not; missing: either. */
    attrs: Partial<Record<AttrId, boolean>>;
}

/** The filters chosen for one operation, by id. */
export interface FilterSelection {
    include: string[];
    exclude: string[];
}

export const DATE_KIND_LABELS: Record<TimeId, string> = {
    write: 'Modified',
    creation: 'Created',
    access: 'Accessed',
};

const ATTR_IDS: readonly AttrId[] = ['readonly', 'archive', 'hidden', 'system', 'compressed', 'encrypted'];
const TIME_IDS = Object.keys(DATE_KIND_LABELS) as TimeId[];

export function newFilterId(): string {
    return crypto.randomBytes(8).toString('hex');
}

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/** Alphabetical, as shown in the settings and the filter picker. */
export function sortFilters(filters: readonly FileFilter[]): FileFilter[] {
    return [...filters].sort((a, b) => collator.compare(a.name, b.name));
}

const isSize = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isDateText = (v: unknown): v is string => typeof v === 'string' && parseDate(v) !== undefined;

/** Reads the stored filters; anything malformed is skipped or dropped. */
export function filtersFromStored(raw: unknown): FileFilter[] {
    if (!Array.isArray(raw)) {
        return [];
    }
    const out: FileFilter[] = [];
    for (const r of raw as Record<string, unknown>[]) {
        if (!r || typeof r.id !== 'string' || typeof r.name !== 'string' || !r.name.trim()) {
            continue;
        }
        const files = r.files !== false;
        const dirs = r.dirs !== false;
        const attrs: Partial<Record<AttrId, boolean>> = {};
        if (r.attrs && typeof r.attrs === 'object') {
            for (const id of ATTR_IDS) {
                const v = (r.attrs as Record<string, unknown>)[id];
                if (typeof v === 'boolean') {
                    attrs[id] = v;
                }
            }
        }
        out.push({
            id: r.id,
            name: r.name.trim(),
            files: files || !dirs,
            dirs,
            mask: typeof r.mask === 'string' ? r.mask.trim() : '',
            minSize: isSize(r.minSize) ? r.minSize : undefined,
            maxSize: isSize(r.maxSize) ? r.maxSize : undefined,
            dateFrom: isDateText(r.dateFrom) ? r.dateFrom.trim() : undefined,
            dateTo: isDateText(r.dateTo) ? r.dateTo.trim() : undefined,
            dateKind: TIME_IDS.includes(r.dateKind as TimeId) ? (r.dateKind as TimeId) : 'write',
            attrs,
        });
    }
    return out;
}

/** The value stored in globalState; JSON without undefined fields. */
export function filtersToStored(filters: readonly FileFilter[]): unknown {
    return JSON.parse(JSON.stringify(filters));
}

/** Why `name` cannot be used for a filter, or undefined. */
export function filterNameProblem(name: string, filters: readonly FileFilter[], exceptId?: string): string | undefined {
    const n = name.trim();
    if (!n) {
        return 'Enter a name for the filter.';
    }
    if (filters.some(f => f.id !== exceptId && f.name.toLowerCase() === n.toLowerCase())) {
        return `A filter named "${n}" already exists.`;
    }
    return undefined;
}

// --------------------------------------------------------------- matching

/** What a filter is tested against; missing values are unknown. */
export interface ItemInfo {
    name: string;
    dir: boolean;
    size?: number;
    /** Milliseconds since 1970 (UTC). */
    times: Partial<Record<TimeId, number>>;
    /** Undefined: attributes are not available (archives, servers, systems without them). */
    attrs?: Partial<Record<AttrId, boolean>>;
}

/**
 * A name mask: semicolon-separated parts, "*" any characters, "?" one character, everything
 * else literal; case-insensitive. Empty: any name.
 */
export function compileNameMask(text: string): (name: string) => boolean {
    const parts = text
        .split(';')
        .map(s => s.trim())
        .filter(Boolean);
    if (!parts.length) {
        return () => true;
    }
    const res = parts.map(p => {
        const src = p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[\\s\\S]*').replace(/\?/g, '[\\s\\S]');
        return new RegExp(`^${src}$`, 'i');
    });
    return name => res.some(r => r.test(name));
}

/**
 * The time range of a filter in ms, inclusive. The end covers what the text leaves open:
 * "2026-01-31" is the whole day, "2026-01-31 12:00" the whole minute.
 */
export function dateRange(f: Pick<FileFilter, 'dateFrom' | 'dateTo'>): { from?: number; to?: number } {
    const from = f.dateFrom ? parseDate(f.dateFrom) : undefined;
    let to = f.dateTo ? parseDate(f.dateTo) : undefined;
    if (to !== undefined && f.dateTo) {
        const text = f.dateTo.trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
            const d = new Date(to);
            to = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() - 1;
        } else if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(text)) {
            to += 60_000 - 1;
        } else {
            to += 1000 - 1;
        }
    }
    return { from, to };
}

export function needsAttributes(f: FileFilter): boolean {
    return Object.values(f.attrs).some(v => typeof v === 'boolean');
}

/** Whether a filter has a size condition, which only files can meet. */
export function hasSizeCondition(f: FileFilter): boolean {
    return f.files && (f.minSize !== undefined || f.maxSize !== undefined);
}

/** A test of one filter against an item. */
export function compileFilter(f: FileFilter): (item: ItemInfo) => boolean {
    const mask = compileNameMask(f.mask);
    const { from, to } = dateRange(f);
    const sized = hasSizeCondition(f);
    const attrs = Object.entries(f.attrs).filter((e): e is [AttrId, boolean] => typeof e[1] === 'boolean');
    return item => {
        if (item.dir ? !f.dirs : !f.files) {
            return false;
        }
        if (!mask(item.name)) {
            return false;
        }
        if (sized) {
            // Size is a condition on files: folders never meet it
            if (item.dir || item.size === undefined) {
                return false;
            }
            if ((f.minSize !== undefined && item.size < f.minSize) || (f.maxSize !== undefined && item.size > f.maxSize)) {
                return false;
            }
        }
        if (from !== undefined || to !== undefined) {
            const t = item.times[f.dateKind];
            if (t === undefined || (from !== undefined && t < from) || (to !== undefined && t > to)) {
                return false;
            }
        }
        if (attrs.length) {
            // Attributes the filter asks for, but the item cannot tell: no match
            if (!item.attrs) {
                return false;
            }
            for (const [id, want] of attrs) {
                const has = item.attrs[id];
                if (has === undefined || has !== want) {
                    return false;
                }
            }
        }
        return true;
    };
}

/**
 * The filters chosen for an operation. An item matches if it matches all included filters
 * and none of the excluded ones.
 */
export class ItemMatcher {
    private readonly include: ((item: ItemInfo) => boolean)[];
    private readonly exclude: ((item: ItemInfo) => boolean)[];
    /** Some chosen filter tests attributes, which have to be read for local items. */
    readonly needsAttributes: boolean;

    constructor(included: readonly FileFilter[], excluded: readonly FileFilter[]) {
        this.include = included.map(compileFilter);
        this.exclude = excluded.map(compileFilter);
        this.needsAttributes = [...included, ...excluded].some(needsAttributes);
    }

    /** The filters of `selection` that still exist; undefined if none is chosen. */
    static from(filters: readonly FileFilter[], selection: FilterSelection | undefined): ItemMatcher | undefined {
        if (!selection) {
            return undefined;
        }
        const byId = new Map(filters.map(f => [f.id, f]));
        const pick = (ids: string[]) => ids.map(id => byId.get(id)).filter((f): f is FileFilter => !!f);
        const include = pick(selection.include);
        const exclude = pick(selection.exclude.filter(id => !selection.include.includes(id)));
        return include.length || exclude.length ? new ItemMatcher(include, exclude) : undefined;
    }

    matches(item: ItemInfo): boolean {
        return this.include.every(t => t(item)) && !this.exclude.some(t => t(item));
    }

    /** A folder that is excluded is skipped with everything inside it. */
    excludes(item: ItemInfo): boolean {
        return this.exclude.some(t => t(item));
    }
}

/** Reads the value of a filter field (JSON of FilterSelection); undefined if nothing is chosen. */
export function parseSelection(value: unknown): FilterSelection | undefined {
    if (typeof value !== 'string' || !value) {
        return undefined;
    }
    let raw: unknown;
    try {
        raw = JSON.parse(value);
    } catch {
        return undefined;
    }
    const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    const r = (raw ?? {}) as Record<string, unknown>;
    const include = ids(r.include);
    const exclude = ids(r.exclude).filter(id => !include.includes(id));
    return include.length || exclude.length ? { include, exclude } : undefined;
}

// ------------------------------------------------------------ text

/** A size as typed in the filter dialog: "1MB", "512KB" or bytes. */
export function sizeText(bytes: number): string {
    for (const [unit, size] of [['GB', 1024 ** 3], ['MB', 1024 ** 2], ['KB', 1024]] as const) {
        if (bytes >= size && bytes % size === 0) {
            return `${bytes / size}${unit}`;
        }
    }
    return String(bytes);
}
