// "Run in folder": the predefined commands and the history as stored (src/run.ts), the
// escaping for cmd.exe, and the keys and suggestions of the dialog (media/run.js).
import * as assert from 'assert';
import * as path from 'path';
import {
    addToHistory,
    commandsFromEdited,
    commandsFromStored,
    elevatedArguments,
    escapeForCmd,
    hasAdminRights,
    historyFromStored,
    MAX_RUN_COMMANDS,
    sameCommands,
} from '../../run';

/* eslint-disable @typescript-eslint/no-explicit-any */

// out/test/core -> media
const run = require(path.join(__dirname, '..', '..', '..', 'media', 'run.js'));

const key = (code: string, mods: Record<string, unknown> = {}) => ({
    type: 'keydown',
    code,
    ctrlKey: false,
    shiftKey: false,
    altKey: true,
    metaKey: false,
    ...mods,
});

describe('run in folder (model)', () => {
    describe('predefined commands', () => {
        it('reads the stored list: trimmed, names optional', () => {
            assert.deepStrictEqual(
                commandsFromStored([
                    { command: ' wt -- claude ', name: ' Claude ' },
                    { command: 'explorer .' },
                    { command: 'code .', name: '  ' },
                ]),
                [{ command: 'wt -- claude', name: 'Claude' }, { command: 'explorer .' }, { command: 'code .' }],
            );
        });

        it('skips what is malformed and tolerates any value', () => {
            assert.deepStrictEqual(commandsFromStored([null, 'x', 5, {}, { command: 7 }, { command: '  ' }, { name: 'n' }, { command: 'ok', name: 3 }]), [
                { command: 'ok' },
            ]);
            for (const raw of [undefined, null, 'x', 5, {}, { command: 'a' }]) {
                assert.deepStrictEqual(commandsFromStored(raw), []);
            }
        });

        it('keeps ten at most, one per key', () => {
            assert.strictEqual(MAX_RUN_COMMANDS, 10);
            const many = Array.from({ length: 13 }, (_, i) => ({ command: `c${i}` }));
            assert.deepStrictEqual(
                commandsFromStored(many).map(c => c.command),
                ['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9'],
            );
        });

        it('reads the value of the settings dialog; entries without a command are dropped', () => {
            const current = [{ command: 'old' }];
            const json = JSON.stringify([
                { command: 'b', name: 'Bee' },
                { command: ' ', name: 'dropped' },
                { command: 'a', name: '' },
            ]);
            assert.deepStrictEqual(commandsFromEdited(json, current), [{ command: 'b', name: 'Bee' }, { command: 'a' }]);
            assert.deepStrictEqual(commandsFromEdited('[]', current), []);
        });

        it('keeps the current list if the value is not a list', () => {
            const current = [{ command: 'old' }];
            assert.strictEqual(commandsFromEdited('not json', current), current);
            assert.strictEqual(commandsFromEdited('{"command":"a"}', current), current);
        });

        it('compares lists by command, name and order', () => {
            assert.ok(sameCommands([{ command: 'a', name: 'A' }, { command: 'b' }], [{ command: 'a', name: 'A' }, { command: 'b' }]));
            assert.ok(sameCommands([{ command: 'a' }], [{ command: 'a', name: '' }]));
            assert.ok(!sameCommands([{ command: 'a' }, { command: 'b' }], [{ command: 'b' }, { command: 'a' }]));
            assert.ok(!sameCommands([{ command: 'a' }], [{ command: 'a', name: 'A' }]));
            assert.ok(!sameCommands([{ command: 'a' }], []));
        });
    });

    describe('history', () => {
        it('puts a command first and keeps each one once', () => {
            let h: string[] = [];
            h = addToHistory(h, 'a');
            h = addToHistory(h, 'b');
            h = addToHistory(h, ' c ');
            assert.deepStrictEqual(h, ['c', 'b', 'a']);
            assert.deepStrictEqual(addToHistory(h, 'a'), ['a', 'c', 'b']);
            // Another spelling is another command
            assert.deepStrictEqual(addToHistory(h, 'A'), ['A', 'c', 'b', 'a']);
        });

        it('ignores an empty command and does not change the given list', () => {
            const h = ['a'];
            assert.strictEqual(addToHistory(h, '  '), h);
            addToHistory(h, 'b');
            assert.deepStrictEqual(h, ['a']);
        });

        it('has no limit', () => {
            let h: string[] = [];
            for (let i = 0; i < 2000; i++) {
                h = addToHistory(h, `command ${i}`);
            }
            assert.strictEqual(h.length, 2000);
            assert.strictEqual(h[0], 'command 1999');
            assert.strictEqual(h[1999], 'command 0');
        });

        it('reads the stored list; anything malformed is skipped', () => {
            assert.deepStrictEqual(historyFromStored(['b', ' a ', 5, null, '', 'b', { x: 1 }]), ['b', 'a']);
            for (const raw of [undefined, null, 'x', {}, 7]) {
                assert.deepStrictEqual(historyFromStored(raw), []);
            }
        });
    });

    describe('escapeForCmd', () => {
        it('leaves plain commands alone', () => {
            for (const c of ['wt -- claude', 'code .', '"C:\\Program Files\\x\\y.exe" --flag="a b"', 'echo %USERPROFILE%', '']) {
                assert.strictEqual(escapeForCmd(c), c);
            }
        });

        it('escapes the operators of cmd.exe outside of double quotes', () => {
            assert.strictEqual(escapeForCmd('npm test && pause'), 'npm test ^&^& pause');
            assert.strictEqual(escapeForCmd('dir | more > out.txt < in.txt'), 'dir ^| more ^> out.txt ^< in.txt');
            assert.strictEqual(escapeForCmd('a ^ b'), 'a ^^ b');
        });

        it('leaves them alone inside double quotes', () => {
            assert.strictEqual(escapeForCmd('start "a&b" x&y'), 'start "a&b" x^&y');
            assert.strictEqual(escapeForCmd('"https://x/?a=1&b=2"'), '"https://x/?a=1&b=2"');
            // An unclosed quote lasts to the end, as for cmd.exe
            assert.strictEqual(escapeForCmd('a "b & c'), 'a "b & c');
        });
    });

    describe('run as administrator', () => {
        it('recognizes administrator rights by the integrity level in the output of whoami', () => {
            const row = (sid: string) => `"Mandatory Label\\X","Label","${sid}","Mandatory group, Enabled by default, Enabled group"`;
            const groups = '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Group used for deny only"\r\n';
            assert.strictEqual(hasAdminRights(groups + row('S-1-16-12288')), true, 'high');
            assert.strictEqual(hasAdminRights(groups + row('S-1-16-16384')), true, 'system');
            // An administrator account without the rights in use: medium
            assert.strictEqual(hasAdminRights(groups + row('S-1-16-8192')), false);
            assert.strictEqual(hasAdminRights(groups + row('S-1-16-4096')), false);
            assert.strictEqual(hasAdminRights('"X","Label","S-1-16-122880","Enabled"'), false);
            assert.strictEqual(hasAdminRights(''), false);
        });

        it('the elevated command processor enters the folder first and gives up without it', () => {
            const args = elevatedArguments('wt -- claude', 'C:\\my folder & (1)');
            assert.ok(args.startsWith('/d /s /c "cd /d "C:\\my folder & (1)" || exit 3 & "'), args);
            assert.ok(/\\System32\\cmd\.exe" \/d \/c start "" wt -- claude"$/i.test(args), args);
        });

        it('the command is read by two command processors, so it is escaped twice', () => {
            const tail = (command: string) => elevatedArguments(command, 'C:\\x').split(' start "" ')[1];
            assert.strictEqual(tail('npm test && pause'), 'npm test ^^^&^^^& pause"');
            assert.strictEqual(tail('a > b'), 'a ^^^> b"');
            assert.strictEqual(tail('echo "a&b" | more'), 'echo "a&b" ^^^| more"');
            assert.strictEqual(tail('a ^ b'), 'a ^^^^ b"');
        });
    });
});

