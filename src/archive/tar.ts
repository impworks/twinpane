import * as vscode from 'vscode';
import { ArchiveCapabilities, ArchiveFormat, ArchiveReader, ArchiveWriteOptions, WriteItem } from './types';
import { isCompressionAvailable, TarArchive, TarCompression, writeTar } from './tarfile';

interface TarVariant {
    id: string;
    label: string;
    extension: string;
    /** All extensions this variant opens. */
    pattern: RegExp;
    compression: TarCompression;
}

const VARIANTS: TarVariant[] = [
    { id: 'tar', label: 'TAR', extension: '.tar', pattern: /\.tar$/i, compression: 'none' },
    { id: 'tgz', label: 'TAR.GZ', extension: '.tar.gz', pattern: /\.(tar\.gz|tgz)$/i, compression: 'gzip' },
    { id: 'tzst', label: 'TAR.ZST', extension: '.tar.zst', pattern: /\.(tar\.zst|tzst)$/i, compression: 'zstd' },
];

/** TAR, optionally compressed as a whole. No encryption, no volumes. */
export class TarFormat implements ArchiveFormat {
    readonly id: string;
    readonly label: string;
    readonly extension: string;
    readonly capabilities: ArchiveCapabilities;

    /** The variants this Node version supports. */
    static all(): TarFormat[] {
        return VARIANTS.filter(v => isCompressionAvailable(v.compression)).map(v => new TarFormat(v));
    }

    private constructor(private readonly variant: TarVariant) {
        this.id = variant.id;
        this.label = variant.label;
        this.extension = variant.extension;
        this.capabilities = {
            compression:
                variant.compression === 'none'
                    ? []
                    : variant.compression === 'gzip'
                      ? ['store', 'fastest', 'normal', 'best']
                      : ['fastest', 'normal', 'best'],
            encryption: ['none'],
            volumes: false,
        };
    }

    canOpen(file: vscode.Uri): boolean {
        return this.variant.pattern.test(file.path);
    }

    open(file: vscode.Uri): Promise<ArchiveReader> {
        return TarArchive.open(file.fsPath, this.variant.compression);
    }

    write(file: vscode.Uri, items: WriteItem[], source: ArchiveReader | undefined, options: ArchiveWriteOptions): Promise<void> {
        if (source && !(source instanceof TarArchive)) {
            throw new Error('The source of a TAR archive must be a TAR archive.');
        }
        return writeTar(file.fsPath, items, source, { compression: this.variant.compression, level: options.compression });
    }
}
