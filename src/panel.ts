import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as u from './uriUtil';
import { anyFs, Entry, isDirStat, isRemote, largeFileLimit, readEntries, tryStat } from './fsx';
import {
    ConflictAction,
    ConflictAnswer,
    ConflictInfo,
    ConflictStrategy,
    createDirectoryAny,
    createLinks,
    deleteItems,
    deletePlanned,
    FilteredPlan,
    planFiltered,
    plannedDeletions,
    LINK_TYPE_LABELS,
    LINK_TYPES,
    LinkType,
    linkTypeProblem,
    readAny,
    transfer,
    writeFileAny,
} from './fsops';
import { searchFiles, SearchScope } from './search';
import { SourceItem, SourceRegistry } from './sources';
import {
    ArchiveFormat,
    COMPRESSION_LABELS,
    CompressionLevel,
    ENCRYPTION_LABELS,
    EncryptionMode,
    MIN_VOLUME_SIZE,
    parseSize,
    SIZE_PATTERN,
} from './archives';
import { ArchiveManager, ArchiveWriteSettings, readOnlyMessage } from './archive/manager';
import { ExternalTools, ToolId, TOOLS, ToolStatus } from './tools';
import { archiveUri, isArchiveUri, parseArchiveUri } from './archive/uri';
import { IconResolver, IconThemeLocation, locateIconTheme } from './icons';
import {
    Cancelled,
    DATE_PATTERN,
    errorMessage,
    formatBytes,
    formatDate,
    parseDate,
    pendingStateWrites,
    queueStateWrite,
    showError,
} from './util';
import { attributeProvider, AttrId, ItemProps, PropsChange, TimeId } from './attributes';
import {
    EditedSlot,
    FolderShortcut,
    fromEdited,
    fromStored,
    isSlot,
    sameSlots,
    shortcutLabel,
    shortcutPath,
    ShortcutSlots,
    toEdited,
    toStored,
} from './shortcuts';
import { keyHelp, KeyHelpGroup } from './keys';
import {
    addToHistory,
    commandsFromEdited,
    commandsFromStored,
    historyFromStored,
    isElevated,
    launch,
    Launcher,
    MAX_RUN_COMMANDS,
    RunCommand,
    sameCommands,
} from './run';
import { checkKeyFile, isAnonymous, RemoteManager, RemotePrompts } from './remote/manager';
import type { HostKeyInfo } from './remote/session';
import {
    AuthMethod,
    Connection,
    CONNECTION_TYPES,
    ConnectionStore,
    ConnectionType,
    FTP_ENCODINGS,
    FtpEncryption,
    FtpMlsd,
    FTPS_IMPLICIT_PORT,
} from './remote/connections';
import { remoteId } from './remote/uri';
import { StubSpec, Task, TaskManager, TaskSpec } from './tasks';
import {
    DATE_KIND_LABELS,
    FileFilter,
    filterNameProblem,
    filtersFromStored,
    filtersToStored,
    ItemMatcher,
    newFilterId,
    parseSelection,
    sizeText,
    sortFilters,
} from './filters';

export interface Services {
    context: vscode.ExtensionContext;
    sources: SourceRegistry;
    archives: ArchiveManager;
    tools: ExternalTools;
    remote: RemoteManager;
}

/** Cursor and selection as reported by the webview. */
interface PaneUi {
    cursor?: string;
    selected: string[];
}

interface UiState {
    active: number;
    panes: PaneUi[];
}

/** View mode and sort order of a pane; owned by the webview, persisted here. */
interface PaneView {
    view: 'brief' | 'detailed';
    sortKey: 'name' | 'ext' | 'size' | 'mtime';
    sortDesc: boolean;
}

// ----------------------------------------------------------------- dialogs

/**
 * A field is enabled only while the value of field `id` is (`in`) or is not (`notIn`) one of
 * the given values. Disabled fields have no value for other conditions. With `show` instead
 * of `when`, the field is also hidden while a condition is not met.
 */
interface Condition {
    id: string;
    in?: (string | boolean)[];
    notIn?: (string | boolean)[];
}

/** Fields of a custom dialog rendered by the webview (media/main.js, openDialog). */
type DialogField =
    | {
          kind: 'text';
          id: string;
          label?: string;
          value?: string;
          /** Initial selection: whole text (default), caret at end, or a range. */
          select?: 'all' | 'end' | [number, number];
          required?: boolean;
          mono?: boolean;
          readonly?: boolean;
          placeholder?: string;
          title?: string;
          /** Label to the left of the input instead of above it. */
          inline?: boolean;
          /** Regular expression (case-insensitive) the value must match. */
          pattern?: string;
          when?: Condition[];
          show?: Condition[];
          /** Replaces the extension when select `id` changes; `map` gives the extension per value. */
          extensionFrom?: { id: string; map: Record<string, string> };
          /**
           * When select `id` changes, a value that is still the one `map` gives for the previous
           * choice is replaced by the one for the new choice (e.g. the default port).
           */
          valueFrom?: { id: string; map: Record<string, string> };
          /** A button next to the input, e.g. "Browse..."; reported like status field actions. */
          button?: { id: string; label: string; title?: string };
      }
    | {
          kind: 'password';
          id: string;
          label?: string;
          value?: string;
          required?: boolean;
          placeholder?: string;
          when?: Condition[];
          show?: Condition[];
      }
    | {
          kind: 'select';
          id: string;
          label: string;
          value: string;
          options: { value: string; label: string; disabled?: boolean }[];
          title?: string;
          when?: Condition[];
          /** Only these options are enabled, depending on the value of select `id`. */
          allowed?: { id: string; map: Record<string, string[]> };
          /** Shown as the tooltip of an (i) icon next to the dropdown. */
          info?: string;
      }
    | {
          kind: 'checkbox';
          id: string;
          label: string;
          /** "mixed": indeterminate, e.g. items differ; it can be cycled back and is returned as "mixed". */
          value?: boolean | 'mixed';
          /** Cycles through "mixed" whatever the initial value is (e.g. "any" in the filter conditions). */
          tristate?: boolean;
          disabled?: boolean;
          title?: string;
          when?: Condition[];
          show?: Condition[];
          /** A button next to the checkbox, e.g. "Configure..." */
          button?: { label: string; disabled?: boolean; title?: string };
      }
    | { kind: 'message'; text: string; muted?: boolean; mono?: boolean; error?: boolean }
    | { kind: 'info'; rows: [string, string][] }
    /** Keys and what they do, in groups; a list that scrolls on its own (see src/keys.ts). */
    | { kind: 'keys'; id: string; groups: KeyHelpGroup[] }
    | {
          kind: 'group';
          label: string;
          fields: DialogField[];
          columns?: number;
          /** The fields on one line, close together (e.g. a few checkboxes). */
          inline?: boolean;
      }
    /** Fields side by side, labels above the inputs; `widths` are relative (e.g. [3, 1]). */
    | { kind: 'row'; fields: DialogField[]; widths?: number[] }
    | {
          kind: 'tabs';
          tabs: { id: string; label: string; fields: DialogField[] }[];
          /** Id of the tab shown first; default: the first one. */
          active?: string;
      }
    | StatusField
    | ShortcutsField
    | ListField
    | FilterField
    | RunField
    | CommandsField;

/**
 * The command input of "Run in folder": the predefined commands (if any) above a text input
 * that suggests the commands of the history starting with the typed text. Its value is the
 * typed command. A predefined command (Alt+1...9, 0 by position, or a click) closes the dialog
 * with the button "preset:<index>".
 */
interface RunField {
    kind: 'run';
    id: string;
    label: string;
    placeholder?: string;
    presets: { command: string; name: string }[];
    /** Most recent first. */
    history: string[];
}

/**
 * Editor of the predefined commands of "Run in folder": a list of at most `max` commands (add,
 * remove, reorder) and inputs for command and name of the selected one. Its value is the JSON
 * of { command, name }[].
 */
interface CommandsField {
    kind: 'commands';
    id: string;
    items: { command: string; name: string }[];
    max: number;
}

/**
 * The filter picker of an operation: a button that opens the list of filters, each of which
 * can be included (+) or excluded (-), and a summary of the choice. Its value is the JSON of
 * a FilterSelection. "Edit filters..." is reported as action "edit"; the host answers with a
 * FilterUpdate.
 */
interface FilterField {
    kind: 'filter';
    id: string;
    label: string;
    filters: { id: string; name: string }[];
    /** The choice is required, e.g. to delete by filter. */
    required?: boolean;
}

/** The filters of an open filter picker after they were edited; the choice of the others stays. */
interface FilterUpdate {
    kind: 'filter';
    id: string;
    filters: FilterField['filters'];
}

/**
 * Editor of the folder shortcuts: slot buttons, the folders of the selected slot (add,
 * remove, reorder) and inputs for path and name of the selected folder. Its value is the
 * JSON of EditedSlot[]. The "browse" action carries the current path as its value; the host
 * answers with a ShortcutsUpdate.
 */
interface ShortcutsField {
    kind: 'shortcuts';
    id: string;
    slots: EditedSlot[];
    /** Slot selected first. */
    slot: number;
}

/** Sets the path of the selected folder of a shortcuts field. */
interface ShortcutsUpdate {
    kind: 'shortcuts';
    id: string;
    path: string;
}

/**
 * Items with buttons, e.g. the server connections. Like StatusField, buttons keep the dialog
 * open; an item button is reported as "action:itemId", a list button as "action".
 */
interface ListField {
    kind: 'list';
    id: string;
    label?: string;
    /** Shown when there are no items. */
    empty: string;
    items: {
        id: string;
        label: string;
        description?: string;
        /** A status line under the item, e.g. the result of a connection test. */
        status?: string;
        state?: 'ok' | 'error' | 'busy';
    }[];
    itemActions: { id: string; label: string; title?: string }[];
    /** With `menu`, the button opens a dropdown; a choice is reported as "action:choiceId". */
    actions: { id: string; label: string; title?: string; menu?: { id: string; label: string }[] }[];
}

/**
 * A status line with action buttons. Clicking a button does not close the dialog: the host
 * gets the action (see `dialog`) and may replace the field with an updated one.
 */
interface StatusField {
    kind: 'status';
    id: string;
    label: string;
    /** Muted text under the label: what the item is for. */
    description?: string;
    /** "info": plain text without a status dot. */
    state: 'ok' | 'error' | 'warning' | 'busy' | 'info';
    text: string;
    /** Second line, e.g. the path of a program. */
    detail?: string;
    note?: string;
    actions?: { id: string; label: string; title?: string }[];
}

/** The result line next to the footer button of a dialog (see DialogSpec.footer). */
interface FooterUpdate {
    kind: 'footer';
    id: string;
    state: 'ok' | 'error' | 'busy';
    text: string;
}

/**
 * Updates a field of an open dialog: a status or list field is replaced, a shortcuts field
 * takes a path, the footer gets a result line.
 */
type DialogUpdate = StatusField | ListField | ShortcutsUpdate | FooterUpdate | FilterUpdate;

/**
 * Runs an action of a field (status / list field button, "Browse..." of a text or shortcuts
 * field, the footer button); `update` changes a field of the open dialog, `setValue` changes
 * the value of an input; `value` is sent along by some actions, `values` (all inputs, like
 * DialogResult.values) by the footer button.
 */
type DialogActionHandler = (
    field: string,
    action: string,
    update: (field: DialogUpdate) => void,
    setValue: (field: string, value: string) => void,
    value?: string,
    values?: Record<string, string | boolean>,
) => Promise<void>;

interface DialogSpec {
    title: string;
    /** A wider dialog, e.g. for settings showing paths. */
    wide?: boolean;
    /**
     * Shown in the bottom left corner while the data is loaded; all fields and buttons except
     * Cancel are disabled until the dialog is replaced (see DialogHandle).
     */
    loading?: string;
    fields: DialogField[];
    /**
     * A button in the bottom left corner that keeps the dialog open, e.g. "Test". It is
     * reported as action `id` of field `id`, with the current values; a FooterUpdate with the
     * same id shows a result line next to it (the button is disabled while "busy").
     */
    footer?: { id: string; label: string; title?: string };
    /** The first button marked primary is triggered by Enter; Escape or id "cancel" cancels. */
    buttons: { id: string; label: string; primary?: boolean; danger?: boolean }[];
}

interface DialogResult {
    button: string;
    values: Record<string, string | boolean>;
}

/** A dialog shown before its contents are complete. */
interface DialogHandle {
    result: Promise<DialogResult | undefined>;
    /** Rebuilds the open dialog; false if it was closed in the meantime. */
    replace(spec: DialogSpec): boolean;
}

const CANCEL = { id: 'cancel', label: 'Cancel' };

const CONFLICT_OPTIONS: { value: ConflictStrategy; label: string }[] = [
    { value: 'ask', label: 'Ask' },
    { value: 'skip', label: 'Skip' },
    { value: 'overwrite', label: 'Overwrite' },
    { value: 'overwriteNewer', label: 'Overwrite if newer' },
    { value: 'rename', label: 'Rename (append 1, 2, ...)' },
];

const NOT_IMPLEMENTED = 'Not implemented yet';

/** Operations without filter support yet (links, search). */
const FILTER_PLACEHOLDER: DialogField = {
    kind: 'checkbox',
    id: 'filter',
    label: 'Use filter',
    disabled: true,
    title: NOT_IMPLEMENTED,
    button: { label: 'Filter...', disabled: true, title: NOT_IMPLEMENTED },
};

type SearchLocation = 'subfolders' | 'current' | 'selected';

/** A host key and the server it belongs to. */
interface HostKeyOf {
    host: string;
    port: number;
    hostKey?: string;
}

/** Same server: a different one has a different host key. */
function sameHost(a: { host: string; port: number }, b: { host: string; port: number }): boolean {
    return a.host.toLowerCase() === b.host.toLowerCase() && a.port === b.port;
}

/** The FTP options of the connection dialog, checked. */
function ftpOptions(values: Record<string, string | boolean>): Pick<Connection, 'ftpEncryption' | 'mlsd' | 'encoding'> {
    const encryptions: FtpEncryption[] = ['none', 'explicit', 'implicit'];
    const mlsds: FtpMlsd[] = ['auto', 'on', 'off'];
    const enc = values.ftpEncryption as FtpEncryption;
    const mlsd = values.mlsd as FtpMlsd;
    const encoding = String(values.encoding ?? '');
    return {
        ftpEncryption: encryptions.includes(enc) ? enc : 'none',
        mlsd: mlsds.includes(mlsd) ? mlsd : 'auto',
        encoding: FTP_ENCODINGS.some(e => e.value === encoding) ? encoding : 'utf8',
    };
}

/** The password or passphrase typed in the connection dialog; not trimmed (spaces can be part of it). */
function typedSecret(values: Record<string, string | boolean>, auth: AuthMethod): string {
    return String((auth === 'password' ? values.password : values.passphrase) ?? '');
}

// ----------------------------------------------------------- view settings

type DateFormat = 'YYYY-MM-DD' | 'YYYY-MM-DD HH:mm' | 'YYYY-MM-DD HH:mm:ss';

const DATE_FORMAT_OPTIONS: { value: DateFormat; label: string }[] = [
    { value: 'YYYY-MM-DD', label: 'Date (YYYY-MM-DD)' },
    { value: 'YYYY-MM-DD HH:mm', label: 'Time (YYYY-MM-DD HH:mm)' },
    { value: 'YYYY-MM-DD HH:mm:ss', label: 'Precise time (YYYY-MM-DD HH:mm:ss)' },
];

/** Display settings sent to the webview; stored in the VS Code configuration. */
interface ViewSettings {
    showExt: boolean;
    dateFormat: DateFormat;
    showHidden: boolean;
}

/** Configuration section and key of each view setting. */
const VIEW_SETTING_KEYS: Record<keyof ViewSettings, [string, string]> = {
    showExt: ['twinPane.detailedView', 'showExtensionColumn'],
    dateFormat: ['twinPane.detailedView', 'dateFormat'],
    showHidden: ['twinPane.view', 'showHiddenFiles'],
};

function readViewSettings(): ViewSettings {
    const get = <T>(key: keyof ViewSettings, fallback: T): T => {
        const [section, name] = VIEW_SETTING_KEYS[key];
        return vscode.workspace.getConfiguration(section).get<T>(name, fallback);
    };
    const dateFormat = get<string>('dateFormat', 'YYYY-MM-DD HH:mm');
    return {
        showExt: get('showExt', false),
        dateFormat: DATE_FORMAT_OPTIONS.some(o => o.value === dateFormat) ? (dateFormat as DateFormat) : 'YYYY-MM-DD HH:mm',
        showHidden: get('showHidden', true),
    };
}

/**
 * Stores the changed view settings. A value set for the workspace would hide a user setting,
 * so it is changed there; everything else goes to the user settings.
 */
async function writeViewSettings(changed: Partial<ViewSettings>): Promise<void> {
    for (const [key, value] of Object.entries(changed) as [keyof ViewSettings, unknown][]) {
        const [section, name] = VIEW_SETTING_KEYS[key];
        const config = vscode.workspace.getConfiguration(section);
        const target =
            config.inspect(name)?.workspaceValue !== undefined
                ? vscode.ConfigurationTarget.Workspace
                : vscode.ConfigurationTarget.Global;
        await config.update(name, value, target);
    }
}

const TOOL_IDS = Object.keys(TOOLS) as ToolId[];
const COMPRESSION_LEVELS = Object.keys(COMPRESSION_LABELS) as CompressionLevel[];
const ENCRYPTION_MODES = Object.keys(ENCRYPTION_LABELS) as EncryptionMode[];

// ---------------------------------------------------------------- messages

