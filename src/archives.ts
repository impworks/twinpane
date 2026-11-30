import * as vscode from 'vscode';
import { ArchiveFormat } from './archive/types';

export * from './archive/types';

/** Archive formats the panes can enter with Ctrl+PageDown and create with Shift+F1. */
export class ArchiveRegistry {
    private readonly formats: ArchiveFormat[] = [];

    register(format: ArchiveFormat): vscode.Disposable {
        this.formats.push(format);
        return new vscode.Disposable(() => {
            const i = this.formats.indexOf(format);
            if (i >= 0) {
                this.formats.splice(i, 1);
            }
        });
    }

    find(file: vscode.Uri): ArchiveFormat | undefined {
        return this.formats.find(f => f.canOpen(file));
    }

    byId(id: string): ArchiveFormat | undefined {
        return this.formats.find(f => f.id === id);
    }

    /** Formats that can create archives. */
    writable(): ArchiveFormat[] {
        return this.formats.filter(f => !!f.write);
    }

    /** Formats that can create archives, or could if what they need was installed. */
    creatable(): ArchiveFormat[] {
        return this.formats.filter(f => !!f.write || !!f.writeUnavailable);
    }
}
