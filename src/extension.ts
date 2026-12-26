import * as vscode from 'vscode';
import { FileManagerPanel, Services } from './panel';
import { DrivesSourceProvider, PlacesSourceProvider, SourceProvider, SourceRegistry } from './sources';
import { ArchiveFormat, ArchiveRegistry } from './archives';
import { ArchiveFileSystemProvider, ArchiveManager } from './archive/manager';
import { ZipFormat } from './archive/zip';
import { TarFormat } from './archive/tar';
import { SevenZipFormat, SevenZipReadOnlyFormat, SevenZipTarFormat } from './archive/sevenzip';
import { RarFormat } from './archive/rar';
import { ExternalTools } from './tools';
import { ConnectionStore } from './remote/connections';
import { RemoteManager } from './remote/manager';
import { ServersSourceProvider } from './remote/source';
import { REMOTE_SCHEME } from './remote/uri';
import { registerFsExtension } from './fsx';
import { showError } from './util';
import { StateStore } from './state';

/** Public API returned from activate(), so other extensions can add sources and archive formats. */
export interface TwinPaneApi {
    registerSourceProvider(provider: SourceProvider): vscode.Disposable;
    registerArchiveFormat(format: ArchiveFormat): vscode.Disposable;
}

export function activate(context: vscode.ExtensionContext): TwinPaneApi {
    const sources = new SourceRegistry();
    const formats = new ArchiveRegistry();
    const archives = new ArchiveManager(formats);
    const tools = new ExternalTools();
    const state = new StateStore(context.globalState);
    const connections = new ConnectionStore(context, state);
    const remote = new RemoteManager(connections);
    const services: Services = { context, sources, archives, tools, remote, state };

    context.subscriptions.push(
        sources.register(new DrivesSourceProvider()),
        sources.register(new PlacesSourceProvider()),
        sources.register(new ServersSourceProvider(remote)),
        // The first one is the default in the "Create archive" dialog
        formats.register(new ZipFormat()),
        ...TarFormat.all().map(f => formats.register(f)),
        // Through external programs; disabled in the dialogs while the program is missing
        formats.register(new SevenZipFormat(tools)),
        formats.register(new RarFormat(tools)),
        // Read-only; after the TAR formats, so .tar.gz is not taken for a plain .gz
        ...SevenZipTarFormat.all(tools).map(f => formats.register(f)),
        ...SevenZipReadOnlyFormat.all(tools).map(f => formats.register(f)),
        tools,
        archives,
        state,
        ArchiveFileSystemProvider.register(archives),
        connections,
        remote,
        RemoteManager.register(remote),
        registerFsExtension(REMOTE_SCHEME, remote),
        vscode.commands.registerCommand('twinPane.open', () => FileManagerPanel.show(services)),
        // Also from the command palette: opens the file manager first if needed
        vscode.commands.registerCommand('twinPane.settings', async () => {
            FileManagerPanel.show(services);
            const panel = FileManagerPanel.current;
            if (panel && !panel.modal) {
                await panel.settings().catch(showError);
            }
        }),
        // Ctrl+0..9 and Ctrl+Shift+0..9: the webview handles them, as only it can tell the left
        // Ctrl key from the right one (media/hotkeys.js). The keybinding keeps VS Code's own
        // commands on these keys (focus editor group N) from running. The same goes for
        // Alt+0..9 while "Run in folder" is open (media/run.js; otherwise: open editor N).
        vscode.commands.registerCommand('twinPane.panelKey', () => undefined),
    );

    const panelCommands: Record<string, (p: FileManagerPanel) => Promise<unknown>> = {
        'twinPane.edit': p => p.edit(),
        'twinPane.createFile': p => p.createFile(),
        'twinPane.copy': p => p.copyOrMove('copy'),
        'twinPane.move': p => p.copyOrMove('move'),
        'twinPane.link': p => p.link(),
        'twinPane.rename': p => p.rename(),
        'twinPane.mkdir': p => p.mkdir(),
        'twinPane.delete': p => p.delete(false),
        'twinPane.deletePermanently': p => p.delete(true),
        'twinPane.deleteFiltered': p => p.deleteFiltered(),
        'twinPane.sources': p => p.showSources(),
        'twinPane.sourcesLeft': p => p.showSources(0),
        'twinPane.sourcesRight': p => p.showSources(1),
        'twinPane.search': p => p.search(),
        'twinPane.enterArchive': p => p.enterArchive(),
        'twinPane.createArchive': p => p.createArchive(),
        'twinPane.up': p => p.up(),
        'twinPane.refresh': p => p.refreshAll(),
        'twinPane.attributes': p => p.attributes(),
        'twinPane.tasks': async p => p.showTasks(),
        'twinPane.openFolder': p => p.openFolderInVsCode(false),
        'twinPane.openFolderNewWindow': p => p.openFolderInVsCode(true),
        'twinPane.openTerminal': p => p.openTerminal(),
        'twinPane.runCommand': p => p.runCommand(),
        'twinPane.viewBrief': async p => p.setView('brief'),
        'twinPane.viewDetailed': async p => p.setView('detailed'),
    };
    // Also over an open popup, which the new source list replaces (not over a dialog)
    const overPopups = new Set(['twinPane.sourcesLeft', 'twinPane.sourcesRight']);
    for (const [id, run] of Object.entries(panelCommands)) {
        context.subscriptions.push(
            vscode.commands.registerCommand(id, async () => {
                const panel = FileManagerPanel.current;
                // Keys typed into a dialog still reach VS Code keybindings (Delete, F5...)
                if (panel && !(overPopups.has(id) ? panel.dialogOpen : panel.modal)) {
                    // A user action: a server that failed to connect may be tried again
                    remote.allowRetry();
                    await run(panel).catch(showError);
                }
            }),
        );
    }

    return {
        registerSourceProvider: p => sources.register(p),
        registerArchiveFormat: f => formats.register(f),
    };
}

export function deactivate(): void {
    // nothing to clean up beyond context.subscriptions
}
