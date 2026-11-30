import * as vscode from 'vscode';
import { ArchiveCapabilities, ArchiveFormat, ArchiveReader, ArchiveWriteOptions, WriteItem } from './types';
import { writeZip, ZipArchive } from './zipfile';

/** ZIP and formats that are plain ZIP archives with another extension. */
const EXTENSIONS = /\.(zip|jar|war|ear|apk|vsix|nupkg|xpi|epub)$/i;

export class ZipFormat implements ArchiveFormat {
    readonly id = 'zip';
    readonly label = 'ZIP';
    readonly extension = '.zip';
    readonly capabilities: ArchiveCapabilities = {
        compression: ['store', 'fastest', 'normal', 'best'],
        // ZIP cannot hide the file list
        encryption: ['none', 'files'],
        volumes: true,
        encryptionMethod: 'AES-256',
    };

    canOpen(file: vscode.Uri): boolean {
        return EXTENSIONS.test(file.path);
    }

    open(file: vscode.Uri): Promise<ArchiveReader> {
        return ZipArchive.open(file.fsPath);
    }

    write(file: vscode.Uri, items: WriteItem[], source: ArchiveReader | undefined, options: ArchiveWriteOptions): Promise<void> {
        if (source && !(source instanceof ZipArchive)) {
            throw new Error('The source of a ZIP archive must be a ZIP archive.');
        }
        return writeZip(file.fsPath, items, source, { volumeSize: options.volumeSize, comment: options.comment });
    }
}