type Inbound =
    | { type: 'ready' }
    | { type: 'state'; state: UiState }
    | { type: 'viewState'; panes: PaneView[] }
    | { type: 'focus'; focused: boolean }
    | { type: 'modal'; open: boolean; dialog?: boolean }
    | { type: 'activate'; pane: number; name: string }
    | { type: 'openExternal'; pane: number; name: string }
    | { type: 'up'; pane: number }
    | { type: 'pickSource'; pane: number; index: number }
    | { type: 'command'; id: string }
    | { type: 'dialogResult'; id: number; result?: DialogResult }
    | { type: 'dialogAction'; id: number; field: string; action: string; value?: string; values?: Record<string, string | boolean> }
    /** Right Ctrl+N */
    | { type: 'openShortcut'; slot: number }
    /** Left Ctrl+Shift+N */
    | { type: 'addShortcut'; slot: number }
    /** A folder chosen in the menu of a folder shortcut (see showShortcuts). */
    | { type: 'pickShortcut'; pane: number; slot: number; index: number }
    /** "Edit list..." in the menu of a folder shortcut. */
    | { type: 'editShortcuts'; slot: number }
    /** Cancel a running task (confirmed in the task list, F10). */
    | { type: 'cancelTask'; id: number }
    /** "Cancel" on the "Connecting to..." box of a pane. */
    | { type: 'cancelConnect'; id: string };

interface NavOptions {
    /** Name to put the cursor on. */
    focus?: string;
    clearSelection?: boolean;
}

const PATHS_KEY = 'twinPane.paths';
/** The "connecting" message state without any "Connecting to..." box. */
const NO_CONNECTING = JSON.stringify([null, null]);
const VIEWS_KEY = 'twinPane.views';
const SHORTCUTS_KEY = 'twinPane.folderShortcuts';
const FILTERS_KEY = 'twinPane.filters';
const RUN_COMMANDS_KEY = 'twinPane.runCommands';
const RUN_HISTORY_KEY = 'twinPane.runHistory';
const FOCUS_CONTEXT = 'twinPane.focused';
/** Set while "Run in folder" is open: Alt+digit then belongs to it (see package.json). */
const RUN_CONTEXT = 'twinPane.runDialog';

/**
 * Owns the webview tab. The host side keeps the folder of each pane and does all
 * file system work; the webview owns rendering, cursor, selection and dialogs.
 */
export class FileManagerPanel {
    static current: FileManagerPanel | undefined;
    static readonly viewType = 'twinPane.view';
    /** Pending globalState writes, see queueStateWrite(). */
    static get saving(): Promise<void> {
        return pendingStateWrites();
    }

    private readonly paths: vscode.Uri[];
    private readonly listings: Map<string, Entry>[] = [new Map(), new Map()];
    private ui: UiState = { active: 0, panes: [{ selected: [] }, { selected: [] }] };
    private sourceItems: SourceItem[] = [];
    /** Folder shortcuts; kept here because globalState writes are queued (see saveState). */
    private shortcuts: ShortcutSlots;
    /** Filters for mass operations; kept here because globalState writes are queued (see saveState). */
    private filters: FileFilter[];
    /** The folders of the shortcut menu shown last, see pickShortcut. */
    private shortcutMenu: { slot: number; items: FolderShortcut[] } | undefined;
    /** Predefined commands of "Run in folder"; kept here because globalState writes are queued (see saveState). */
    private runCommands: RunCommand[];
    /** Commands run with "Run in folder", most recent first; kept here like runCommands. */
    private runHistory: string[];
    /** Starts the command of "Run in folder". */
    private launcher: Launcher = launch;
    /** Windows: VS Code has administrator rights, and with it every command it starts. */
    private elevated: () => Promise<boolean> = isElevated;
    private focused = false;
    private lastSearch: { mask: string; text: string; caseSensitive: boolean; location: SearchLocation } = {
        mask: '*.*',
        text: '',
        caseSensitive: false,
        location: 'subfolders',
    };
    private icons = new IconResolver();
    private readonly resourceRoots: vscode.Uri[];
    /** A dialog or popup is open in the webview (including ones the webview opened itself). */
    private webviewModal = false;
    /** The webview's modal state is a dialog, not only a popup (sources, shortcuts, tasks). */
    private webviewDialog = false;
    private dialogSeq = 0;
    private readonly dialogs = new Map<number, (r: DialogResult | undefined) => void>();
    private readonly dialogActions = new Map<number, DialogActionHandler>();
    /** Resolved once the webview has started; dialogs sent earlier would be lost. */
    private readonly ready: Promise<void>;
    private markReady: () => void = () => undefined;
    private readonly disposables: vscode.Disposable[] = [];
    /** Operations running in the background (task list, F10). */
    private readonly tasks = new TaskManager();
    /** Sends the progress of the tasks to the webview while there are any. */
    private tasksTimer: ReturnType<typeof setInterval> | undefined;
    /** Archive changes run one after the other: the archive manager has one batch at a time. */
    private archiveQueue: Promise<unknown> = Promise.resolve();
    /** Per pane: increased by every navigation, so an older one finishing late is dropped. */
    private readonly navSeq = [0, 0];
    /** Per pane: the folder being read by the latest navigation, until it is shown. */
    private readonly navTarget: (vscode.Uri | undefined)[] = [undefined, undefined];
    /** Per pane: a server whose home folder is being looked up to be shown (Alt+F1). */
    private readonly resolving: (string | undefined)[] = [undefined, undefined];
    /** The "Connecting to..." boxes as last sent to the webview, see postConnecting. */
    private connectingKey = NO_CONNECTING;

    static show(services: Services): void {
        if (this.current) {
            this.current.panel.reveal();
            return;
        }
        const iconTheme = locateIconTheme();
        const roots = [vscode.Uri.joinPath(services.context.extensionUri, 'media')];
        if (iconTheme) {
            roots.push(iconTheme.extensionUri);
        }
        const panel = vscode.window.createWebviewPanel(this.viewType, 'Twin Pane', vscode.ViewColumn.Active, {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: roots,
        });
        this.current = new FileManagerPanel(panel, services, iconTheme, roots);
    }

    private constructor(
        private readonly panel: vscode.WebviewPanel,
        private readonly services: Services,
        private iconTheme: IconThemeLocation | undefined,
        roots: vscode.Uri[],
    ) {
        this.resourceRoots = roots;
        this.ready = new Promise(resolve => (this.markReady = resolve));
        this.paths = this.initialPaths();
        this.shortcuts = fromStored(services.context.globalState.get(SHORTCUTS_KEY));
        this.filters = filtersFromStored(services.context.globalState.get(FILTERS_KEY));
        this.runCommands = commandsFromStored(services.context.globalState.get(RUN_COMMANDS_KEY));
        this.runHistory = historyFromStored(services.context.globalState.get(RUN_HISTORY_KEY));
        // Asked now, so "Run in folder" opens without a delay
        void isElevated();
        panel.webview.html = this.html();
        this.disposables.push(
            panel.webview.onDidReceiveMessage((m: Inbound) => this.onMessage(m).catch(showError)),
            panel.onDidChangeViewState(() => this.updateFocusContext()),
            panel.onDidDispose(() => this.dispose()),
            vscode.workspace.onDidChangeConfiguration(e => {
                if (e.affectsConfiguration('workbench.iconTheme')) {
                    this.reloadIcons().catch(showError);
                }
                if (e.affectsConfiguration('twinPane')) {
                    this.postConfig();
                }
            }),
            // Icon themes have light / high contrast variants
            vscode.window.onDidChangeActiveColorTheme(() => this.reloadIcons().catch(showError)),
            this.tasks.onDidChange(() => this.tasksChanged()),
            this.tasks,
            services.remote.onDidChangeConnecting(() => this.postConnecting()),
        );
        services.archives.passwordPrompt = this.askPassword;
        services.remote.prompts = this.remotePrompts;
    }

    private dispose(): void {
        FileManagerPanel.current = undefined;
        if (this.services.archives.passwordPrompt === this.askPassword) {
            this.services.archives.passwordPrompt = undefined;
        }
        if (this.services.remote.prompts === this.remotePrompts) {
            this.services.remote.prompts = undefined;
        }
        this.cancelDialogs();
        void vscode.commands.executeCommand('setContext', FOCUS_CONTEXT, false);
        void vscode.commands.executeCommand('setContext', RUN_CONTEXT, false);
        if (this.tasksTimer) {
            clearInterval(this.tasksTimer);
            this.tasksTimer = undefined;
        }
        // Also cancels the running tasks
        this.disposables.forEach(d => d.dispose());
    }

    /** True while a dialog is open; keybinding commands are ignored then. */
    get modal(): boolean {
        return this.webviewModal || this.dialogs.size > 0;
    }

    /** True while a dialog (not only a popup) is open; Alt+F1 / Alt+F2 still work over popups. */
    get dialogOpen(): boolean {
        return (this.webviewModal && this.webviewDialog) || this.dialogs.size > 0;
    }

    // ------------------------------------------------------------------ state

    private initialPaths(): vscode.Uri[] {
        const saved = this.services.context.globalState.get<string[]>(PATHS_KEY);
        const fallback = vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(os.homedir());
        return [0, 1].map(i => (saved?.[i] ? vscode.Uri.parse(saved[i]) : fallback));
    }

    private savePaths(): void {
        this.saveState(PATHS_KEY, () => this.paths.map(p => p.toString()));
    }

    private saveState(key: string, value: () => unknown): void {
        void queueStateWrite(this.services.context.globalState, key, value);
    }

    private updateFocusContext(): void {
        void vscode.commands.executeCommand('setContext', FOCUS_CONTEXT, this.focused && this.panel.active);
    }

    private get active(): number {
        return this.ui.active === 1 ? 1 : 0;
    }

    private post(message: unknown): void {
        void this.panel.webview.postMessage(message);
    }

    private postConfig(): void {
        this.post({ type: 'config', ...readViewSettings() });
    }

    private async loadIcons(): Promise<void> {
        this.icons = await IconResolver.load(this.iconTheme, uri => this.panel.webview.asWebviewUri(uri));
        this.post({ type: 'icons', ...this.icons.styles });
    }

    private async reloadIcons(): Promise<void> {
        this.iconTheme = locateIconTheme();
        const root = this.iconTheme?.extensionUri;
        if (root && !this.resourceRoots.some(r => r.toString() === root.toString())) {
            // May reload the webview; it then sends "ready" and gets everything again
            this.resourceRoots.push(root);
            this.panel.webview.options = { enableScripts: true, localResourceRoots: this.resourceRoots };
        }
        await this.loadIcons();
        await this.refreshAll();
    }

    // ------------------------------------------------------------------ tasks

    /** Runs `fn` as a background task (see TaskManager.run); its errors are thrown as usual. */
    private runTask<T>(spec: TaskSpec, fn: (task: Task) => Promise<T>): Promise<T> {
        return this.tasks.run(spec, fn);
    }

    /**
     * Runs `fn` in an archive batch (see ArchiveManager.batch) once the archive operations
     * started before have ended; `needed` false runs it directly. Meanwhile the task says
     * what it waits for.
     */
    private async archiveBatch<T>(
        needed: boolean,
        task: Task | undefined,
        fn: () => Promise<T>,
        opts: Parameters<ArchiveManager['batch']>[1] = {},
    ): Promise<T> {
        if (!needed) {
            return fn();
        }
        const before = this.archiveQueue;
        const run = (async () => {
            await before.catch(() => undefined);
            task?.check();
            return this.services.archives.batch(fn, opts);
        })();
        this.archiveQueue = run.catch(() => undefined);
        task?.report({ message: 'Waiting for another archive operation...' });
        return run;
    }

    /** A task started or ended: the panes and the task list change. */
    private tasksChanged(): void {
        this.postTasks();
        if (this.tasks.size && !this.tasksTimer) {
            this.tasksTimer = setInterval(() => this.postTasks(), 500);
        } else if (!this.tasks.size && this.tasksTimer) {
            clearInterval(this.tasksTimer);
            this.tasksTimer = undefined;
        }
    }

    /** The tasks with their progress, and what they block or create in the folder of each pane. */
    private postTasks(): void {
        this.post({
            type: 'tasks',
            tasks: this.tasks.list().map(t => t.view()),
            panes: [0, 1].map(i => {
                const f = this.tasks.folder(this.paths[i], name => this.listedName(i, name));
                return { ...f, stubs: f.stubs.map(s => ({ ...s, icon: this.icons.resolve(s.name, s.dir) })) };
            }),
        });
    }

    /** The name of an item of the listing, which may differ in case on Windows and macOS. */
    private listedName(pane: number, name: string): string | undefined {
        const listing = this.listings[pane];
        if (listing.has(name)) {
            return name;
        }
        if (this.paths[pane].scheme === 'file' && process.platform !== 'linux') {
            const lower = name.toLowerCase();
            for (const n of listing.keys()) {
                if (n.toLowerCase() === lower) {
                    return n;
                }
            }
        }
        return undefined;
    }

    /** The item is part of a running task: it cannot be selected, opened or changed. */
    private isBlocked(pane: number, name: string): boolean {
        return !!this.tasks.size && !!this.tasks.blocking(vscode.Uri.joinPath(this.paths[pane], name));
    }

    /** F10: the list of running tasks (shown by the webview, which has their state). */
    showTasks(): void {
        this.post({ type: 'showTasks' });
    }

    /** "Copy foo.dat", "Delete 3 items". */
    private taskTitle(verb: string, names: string[]): string {
        return `${verb} ${names.length === 1 ? names[0] : `${names.length} items`}`;
    }

    /** Stubs for items of pane `src` arriving at `target` (see resolveTarget). */
    private stubsFor(src: number, names: string[], target: vscode.Uri, intoDir: boolean): StubSpec[] {
        return names.map(n => {
            const e = this.listings[src].get(n);
            return { uri: intoDir ? vscode.Uri.joinPath(target, n) : target, dir: !!e?.dir, size: e?.size };
        });
    }

    /** Refresh after a background operation: `opts` only apply if the pane still shows `was`. */
    private async refreshAfter(pane: number, was: vscode.Uri, opts: NavOptions = {}): Promise<boolean> {
        return this.refresh(pane, u.isSame(this.navTarget[pane] ?? this.paths[pane], was) ? opts : {});
    }

    // ---------------------------------------------------------------- dialogs

    /** Shows a dialog; `onAction` handles the buttons of status fields while it is open. */
    private dialog(spec: DialogSpec, onAction?: DialogActionHandler): Promise<DialogResult | undefined> {
        return this.openDialog(spec, onAction).result;
    }

    /** Like `dialog`, but the contents can be replaced while it is open. */
    private openDialog(spec: DialogSpec, onAction?: DialogActionHandler): DialogHandle {
        const id = ++this.dialogSeq;
        const result = new Promise<DialogResult | undefined>(resolve => {
            this.dialogs.set(id, resolve);
            if (onAction) {
                this.dialogActions.set(id, onAction);
            }
            this.panel.reveal(undefined, false);
            this.post({ type: 'dialog', id, spec });
        });
        return {
            result,
            replace: next => {
                if (!this.dialogs.has(id)) {
                    return false;
                }
                this.post({ type: 'dialogReplace', id, spec: next });
                return true;
            },
        };
    }

    private cancelDialogs(): void {
        const pending = [...this.dialogs.values()];
        this.dialogs.clear();
        this.dialogActions.clear();
        pending.forEach(resolve => resolve(undefined));
    }

    private async dialogAction(
        id: number,
        field: string,
        action: string,
        value?: string,
        values?: Record<string, string | boolean>,
    ): Promise<void> {
        const handler = this.dialogActions.get(id);
        await handler?.(
            field,
            action,
            f => {
                if (this.dialogs.has(id)) {
                    this.post({ type: 'dialogUpdate', id, field: f });
                }
            },
            (f, v) => {
                if (this.dialogs.has(id)) {
                    this.post({ type: 'dialogSetValue', id, field: f, value: v });
                }
            },
            value,
            values,
        );
    }

    private readonly askConflict = async (c: ConflictInfo): Promise<ConflictAnswer | undefined> => {
        const describe = (s: vscode.FileStat, other: vscode.FileStat) =>
            `${isDirStat(s) ? 'folder' : formatBytes(s.size)}, ${formatDate(s.mtime)}` +
            (s.mtime > other.mtime ? '  (newer)' : '');
        const r = await this.dialog({
            title: 'Already exists',
            fields: [
                { kind: 'message', text: u.displayPath(c.dest), mono: true },
                {
                    kind: 'info',
                    rows: [
                        ['New', describe(c.srcStat, c.destStat)],
                        ['Existing', describe(c.destStat, c.srcStat)],
                    ],
                },
                { kind: 'checkbox', id: 'all', label: 'Apply to all remaining conflicts' },
            ],
            buttons: [
                { id: 'overwrite', label: 'Overwrite', primary: true },
                { id: 'skip', label: 'Skip' },
                { id: 'rename', label: 'Rename' },
                CANCEL,
            ],
        });
        return r ? { action: r.button as ConflictAction, all: r.values.all === true } : undefined;
    };

    private readonly askPassword = async (file: vscode.Uri, wrong: boolean): Promise<string | undefined> => {
        const r = await this.dialog({
            title: 'Password required',
            fields: [
                { kind: 'message', text: u.displayPath(file), muted: true, mono: true },
                ...(wrong ? [{ kind: 'message' as const, text: 'Wrong password, please try again.', error: true }] : []),
                { kind: 'password', id: 'password', label: 'Password', required: true },
            ],
            buttons: [{ id: 'ok', label: 'OK', primary: true }, CANCEL],
        });
        return r ? String(r.values.password ?? '') : undefined;
    };

    /** Text for the large file dialogs: where the limit comes from. */
    private largeFileNote(limit: number): string {
        return `Files larger than ${formatBytes(limit)} are confirmed before they are downloaded from a server to be opened. Copying and moving never ask. The limit can be changed in the settings (F9, Servers).`;
    }

