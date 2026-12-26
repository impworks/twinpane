// The keys of the file manager, as listed on the "Help" tab of the settings (F9): what works
// in the panes while no dialog or menu is open. Keys of a dialog are explained in that dialog.
//
// The list is written by hand, as the keys come from two places: the keybindings in
// package.json and the key handling of the webview (media/main.js, media/hotkeys.js).
// src/test/core/keys.test.ts checks that no keybinding is missing here.

export interface KeyHelpRow {
    /** The key, or several that do the same, e.g. ['F8', 'Del']. */
    keys: string[];
    action: string;
}

export interface KeyHelpGroup {
    label: string;
    rows: KeyHelpRow[];
}

/**
 * The keys and their actions, in groups. They are the defaults: keybindings changed in VS Code
 * are not known to an extension. On macOS some keybindings use Cmd instead of Ctrl (the "mac"
 * keys in package.json).
 */
export function keyHelp(platform: NodeJS.Platform = process.platform): KeyHelpGroup[] {
    const mac = platform === 'darwin';
    const win = platform === 'win32';
    // Only for the keybindings with a "mac" key; the others use Ctrl everywhere
    const cmd = mac ? 'Cmd' : 'Ctrl';
    const trash = win ? 'Recycle Bin' : 'Trash';
    const fileManager = win ? 'File Explorer' : mac ? 'Finder' : "the system's file manager";
    const links = win ? 'hard links, directory junctions or symbolic links' : 'hard links or symbolic links';

    return [
        {
            label: 'Navigation',
            rows: [
                { keys: ['Tab'], action: 'Switch to the other pane' },
                { keys: ['Up', 'Down', 'PgUp', 'PgDn', 'Home', 'End'], action: 'Move the cursor' },
                { keys: ['Left', 'Right'], action: 'Previous / next column (brief view), page up / down (detailed view)' },
                { keys: ['Enter'], action: 'Enter the folder, or open the file with its default application' },
                { keys: ['Ctrl+PgDn'], action: 'Enter the folder or archive' },
                { keys: ['Backspace'], action: 'Go up to the parent folder' },
                { keys: ['Ctrl+Up', 'Ctrl+PgUp'], action: 'Go up, also out of an archive; at the root of a drive, choose a source' },
                { keys: ['Alt+F1'], action: 'Choose the source of the left pane (drives, home, workspace folders, servers)' },
                { keys: ['Alt+F2'], action: 'Choose the source of the right pane' },
                { keys: ['Ctrl+R'], action: 'Refresh' },
            ],
        },
        {
            label: 'Selection',
            rows: [
                { keys: ['Shift+movement'], action: 'Select or deselect the items passed over' },
                { keys: ['Insert'], action: 'Select or deselect the item and move down' },
                { keys: ['Space'], action: 'Select or deselect the item' },
                { keys: ['Numpad +'], action: 'Select by mask (everything: mask *)' },
                { keys: ['Numpad -'], action: 'Deselect by mask' },
                { keys: ['Numpad *'], action: 'Invert the selection of the files' },
                { keys: ['Esc'], action: 'Clear the selection' },
            ],
        },
        {
            label: 'View and folder shortcuts',
            rows: [
                { keys: ['Left Ctrl+1'], action: 'Brief view' },
                { keys: ['Left Ctrl+2'], action: 'Detailed view' },
                { keys: ['Right Ctrl+1...9, 0'], action: 'Open a folder shortcut (a menu if it has several folders)' },
                { keys: ['Left Ctrl+Shift+1...9, 0'], action: 'Add the current folder to a folder shortcut' },
            ],
        },
        {
            label: 'Files and folders',
            rows: [
                { keys: ['F4'], action: 'Open the file in an editor tab' },
                { keys: ['Shift+F4'], action: 'Create a file and open it in an editor tab' },
                { keys: ['F5'], action: 'Copy to the other pane' },
                { keys: ['F6'], action: 'Move to the other pane' },
                { keys: ['Shift+F6'], action: 'Rename' },
                { keys: ['Alt+F6'], action: `Create ${links}` },
                { keys: ['F7'], action: 'Create a folder' },
                { keys: ['F8', 'Del'], action: `Delete (local files are moved to the ${trash})` },
                { keys: ['Shift+F8', 'Shift+Del'], action: 'Delete permanently' },
                { keys: ['Alt+F8'], action: 'Delete by filter' },
                { keys: ['Shift+F1'], action: 'Create an archive from the selected items' },
                { keys: ['Alt+F7'], action: 'Find files by name and text' },
                { keys: [`${cmd}+A`], action: 'Attributes and times of the selected items (local files only)' },
            ],
        },
        {
            label: 'Folder under the cursor (on "..": the current folder)',
            rows: [
                { keys: ['Shift+Enter'], action: `Open it in ${fileManager}` },
                { keys: [`${cmd}+Enter`], action: 'Open it in VS Code' },
                { keys: [`${cmd}+Shift+Enter`], action: 'Open it in a new VS Code window' },
            ],
        },
        {
            label: 'Current folder',
            rows: [
                { keys: [`${cmd}+Shift+T`], action: 'Open a terminal in it' },
                { keys: [`${cmd}+Shift+R`], action: 'Run a command in it' },
            ],
        },
        {
            label: 'File manager',
            rows: [
                { keys: ['F9'], action: 'Settings and this list' },
                { keys: ['F10'], action: 'Running operations: progress, cancel' },
            ],
        },
    ];
}
