// In-memory style archive format for the ArchiveManager tests. The "archive" is a JSON file
// on disk, so the manager sees real file stamps, but every call is recorded so the tests can
// check exactly what the manager asked the format to do.
import * as vscode from 'vscode';
import * as fsp from 'fs/promises';
import {
    ArchiveCapabilities,
    ArchiveFormat,
    ArchiveItem,
    ArchiveReader,
    ArchiveWriteOptions,
    PasswordRequiredError,
    WriteItem,
} from '../../archive/types';
import { PasswordPrompt } from '../../archive/manager';

export interface FakeEntry {
    path: string;
    dir?: boolean;
    mtime?: number;
    /** Content, base64. */
    b64?: string;
    /** Entry is encrypted with this password. */
    password?: string;
    /** Reading the entry fails with a generic error. */
    corrupt?: boolean;
    /** Compression the entry was written with (only for entries written by the manager). */
    compression?: string;
}

export interface FakeContent {
    headerPassword?: string;
    comment?: string;
    volumeSize?: number;
    entries: FakeEntry[];
}

/** Shorthand for a file entry with text content. */
export function fe(path: string, text: string, extra: Partial<FakeEntry> = {}): FakeEntry {
    return { path, mtime: 1_600_000_000_000, b64: Buffer.from(text).toString('base64'), ...extra };
}

/** Shorthand for a folder entry. */
export function fd(path: string): FakeEntry {
    return { path, dir: true, mtime: 1_500_000_000_000 };
}

export async function writeFake(file: string, content: FakeContent): Promise<void> {
    await fsp.writeFile(file, JSON.stringify(content));
}

export async function readFake(file: string): Promise<FakeContent> {
    return JSON.parse(await fsp.readFile(file, 'utf8')) as FakeContent;
}

/** Text of the file entries, keyed by path; folders map to "/". */
export async function fakeListing(file: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const e of (await readFake(file)).entries) {
        out[e.path] = e.dir ? '/' : Buffer.from(e.b64 ?? '', 'base64').toString();
    }
    return out;
}

export class FakeItem implements ArchiveItem {
    readonly path: string;
    readonly dir: boolean;
    readonly size: number;
    readonly mtime: number;
    readonly encrypted: boolean;

    constructor(readonly entry: FakeEntry) {
        this.path = entry.path;
        this.dir = !!entry.dir;
        this.size = entry.dir ? 0 : Buffer.from(entry.b64 ?? '', 'base64').length;
        this.mtime = entry.mtime ?? 0;
        this.encrypted = entry.password !== undefined;
    }
}

export class FakeReader implements ArchiveReader {
    readonly items: FakeItem[];
    readonly headerEncrypted: boolean;
    readonly comment: string | undefined;
    readonly volumeSize: number | undefined;
    disposed = false;

    constructor(
        private readonly format: FakeFormat,
        readonly content: FakeContent,
    ) {
        this.items = content.entries.map(e => new FakeItem(e));
        this.headerEncrypted = content.headerPassword !== undefined;
        this.comment = content.comment;
        this.volumeSize = content.volumeSize;
    }

    async read(item: ArchiveItem, password: string | undefined): Promise<Buffer> {
        this.format.reads.push({ path: item.path, password });
        const e = (item as FakeItem).entry;
        if (e.corrupt) {
            throw new Error(`corrupt entry ${e.path}`);
        }
        if (e.password !== undefined && password !== e.password) {
            throw new PasswordRequiredError(password !== undefined);
        }
        return Buffer.from(e.b64 ?? '', 'base64');
    }

    async dispose(): Promise<void> {
        this.disposed = true;
        this.format.disposed++;
    }
}

export interface WriteCall {
    file: vscode.Uri;
    items: WriteItem[];
    /** What the items resolved to (data of "new" items was read). */
    entries: FakeEntry[];
    source: ArchiveReader | undefined;
    options: ArchiveWriteOptions;
}

export class FakeFormat implements ArchiveFormat {
    readonly id: string;
    readonly label: string;
    readonly extension: string;
    readonly capabilities: ArchiveCapabilities = {
        compression: ['store', 'fastest', 'normal', 'best'],
        encryption: ['none', 'files', 'filesAndHeader'],
        volumes: true,
    };
    write?: (file: vscode.Uri, items: WriteItem[], source: ArchiveReader | undefined, options: ArchiveWriteOptions) => Promise<void>;
    writeUnavailable?: string;

    /** Passwords passed to open(), one per call. */
    readonly opens: (string | undefined)[] = [];
    readonly reads: { path: string; password: string | undefined }[] = [];
    readonly writes: WriteCall[] = [];
    disposed = 0;
    /** Thrown by write() after all items were resolved, before the file is touched. */
    failWrite: Error | undefined;

    constructor(opts: { id?: string; label?: string; extension?: string; writable?: boolean; writeUnavailable?: string } = {}) {
        this.id = opts.id ?? 'fake';
        this.label = opts.label ?? 'FAKE';
        this.extension = opts.extension ?? '.fake';
        if (opts.writable ?? true) {
            this.write = (f, i, s, o) => this.doWrite(f, i, s, o);
        }
        this.writeUnavailable = opts.writeUnavailable;
    }

    canOpen(file: vscode.Uri): boolean {
        return file.path.toLowerCase().endsWith(this.extension);
    }

    async open(file: vscode.Uri, password: string | undefined): Promise<ArchiveReader> {
        this.opens.push(password);
        const content = await readFake(file.fsPath);
        if (content.headerPassword !== undefined && password !== content.headerPassword) {
            throw new PasswordRequiredError(password !== undefined);
        }
        return new FakeReader(this, content);
    }

    private async doWrite(file: vscode.Uri, items: WriteItem[], source: ArchiveReader | undefined, options: ArchiveWriteOptions): Promise<void> {
        const entries: FakeEntry[] = [];
        for (const it of items) {
            if (it.kind === 'dir') {
                entries.push({ path: it.path, dir: true, mtime: it.mtime });
            } else if (it.kind === 'keep') {
                if (!(source instanceof FakeReader) || !source.items.includes(it.item as FakeItem)) {
                    throw new Error(`keep item ${it.path} does not come from the source`);
                }
                entries.push({ ...(it.item as FakeItem).entry, path: it.path });
            } else {
                const data = await it.data();
                entries.push({
                    path: it.path,
                    mtime: it.mtime,
                    b64: data.toString('base64'),
                    password: it.options.encrypt ? it.options.password : undefined,
                    compression: it.options.compression,
                });
            }
        }
        this.writes.push({ file, items, entries, source, options });
        if (this.failWrite) {
            throw this.failWrite;
        }
        await writeFake(file.fsPath, {
            headerPassword: options.headerPassword,
            comment: options.comment,
            volumeSize: options.volumeSize,
            entries,
        });
    }
}

/** A password prompt that answers from a list and records its calls. Fails on unexpected calls. */
export function prompter(...answers: (string | undefined)[]): { fn: PasswordPrompt; calls: { file: string; wrong: boolean }[] } {
    const calls: { file: string; wrong: boolean }[] = [];
    const queue = [...answers];
    const fn: PasswordPrompt = async (file, wrong) => {
        calls.push({ file: file.fsPath, wrong });
        if (!queue.length) {
            throw new Error(`Unexpected password prompt for ${file.fsPath}`);
        }
        return queue.shift();
    };
    return { fn, calls };
}

/** Code of a vscode.FileSystemError ("FileNotFound", ...), or undefined. */
export function fsCode(e: unknown): string | undefined {
    return e instanceof vscode.FileSystemError ? e.code : (e as { code?: string } | undefined)?.code;
}

export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