    /** Before a large file is downloaded to be opened (Enter, F4); true: go ahead. */
    private async confirmLargeOpen(uri: vscode.Uri, size: number | undefined): Promise<boolean> {
        const limit = largeFileLimit();
        if (!isRemote(uri) || !limit || size === undefined || size <= limit) {
            return true;
        }
        const r = await this.dialog({
            title: 'Large file',
            fields: [
                { kind: 'message', text: u.displayPath(uri), mono: true },
                { kind: 'info', rows: [['Size', formatBytes(size)]] },
                { kind: 'message', text: this.largeFileNote(limit), muted: true },
            ],
            buttons: [{ id: 'ok', label: 'Download and open', primary: true }, CANCEL],
        });
        return !!r;
    }

    /** Questions while connecting to a server (see RemoteManager.connect). */
    private readonly remotePrompts: RemotePrompts = {
        secret: async (conn, what, wrong) => {
            const r = await this.dialog({
                title: `Connect to ${conn.name}`,
                fields: [
                    {
                        kind: 'message',
                        text: what === 'password' ? `${conn.user}@${conn.host}` : (conn.keyFile ?? ''),
                        muted: true,
                        mono: true,
                    },
                    ...(wrong ? [{ kind: 'message' as const, text: `Wrong ${what}, please try again.`, error: true }] : []),
                    { kind: 'password', id: 'secret', label: what === 'password' ? 'Password' : 'Passphrase of the private key' },
                ],
                buttons: [{ id: 'ok', label: 'Connect', primary: true }, CANCEL],
            });
            return r ? String(r.values.secret ?? '') : undefined;
        },
        hostKey: async (conn, key, known) => {
            if (key.kind === 'certificate') {
                return this.certificatePrompt(conn, key, known);
            }
            const rows: [string, string][] = [
                ['Server', `${conn.host}:${conn.port}`],
                ['Key type', key.algorithm],
                ['Fingerprint', key.fingerprint],
            ];
            if (known) {
                rows.push(['Trusted before', known]);
            }
            const r = await this.dialog({
                title: known ? 'Host key changed' : 'Unknown host key',
                wide: true,
                fields: [
                    known
                        ? {
                              kind: 'message',
                              error: true,
                              text:
                                  `The key of ${conn.name} is not the one trusted before. Someone could be intercepting ` +
                                  'the connection, or the server was reinstalled. Only continue if you know why it changed.',
                          }
                        : {
                              kind: 'message',
                              text:
                                  `The authenticity of ${conn.name} cannot be established. Connect only if the ` +
                                  'fingerprint is the one of your server; it is remembered for later connections.',
                          },
                    { kind: 'info', rows },
                ],
                // Enter must not accept a changed key
                buttons: known
                    ? [
                          { id: 'trust', label: 'Trust the new key', danger: true },
                          { id: 'cancel', label: 'Cancel', primary: true },
                      ]
                    : [{ id: 'trust', label: 'Trust and connect', primary: true }, CANCEL],
            });
            return r?.button === 'trust';
        },
        failure: async (conn, failure) => {
            const where = `${conn.user ? `${conn.user}@` : ''}${conn.host}:${conn.port}`;
            const r = await this.dialog({
                title: failure.kind === 'connect' ? 'Connection failed' : 'Connection lost',
                fields: [
                    {
                        kind: 'message',
                        text:
                            failure.kind === 'connect'
                                ? `Cannot connect to ${conn.name}.`
                                : `The connection to ${conn.name} was lost. Retrying connects again and repeats the interrupted step.`,
                    },
                    {
                        kind: 'info',
                        rows: [
                            ['Server', where],
                            ...(failure.path ? [['Path', failure.path] as [string, string]] : []),
                        ],
                    },
                    { kind: 'message', text: failure.error.message, error: true },
                ],
                buttons: [{ id: 'retry', label: 'Retry', primary: true }, CANCEL],
            });
            return r?.button === 'retry';
        },
    };

    /** Trust a TLS certificate (FTPS) that cannot be verified? `known`: the one trusted before. */
    private async certificatePrompt(conn: Connection, cert: HostKeyInfo, known: string | undefined): Promise<boolean> {
        const rows: [string, string][] = [['Server', `${conn.host}:${conn.port}`], ...(cert.details ?? []), ['SHA-256 fingerprint', cert.fingerprint]];
        if (known) {
            rows.push(['Trusted before', known]);
        }
        const r = await this.dialog({
            title: known ? 'Certificate changed' : 'Certificate cannot be verified',
            wide: true,
            fields: [
                known
                    ? {
                          kind: 'message',
                          error: true,
                          text:
                              `The certificate of ${conn.name} cannot be verified and is not the one trusted before. Someone ` +
                              'could be intercepting the connection. Only continue if you know why it changed.',
                      }
                    : {
                          kind: 'message',
                          text:
                              `The certificate of ${conn.name} cannot be verified. Connect only if the fingerprint is the ` +
                              'one of your server; it is remembered for later connections.',
                      },
                { kind: 'info', rows },
            ],
            // Enter must not accept a changed certificate
            buttons: known
                ? [
                      { id: 'trust', label: 'Trust the new certificate', danger: true },
                      { id: 'cancel', label: 'Cancel', primary: true },
                  ]
                : [{ id: 'trust', label: 'Trust and connect', primary: true }, CANCEL],
        });
        return r?.button === 'trust';
    }

    /** Archive options shared by the "Add files to archive" and "Create archive" dialogs. */
    private archiveOptionFields(
        formats: ArchiveFormat[],
        defaults: { compression: CompressionLevel; encryption: EncryptionMode; password?: string },
        withVolumes: boolean,
    ): DialogField[] {
        // With a format dropdown the allowed options follow it; otherwise there is one format
        const single = formats.length === 1 ? formats[0] : undefined;
        const allowed = (pick: (f: ArchiveFormat) => string[]) =>
            single ? undefined : { id: 'format', map: Object.fromEntries(formats.map(f => [f.id, pick(f)])) };
        const fields: DialogField[] = [
            {
                kind: 'select',
                id: 'compression',
                label: 'Compression',
                value: defaults.compression,
                options: COMPRESSION_LEVELS.map(c => ({
                    value: c,
                    label: COMPRESSION_LABELS[c],
                    disabled: single ? !single.capabilities.compression.includes(c) : undefined,
                })),
                allowed: allowed(f => f.capabilities.compression),
            },
            {
                kind: 'select',
                id: 'encryption',
                label: 'Encryption',
                value: defaults.encryption,
                title: single?.capabilities.encryptionMethod,
                options: ENCRYPTION_MODES.map(e => ({
                    value: e,
                    label: ENCRYPTION_LABELS[e],
                    disabled: single ? !single.capabilities.encryption.includes(e) : undefined,
                })),
                allowed: allowed(f => f.capabilities.encryption),
            },
            {
                kind: 'password',
                id: 'password',
                label: 'Password',
                value: defaults.password,
                required: true,
                when: [{ id: 'encryption', notIn: ['none'] }],
            },
        ];
        if (withVolumes) {
            fields.push(
                {
                    kind: 'checkbox',
                    id: 'split',
                    label: 'Split to volumes',
                    when: [{ id: 'format', in: formats.filter(f => f.capabilities.volumes).map(f => f.id) }],
                },
                {
                    kind: 'text',
                    id: 'volumeSize',
                    label: 'Volume size (e.g. 100MB, 4.7GB, 65536 - plain numbers are bytes)',
                    value: '100MB',
                    required: true,
                    mono: true,
                    pattern: SIZE_PATTERN,
                    when: [{ id: 'split', in: [true] }],
                },
            );
        }
        return fields;
    }

    /** Reads the archive options of a dialog, checking them against the format. */
    private archiveSettings(format: ArchiveFormat, values: Record<string, string | boolean>): ArchiveWriteSettings {
        const caps = format.capabilities;
        const compression = caps.compression.includes(values.compression as CompressionLevel)
            ? (values.compression as CompressionLevel)
            : caps.compression.includes('normal')
              ? 'normal'
              : (caps.compression[0] ?? 'normal');
        const encryption = caps.encryption.includes(values.encryption as EncryptionMode) ? (values.encryption as EncryptionMode) : 'none';
        const password = encryption !== 'none' ? String(values.password ?? '') : undefined;
        if (encryption !== 'none' && !password) {
            throw new Error('Enter a password for the encryption.');
        }
        let volumeSize: number | undefined;
        if (values.split === true && caps.volumes) {
            volumeSize = parseSize(String(values.volumeSize ?? ''));
            if (volumeSize === undefined) {
                throw new Error(`"${values.volumeSize}" is not a valid size. Use e.g. 100MB, 4.7GB or a number of bytes.`);
            }
            if (volumeSize < MIN_VOLUME_SIZE) {
                throw new Error(`The volume size must be at least ${formatBytes(MIN_VOLUME_SIZE)}.`);
            }
        }
        return { compression, encryption, password, volumeSize };
    }

    // ------------------------------------------------------------ navigation

    private async onMessage(m: Inbound): Promise<void> {
        const pane = 'pane' in m && m.pane === 1 ? 1 : 0;
        if (['activate', 'openExternal', 'up', 'pickSource', 'command', 'ready'].includes(m.type)) {
            // A user action: a server that failed to connect may be tried again
            this.services.remote.allowRetry();
        }
        switch (m.type) {
            case 'ready':
                // Also sent again if the webview was reloaded
                this.cancelDialogs();
                this.webviewModal = false;
                this.webviewDialog = false;
                this.postConfig();
                this.post({ type: 'viewState', panes: this.services.context.globalState.get<PaneView[]>(VIEWS_KEY) });
                await this.loadIcons();
                // A (re)loaded webview shows none
                this.connectingKey = NO_CONNECTING;
                this.postConnecting();
                this.markReady();
                // Side by side: a pane waiting for a server does not hold up the other one
                await Promise.all([0, 1].map(i => this.restorePane(i)));
                this.post({ type: 'setActive', pane: this.active });
                break;
            case 'state':
                this.ui = m.state;
                break;
            case 'viewState':
                this.saveState(VIEWS_KEY, () => m.panes);
                break;
            case 'modal':
                this.webviewModal = m.open;
                this.webviewDialog = m.open && !!m.dialog;
                break;
            case 'focus':
                this.focused = m.focused;
                this.updateFocusContext();
                break;
            case 'activate':
                await this.activate(pane, m.name);
                break;
            case 'openExternal':
                await this.openFolderExternal(pane, m.name);
                break;
            case 'up':
                await this.goUp(pane);
                break;
            case 'pickSource': {
                const item = this.sourceItems[m.index];
                if (item) {
                    // e.g. the home folder of a server, known once connected
                    let uri = item.uri;
                    if (item.resolve) {
                        const seq = this.navSeq[pane];
                        this.resolving[pane] = remoteId(item.uri);
                        this.postConnecting();
                        try {
                            uri = await item.resolve();
                        } finally {
                            this.resolving[pane] = undefined;
                            this.postConnecting();
                        }
                        if (seq !== this.navSeq[pane]) {
                            break; // the pane went elsewhere meanwhile
                        }
                    }
                    await this.navigate(pane, uri, { clearSelection: true });
                }
                break;
            }
            case 'command':
                if (!this.modal) {
                    await vscode.commands.executeCommand(`twinPane.${m.id}`);
                }
                break;
            case 'dialogResult': {
                const resolve = this.dialogs.get(m.id);
                this.dialogs.delete(m.id);
                this.dialogActions.delete(m.id);
                resolve?.(m.result ?? undefined);
                break;
            }
            case 'dialogAction':
                await this.dialogAction(
                    m.id,
                    m.field,
                    m.action,
                    typeof m.value === 'string' ? m.value : undefined,
                    m.values && typeof m.values === 'object' ? m.values : undefined,
                );
                break;
            case 'openShortcut':
                if (!this.modal) {
                    await this.openShortcut(m.slot);
                }
                break;
            case 'addShortcut':
                if (!this.modal) {
                    this.addShortcut(m.slot);
                }
                break;
            case 'pickShortcut': {
                const menu = this.shortcutMenu;
                const item = menu?.slot === m.slot ? menu.items[m.index] : undefined;
                if (item) {
                    await this.navigate(pane, item.uri, { clearSelection: true });
                }
                break;
            }
            case 'editShortcuts':
                if (!this.modal) {
                    await this.settings({ tab: 'shortcuts', slot: m.slot });
                }
                break;
            case 'cancelTask':
                this.tasks.cancel(Number(m.id));
                break;
            case 'cancelConnect':
                this.services.remote.cancelConnecting(String(m.id));
                break;
        }
    }

    /**
     * Shows the folder of the pane from the last session. A server is only reconnected if
     * that needs no question (saved password, known host); meanwhile the pane shows the path
     * with the "Connecting to..." box. Falls back to the home folder.
     */
    private async restorePane(pane: number): Promise<void> {
        const uri = this.paths[pane];
        const id = remoteId(uri);
        if (id && (await this.services.remote.canConnectQuietly(id))) {
            if (!this.services.remote.isConnected(id)) {
                this.post({ type: 'listing', pane, path: u.displayDir(uri), isRoot: true, entries: [] });
            }
            if (await this.navigate(pane, uri, {}, true)) {
                return;
            }
        } else if (!id && (await this.navigate(pane, uri, {}, true))) {
            return;
        }
        await this.navigate(pane, vscode.Uri.file(os.homedir()));
    }

    /**
     * The "Connecting to..." box over each pane: shown while the server of the folder the pane
     * shows or is opening is being connected. A connection the panes started for something
     * else (e.g. a path typed in the copy dialog) is shown over the active pane.
     */
    private postConnecting(): void {
        const attempts = this.services.remote.connecting();
        const panes: ({ id: string; name: string } | null)[] = [null, null];
        for (const a of attempts) {
            let shown = false;
            for (const i of [0, 1]) {
                const waits = this.resolving[i] ?? remoteId(this.navTarget[i] ?? this.paths[i]);
                if (waits === a.id) {
                    panes[i] = { id: a.id, name: a.name };
                    shown = true;
                }
            }
            if (!shown && a.interactive && !panes[this.active]) {
                panes[this.active] = { id: a.id, name: a.name };
            }
        }
        const key = JSON.stringify(panes);
        if (key !== this.connectingKey) {
            this.connectingKey = key;
            this.post({ type: 'connecting', panes });
        }
    }

    /**
     * Shows folder `uri` in the pane. If another navigation of the pane starts before the folder
     * was read (the user moves on while a background operation refreshes), this one is dropped
     * and counts as done.
     */
    private async navigate(pane: number, uri: vscode.Uri, opts: NavOptions = {}, silent = false): Promise<boolean> {
        const seq = ++this.navSeq[pane];
        this.navTarget[pane] = uri;
        this.postConnecting();
        const current = () => seq === this.navSeq[pane];
        let entries: Entry[];
        try {
            entries = await readEntries(uri);
        } catch (e) {
            if (!current()) {
                return true;
            }
            this.navTarget[pane] = undefined;
            this.postConnecting();
            // e.g. the password prompt of a server was cancelled
            if (!silent && !(e instanceof Cancelled)) {
                showError(new Error(`Cannot read ${u.displayPath(uri)}: ${e instanceof Error ? e.message : e}`));
            }
            return false;
        }
        if (!current()) {
            return true;
        }
        this.navTarget[pane] = undefined;
        this.postConnecting();
        for (const e of entries) {
            e.icon = this.icons.resolve(e.name, e.dir);
        }
        this.paths[pane] = uri;
        this.listings[pane] = new Map(entries.map(e => [e.name, e]));
        this.post({
            type: 'listing',
            pane,
            path: u.displayDir(uri),
            isRoot: !this.parentTarget(uri),
            entries,
            focus: opts.focus,
            clearSelection: opts.clearSelection,
        });
        if (this.tasks.size) {
            // Blocked items and stubs of the new folder
            this.postTasks();
        }
        this.savePaths();
        return true;
    }

    /**
     * Reloads the pane. If its folder is gone (deleted or moved away, also by an operation
     * in the other pane), the pane falls back to the nearest existing parent folder.
     */
    private async refresh(pane: number, opts: NavOptions = {}): Promise<boolean> {
        // A folder being opened right now is the one to show
        const uri = this.navTarget[pane] ?? this.paths[pane];
        if (await this.navigate(pane, uri, opts, true)) {
            return true;
        }
        if (!(await tryStat(uri))) {
            for (let up = this.parentTarget(uri); up; up = this.parentTarget(up.uri)) {
                if (await this.navigate(pane, up.uri, { focus: up.focus, clearSelection: true }, true)) {
                    return true;
                }
            }
        }
        // Still there but not readable - report it
        return this.navigate(pane, uri, opts);
    }

    /** Where ".." leads: the parent folder, or out of an archive into the folder containing it. */
    private parentTarget(uri: vscode.Uri): { uri: vscode.Uri; focus: string } | undefined {
        const parent = u.parentOf(uri);
        if (parent) {
            return { uri: parent, focus: u.basename(uri) };
        }
        const archive = parseArchiveUri(uri)?.file;
        const archiveParent = archive && u.parentOf(archive);
        return archive && archiveParent ? { uri: archiveParent, focus: u.basename(archive) } : undefined;
    }

    /**
     * The folder ".." starts from. While a parent folder of the pane is still being read
     * (".." double-clicked several times in a row, Backspace held), it is that folder: going
     * up again leads one level further instead of to the same parent once more.
     */
    private upFrom(pane: number): vscode.Uri {
        const pending = this.navTarget[pane];
        if (pending) {
            const want = pending.toString();
            for (let up = this.parentTarget(this.paths[pane]); up; up = this.parentTarget(up.uri)) {
                if (up.uri.toString() === want) {
                    return pending;
                }
            }
        }
        return this.paths[pane];
    }

    private async goUp(pane: number): Promise<void> {
        const target = this.parentTarget(this.upFrom(pane));
        if (target) {
            await this.navigate(pane, target.uri, { focus: target.focus, clearSelection: true });
        }
    }

