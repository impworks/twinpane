// The key list of the "Help" tab in the settings (src/keys.ts), checked against the
// keybindings in package.json.
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { keyHelp } from '../../keys';

interface Keybinding {
    command: string;
    key: string;
    mac?: string;
}

// out/test/core -> package.json
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf8'));
const bindings: Keybinding[] = manifest.contributes.keybindings;

const NAMES: Record<string, string> = {
    ctrl: 'Ctrl',
    cmd: 'Cmd',
    shift: 'Shift',
    alt: 'Alt',
    delete: 'Del',
    pageup: 'PgUp',
    pagedown: 'PgDn',
    enter: 'Enter',
    up: 'Up',
};

/** A key of package.json as the help writes it: "ctrl+shift+enter" -> "Ctrl+Shift+Enter". */
function label(key: string): string {
    return key
        .split('+')
        .map(part => NAMES[part] ?? part.toUpperCase())
        .join('+');
}

const allKeys = (platform: NodeJS.Platform) =>
    keyHelp(platform)
        .flatMap(g => g.rows)
        .flatMap(r => r.keys);

describe('keys (help tab of the settings)', () => {
    it('writes the keys of package.json like the help does', () => {
        assert.strictEqual(label('f4'), 'F4');
        assert.strictEqual(label('shift+delete'), 'Shift+Del');
        assert.strictEqual(label('ctrl+pagedown'), 'Ctrl+PgDn');
        assert.strictEqual(label('cmd+shift+enter'), 'Cmd+Shift+Enter');
    });

    it('lists every keybinding of package.json', () => {
        // twinPane.panelKey only keeps VS Code from handling keys of the webview
        const commands = bindings.filter(b => b.command !== 'twinPane.panelKey');
        assert.ok(commands.length > 20, 'keybindings found');
        const keys = new Set(allKeys('win32'));
        for (const b of commands) {
            assert.ok(keys.has(label(b.key)), `${label(b.key)} (${b.command}) is in the help`);
        }
    });

    it('shows the Cmd keys of macOS there, and Ctrl elsewhere', () => {
        const withMac = bindings.filter(b => b.mac);
        assert.ok(withMac.length > 0);
        const mac = new Set(allKeys('darwin'));
        const linux = new Set(allKeys('linux'));
        for (const b of withMac) {
            assert.ok(mac.has(label(b.mac!)), `${label(b.mac!)} on macOS`);
            assert.ok(!mac.has(label(b.key)), `${label(b.key)} is not shown on macOS`);
            assert.ok(linux.has(label(b.key)), `${label(b.key)} on Linux`);
        }
        // Keybindings without a "mac" key are the same everywhere
        assert.ok(mac.has('Ctrl+R'));
        assert.ok(mac.has('Ctrl+PgDn'));
    });

    it('lists the keys of the webview: view, folder shortcuts, selection', () => {
        const keys = new Set(allKeys('win32'));
        for (const k of ['Left Ctrl+1', 'Left Ctrl+2', 'Right Ctrl+1...9, 0', 'Left Ctrl+Shift+1...9, 0', 'Tab', 'Insert', 'Numpad +', 'Esc']) {
            assert.ok(keys.has(k), k);
        }
    });

    it('has no key twice and no empty entry', () => {
        for (const platform of ['win32', 'darwin', 'linux'] as const) {
            const groups = keyHelp(platform);
            const keys = groups.flatMap(g => g.rows).flatMap(r => r.keys);
            assert.strictEqual(new Set(keys).size, keys.length, `no duplicates on ${platform}`);
            for (const g of groups) {
                assert.ok(g.label && g.rows.length, 'a group has a label and rows');
                for (const r of g.rows) {
                    assert.ok(r.keys.length && r.keys.every(Boolean) && r.action, `row of ${r.keys.join(', ')}`);
                }
            }
        }
    });

    it('names the things of the platform', () => {
        const actions = (platform: NodeJS.Platform) =>
            keyHelp(platform)
                .flatMap(g => g.rows)
                .map(r => r.action)
                .join('\n');
        assert.ok(/Recycle Bin/.test(actions('win32')) && /File Explorer/.test(actions('win32')) && /junctions/.test(actions('win32')));
        assert.ok(/Trash/.test(actions('darwin')) && /Finder/.test(actions('darwin')) && !/junctions/.test(actions('darwin')));
        assert.ok(/Trash/.test(actions('linux')) && !/Recycle Bin|Finder|File Explorer/.test(actions('linux')));
    });
});
