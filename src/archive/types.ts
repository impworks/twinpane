import * as vscode from 'vscode';

/** Compression presets offered in the dialogs; each format maps them to its own settings. */
export type CompressionLevel = 'store' | 'fastest' | 'normal' | 'best';

/** "filesAndHeader" also hides the list of files (7z / RAR style). */
export type EncryptionMode = 'none' | 'files' | 'filesAndHeader';

export const COMPRESSION_LABELS: Record<CompressionLevel, string> = {
    store: 'Store',
    fastest: 'Best speed',
    normal: 'Normal',
    best: 'Best size',
};

export const ENCRYPTION_LABELS: Record<EncryptionMode, string> = {
    none: 'None',
    files: 'Files only',
    filesAndHeader: 'Files and header',
};

/** What a format supports; the dialogs disable everything else. */
export interface ArchiveCapabilities {
    /** Empty if the format has no compression settings. */
    compression: CompressionLevel[];
    /** Always contains "none". */
    encryption: EncryptionMode[];
    /** Can be split into volumes of a fixed size. */
    volumes: boolean;
    /** Shown as a hint next to the encryption setting, e.g. "AES-256". */
    encryptionMethod?: string;
}

/** One entry of an archive as stored in the archive file. */
export interface ArchiveItem {
    /** Path inside the archive, "/" separated, without leading or trailing slash. */
    readonly path: string;
    readonly dir: boolean;
    readonly size: number;
    /** Milliseconds since the epoch. */
    readonly mtime: number;
    readonly encrypted: boolean;
}

/** An opened archive. Implementations must not keep the archive file open between calls. */
export interface ArchiveReader {
    readonly items: readonly ArchiveItem[];
    /** Size of the volumes if the archive is split. */
    readonly volumeSize?: number;
    /** The file list itself is encrypted (it was opened with a password). */
    readonly headerEncrypted?: boolean;
    /** Archive comment, kept when the archive is rewritten. */
    readonly comment?: string;
    /**
     * Returns the uncompressed content of a file item.
     * Throws PasswordRequiredError if the item is encrypted and the password is missing or wrong.
     */
    read(item: ArchiveItem, password: string | undefined): Promise<Buffer>;
    /** Releases temporary resources (e.g. a decompressed copy); called when the reader is replaced. */
    dispose?(): Promise<void>;
}

export interface EntryWriteOptions {
    compression: CompressionLevel;
    encrypt: boolean;
    password?: string;
}

/** An entry of an archive that is being written. */
export type WriteItem =
    | { kind: 'dir'; path: string; mtime: number }
    /** Unchanged entry of the archive being rewritten (`source`), possibly under a new path. */
    | { kind: 'keep'; path: string; item: ArchiveItem }
    | { kind: 'new'; path: string; mtime: number; data: () => Promise<Buffer>; options: EntryWriteOptions };

export interface ArchiveWriteOptions {
    /** Split into volumes of this many bytes. */
    volumeSize?: number;
    /** Encrypt the file list with this password (EncryptionMode "filesAndHeader"). */
    headerPassword?: string;
    /** Password of the encrypted entries of `source`, if known (for formats that cannot copy them raw). */
    sourcePassword?: string;
    comment?: string;
    /**
     * Compression chosen for this operation, for formats that compress the archive as a whole
     * (TAR.GZ). Undefined when the operation did not ask (e.g. a delete): use the default.
     */
    compression?: CompressionLevel;
}

/**
 * An archive format. The panes work with archives through the generic ArchiveManager
 * (src/archive/manager.ts), which keeps changes in memory and calls `write` once per
 * operation, so a format only has to read and write whole archives.
 */
export interface ArchiveFormat {
    readonly id: string;
    /** Shown in the format dropdown, e.g. "ZIP". */
    readonly label: string;
    /** Default extension including the dot, e.g. ".zip". */
    readonly extension: string;
    readonly capabilities: ArchiveCapabilities;
    /** True if this format can open the given file (usually decided by extension). */
    canOpen(file: vscode.Uri): boolean;
    /**
     * Reads the list of entries. Throws PasswordRequiredError if the file list is encrypted
     * and `password` is missing or wrong.
     */
    open(file: vscode.Uri, password: string | undefined): Promise<ArchiveReader>;
    /**
     * Writes a complete archive to `file`, replacing it atomically. `source` is the previous
     * content of the same archive and the origin of all "keep" items. Missing for read-only formats.
     */
    write?(file: vscode.Uri, items: WriteItem[], source: ArchiveReader | undefined, options: ArchiveWriteOptions): Promise<void>;
    /**
     * Set while the format cannot write although it normally can, e.g. because a program it
     * needs was not found. Says what to do; the "Create archive" dialog shows the format
     * greyed out with this text. May change at any time, like `write`.
     */
    readonly writeUnavailable?: string;
}

/** The password is missing (wrong === false) or wrong. */
export class PasswordRequiredError extends Error {
    constructor(readonly wrong: boolean) {
        super(wrong ? 'Wrong password.' : 'A password is required.');
    }
}

/** Smallest volume size offered: archive headers must not be split between volumes. */
export const MIN_VOLUME_SIZE = 64 * 1024;

/** Parses "2MB", "4.7 GB", "123B", "65536" (bytes). Units are binary (1 KB = 1024 B). */
export function parseSize(text: string): number | undefined {
    const m = /^\s*(\d+(?:[.,]\d+)?)\s*([kmgt]?)(i?b)?\s*$/i.exec(text);
    if (!m) {
        return undefined;
    }
    const n = parseFloat(m[1].replace(',', '.'));
    const exp = ' kmgt'.indexOf(m[2].toLowerCase() || ' ');
    return Math.floor(n * 1024 ** exp);
}

/** Same syntax as parseSize, for the webview's input validation. */
export const SIZE_PATTERN = '^\\s*\\d+([.,]\\d+)?\\s*([kmgtKMGT]?)([iI]?[bB])?\\s*$';