    /** Enter / double click: open folder, or open file with the system's default application. */
    private async activate(pane: number, name: string): Promise<void> {
        if (name === '..') {
            return this.goUp(pane);
        }
        const entry = this.listings[pane].get(name);
        if (!entry || this.isBlocked(pane, name)) {
            return;
        }
        const uri = vscode.Uri.joinPath(this.paths[pane], name);
        if (entry.dir) {
            await this.navigate(pane, uri, { clearSelection: true });
        } else if (uri.scheme === 'file') {
            await vscode.env.openExternal(uri);
        } else if (isArchiveUri(uri) || isRemote(uri)) {
            if (!(await this.confirmLargeOpen(uri, entry.size))) {
                return;
            }
            // Extract / download to a temporary folder, so the system's application can open it
            const data = await this.readForOpen(uri, entry.size);
            const dir = path.join(os.tmpdir(), 'twin-pane-open', crypto.randomBytes(6).toString('hex'));
            await fsp.mkdir(dir, { recursive: true });
            const file = path.join(dir, name);
            await fsp.writeFile(file, data);
            await vscode.env.openExternal(vscode.Uri.file(file));
        } else {
            await vscode.commands.executeCommand('vscode.open', uri, { preview: false });
        }
    }

    /**
     * Extracts a file from an archive or downloads it from a server to be opened (Enter, F4),
     * as a task: the file is blocked meanwhile, and the download can be cancelled.
     */
    private readForOpen(uri: vscode.Uri, size: number | undefined): Promise<Buffer> {
        const remote = isRemote(uri);
        const name = u.basename(uri);
        return this.runTask({ title: `${remote ? 'Download' : 'Extract'} ${name}`, locks: [uri] }, async task => {
            task.total(remote ? size : undefined, 'bytes');
            const data = await readAny(uri, this.services.archives, {
                onBytes: n => task.advance(n),
                check: () => task.check(),
            });
            task.check();
            return data;
        });
    }

    /**
     * Shift+Enter on a folder: open it in the system's file manager (File Explorer).
     * On ".." it opens the current folder, as in Far Manager.
     */
    private async openFolderExternal(pane: number, name: string): Promise<void> {
        const uri = this.folderAt(pane, name);
        // Folders inside archives or on remote sources have no place in the local file manager
        if (uri?.scheme === 'file') {
            await vscode.env.openExternal(uri);
        }
    }

    /** The folder named `name` in a pane; ".." means the pane's current folder, as in Far Manager. */
    private folderAt(pane: number, name: string | undefined): vscode.Uri | undefined {
        if (name === '..') {
            return this.paths[pane];
        }
        if (name && this.listings[pane].get(name)?.dir && !this.isBlocked(pane, name)) {
            return vscode.Uri.joinPath(this.paths[pane], name);
        }
        return undefined;
    }

    /**
     * The local folder under the cursor of the active pane, for Ctrl+Enter and
     * Ctrl+Shift+Enter. Undefined for files; folders in archives or on servers are refused.
     */
    private cursorLocalFolder(action: string): vscode.Uri | undefined {
        const pane = this.active;
        const uri = this.folderAt(pane, this.ui.panes[pane]?.cursor);
        if (uri && uri.scheme !== 'file') {
            void vscode.window.showInformationMessage(`Only local folders can be ${action}.`);
            return undefined;
        }
        return uri;
    }

    /**
     * The folder shown in the active pane, for Ctrl+Shift+T and Ctrl+Shift+R: they work in
     * the open folder, wherever the cursor is. Folders in archives or on servers are refused
     * with the message `refusal`.
     */
    private activeLocalFolder(refusal: string): vscode.Uri | undefined {
        const uri = this.paths[this.active];
        if (uri.scheme !== 'file') {
            void vscode.window.showInformationMessage(refusal);
            return undefined;
        }
        return uri;
    }