describe('run in folder (webview helpers)', () => {
    describe('keys of the predefined commands', () => {
        it('the commands are on 1...9, then 0', () => {
            assert.deepStrictEqual(
                [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(i => run.keyOf(i)),
                [1, 2, 3, 4, 5, 6, 7, 8, 9, 0],
            );
        });

        it('Alt+digit gives the index of the command, by key position', () => {
            assert.strictEqual(run.presetIndex(key('Digit1')), 0);
            assert.strictEqual(run.presetIndex(key('Digit2')), 1);
            assert.strictEqual(run.presetIndex(key('Digit9')), 8);
            assert.strictEqual(run.presetIndex(key('Digit0')), 9);
            for (let i = 0; i < 10; i++) {
                assert.strictEqual(run.presetIndex(key(`Digit${run.keyOf(i)}`)), i);
            }
        });

        it('other keys and modifiers are not one', () => {
            assert.strictEqual(run.presetIndex(key('Digit1', { altKey: false })), undefined);
            // AltGr arrives as Ctrl+Alt and types characters on the digit keys of some layouts
            assert.strictEqual(run.presetIndex(key('Digit7', { ctrlKey: true })), undefined);
            assert.strictEqual(run.presetIndex(key('Digit1', { shiftKey: true })), undefined);
            assert.strictEqual(run.presetIndex(key('Digit1', { metaKey: true })), undefined);
            assert.strictEqual(run.presetIndex(key('Numpad1')), undefined);
            assert.strictEqual(run.presetIndex(key('KeyA')), undefined);
            assert.strictEqual(run.presetIndex(key('F1')), undefined);
            assert.strictEqual(run.presetIndex(key('Digit1', { type: 'keyup' })), undefined);
        });
    });

    describe('suggestions', () => {
        const history = ['wt -- claude', 'git status', 'WT -d . pwsh', 'code .', 'wt', 'git stash'];

        it('finds the commands starting with the typed text, most recent first', () => {
            assert.deepStrictEqual(run.suggest(history, 'git'), ['git status', 'git stash']);
            assert.deepStrictEqual(run.suggest(history, 'git sta'), ['git status', 'git stash']);
            assert.deepStrictEqual(run.suggest(history, 'git stat'), ['git status']);
            assert.deepStrictEqual(run.suggest(history, 'c'), ['code .']);
        });

        it('ignores case', () => {
            assert.deepStrictEqual(run.suggest(history, 'W'), ['wt -- claude', 'WT -d . pwsh', 'wt']);
            assert.deepStrictEqual(run.suggest(history, 'wt -D'), ['WT -d . pwsh']);
        });

        it('matches at the start only', () => {
            assert.deepStrictEqual(run.suggest(history, 'claude'), []);
            assert.deepStrictEqual(run.suggest(history, 'status'), []);
            assert.deepStrictEqual(run.suggest(history, 'x'), []);
        });

        it('leaves out the typed text itself, but not another spelling of it', () => {
            assert.deepStrictEqual(run.suggest(history, 'wt'), ['wt -- claude', 'WT -d . pwsh']);
            assert.deepStrictEqual(run.suggest(history, 'WT'), ['wt -- claude', 'WT -d . pwsh', 'wt']);
            assert.deepStrictEqual(run.suggest(history, 'code .'), []);
        });

        it('a trailing space is part of the text, leading spaces are not', () => {
            assert.deepStrictEqual(run.suggest(history, 'wt '), ['wt -- claude', 'WT -d . pwsh']);
            assert.deepStrictEqual(run.suggest(history, '  git'), ['git status', 'git stash']);
        });

        it('without text it gives the whole history', () => {
            assert.deepStrictEqual(run.suggest(history, ''), history);
            assert.deepStrictEqual(run.suggest([], ''), []);
        });

        it('stops at the limit', () => {
            assert.deepStrictEqual(run.suggest(history, '', 2), ['wt -- claude', 'git status']);
            assert.deepStrictEqual(run.suggest(history, 'g', 1), ['git status']);
            assert.deepStrictEqual(run.suggest(history, 'g', 0), []);
        });
    });
});