    /** Ctrl+Enter / Ctrl+Shift+Enter: open the folder under the cursor as the VS Code workspace. */
    async openFolderInVsCode(newWindow: boolean): Promise<void> {
        const uri = this.cursorLocalFolder('opened in VS Code');
        if (uri) {
            await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: newWindow });
        }
    }

    /** Ctrl+Shift+T: open a new terminal in the folder of the active pane. */
    async openTerminal(): Promise<void> {
        const uri = this.activeLocalFolder('Only local folders can be opened in a terminal.');
        if (uri) {
            vscode.window.createTerminal({ cwd: uri.fsPath }).show();
        }
    }

    // ---------------------------------------------------------- run in folder

    /**
     * Ctrl+Shift+R: asks for a command and starts it in the folder of the active pane, in a
     * window of its own (see launch). The dialog lists the predefined commands, which
     * Alt+1...9, 0 start at once, and suggests the commands of the history while typing.
     * A typed command joins the history once it was started. Windows: "Run as administrator"
     * starts it (typed or predefined) with administrator rights, which Windows asks for.
     */
    async runCommand(): Promise<void> {
        const folder = this.activeLocalFolder('Commands can only be run in local folders.');
        if (!folder) {
            return;
        }
        const presets = this.runCommands;
        const windows = process.platform === 'win32';
        const admin = windows && (await this.elevated());
        let r: DialogResult | undefined;
        // Alt+digit is a VS Code keybinding too (open editor N); ours replaces it meanwhile
        void vscode.commands.executeCommand('setContext', RUN_CONTEXT, true);
        try {
            r = await this.dialog({
                title: 'Run in folder',
                fields: [
                    { kind: 'message', text: u.displayPath(folder), muted: true, mono: true },
                    {
                        kind: 'run',
                        id: 'command',
                        label: 'Command',
                        placeholder: 'Program with arguments, or a file to open',
                        presets: presets.map(c => ({ command: c.command, name: c.name ?? '' })),
                        history: this.runHistory,
                    },
                    ...(windows
                        ? [
                              {
                                  kind: 'checkbox' as const,
                                  id: 'admin',
                                  label: 'Run as administrator',
                                  // VS Code with administrator rights passes them on anyway
                                  value: admin,
                                  disabled: admin,
                                  title: admin
                                      ? 'VS Code runs as administrator, and so does every command it starts.'
                                      : 'Windows asks for administrator rights when the command is started.',
                              },
                          ]
                        : []),
                ],
                buttons: [{ id: 'ok', label: 'Run', primary: true }, CANCEL],
            });
        } finally {
            void vscode.commands.executeCommand('setContext', RUN_CONTEXT, false);
        }
        if (!r) {
            return;
        }
        const picked = /^preset:(\d+)$/.exec(r.button);
        const command = (picked ? (presets[Number(picked[1])]?.command ?? '') : String(r.values.command ?? '')).trim();
        if (!command) {
            return;
        }
        const elevated = windows && r.values.admin === true;
        // False: the system has reported that it could not be started, or the rights were refused
        if ((await this.launcher(command, folder.fsPath, { elevated })) && !picked) {
            this.setRunHistory(addToHistory(this.runHistory, command));
        }
    }

    private setRunCommands(commands: RunCommand[]): void {
        this.runCommands = commands;
        this.saveState(RUN_COMMANDS_KEY, () => this.runCommands);
    }

    private setRunHistory(history: string[]): void {
        this.runHistory = history;
        this.saveState(RUN_HISTORY_KEY, () => this.runHistory);
    }

    /** The command history in the settings, with "Clear". */
    private runHistoryField(): StatusField {
        const count = this.runHistory.length;
        return {
            kind: 'status',
            id: 'runHistory',
            label: 'Command history',
            description: 'Commands typed in "Run in folder" are suggested there when a new one starts the same way.',
            state: 'info',
            text: count === 0 ? 'Empty' : count === 1 ? '1 command' : `${count} commands`,
            actions: count ? [{ id: 'clear', label: 'Clear...', title: 'Forget all commands of the history' }] : [],
        };
    }

    /** "Clear..." of the command history in the settings; applies at once. */
    private async clearRunHistory(update: (field: StatusField) => void): Promise<void> {
        const count = this.runHistory.length;
        if (!count) {
            return;
        }
        const r = await this.dialog({
            title: 'Clear command history',
            fields: [{ kind: 'message', text: `Forget ${count === 1 ? 'the command' : `all ${count} commands`} of the history?` }],
            buttons: [{ id: 'ok', label: 'Clear', primary: true, danger: true }, CANCEL],
        });
        if (r) {
            this.setRunHistory([]);
            update(this.runHistoryField());
        }
    }

    // ----------------------------------------------------------- selection

    /** The item under the cursor; not ".." and not an item blocked by a task. */
    private cursorName(pane: number): string | undefined {
        const name = this.ui.panes[pane]?.cursor;
        return name && name !== '..' && this.listings[pane].has(name) && !this.isBlocked(pane, name) ? name : undefined;
    }

    private selectedNames(pane: number): string[] {
        return (this.ui.panes[pane]?.selected ?? []).filter(
            n => n !== '..' && this.listings[pane].has(n) && !this.isBlocked(pane, n),
        );
    }

    /** Selected items, or the item under the cursor if nothing is selected. */
    private targetNames(pane: number): string[] {
        const selected = this.selectedNames(pane);
        if (selected.length) {
            return selected;
        }
        const cursor = this.cursorName(pane);
        return cursor ? [cursor] : [];
    }

    private describe(names: string[]): string {
        return names.length === 1 ? `"${names[0]}"` : `${names.length} items`;
    }

    // ------------------------------------------------------------- commands

    /** F4 */
    async edit(): Promise<void> {
        const pane = this.active;
        const name = this.cursorName(pane);
        if (!name || this.listings[pane].get(name)?.dir) {
            return;
        }
        const uri = vscode.Uri.joinPath(this.paths[pane], name);
        if (isArchiveUri(uri)) {
            // Asks for the password here; the editor would only show an error
            await this.readForOpen(uri, undefined);
        }
        if (!(await this.confirmLargeOpen(uri, this.listings[pane].get(name)?.size))) {
            return;
        }
        await vscode.commands.executeCommand('vscode.open', uri, { preview: false });
    }

    /** Shift+F4: create an empty file (or open an existing one) in an editor tab. */
    async createFile(): Promise<void> {
        const pane = this.active;
        const r = await this.dialog({
            title: 'Create file',
            fields: [
                { kind: 'message', text: u.displayPath(this.paths[pane]), muted: true, mono: true },
                { kind: 'text', id: 'name', label: 'File name', required: true, mono: true },
            ],
            buttons: [{ id: 'ok', label: 'Create', primary: true }, CANCEL],
        });
        const name = String(r?.values.name ?? '').trim();
        if (!name) {
            return;
        }
        const target = u.parseUserPath(name, this.paths[pane]);
        const existing = await tryStat(target);
        if (existing && isDirStat(existing)) {
            throw new Error(`"${u.displayPath(target)}" is a folder.`);
        }
        try {
            if (!existing) {
                const archives = this.services.archives;
                await this.archiveBatch(isArchiveUri(target), undefined, async () => {
                    const parent = u.parentOf(target);
                    if (parent) {
                        await createDirectoryAny(parent, archives);
                    }
                    await writeFileAny(target, new Uint8Array(), archives);
                });
            }
        } finally {
            await this.refresh(pane, { focus: name.split(/[\\/]/)[0] });
            await this.refresh(1 - pane);
        }
        await vscode.commands.executeCommand('vscode.open', target, { preview: false });
    }

    /** F5 / F6 */
    async copyOrMove(kind: 'copy' | 'move'): Promise<void> {
        const src = this.active;
        const dst = 1 - src;
        const names = this.targetNames(src);
        if (!names.length) {
            return;
        }
        const verb = kind === 'copy' ? 'Copy' : 'Move';
        const archives = this.services.archives;
        const dstArchive = parseArchiveUri(this.paths[dst]);
        let target: vscode.Uri;
        let intoDir = true;
        let exists = true;
        let strategy: ConflictStrategy;
        let targets: { file: vscode.Uri; settings: ArchiveWriteSettings }[] = [];
        let filter: ItemMatcher | undefined;

        if (dstArchive) {
            // Into the archive shown in the other pane
            const info = await archives.open(dstArchive.file);
            if (!info.format.write) {
                throw new Error(readOnlyMessage(info.format));
            }
            const r = await this.dialog({
                title: 'Add files to archive',
                fields: [
                    { kind: 'message', text: `${verb} ${this.describe(names)}`, muted: true },
                    { kind: 'text', id: 'target', label: 'To', value: u.displayDir(this.paths[dst]), readonly: true, mono: true },
                    {
                        kind: 'group',
                        label: 'Archive options',
                        fields: this.archiveOptionFields(
                            [info.format],
                            { compression: 'normal', encryption: info.encrypted ? 'files' : 'none', password: info.password },
                            false,
                        ),
                    },
                    {
                        kind: 'group',
                        label: 'Options',
                        fields: [
                            { kind: 'select', id: 'conflict', label: 'Already existing files', value: 'ask', options: CONFLICT_OPTIONS },
                            this.filterField(),
                        ],
                    },
                ],
                buttons: [{ id: 'ok', label: kind === 'copy' ? 'Add' : 'Move', primary: true }, CANCEL],
            }, this.filterActions);
            if (!r) {
                return;
            }
            filter = this.matcherFrom(r.values.filter);
            const settings = this.archiveSettings(info.format, r.values);
            if (info.encrypted && settings.password && info.password === undefined) {
                // Spares the separate password prompt if it is the archive's password
                await archives.tryPassword(dstArchive.file, settings.password);
            }
            strategy = (r.values.conflict as ConflictStrategy) || 'ask';
            target = this.paths[dst];
            targets = [{ file: dstArchive.file, settings }];
        } else {
            const r = await this.dialog({
                title: `${verb} ${this.describe(names)}`,
                fields: [
                    { kind: 'text', id: 'target', label: 'To', value: u.displayPath(this.paths[dst]), required: true, mono: true },
                    {
                        kind: 'group',
                        label: 'Options',
                        fields: [
                            { kind: 'select', id: 'conflict', label: 'Already existing files', value: 'ask', options: CONFLICT_OPTIONS },
                            this.filterField(),
                        ],
                    },
                ],
                buttons: [{ id: 'ok', label: verb, primary: true }, CANCEL],
            }, this.filterActions);
            const input = String(r?.values.target ?? '').trim();
            if (!r || !input) {
                return;
            }
            filter = this.matcherFrom(r.values.filter);
            strategy = (r.values.conflict as ConflictStrategy) || 'ask';
            ({ target, intoDir, exists } = await this.resolveTarget(input, src, names.length));
        }

        const sources = names.map(n => vscode.Uri.joinPath(this.paths[src], n));
        const srcArchive = parseArchiveUri(this.paths[src])?.file;
        const destArchive = parseArchiveUri(target)?.file;
        const was = [this.paths[0], this.paths[1]];
        try {
            const result = await this.runTask(
                {
                    title: this.taskTitle(verb, names),
                    // Archives that are rewritten are blocked as files
                    locks: [...sources, ...[srcArchive, destArchive].filter((f): f is vscode.Uri => !!f)],
                    stubs: this.stubsFor(src, names, target, intoDir),
                },
                task =>
                    this.archiveBatch(
                        !!(srcArchive || destArchive),
                        task,
                        async () => {
                            if (intoDir && !exists) {
                                await createDirectoryAny(target, archives);
                            }
                            return transfer(
                                kind,
                                sources,
                                target,
                                intoDir,
                                { strategy, ask: this.askConflict, archives, filter },
                                task,
                                task.token,
                            );
                        },
                        { targets, progress: task },
                    ),
            );
            this.reportNoMatch(result.matched);
        } finally {
            await this.refreshAfterTransfer(src, names, target, intoDir, was);
        }
    }

    /**
     * Target rules shared by copy, move and link: an existing folder receives the items under
     * their own names; otherwise several items, or input ending with / or \, mean a folder to
     * create, and a single item gets exactly the typed name.
     */
    private async resolveTarget(
        input: string,
        src: number,
        count: number,
    ): Promise<{ target: vscode.Uri; intoDir: boolean; exists: boolean }> {
        // Absolute paths ("/x", the default of the field) belong to the other pane's file system:
        // "/tmp/x" typed while the source is on a server means the local folder if the other pane
        // is local. Relative paths are relative to the source folder.
        const base = /^[\\/]/.test(input.trim()) ? this.paths[1 - src] : this.paths[src];
        const target = u.parseUserPath(input, base);
        const stat = await tryStat(target);
        const intoDir = stat ? isDirStat(stat) : count > 1 || /[\\/]$/.test(input);
        return { target, intoDir, exists: !!stat };
    }

    /**
     * Refreshes both panes and puts the cursor of the destination pane on the new item. `was`:
     * the folders of the panes when the operation started; a pane that has moved on since then
     * keeps its cursor and selection.
     */
    private async refreshAfterTransfer(
        src: number,
        names: string[],
        target: vscode.Uri,
        intoDir: boolean,
        was: vscode.Uri[] = [this.paths[0], this.paths[1]],
    ): Promise<void> {
        const dst = 1 - src;
        const destDir = intoDir ? target : u.parentOf(target);
        const destName = intoDir ? names[0] : u.basename(target);
        await this.refreshAfter(src, was[src], { clearSelection: true });
        await this.refreshAfter(dst, was[dst], { focus: destDir && u.isSame(destDir, was[dst]) ? destName : undefined });
    }

    /** Alt+F6 */
    async link(): Promise<void> {
        const src = this.active;
        const names = this.targetNames(src);
        if (!names.length) {
            return;
        }
        if (this.paths[src].scheme !== 'file') {
            throw new Error('Links can only be created on the local file system.');
        }
        const isDir = (n: string) => !!this.listings[src].get(n)?.dir;
        const folderType: LinkType = LINK_TYPES.includes('junction') ? 'junction' : 'symlink';
        const defaultType: LinkType = names.some(n => !isDir(n)) ? 'hardlink' : folderType;
        const r = await this.dialog({
            title: `Create link${names.length > 1 ? 's' : ''} to ${this.describe(names)}`,
            fields: [
                { kind: 'text', id: 'target', label: 'To', value: u.displayPath(this.paths[1 - src]), required: true, mono: true },
                {
                    kind: 'group',
                    label: 'Options',
                    fields: [
                        {
                            kind: 'select',
                            id: 'type',
                            label: 'Link type',
                            value: defaultType,
                            options: LINK_TYPES.map(t => ({
                                value: t,
                                label: LINK_TYPE_LABELS[t],
                            })),
                        },
                        FILTER_PLACEHOLDER,
                    ],
                },
            ],
            buttons: [{ id: 'ok', label: 'Create', primary: true }, CANCEL],
        });
        const input = String(r?.values.target ?? '').trim();
        if (!r || !input) {
            return;
        }
        const type = (r.values.type as LinkType) || defaultType;
        // Check all items before creating anything
        const wrong = names.find(n => linkTypeProblem(type, isDir(n)));
        if (wrong) {
            throw new Error(`"${wrong}": ${linkTypeProblem(type, isDir(wrong))}`);
        }
        const { target, intoDir, exists } = await this.resolveTarget(input, src, names.length);
        const sources = names.map(n => vscode.Uri.joinPath(this.paths[src], n));
        try {
            if (intoDir && !exists) {
                await anyFs.createDirectory(target);
            }
            await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: 'Creating links', cancellable: true },
                (progress, token) => createLinks(type, sources, target, intoDir, this.askConflict, progress, token),
            );
        } finally {
            await this.refreshAfterTransfer(src, names, target, intoDir);
        }
    }

    /** Shift+F6 */
    async rename(): Promise<void> {
        const pane = this.active;
        const name = this.cursorName(pane);
        if (!name) {
            return;
        }
        const dot = name.lastIndexOf('.');
        const r = await this.dialog({
            title: `Rename "${name}"`,
            fields: [
                {
                    kind: 'text',
                    id: 'name',
                    label: 'New name',
                    value: name,
                    select: [0, dot > 0 ? dot : name.length],
                    required: true,
                    mono: true,
                },
            ],
            buttons: [{ id: 'ok', label: 'Rename', primary: true }, CANCEL],
        });
        const newName = String(r?.values.name ?? '').trim();
        if (!newName || newName === name) {
            return;
        }
        const src = vscode.Uri.joinPath(this.paths[pane], name);
        const dest = u.parseUserPath(newName, this.paths[pane]);
        const archives = this.services.archives;
        const archiveFiles = [src, dest].map(x => parseArchiveUri(x)?.file).filter((f): f is vscode.Uri => !!f);
        const was = this.paths[pane];
        try {
            await this.runTask(
                {
                    title: `Rename ${name}`,
                    locks: [src, ...archiveFiles],
                    stubs: this.stubsFor(pane, [name], dest, false),
                },
                task =>
                    this.archiveBatch(
                        archiveFiles.length > 0,
                        task,
                        () =>
                            transfer(
                                'move',
                                [src],
                                dest,
                                false,
                                { strategy: 'ask', ask: this.askConflict, archives },
                                task,
                                task.token,
                            ),
                        { progress: task },
                    ),
            );
        } finally {
            await this.refreshAfter(pane, was, { focus: u.basename(dest) });
            await this.refresh(1 - pane);
        }
    }

    /** F7 */
    async mkdir(): Promise<void> {
        const pane = this.active;
        const r = await this.dialog({
            title: 'Create folder',
            fields: [
                { kind: 'message', text: u.displayPath(this.paths[pane]), muted: true, mono: true },
                { kind: 'text', id: 'name', label: 'Folder name (use / or \\ for nested folders)', required: true, mono: true },
            ],
            buttons: [{ id: 'ok', label: 'Create', primary: true }, CANCEL],
        });
        const name = String(r?.values.name ?? '').trim();
        if (!name) {
            return;
        }
        const target = u.parseUserPath(name, this.paths[pane]);
        const archives = this.services.archives;
        try {
            await this.archiveBatch(isArchiveUri(target), undefined, () => createDirectoryAny(target, archives));
        } finally {
            await this.refresh(pane, { focus: name.split(/[\\/]/)[0] });
            await this.refresh(1 - pane);
        }
    }

    /** F8 / Del, Shift+F8 / Shift+Del */
    async delete(permanently: boolean): Promise<void> {
        const pane = this.active;
        const names = this.targetNames(pane);
        if (!names.length) {
            return;
        }
        const useTrash = !permanently && this.paths[pane].scheme === 'file';
        const inArchive = isArchiveUri(this.paths[pane]);
        const shown = names.slice(0, 8);
        const r = await this.dialog({
            title: useTrash ? 'Move to Recycle Bin' : inArchive ? 'Delete from archive' : 'Delete permanently',
            fields: [
                { kind: 'message', text: `Delete ${this.describe(names)}${inArchive ? ' from the archive' : ''}?` },
                ...(names.length > 1
                    ? [
                          {
                              kind: 'message' as const,
                              text: shown.join('\n') + (names.length > shown.length ? `\n... and ${names.length - shown.length} more` : ''),
                              mono: true,
                              muted: true,
                          },
                      ]
                    : []),
                {
                    kind: 'message',
                    text: useTrash ? 'Items will be moved to the Recycle Bin / Trash.' : 'This cannot be undone.',
                    muted: true,
                },
            ],
            buttons: [{ id: 'ok', label: useTrash ? 'Move to Trash' : 'Delete', primary: true, danger: !useTrash }, CANCEL],
        });
        if (!r) {
            return;
        }
        const uris = names.map(n => vscode.Uri.joinPath(this.paths[pane], n));
        const archives = this.services.archives;
        const archive = parseArchiveUri(this.paths[pane])?.file;
        const was = this.paths[pane];
        try {
            await this.runTask({ title: this.taskTitle('Delete', names), locks: archive ? [...uris, archive] : uris }, task =>
                this.archiveBatch(!!archive, task, () => deleteItems(uris, useTrash, task, task.token, archives), {
                    progress: task,
                }),
            );
        } finally {
            // The webview keeps the cursor near its old position when the item is gone
            await this.refreshAfter(pane, was, { clearSelection: true });
            await this.refresh(1 - pane);
        }
    }

    /**
     * Alt+F8: deletes the files that match the chosen filters in the selected items (or in all
     * items of the folder when nothing is selected and the cursor is on ".."), and the folders
     * that are empty afterwards. The number of items is confirmed before anything is deleted.
     */
    async deleteFiltered(): Promise<void> {
        const pane = this.active;
        const folder = this.paths[pane];
        let names = this.targetNames(pane);
        let what = this.describe(names);
        if (!names.length) {
            if (this.ui.panes[pane]?.cursor !== '..') {
                return;
            }
            // Hidden items count only if they are shown
            const showHidden = readViewSettings().showHidden;
            names = [...this.listings[pane].values()]
                .filter(e => (showHidden || !e.hidden) && !this.isBlocked(pane, e.name))
                .map(e => e.name);
            if (!names.length) {
                return;
            }
            what = 'all items of the folder';
        }
        const inArchive = isArchiveUri(folder);
        const canTrash = folder.scheme === 'file';
        const r = await this.dialog(
            {
                title: 'Delete by filter',
                fields: [
                    { kind: 'message', text: `Delete what matches the filter in ${what}.` },
                    { kind: 'message', text: u.displayPath(folder), muted: true, mono: true },
                    this.filterField(true),
                    ...(canTrash
                        ? [{ kind: 'checkbox' as const, id: 'trash', label: 'Move to Recycle Bin / Trash', value: true }]
                        : []),
                    {
                        kind: 'message',
                        muted: true,
                        text:
                            'Matching files are deleted, and folders once nothing is left in them. The number of items ' +
                            'is shown for confirmation before anything is deleted.',
                    },
                ],
                buttons: [{ id: 'ok', label: 'Find items...', primary: true }, CANCEL],
            },
            this.filterActions,
        );
        if (!r) {
            return;
        }
        const filter = this.matcherFrom(r.values.filter);
        if (!filter) {
            throw new Error('Choose at least one filter.');
        }
        const useTrash = canTrash && r.values.trash !== false;
        const uris = names.map(n => vscode.Uri.joinPath(folder, n));
        const archives = this.services.archives;
        const archive = parseArchiveUri(folder)?.file;
        try {
            await this.runTask(
                { title: `Delete by filter in ${u.basename(folder) || u.displayPath(folder)}`, locks: archive ? [...uris, archive] : uris },
                async task => {
                    task.total(undefined, 'items');
                    task.report({ message: 'Scanning...' });
                    const plans = await planFiltered(uris, filter, task.token);
                    if (!(await this.confirmFilteredDelete(plans, folder, useTrash, inArchive))) {
                        return;
                    }
                    task.check();
                    await this.archiveBatch(!!archive, task, () => deletePlanned(plans, useTrash, task, task.token, archives), {
                        progress: task,
                    });
                },
            );
        } finally {
            await this.refreshAfter(pane, folder, { clearSelection: true });
            await this.refresh(1 - pane);
        }
    }

    /** The items found by "Delete by filter"; true: delete them. */
    private async confirmFilteredDelete(plans: FilteredPlan[], folder: vscode.Uri, useTrash: boolean, inArchive: boolean): Promise<boolean> {
        const n = plannedDeletions(plans);
        if (!n.files && !n.dirs) {
            this.reportNoMatch(false);
            return false;
        }
        const plural = (k: number, word: string) => `${k} ${word}${k === 1 ? '' : 's'}`;
        const parts = [];
        if (n.files) {
            parts.push(`${plural(n.files, 'file')} (${formatBytes(n.bytes)})`);
        }
        if (n.dirs) {
            parts.push(plural(n.dirs, 'folder'));
        }
        // Paths relative to the folder of the pane
        const base = u.displayPath(folder).replace(/[\\/]+$/, '');
        const shown = [...plans.flatMap(p => p.files), ...plans.flatMap(p => p.dirs.filter(d => d.complete))]
            .slice(0, 8)
            .map(i => {
                const full = u.displayPath(i.uri);
                return full.startsWith(base) ? full.slice(base.length).replace(/^[\\/]/, '') : full;
            });
        const total = n.files + n.dirs;
        const r = await this.dialog({
            title: useTrash ? 'Move to Recycle Bin' : inArchive ? 'Delete from archive' : 'Delete permanently',
            fields: [
                { kind: 'message', text: `Delete ${parts.join(' and ')}?` },
                {
                    kind: 'message',
                    text: shown.join('\n') + (total > shown.length ? `\n... and ${total - shown.length} more` : ''),
                    mono: true,
                    muted: true,
                },
                {
                    kind: 'message',
                    text: useTrash ? 'Items will be moved to the Recycle Bin / Trash.' : 'This cannot be undone.',
                    muted: true,
                },
            ],
            buttons: [{ id: 'ok', label: useTrash ? 'Move to Trash' : 'Delete', primary: true, danger: !useTrash }, CANCEL],
        });
        return !!r;
    }


    /**
     * The source list of a pane: Alt+F1 the left one, Alt+F2 the right one; the active one for
     * a click on the path and Ctrl+Up at a root. Replaces a source list open on the other pane.
     */
    async showSources(pane = this.active): Promise<void> {
        const groups = await this.services.sources.getGroups();
        this.sourceItems = groups.flatMap(g => g.items);
        const items = groups.flatMap(g =>
            g.items.map(i => ({ group: g.label, label: i.label, description: i.description ?? '' })),
        );
        // Highlight the source the pane is currently in (longest matching prefix)
        const here = parseArchiveUri(this.paths[pane])?.file ?? this.paths[pane];
        let current = -1;
        let best = -1;
        this.sourceItems.forEach((item, i) => {
            if (u.isSame(item.uri, here) || u.isInside(here, item.uri)) {
                const len = item.uri.path.length;
                if (len > best) {
                    best = len;
                    current = i;
                }
            }
        });
        this.post({ type: 'showSources', pane, items, current });
    }

    /** Alt+F7 */
    async search(): Promise<void> {
        const pane = this.active;
        const root = this.paths[pane];
        const last = this.lastSearch;
        const r = await this.dialog({
            title: 'Find files',
            fields: [
                { kind: 'text', id: 'mask', label: 'File mask(s), separated by ; or ,', value: last.mask, mono: true },
                { kind: 'text', id: 'text', label: 'Containing text', value: last.text, mono: true },
                {
                    kind: 'group',
                    label: 'Options',
                    fields: [
                        { kind: 'checkbox', id: 'caseSensitive', label: 'Case sensitive', value: last.caseSensitive },
                        {
                            kind: 'select',
                            id: 'location',
                            label: 'Location',
                            value: last.location,
                            options: [
                                { value: 'subfolders', label: 'Current folder and subfolders' },
                                { value: 'current', label: 'Current folder only' },
                                { value: 'selected', label: 'Selected files only' },
                            ],
                        },
                        FILTER_PLACEHOLDER,
                    ],
                },
            ],
            buttons: [{ id: 'ok', label: 'Find', primary: true }, CANCEL],
        });
        if (!r) {
            return;
        }
        this.lastSearch = {
            mask: String(r.values.mask ?? ''),
            text: String(r.values.text ?? ''),
            caseSensitive: r.values.caseSensitive === true,
            location: (r.values.location as SearchLocation) || 'subfolders',
        };
        let scope: SearchScope = { items: [], dirs: [root], recursive: this.lastSearch.location !== 'current' };
        if (this.lastSearch.location === 'selected') {
            const items = this.targetNames(pane).map(n => ({
                uri: vscode.Uri.joinPath(root, n),
                dir: !!this.listings[pane].get(n)?.dir,
            }));
            scope = { items, dirs: items.filter(i => i.dir).map(i => i.uri), recursive: true };
        }
        const picked = await searchFiles(root, scope, this.lastSearch);
        if (picked) {
            const parent = u.parentOf(picked);
            if (parent) {
                await this.navigate(pane, parent, { focus: u.basename(picked), clearSelection: true });
            }
        }
        // The results QuickPick took the focus
        this.panel.reveal(undefined, false);
    }

    /** Ctrl+PageDown */
    async enterArchive(): Promise<void> {
        const pane = this.active;
        const name = this.ui.panes[pane]?.cursor;
        if (!name || (name !== '..' && this.isBlocked(pane, name))) {
            return;
        }
        const entry = this.listings[pane].get(name);
        if (name === '..' || entry?.dir) {
            return this.activate(pane, name);
        }
        const file = vscode.Uri.joinPath(this.paths[pane], name);
        if (!this.services.archives.formats.find(file)) {
            void vscode.window.showInformationMessage(`"${name}" is not a supported archive.`);
            return;
        }
        // Reads the file list; asks for the password first if the list itself is encrypted
        await this.services.archives.open(file);
        await this.navigate(pane, archiveUri(file), { clearSelection: true });
    }

    /** Shift+F1: pack the selected items into a new (or existing) archive. */
    async createArchive(): Promise<void> {
        const pane = this.active;
        const names = this.targetNames(pane);
        if (!names.length) {
            return;
        }
        // Picks up a program installed since the last check
        await Promise.all(TOOL_IDS.map(id => this.services.tools.resolve(id)));
        // Formats that need a missing program are listed, but disabled
        const formats = this.services.archives.formats.creatable();
        const unavailable = formats.filter(f => !f.write);
        if (formats.length === unavailable.length) {
            return;
        }
        const here = this.paths[pane];
        const inArchive = parseArchiveUri(here);
        // Archives are created on the local file system: next to the archive we are in, if any
        const base = inArchive ? (u.parentOf(inArchive.file) ?? inArchive.file) : here;
        let stem = names[0];
        if (names.length > 1) {
            const folder = inArchive && inArchive.path === '/' ? path.parse(inArchive.file.fsPath).name : u.basename(here);
            stem = folder.replace(/[:\\/]/g, '') || 'archive';
        }
        const format = formats.find(f => f.write)!;
        const name = stem + format.extension;
        const r = await this.dialog({
            title: 'Create archive',
            fields: [
                { kind: 'message', text: `Pack ${this.describe(names)}`, muted: true },
                {
                    kind: 'text',
                    id: 'name',
                    label: 'Archive name',
                    value: name,
                    select: [0, stem.length],
                    required: true,
                    mono: true,
                    extensionFrom: { id: 'format', map: Object.fromEntries(formats.map(f => [f.id, f.extension])) },
                },
                {
                    kind: 'select',
                    id: 'format',
                    label: 'Format',
                    value: format.id,
                    options: formats.map(f => ({
                        value: f.id,
                        label: f.write ? f.label : `${f.label} (not available)`,
                        disabled: !f.write,
                    })),
                    info: unavailable.length ? unavailable.map(f => f.writeUnavailable).join('\n\n') : undefined,
                },
                {
                    kind: 'group',
                    label: 'Options',
                    fields: [
                        ...this.archiveOptionFields(formats, { compression: 'normal', encryption: 'none' }, true),
                        this.filterField(),
                    ],
                },
            ],
            buttons: [{ id: 'ok', label: 'Create', primary: true }, CANCEL],
        }, this.filterActions);
        const input = String(r?.values.name ?? '').trim();
        if (!r || !input) {
            return;
        }
        const chosen = formats.find(f => f.id === r.values.format) ?? format;
        if (!chosen.write) {
            throw new Error(readOnlyMessage(chosen));
        }
        const settings = this.archiveSettings(chosen, r.values);
        const filter = this.matcherFrom(r.values.filter);
        const file = u.parseUserPath(input, base);
        if (file.scheme !== 'file') {
            throw new Error('Archives can only be created on the local file system.');
        }

        const archives = this.services.archives;
        let strategy: ConflictStrategy = 'ask';
        const existing = await tryStat(file);
        if (existing && isDirStat(existing)) {
            throw new Error(`"${u.displayPath(file)}" is a folder.`);
        }
        if (existing) {
            const known = archives.formats.find(file);
            const choice = await this.dialog({
                title: 'Archive already exists',
                fields: [
                    { kind: 'message', text: u.displayPath(file), mono: true },
                    { kind: 'info', rows: [['Existing', `${formatBytes(existing.size)}, ${formatDate(existing.mtime)}`]] },
                ],
                buttons: [
                    ...(known?.write ? [{ id: 'add', label: 'Add to it', primary: true }] : []),
                    { id: 'replace', label: 'Replace', primary: !known?.write, danger: true },
                    CANCEL,
                ],
            });
            if (!choice) {
                return;
            }
            if (choice.button === 'add') {
                await archives.open(file);
            } else {
                archives.create(file, chosen);
                strategy = 'overwrite';
            }
        } else {
            archives.create(file, chosen);
        }

        const sources = names.map(n => vscode.Uri.joinPath(here, n));
        const was = [this.paths[0], this.paths[1]];
        try {
            const result = await this.runTask(
                {
                    title: `${existing ? 'Add to' : 'Create'} ${u.basename(file)}`,
                    locks: inArchive ? [...sources, inArchive.file] : sources,
                    stubs: [{ uri: file, dir: false }],
                },
                task =>
                    this.archiveBatch(
                        true,
                        task,
                        () =>
                            transfer(
                                'copy',
                                sources,
                                archiveUri(file),
                                true,
                                { strategy, ask: this.askConflict, archives, filter },
                                task,
                                task.token,
                            ),
                        { targets: [{ file, settings }], progress: task },
                    ),
            );
            this.reportNoMatch(result.matched);
        } finally {
            const dir = u.parentOf(file);
            for (const i of [pane, 1 - pane]) {
                await this.refreshAfter(i, was[i], { focus: dir && u.isSame(dir, was[i]) ? u.basename(file) : undefined });
            }
        }
    }

    /**
     * F9: view options and settings that VS Code's settings editor cannot show, such as the
     * state of external programs. View options, folder shortcuts and the predefined commands
     * are saved with OK; program changes apply at once. The last tab lists the keys of the
     * file manager. `open` selects the tab (and slot) shown first.
     */
    async settings(
        open: { tab?: 'view' | 'shortcuts' | 'commands' | 'filters' | 'integrations' | 'servers' | 'help'; slot?: number } = {},
    ): Promise<void> {
        await this.ready;
        const tools = this.services.tools;
        const statuses = await tools.checkAll(true);
        const view = readViewSettings();
        const shortcuts = this.shortcuts;
        const runCommands = this.runCommands;
        /** Results of "Test" while the dialog is open, by connection id. */
        const tests = new Map<string, { state: 'ok' | 'error' | 'busy'; text: string }>();
        const r = await this.dialog(
            {
                title: 'Twin Pane settings',
                wide: true,
                fields: [
                    {
                        kind: 'tabs',
                        active: open.tab,
                        tabs: [
                            {
                                id: 'view',
                                label: 'View',
                                fields: [
                                    {
                                        kind: 'select',
                                        id: 'dateFormat',
                                        label: 'Modified date format',
                                        value: view.dateFormat,
                                        options: DATE_FORMAT_OPTIONS,
                                    },
                                    {
                                        kind: 'select',
                                        id: 'showExt',
                                        label: 'File extensions',
                                        value: view.showExt ? 'column' : 'name',
                                        options: [
                                            { value: 'name', label: 'Show with file name' },
                                            { value: 'column', label: 'Show as separate column' },
                                        ],
                                        info: 'The separate column is shown in the detailed view only.',
                                    },
                                    {
                                        kind: 'select',
                                        id: 'showHidden',
                                        label: 'Hidden files',
                                        value: view.showHidden ? 'show' : 'hide',
                                        options: [
                                            { value: 'show', label: 'Show' },
                                            { value: 'hide', label: 'Hide' },
                                        ],
                                        info:
                                            process.platform === 'win32'
                                                ? 'Files and folders whose names start with a dot, or with the hidden or system attribute.'
                                                : 'Files and folders whose names start with a dot.',
                                    },
                                ],
                            },
                            {
                                id: 'shortcuts',
                                label: 'Folder Shortcuts',
                                fields: [
                                    {
                                        kind: 'message',
                                        muted: true,
                                        text:
                                            'Right Ctrl+1...9, 0 opens the folder of the shortcut, or a menu if it has several. ' +
                                            'Left Ctrl+Shift+1...9, 0 adds the current folder to it.',
                                    },
                                    {
                                        kind: 'shortcuts',
                                        id: 'shortcuts',
                                        slots: toEdited(shortcuts),
                                        slot: isSlot(open.slot) ? open.slot : 1,
                                    },
                                ],
                            },
                            {
                                id: 'commands',
                                label: 'Commands',
                                fields: [
                                    {
                                        kind: 'message',
                                        muted: true,
                                        text:
                                            'Ctrl+Shift+R runs a command in the current folder, in a window of its own. ' +
                                            'The commands below are listed there; Alt+1...9, 0 runs one at once.',
                                    },
                                    {
                                        kind: 'commands',
                                        id: 'runCommands',
                                        items: runCommands.map(c => ({ command: c.command, name: c.name ?? '' })),
                                        max: MAX_RUN_COMMANDS,
                                    },
                                    this.runHistoryField(),
                                ],
                            },
                            {
                                id: 'filters',
                                label: 'Filters',
                                fields: [
                                    {
                                        kind: 'message',
                                        muted: true,
                                        text:
                                            'Filters choose the files and folders that copying, moving, adding to an archive and ' +
                                            'deleting by filter (Alt+F8) work on. In those dialogs, each filter can be included (+) ' +
                                            'or excluded (-). Changes are saved at once.',
                                    },
                                    this.filterListField(),
                                ],
                            },
                            {
                                id: 'integrations',
                                label: 'Integrations',
                                fields: [
                                    {
                                        kind: 'message',
                                        muted: true,
                                        text:
                                            'Programs used for archive formats other than ZIP and TAR. Without a selected file, ' +
                                            'they are searched in the folders of the PATH environment variable. The selection ' +
                                            'applies to this computer only.',
                                    },
                                    ...statuses.map(s => this.toolField(s)),
                                ],
                            },
                            {
                                id: 'servers',
                                label: 'Servers',
                                fields: [
                                    {
                                        kind: 'message',
                                        muted: true,
                                        text: 'Connections to remote servers, selectable from the "Locations" menu.',
                                    },
                                    this.serverListField(tests),
                                    {
                                        kind: 'text',
                                        id: 'largeFiles',
                                        label: 'Confirm opening files larger than (e.g. 1MB, 500KB; 0: never ask)',
                                        value: sizeSettingText(largeFileLimit()),
                                        required: true,
                                        mono: true,
                                        pattern: SIZE_PATTERN,
                                    },
                                ],
                            },
                            {
                                id: 'help',
                                label: 'Help',
                                fields: [
                                    {
                                        kind: 'message',
                                        muted: true,
                                        text:
                                            'The keys of the file manager while no dialog is open. Most of them are VS Code ' +
                                            'keybindings and can be changed in its Keyboard Shortcuts (search for "Twin Pane"); ' +
                                            'this list shows the defaults.',
                                    },
                                    { kind: 'keys', id: 'keys', groups: keyHelp() },
                                ],
                            },
                        ],
                    },
                ],
                buttons: [{ id: 'ok', label: 'OK', primary: true }, CANCEL],
            },
            async (field, action, update, _setValue, value) => {
                if (field === 'shortcuts') {
                    if (action === 'browse') {
                        const picked = await this.pickFolder(value);
                        if (picked) {
                            update({ kind: 'shortcuts', id: field, path: shortcutPath(picked) });
                        }
                    }
                    return;
                }
                if (field === 'servers') {
                    await this.serverAction(action, tests, update);
                    return;
                }
                if (field === 'filters') {
                    await this.filterAction(action, update);
                    return;
                }
                if (field === 'runHistory') {
                    if (action === 'clear') {
                        await this.clearRunHistory(update);
                    }
                    return;
                }
                const id = field as ToolId;
                if (!(id in TOOLS)) {
                    return;
                }
                if (action === 'browse') {
                    const current = tools.current(id)?.path;
                    const picked = await vscode.window.showOpenDialog({
                        title: `Select ${TOOLS[id].expected}`,
                        openLabel: 'Select',
                        canSelectMany: false,
                        defaultUri: current ? vscode.Uri.file(path.dirname(current)) : undefined,
                        filters: process.platform === 'win32' ? { Programs: ['exe'], 'All files': ['*'] } : undefined,
                    });
                    if (!picked?.[0]) {
                        return;
                    }
                    update(this.toolField(tools.current(id)!, true));
                    await tools.configure(id, picked[0].fsPath);
                } else if (action === 'reset') {
                    update(this.toolField(tools.current(id)!, true));
                    await tools.configure(id, undefined);
                } else if (action === 'recheck') {
                    update(this.toolField(tools.current(id)!, true));
                    await tools.check(id, true);
                }
                // The text of one program can depend on the other (RAR falls back to 7-Zip)
                for (const s of await tools.checkAll()) {
                    update(this.toolField(s));
                }
            },
        );
        if (!r) {
            return;
        }
        const chosen: ViewSettings = {
            dateFormat: DATE_FORMAT_OPTIONS.some(o => o.value === r.values.dateFormat)
                ? (r.values.dateFormat as DateFormat)
                : view.dateFormat,
            showExt: r.values.showExt === 'column',
            showHidden: r.values.showHidden !== 'hide',
        };
        const changed = Object.fromEntries(
            (Object.keys(chosen) as (keyof ViewSettings)[]).filter(k => chosen[k] !== view[k]).map(k => [k, chosen[k]]),
        );
        // The edited list replaces all shortcuts; none can be added while the dialog is open
        // (the keys are ignored then)
        if (typeof r.values.shortcuts === 'string') {
            const edited = fromEdited(r.values.shortcuts, this.paths[this.active], shortcuts);
            if (!sameSlots(edited, this.shortcuts)) {
                this.setShortcuts(edited);
            }
        }
        if (typeof r.values.runCommands === 'string') {
            const edited = commandsFromEdited(r.values.runCommands, runCommands);
            if (!sameCommands(edited, this.runCommands)) {
                this.setRunCommands(edited);
            }
        }
        // The configuration change event sends the new settings to the webview
        await writeViewSettings(changed);

        const limit = parseSize(String(r.values.largeFiles ?? ''));
        if (limit !== undefined && limit !== largeFileLimit()) {
            const config = vscode.workspace.getConfiguration('twinPane.remote');
            const target =
                config.inspect('confirmFilesLargerThan')?.workspaceValue !== undefined
                    ? vscode.ConfigurationTarget.Workspace
                    : vscode.ConfigurationTarget.Global;
            await config.update('confirmFilesLargerThan', limit, target);
        }
    }

    // ---------------------------------------------------------------- filters

    private setFilters(filters: FileFilter[]): void {
        this.filters = filters;
        this.saveState(FILTERS_KEY, () => filtersToStored(this.filters));
    }

    /** The filters as listed in the settings and the filter picker: sorted by name. */
    private filterChoices(): FilterField['filters'] {
        return sortFilters(this.filters).map(f => ({ id: f.id, name: f.name }));
    }

    /** The filter picker of an operation dialog (see filterActions). */
    private filterField(required = false): FilterField {
        return { kind: 'filter', id: 'filter', label: 'Filter', filters: this.filterChoices(), required };
    }

    /** "Edit filters..." of a filter picker: the settings on the Filters tab, then the new list. */
    private readonly filterActions: DialogActionHandler = async (field, action, update) => {
        if (field === 'filter' && action === 'edit') {
            await this.settings({ tab: 'filters' });
            update({ kind: 'filter', id: field, filters: this.filterChoices() });
        }
    };

    /** The filters chosen in a filter picker, or undefined if none. */
    private matcherFrom(value: string | boolean | undefined): ItemMatcher | undefined {
        return ItemMatcher.from(this.filters, parseSelection(value));
    }

    /** After an operation with a filter that found nothing. */
    private reportNoMatch(matched: boolean | undefined): void {
        if (matched === false) {
            void vscode.window.showInformationMessage('Nothing matches the filter.');
        }
    }

    /** The filters in the settings. */
    private filterListField(): ListField {
        return {
            kind: 'list',
            id: 'filters',
            empty: 'No filters yet.',
            items: this.filterChoices().map(f => ({ id: f.id, label: f.name })),
            itemActions: [
                { id: 'edit', label: 'Edit...' },
                { id: 'delete', label: 'Delete...' },
            ],
            actions: [{ id: 'add', label: 'Add...', title: 'Add a filter' }],
        };
    }

    private async filterAction(action: string, update: (field: ListField) => void): Promise<void> {
        const [verb, id] = action.split(':');
        const filter = id ? this.filters.find(f => f.id === id) : undefined;
        if (verb === 'add') {
            await this.editFilter(undefined);
        } else if (!filter) {
            return;
        } else if (verb === 'edit') {
            await this.editFilter(filter);
        } else if (verb === 'delete') {
            const r = await this.dialog({
                title: 'Delete filter',
                fields: [{ kind: 'message', text: `Delete the filter "${filter.name}"?` }],
                buttons: [{ id: 'ok', label: 'Delete', primary: true, danger: true }, CANCEL],
            });
            if (!r) {
                return;
            }
            this.setFilters(this.filters.filter(f => f.id !== filter.id));
        }
        update(this.filterListField());
    }

    /**
     * Dialog to add (`existing` undefined) or change a filter; saved on OK. Invalid input shows
     * the dialog again with the message and the values typed.
     */
    private async editFilter(existing: FileFilter | undefined): Promise<boolean> {
        const provider = attributeProvider();
        let typed: Record<string, string | boolean> | undefined;
        let error: string | undefined;
        for (;;) {
            const f = existing;
            const text = (id: string, value: string | undefined) => String(typed?.[id] ?? value ?? '');
            const check = (id: string, value: boolean) => (typed ? typed[id] === true : value);
            const filesOnly = [{ id: 'files', in: [true] }];
            const r = await this.dialog({
                title: existing ? 'Edit filter' : 'Add filter',
                fields: [
                    ...(error ? [{ kind: 'message' as const, text: error, error: true }] : []),
                    { kind: 'text', id: 'name', label: 'Name', value: text('name', f?.name), required: true },
                    {
                        kind: 'group',
                        label: 'Applies to',
                        inline: true,
                        fields: [
                            { kind: 'checkbox', id: 'files', label: 'Files', value: check('files', f?.files ?? true) },
                            { kind: 'checkbox', id: 'dirs', label: 'Folders', value: check('dirs', f?.dirs ?? true) },
                        ],
                    },
                    {
                        kind: 'text',
                        id: 'mask',
                        label: 'Name mask(s), separated by ; - * and ? are placeholders',
                        value: text('mask', f?.mask),
                        placeholder: 'Any name; e.g. *.tmp;*.bak or bin',
                        mono: true,
                    },
                    {
                        kind: 'group',
                        label: 'Size of files (e.g. 100KB, 2MB, 65536 - plain numbers are bytes)',
                        fields: [
                            {
                                kind: 'row',
                                fields: [
                                    {
                                        kind: 'text',
                                        id: 'minSize',
                                        label: 'At least',
                                        value: text('minSize', f?.minSize !== undefined ? sizeText(f.minSize) : ''),
                                        mono: true,
                                        pattern: SIZE_PATTERN,
                                        when: filesOnly,
                                    },
                                    {
                                        kind: 'text',
                                        id: 'maxSize',
                                        label: 'At most',
                                        value: text('maxSize', f?.maxSize !== undefined ? sizeText(f.maxSize) : ''),
                                        mono: true,
                                        pattern: SIZE_PATTERN,
                                        when: filesOnly,
                                    },
                                ],
                            },
                        ],
                    },
                    {
                        kind: 'group',
                        label: 'Date (YYYY-MM-DD, optionally HH:mm or HH:mm:ss, local time)',
                        fields: [
                            {
                                kind: 'row',
                                widths: [2, 3, 3],
                                fields: [
                                    {
                                        kind: 'select',
                                        id: 'dateKind',
                                        label: 'Date',
                                        value: text('dateKind', f?.dateKind ?? 'write'),
                                        options: Object.entries(DATE_KIND_LABELS).map(([value, label]) => ({ value, label })),
                                    },
                                    {
                                        kind: 'text',
                                        id: 'dateFrom',
                                        label: 'From',
                                        value: text('dateFrom', f?.dateFrom),
                                        mono: true,
                                        pattern: DATE_PATTERN,
                                    },
                                    {
                                        kind: 'text',
                                        id: 'dateTo',
                                        label: 'To',
                                        value: text('dateTo', f?.dateTo),
                                        mono: true,
                                        pattern: DATE_PATTERN,
                                    },
                                ],
                            },
                        ],
                    },
                    ...(provider.attributes.length
                        ? [
                              {
                                  kind: 'group' as const,
                                  label: 'Attributes (local files only)',
                                  columns: 2,
                                  fields: provider.attributes.map((a): DialogField => {
                                      const typedValue = typed?.[`attr.${a.id}`];
                                      return {
                                          kind: 'checkbox' as const,
                                          id: `attr.${a.id}`,
                                          label: a.label,
                                          value: typed ? (typedValue === 'mixed' ? 'mixed' : typedValue === true) : (f?.attrs[a.id] ?? 'mixed'),
                                          tristate: true,
                                          title: 'Checked: must be set; unchecked: must not be set; indeterminate: either',
                                      };
                                  }),
                              },
                          ]
                        : []),
                ],
                buttons: [{ id: 'ok', label: existing ? 'Save' : 'Add', primary: true }, CANCEL],
            });
            if (!r) {
                return false;
            }
            typed = r.values;
            try {
                const filter = this.filterFromValues(r.values, existing);
                this.setFilters([...this.filters.filter(x => x.id !== filter.id), filter]);
                return true;
            } catch (e) {
                error = errorMessage(e);
            }
        }
    }

    /** Reads the filter dialog; throws if a value is not valid. */
    private filterFromValues(values: Record<string, string | boolean>, existing: FileFilter | undefined): FileFilter {
        const name = String(values.name ?? '').trim();
        const problem = filterNameProblem(name, this.filters, existing?.id);
        if (problem) {
            throw new Error(problem);
        }
        const files = values.files === true;
        const dirs = values.dirs === true;
        if (!files && !dirs) {
            throw new Error('Check "Files", "Folders" or both.');
        }
        const size = (id: string, label: string) => {
            const t = String(values[id] ?? '').trim();
            if (!t || !files) {
                return undefined;
            }
            const n = parseSize(t);
            if (n === undefined) {
                throw new Error(`"${t}" is not a valid size (${label}). Use e.g. 100KB, 2MB or a number of bytes.`);
            }
            return n;
        };
        const minSize = size('minSize', 'at least');
        const maxSize = size('maxSize', 'at most');
        if (minSize !== undefined && maxSize !== undefined && minSize > maxSize) {
            throw new Error('The smallest size is larger than the largest one.');
        }
        const date = (id: string, label: string) => {
            const t = String(values[id] ?? '').trim();
            if (!t) {
                return undefined;
            }
            if (parseDate(t) === undefined) {
                throw new Error(`"${t}" is not a valid date (${label}). Use YYYY-MM-DD, optionally with HH:mm or HH:mm:ss.`);
            }
            return t;
        };
        const dateFrom = date('dateFrom', 'from');
        const dateTo = date('dateTo', 'to');
        if (dateFrom && dateTo && parseDate(dateFrom)! > parseDate(dateTo)!) {
            throw new Error('The start date is after the end date.');
        }
        const dateKind = values.dateKind as TimeId;
        const attrs: FileFilter['attrs'] = {};
        for (const a of attributeProvider().attributes) {
            const v = values[`attr.${a.id}`];
            if (typeof v === 'boolean') {
                attrs[a.id] = v;
            }
        }
        return {
            id: existing?.id ?? newFilterId(),
            name,
            files,
            dirs,
            mask: String(values.mask ?? '').trim(),
            minSize,
            maxSize,
            dateFrom,
            dateTo,
            dateKind: dateKind in DATE_KIND_LABELS ? dateKind : 'write',
            attrs,
        };
    }


    // ---------------------------------------------------------------- servers

    /** The connections in the settings, with the results of "Test". */
    private serverListField(tests: Map<string, { state: 'ok' | 'error' | 'busy'; text: string }>): ListField {
        return {
            kind: 'list',
            id: 'servers',
            empty: 'No connections yet.',
            items: this.services.remote.store.list().map(c => {
                const port = c.port !== CONNECTION_TYPES[c.type].defaultPort ? `:${c.port}` : '';
                const test = tests.get(c.id);
                return {
                    id: c.id,
                    label: c.name,
                    description: `${CONNECTION_TYPES[c.type].label}  ${c.user}@${c.host}${port}`,
                    status: test?.text,
                    state: test?.state,
                };
            }),
            itemActions: [
                { id: 'edit', label: 'Edit...' },
                { id: 'test', label: 'Test', title: 'Connect to the server and disconnect again' },
                { id: 'delete', label: 'Delete...' },
            ],
            actions: [
                {
                    id: 'add',
                    label: 'Add',
                    title: 'Add a connection',
                    menu: (Object.keys(CONNECTION_TYPES) as ConnectionType[]).map(t => ({ id: t, label: CONNECTION_TYPES[t].label })),
                },
            ],
        };
    }

    private async serverAction(
        action: string,
        tests: Map<string, { state: 'ok' | 'error' | 'busy'; text: string }>,
        update: (field: ListField) => void,
    ): Promise<void> {
        const store = this.services.remote.store;
        const [verb, id] = action.split(':');
        const conn = id ? store.get(id) : undefined;
        if (verb === 'add') {
            // "add:type", chosen in the dropdown of "Add"
            await this.editConnection(id && id in CONNECTION_TYPES ? (id as ConnectionType) : 'ssh', undefined);
        } else if (!conn) {
            return;
        } else if (verb === 'edit') {
            if (await this.editConnection(conn.type, conn)) {
                tests.delete(conn.id);
            }
        } else if (verb === 'delete') {
            const r = await this.dialog({
                title: 'Delete connection',
                fields: [
                    { kind: 'message', text: `Delete the connection "${conn.name}"?` },
                    { kind: 'message', text: `${conn.user}@${conn.host}`, muted: true, mono: true },
                ],
                buttons: [{ id: 'ok', label: 'Delete', primary: true, danger: true }, CANCEL],
            });
            if (!r) {
                return;
            }
            await store.remove(conn.id);
            tests.delete(conn.id);
            // Panes on that server go home
            for (const pane of [0, 1]) {
                if (remoteId(this.paths[pane]) === conn.id) {
                    await this.navigate(pane, vscode.Uri.file(os.homedir()), { clearSelection: true });
                }
            }
        } else if (verb === 'test') {
            tests.set(conn.id, { state: 'busy', text: 'Connecting...' });
            update(this.serverListField(tests));
            try {
                const home = await this.services.remote.test(conn.id);
                tests.set(conn.id, { state: 'ok', text: `Connected. Home folder: ${home}` });
            } catch (e) {
                if (e instanceof Cancelled) {
                    tests.delete(conn.id);
                } else {
                    tests.set(conn.id, { state: 'error', text: errorMessage(e) });
                }
            }
        }
        update(this.serverListField(tests));
        this.relabelPanes();
    }

    /** Shows the paths again after a connection was renamed (without reading the folders). */
    private relabelPanes(): void {
        for (const pane of [0, 1]) {
            const uri = this.paths[pane];
            if (remoteId(uri)) {
                this.post({
                    type: 'listing',
                    pane,
                    path: u.displayDir(uri),
                    isRoot: !this.parentTarget(uri),
                    entries: [...this.listings[pane].values()],
                });
            }
        }
    }

    /**
     * Dialog to add (`existing` undefined) or change a connection of `type`; it is saved on
     * OK. Each type has its own dialog, as their settings differ. Returns whether it was saved.
     */
    private async editConnection(type: ConnectionType, existing: Connection | undefined): Promise<boolean> {
        switch (type) {
            case 'ssh':
                return this.editSshConnection(existing);
            case 'ftp':
                return this.editFtpConnection(existing);
        }
    }

    private async editSshConnection(existing: Connection | undefined): Promise<boolean> {
        const store = this.services.remote.store;
        const savedSecret = existing?.savePassword ? await store.hasSecret(existing.id) : false;
        const keepHint = 'Saved - leave empty to keep it';
        /** The host key trusted while testing, saved with the connection if host and port stay. */
        let tested: HostKeyOf | undefined;
        let values: Record<string, string | boolean> = {
            name: existing?.name ?? '',
            host: existing?.host ?? '',
            port: String(existing?.port ?? CONNECTION_TYPES.ssh.defaultPort),
            user: existing?.user ?? '',
            auth: existing?.auth ?? 'password',
            keyFile: existing?.keyFile ?? '',
            savePassword: existing ? existing.auth === 'password' && existing.savePassword : true,
            savePassphrase: existing ? existing.auth === 'key' && existing.savePassword : false,
            password: '',
            passphrase: '',
        };
        const isPassword: Condition[] = [{ id: 'auth', in: ['password'] }];
        const isKey: Condition[] = [{ id: 'auth', in: ['key'] }];
        let error: string | undefined;
        for (;;) {
            const str = (k: string) => String(values[k] ?? '');
            const r = await this.dialog(
                {
                    title: existing ? `Edit connection "${existing.name}"` : `Add ${CONNECTION_TYPES.ssh.label} connection`,
                    fields: [
                        ...(error ? [{ kind: 'message' as const, text: error, error: true }] : []),
                        { kind: 'text', id: 'name', label: 'Name (shown in Alt+F1)', value: str('name'), required: true },
                        {
                            kind: 'group',
                            label: 'Server',
                            fields: [
                                {
                                    kind: 'row',
                                    widths: [3, 1],
                                    fields: [
                                        {
                                            kind: 'text',
                                            id: 'host',
                                            label: 'Host name or IP address',
                                            value: str('host'),
                                            required: true,
                                            mono: true,
                                            placeholder: 'server.example.com',
                                        },
                                        {
                                            kind: 'text',
                                            id: 'port',
                                            label: 'Port',
                                            value: str('port'),
                                            required: true,
                                            mono: true,
                                            pattern: '^\\s*\\d{1,5}\\s*$',
                                        },
                                    ],
                                },
                            ],
                        },
                        {
                            kind: 'group',
                            label: 'Authentication',
                            fields: [
                                {
                                    kind: 'row',
                                    widths: [2, 1],
                                    fields: [
                                        { kind: 'text', id: 'user', label: 'Username', value: str('user'), required: true, mono: true },
                                        {
                                            kind: 'select',
                                            id: 'auth',
                                            label: 'Sign in with',
                                            value: str('auth'),
                                            options: [
                                                { value: 'password', label: 'Password' },
                                                { value: 'key', label: 'Private key' },
                                            ],
                                        },
                                    ],
                                },
                                {
                                    kind: 'password',
                                    id: 'password',
                                    label: 'Password',
                                    value: str('password'),
                                    placeholder: savedSecret && existing?.auth === 'password' ? keepHint : undefined,
                                    show: isPassword,
                                },
                                {
                                    kind: 'checkbox',
                                    id: 'savePassword',
                                    label: 'Save password',
                                    value: values.savePassword === true,
                                    title: 'Otherwise it is asked for once per session',
                                    show: isPassword,
                                },
                                {
                                    kind: 'text',
                                    id: 'keyFile',
                                    label: 'Private key file (OpenSSH, PEM or PuTTY format)',
                                    value: str('keyFile'),
                                    required: true,
                                    mono: true,
                                    placeholder: '~/.ssh/id_ed25519',
                                    button: { id: 'browse', label: 'Browse...', title: 'Select the private key file' },
                                    show: isKey,
                                },
                                {
                                    kind: 'password',
                                    id: 'passphrase',
                                    label: 'Passphrase',
                                    value: str('passphrase'),
                                    placeholder: savedSecret && existing?.auth === 'key' ? keepHint : undefined,
                                    show: isKey,
                                },
                                {
                                    kind: 'checkbox',
                                    id: 'savePassphrase',
                                    label: 'Save passphrase',
                                    value: values.savePassphrase === true,
                                    title: 'Otherwise it is asked for once per session, if the key has one',
                                    show: isKey,
                                },
                            ],
                        },
                    ],
                    footer: { id: 'test', label: 'Test', title: 'Connect to the server with these settings and disconnect again' },
                    buttons: [{ id: 'ok', label: existing ? 'Save' : 'Add', primary: true }, CANCEL],
                },
                async (field, action, update, setValue, _value, current) => {
                    if (field === 'test') {
                        const show = (state: FooterUpdate['state'], text: string) => update({ kind: 'footer', id: 'test', state, text });
                        show('busy', 'Connecting...');
                        try {
                            const { conn, secret } = await this.connectionForTest('ssh', current ?? {}, existing, savedSecret, tested);
                            const home = await this.services.remote.testDraft(conn, secret, hostKey => {
                                tested = { host: conn.host, port: conn.port, hostKey };
                            });
                            show('ok', `Connected. Home folder: ${home}`);
                        } catch (e) {
                            // A cancelled password prompt or host key question: no result
                            show(e instanceof Cancelled ? 'ok' : 'error', e instanceof Cancelled ? '' : errorMessage(e));
                        }
                        return;
                    }
                    if (field !== 'keyFile' || action !== 'browse') {
                        return;
                    }
                    const picked = await vscode.window.showOpenDialog({
                        title: 'Select the private key file',
                        openLabel: 'Select',
                        canSelectMany: false,
                        defaultUri: vscode.Uri.file(path.join(os.homedir(), '.ssh')),
                    });
                    if (picked?.[0]) {
                        setValue('keyFile', picked[0].fsPath);
                    }
                },
            );
            if (!r) {
                return false;
            }
            values = r.values;
            try {
                const { conn, secret } = await this.connectionFromValues('ssh', values, existing, savedSecret);
                if (tested && sameHost(tested, conn)) {
                    conn.hostKey = tested.hostKey;
                }
                await store.save(conn, secret);
                return true;
            } catch (e) {
                error = errorMessage(e);
            }
        }
    }

    private async editFtpConnection(existing: Connection | undefined): Promise<boolean> {
        const store = this.services.remote.store;
        const savedSecret = existing?.savePassword ? await store.hasSecret(existing.id) : false;
        /** The certificate trusted while testing, saved with the connection if host and port stay. */
        let tested: HostKeyOf | undefined;
        let values: Record<string, string | boolean> = {
            name: existing?.name ?? '',
            ftpEncryption: existing?.ftpEncryption ?? 'none',
            host: existing?.host ?? '',
            port: String(existing?.port ?? CONNECTION_TYPES.ftp.defaultPort),
            user: existing && existing.user !== 'anonymous' ? existing.user : '',
            password: '',
            savePassword: existing ? existing.savePassword : true,
            mlsd: existing?.mlsd ?? 'auto',
            encoding: existing?.encoding ?? 'utf8',
        };
        const defaultPorts = { none: String(CONNECTION_TYPES.ftp.defaultPort), explicit: String(CONNECTION_TYPES.ftp.defaultPort), implicit: String(FTPS_IMPLICIT_PORT) };
        let error: string | undefined;
        for (;;) {
            const str = (k: string) => String(values[k] ?? '');
            const r = await this.dialog(
                {
                    title: existing ? `Edit connection "${existing.name}"` : `Add ${CONNECTION_TYPES.ftp.label} connection`,
                    fields: [
                        ...(error ? [{ kind: 'message' as const, text: error, error: true }] : []),
                        { kind: 'text', id: 'name', label: 'Name (shown in Alt+F1)', value: str('name'), required: true },
                        {
                            kind: 'group',
                            label: 'Server',
                            fields: [
                                {
                                    kind: 'select',
                                    id: 'ftpEncryption',
                                    label: 'Encryption',
                                    value: str('ftpEncryption'),
                                    options: [
                                        { value: 'none', label: 'None (plain FTP)' },
                                        { value: 'explicit', label: 'TLS/SSL explicit (AUTH TLS)' },
                                        { value: 'implicit', label: 'TLS/SSL implicit (port 990)' },
                                    ],
                                    info: 'Plain FTP sends the password and the files unencrypted.',
                                },
                                {
                                    kind: 'row',
                                    widths: [3, 1],
                                    fields: [
                                        {
                                            kind: 'text',
                                            id: 'host',
                                            label: 'Host name or IP address',
                                            value: str('host'),
                                            required: true,
                                            mono: true,
                                            placeholder: 'ftp.example.com',
                                        },
                                        {
                                            kind: 'text',
                                            id: 'port',
                                            label: 'Port',
                                            value: str('port'),
                                            required: true,
                                            mono: true,
                                            pattern: '^\\s*\\d{1,5}\\s*$',
                                            valueFrom: { id: 'ftpEncryption', map: defaultPorts },
                                        },
                                    ],
                                },
                            ],
                        },
                        {
                            kind: 'group',
                            label: 'Authentication',
                            fields: [
                                {
                                    kind: 'row',
                                    widths: [1, 1],
                                    fields: [
                                        { kind: 'text', id: 'user', label: 'Username', value: str('user'), mono: true, placeholder: 'anonymous' },
                                        {
                                            kind: 'password',
                                            id: 'password',
                                            label: 'Password',
                                            value: str('password'),
                                            placeholder: savedSecret ? 'Saved - leave empty to keep it' : undefined,
                                        },
                                    ],
                                },
                                {
                                    kind: 'checkbox',
                                    id: 'savePassword',
                                    label: 'Save password',
                                    value: values.savePassword === true,
                                    title: 'Otherwise it is asked for once per session',
                                },
                            ],
                        },
                        {
                            kind: 'group',
                            label: 'Options',
                            // Label left, dropdown right
                            fields: [
                                {
                                    kind: 'select',
                                    id: 'mlsd',
                                    label: 'Use MLSD for listings',
                                    value: str('mlsd'),
                                    options: [
                                        { value: 'auto', label: 'Auto (if the server has it)' },
                                        { value: 'on', label: 'On' },
                                        { value: 'off', label: 'Off (LIST)' },
                                    ],
                                    info: 'MLSD gives exact sizes and times. Turn it off for servers with a broken MLSD.',
                                },
                                {
                                    kind: 'select',
                                    id: 'encoding',
                                    label: 'File name encoding',
                                    value: str('encoding'),
                                    options: FTP_ENCODINGS,
                                },
                            ],
                        },
                    ],
                    footer: { id: 'test', label: 'Test', title: 'Connect to the server with these settings and disconnect again' },
                    buttons: [{ id: 'ok', label: existing ? 'Save' : 'Add', primary: true }, CANCEL],
                },
                async (field, _action, update, _setValue, _value, current) => {
                    if (field !== 'test') {
                        return;
                    }
                    const show = (state: FooterUpdate['state'], text: string) => update({ kind: 'footer', id: 'test', state, text });
                    show('busy', 'Connecting...');
                    try {
                        const { conn, secret } = await this.connectionForTest('ftp', current ?? {}, existing, savedSecret, tested);
                        const home = await this.services.remote.testDraft(conn, secret, hostKey => {
                            tested = { host: conn.host, port: conn.port, hostKey };
                        });
                        show('ok', `Connected. Home folder: ${home}`);
                    } catch (e) {
                        // A cancelled password prompt or certificate question: no result
                        show(e instanceof Cancelled ? 'ok' : 'error', e instanceof Cancelled ? '' : errorMessage(e));
                    }
                },
            );
            if (!r) {
                return false;
            }
            values = r.values;
            try {
                const { conn, secret } = await this.connectionFromValues('ftp', values, existing, savedSecret);
                if (tested && sameHost(tested, conn)) {
                    conn.hostKey = tested.hostKey;
                }
                await store.save(conn, secret);
                return true;
            } catch (e) {
                error = errorMessage(e);
            }
        }
    }

    /**
     * The server part of the connection dialog, checked. `passphrase`: checked against the
     * private key, if one is used.
     */
    private async serverFromValues(
        type: ConnectionType,
        values: Record<string, string | boolean>,
        passphrase: string | undefined,
    ): Promise<Pick<Connection, 'host' | 'port' | 'user' | 'auth' | 'keyFile' | 'ftpEncryption' | 'mlsd' | 'encoding'>> {
        const str = (k: string) => String(values[k] ?? '').trim();
        const host = str('host');
        if (!host || /\s/.test(host)) {
            throw new Error('Enter the host name or IP address of the server, without spaces.');
        }
        const port = Number(str('port'));
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error('The port must be a number from 1 to 65535.');
        }
        if (type === 'ftp') {
            // No user name: anonymous FTP
            return { host, port, user: str('user') || 'anonymous', auth: 'password', ...ftpOptions(values) };
        }
        const user = str('user');
        if (!user) {
            throw new Error('Enter the username.');
        }
        const auth: AuthMethod = values.auth === 'key' ? 'key' : 'password';
        let keyFile: string | undefined;
        if (auth === 'key') {
            keyFile = str('keyFile');
            if (!keyFile) {
                throw new Error('Select the private key file.');
            }
            if ((await checkKeyFile(keyFile, passphrase)) === 'wrong') {
                throw new Error('The passphrase does not open the private key.');
            }
        }
        return { host, port, user, auth, keyFile };
    }

    /** Checks the values of the connection dialog; `secret`: see ConnectionStore.save. */
    private async connectionFromValues(
        type: ConnectionType,
        values: Record<string, string | boolean>,
        existing: Connection | undefined,
        savedSecret: boolean,
    ): Promise<{ conn: Connection; secret: string | null | undefined }> {
        const store = this.services.remote.store;
        const name = String(values.name ?? '').trim();
        const problem = store.nameProblem(name, existing?.id);
        if (problem) {
            throw new Error(problem);
        }
        const auth: AuthMethod = values.auth === 'key' ? 'key' : 'password';
        const savePassword = auth === 'password' ? values.savePassword === true : values.savePassphrase === true;
        const typed = typedSecret(values, auth);
        const server = await this.serverFromValues(type, values, savePassword && typed ? typed : undefined);

        let secret: string | null | undefined;
        if (!savePassword) {
            secret = null;
        } else if (typed) {
            secret = typed;
        } else if (savedSecret && existing?.auth === auth) {
            secret = undefined; // keep the saved one
        } else if (isAnonymous({ type, user: server.user })) {
            secret = null; // the usual anonymous password is sent
        } else if (auth === 'password') {
            throw new Error('Enter the password to save it, or clear "Save password" to be asked when connecting.');
        } else {
            secret = null; // a key without passphrase
        }

        const conn: Connection = {
            id: existing?.id ?? ConnectionStore.newId(),
            name,
            type,
            ...server,
            savePassword: savePassword && secret !== null,
            // A different server has a different key
            hostKey: existing && sameHost(existing, server) ? existing.hostKey : undefined,
        };
        return { conn, secret };
    }

    /**
     * The connection tried by "Test" in the connection dialog, and the password or passphrase
     * to try first: the typed one (saved or not), else the saved one. The name is not checked.
     */
    private async connectionForTest(
        type: ConnectionType,
        values: Record<string, string | boolean>,
        existing: Connection | undefined,
        savedSecret: boolean,
        tested: HostKeyOf | undefined,
    ): Promise<{ conn: Connection; secret: string | undefined }> {
        const auth: AuthMethod = values.auth === 'key' ? 'key' : 'password';
        let secret: string | undefined = typedSecret(values, auth) || undefined;
        const server = await this.serverFromValues(type, values, secret);
        if (secret === undefined && existing && savedSecret && existing.auth === auth) {
            secret = await this.services.remote.store.getSecret(existing.id);
        }
        const known = [tested, existing].find(k => k && sameHost(k, server));
        const conn: Connection = {
            id: existing?.id ?? 'test',
            name: String(values.name ?? '').trim() || server.host,
            type,
            ...server,
            savePassword: false,
            hostKey: known?.hostKey,
        };
        return { conn, secret };
    }

    /** "Browse..." of the folder shortcuts: a folder, starting at `current` if it is a local one. */
    private async pickFolder(current: string | undefined): Promise<vscode.Uri | undefined> {
        let defaultUri: vscode.Uri | undefined;
        if (current?.trim()) {
            try {
                const uri = u.parseUserPath(current, this.paths[this.active]);
                defaultUri = uri.scheme === 'file' ? uri : undefined;
            } catch {
                // not a path: start at the default folder
            }
        }
        const here = this.paths[this.active];
        const picked = await vscode.window.showOpenDialog({
            title: 'Select folder',
            openLabel: 'Select',
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            defaultUri: defaultUri ?? (here.scheme === 'file' ? here : undefined),
        });
        return picked?.[0];
    }

    // ------------------------------------------------------ folder shortcuts

    /** The folders of a slot (0..9). */
    folderShortcuts(slot: number): FolderShortcut[] {
        return isSlot(slot) ? this.shortcuts[slot].slice() : [];
    }

    private setShortcuts(slots: ShortcutSlots): void {
        this.shortcuts = slots;
        this.saveState(SHORTCUTS_KEY, () => toStored(this.shortcuts));
    }

    /**
     * Right Ctrl+N: an empty slot does nothing, a single folder is opened in the active pane,
     * several are offered in a menu (with "Edit list..." at the end).
     */
    async openShortcut(slot: number): Promise<void> {
        const items = this.folderShortcuts(slot);
        if (!items.length) {
            return;
        }
        const pane = this.active;
        if (items.length === 1) {
            await this.navigate(pane, items[0].uri, { clearSelection: true });
            return;
        }
        this.shortcutMenu = { slot, items };
        this.post({
            type: 'showShortcuts',
            pane,
            slot,
            items: items.map(s => ({ label: shortcutLabel(s), title: shortcutPath(s.uri) })),
        });
    }

    /** Left Ctrl+Shift+N: adds the folder of the active pane to the end of the slot. */
    addShortcut(slot: number): void {
        if (!isSlot(slot)) {
            return;
        }
        const uri = this.paths[this.active];
        const where = shortcutPath(uri);
        if (this.shortcuts[slot].some(s => u.isSame(s.uri, uri))) {
            void vscode.window.showInformationMessage(`Folder shortcut ${slot} already contains ${where}.`);
            return;
        }
        const slots = this.shortcuts.map(list => list.slice());
        slots[slot].push({ uri });
        this.setShortcuts(slots);
        const count = slots[slot].length;
        void vscode.window.showInformationMessage(
            count === 1
                ? `Added ${where} as folder shortcut ${slot} (Right Ctrl+${slot}).`
                : `Added ${where} to folder shortcut ${slot}, which now has ${count} folders (Right Ctrl+${slot}).`,
        );
    }

    /** Status line of an external program in the settings dialog. */
    private toolField(s: ToolStatus, busy = false): StatusField {
        const def = TOOLS[s.id];
        const tools = this.services.tools;
        const uses: Record<ToolId, string> = {
            sevenZip: 'Used for 7Z archives, for reading RAR archives if the rar executable is not available, and for reading TAR.BZ2, TAR.XZ, ISO, CAB, WIM and more.',
            rar: 'Used to create and change RAR archives, and to read them.',
        };
        let note = s.note;
        if (s.id === 'rar' && s.state !== 'found') {
            note = tools.available('sevenZip')
                ? 'RAR archives are opened with 7-Zip in the meantime, but they cannot be changed or created.'
                : 'Without the rar or 7z executable, RAR archives cannot be opened.';
        }
        const actions: NonNullable<StatusField['actions']> = [
            { id: 'browse', label: 'Select...', title: `Select ${def.expected}` },
        ];
        if (s.configured) {
            actions.push({ id: 'reset', label: 'Use PATH', title: 'Forget the selected file and search PATH again' });
        } else if (s.state !== 'found') {
            actions.push({ id: 'recheck', label: 'Check again', title: 'Search PATH again, e.g. after installing the program' });
        }
        return {
            kind: 'status',
            id: s.id,
            label: def.name,
            description: uses[s.id],
            state: busy ? 'busy' : s.state === 'found' ? 'ok' : 'error',
            text: busy ? 'Checking...' : s.message,
            detail: s.path,
            note: busy ? undefined : note,
            actions,
        };
    }

    /** Ctrl+A: attributes and times of the selected items, or of the item under the cursor. */
    async attributes(): Promise<void> {
        const pane = this.active;
        const folder = this.paths[pane];
        const names = this.targetNames(pane);
        if (!names.length) {
            return;
        }
        if (folder.scheme !== 'file') {
            void vscode.window.showInformationMessage('Attributes can only be shown for local files and folders.');
            return;
        }
        const provider = attributeProvider();
        const paths = names.map(n => vscode.Uri.joinPath(folder, n).fsPath);

        // The dialog opens at once with the layout known from the listing; the values follow
        const listed = names.map(n => this.listings[pane].get(n));
        const dirs = listed.filter(e => e?.dir).length;
        const files = names.length - dirs;
        const what =
            names.length === 1
                ? `"${names[0]}"`
                : [files && `${files} file${files > 1 ? 's' : ''}`, dirs && `${dirs} folder${dirs > 1 ? 's' : ''}`]
                      .filter(Boolean)
                      .join(', ');

        // One value if all items agree, otherwise "mixed"
        const common = <T>(values: T[]): T | 'mixed' => (values.every(v => v === values[0]) ? values[0] : 'mixed');
        const timeText = (i: ItemProps, id: TimeId) => {
            const ms = i.times[id];
            return ms === undefined ? '' : formatDate(ms);
        };
        let attrValues = new Map<AttrId, boolean | 'mixed'>();
        let timeValues = new Map<TimeId, string>();

        /** Without `all` the dialog is in its loading state. */
        const spec = (all?: ItemProps[]): DialogSpec => {
            const fields: DialogField[] = [{ kind: 'message', text: what, mono: names.length === 1 }];
            const failed = all?.filter(i => i.error) ?? [];
            if (failed.length) {
                fields.push({
                    kind: 'message',
                    error: true,
                    text: `${failed.length} item(s) could not be read and stay unchanged: ${failed[0].error}`,
                });
            }
            if (provider.attributes.length) {
                fields.push({
                    kind: 'group',
                    label: 'Attributes',
                    columns: 2,
                    fields: provider.attributes.map(a => ({
                        kind: 'checkbox' as const,
                        id: `attr.${a.id}`,
                        label: a.label,
                        value: attrValues.get(a.id),
                        disabled: !a.editable,
                        title: a.title,
                    })),
                });
            }
            fields.push({
                kind: 'group',
                label: 'Times (YYYY-MM-DD HH:mm:ss, local time)',
                fields: provider.times.map(t => {
                    const v = timeValues.get(t.id);
                    return {
                        kind: 'text' as const,
                        id: `time.${t.id}`,
                        label: t.label,
                        inline: true,
                        mono: true,
                        value: v === undefined || v === 'mixed' ? '' : v,
                        placeholder: v === 'mixed' ? 'Different values' : !all || t.editable ? '' : 'Unknown',
                        readonly: !t.editable,
                        title: t.title,
                        pattern: t.editable ? DATE_PATTERN : undefined,
                        select: 'end' as const,
                    };
                }),
            });
            if (dirs) {
                fields.push({
                    kind: 'checkbox',
                    id: 'recursive',
                    label: 'Include subfolders',
                    title: 'Apply the changes also to all files and folders inside the selected folders',
                });
            }
            return {
                title: 'Attributes',
                loading: all ? undefined : 'Loading...',
                fields,
                buttons: [{ id: 'ok', label: 'OK', primary: true }, CANCEL],
            };
        };

        const handle = this.openDialog(spec());
        let items: ItemProps[] = [];
        // Not awaited: the dialog can be cancelled while the attributes are read
        void provider.read(paths).then(
            all => {
                items = all.filter(i => !i.error);
                if (!items.length) {
                    handle.replace(this.attributesError(what, names.length === 1, all[0]?.error ?? 'unknown error'));
                    return;
                }
                attrValues = new Map(provider.attributes.map(a => [a.id, common(items.map(i => i.attrs[a.id] === true))]));
                timeValues = new Map(provider.times.map(t => [t.id, common(items.map(i => timeText(i, t.id)))]));
                handle.replace(spec(all));
            },
            e => handle.replace(this.attributesError(what, names.length === 1, e instanceof Error ? e.message : String(e))),
        );
        const r = await handle.result;
        if (!r || !items.length) {
            return;
        }

        // Only what the user changed is applied, also inside subfolders
        const change: PropsChange = { attrs: {}, times: {}, recursive: r.values.recursive === true };
        for (const a of provider.attributes) {
            const v = r.values[`attr.${a.id}`];
            if (a.editable && typeof v === 'boolean' && v !== attrValues.get(a.id)) {
                change.attrs[a.id as AttrId] = v;
            }
        }
        for (const t of provider.times) {
            const before = timeValues.get(t.id)!;
            const text = String(r.values[`time.${t.id}`] ?? '').trim();
            if (!t.editable || !text || text === before) {
                continue;
            }
            const ms = parseDate(text);
            if (ms === undefined) {
                throw new Error(`"${text}" is not a valid date and time (${t.label.toLowerCase()}).`);
            }
            change.times[t.id] = ms;
        }
        if (!Object.keys(change.attrs).length && !Object.keys(change.times).length) {
            return;
        }

        try {
            const result = await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: 'Changing attributes', cancellable: true },
                (_, token) =>
                    provider.write(
                        items.map(i => i.path),
                        change,
                        token,
                    ),
            );
            if (result.errors.length) {
                const more = result.errors.length > 1 ? ` (and ${result.errors.length - 1} more)` : '';
                void vscode.window.showWarningMessage(
                    `${result.errors.length} item(s) could not be changed: ${result.errors[0]}${more}`,
                );
            }
        } catch (e) {
            if (!(e instanceof vscode.CancellationError)) {
                throw e;
            }
        } finally {
            // Hidden items may appear or disappear, the modification time may change
            await this.refresh(pane);
            await this.refresh(1 - pane);
        }
    }

    /** Replaces the attributes dialog when nothing could be read. */
    private attributesError(what: string, mono: boolean, error: string): DialogSpec {
        return {
            title: 'Attributes',
            fields: [
                { kind: 'message', text: what, mono },
                { kind: 'message', error: true, text: `Cannot read the attributes: ${error}` },
            ],
            buttons: [{ id: 'cancel', label: 'Close', primary: true }],
        };
    }

    /** Ctrl+Up, Ctrl+PageUp: go to the containing folder, or show the drive list at a root. */
    up(): Promise<void> {
        const pane = this.active;
        return this.parentTarget(this.upFrom(pane)) ? this.goUp(pane) : this.showSources();
    }

    /** Commands twinPane.viewBrief / viewDetailed (the webview handles Left Ctrl+1 / Left Ctrl+2 itself). */
    setView(view: PaneView['view']): void {
        this.post({ type: 'setView', view });
    }

    /** Ctrl+R */
    async refreshAll(): Promise<void> {
        await this.refresh(0);
        await this.refresh(1);
    }

    // ------------------------------------------------------------------ html

    private html(): string {
        const webview = this.panel.webview;
        const media = (f: string) => webview.asWebviewUri(vscode.Uri.joinPath(this.services.context.extensionUri, 'media', f));
        const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
        const pane = `
      <section class="pane">
        <div class="path" title="Click or Alt+F1 to choose a source"></div>
        <div class="cols"></div>
        <div class="list"><div class="spacer"></div></div>
        <div class="status"></div>
        <div class="connecting" hidden></div>
      </section>`;
        // F1..F10; main.js fills in the label of the layer that matches the held modifier keys
        const keys = Array.from({ length: 10 }, (_, i) =>
            `<button tabindex="-1" data-key="F${i + 1}" disabled><b>F${i + 1}</b><span></span></button>`).join('');
        // style-src needs 'unsafe-inline' for the icon theme stylesheet injected at runtime
        const csp = [
            `default-src 'none'`,
            `style-src ${webview.cspSource} 'unsafe-inline'`,
            `font-src ${webview.cspSource}`,
            `img-src ${webview.cspSource} data:`,
            `script-src 'nonce-${nonce}'`,
        ].join('; ');
        return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp};">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link href="${media('main.css')}" rel="stylesheet">
  <style id="icon-theme"></style>
  <title>Twin Pane</title>
</head>
<body>
  <div id="app">
    <div id="panes">${pane}${pane}</div>
    <div id="keys">${keys}</div>
  </div>
  <div id="popup" hidden></div>
  <div id="modal" hidden></div>
  <script nonce="${nonce}" src="${media('hotkeys.js')}"></script>
  <script nonce="${nonce}" src="${media('run.js')}"></script>
  <script nonce="${nonce}" src="${media('main.js')}"></script>
</body>
</html>`;
    }
}

/** A size setting as typed in the settings dialog: "1MB", "512KB" or bytes. */
function sizeSettingText(bytes: number): string {
    for (const [unit, size] of [['GB', 1024 ** 3], ['MB', 1024 ** 2], ['KB', 1024]] as const) {
        if (bytes >= size && bytes % size === 0) {
            return `${bytes / size}${unit}`;
        }
    }
    return String(bytes);
}
