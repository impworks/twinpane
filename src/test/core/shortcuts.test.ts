import * as assert from 'assert';
import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';
import {
    emptySlots,
    fromEdited,
    fromStored,
    isSlot,
    parseShortcutPath,
    sameSlots,
    shortcutLabel,
    shortcutPath,
    SLOTS,
    toEdited,
    toStored,
} from '../../shortcuts';
import { archiveUri } from '../../archive/uri';

const isWin = process.platform === 'win32';
const abs = (...parts: string[]) => path.join(isWin ? 'C:\\' : '/', ...parts);

describe('folder shortcuts (model)', () => {
    it('has ten slots in keyboard order', () => {
        assert.deepStrictEqual([...SLOTS], [1, 2, 3, 4, 5, 6, 7, 8, 9, 0]);
        assert.ok(isSlot(0) && isSlot(9));
        assert.ok(!isSlot(10) && !isSlot(-1) && !isSlot(1.5) && !isSlot('1'));
        assert.strictEqual(emptySlots().length, 10);
    });

    describe('stored value', () => {
        it('round-trips through toStored / fromStored, without empty slots', () => {
            const slots = emptySlots();
            slots[1] = [{ uri: vscode.Uri.file(abs('a')) }, { uri: vscode.Uri.file(abs('b')), name: 'Bee' }];
            slots[0] = [{ uri: archiveUri(vscode.Uri.file(abs('x.zip')), '/inner') }];
            const stored = toStored(slots);
            assert.deepStrictEqual(Object.keys(stored).sort(), ['0', '1']);
            assert.strictEqual(stored['1'][0].name, undefined);
            assert.ok(!('name' in stored['1'][0]), 'no name key without a name');
            const back = fromStored(JSON.parse(JSON.stringify(stored)));
            assert.ok(sameSlots(back, slots));
            assert.strictEqual(back[1][1].name, 'Bee');
            assert.strictEqual(back[0][0].uri.toString(), slots[0][0].uri.toString());
        });

        it('skips malformed data', () => {
            assert.ok(sameSlots(fromStored(undefined), emptySlots()));
            assert.ok(sameSlots(fromStored('nonsense'), emptySlots()));
            const slots = fromStored({
                '1': [{ uri: vscode.Uri.file(abs('ok')).toString(), name: '  ' }, { name: 'no uri' }, null, { uri: 5 }],
                '12': [{ uri: vscode.Uri.file(abs('x')).toString() }],
                x: [{ uri: vscode.Uri.file(abs('y')).toString() }],
                '2': 'not a list',
            });
            assert.strictEqual(slots[1].length, 1);
            assert.strictEqual(slots[1][0].name, undefined, 'blank name dropped');
            assert.strictEqual(slots.flat().length, 1);
        });
    });

    describe('paths', () => {
        const base = vscode.Uri.file(abs('base'));

        it('label is the name, otherwise the path', () => {
            const uri = vscode.Uri.file(abs('some', 'folder'));
            assert.strictEqual(shortcutLabel({ uri, name: 'Work' }), 'Work');
            assert.strictEqual(shortcutLabel({ uri }), uri.fsPath);
        });

        it('parses local paths, relative ones against the base', () => {
            const p = abs('one', 'two');
            assert.strictEqual(parseShortcutPath(`  ${p}  `, base).fsPath, vscode.Uri.file(p).fsPath);
            assert.strictEqual(parseShortcutPath('rel', base).fsPath, path.join(base.fsPath, 'rel'));
        });

        it('reads back the path of a folder inside an archive, also nested', () => {
            const zip = vscode.Uri.file(abs('dir', 'x.zip'));
            const inner = archiveUri(zip, '/a/b');
            assert.strictEqual(parseShortcutPath(shortcutPath(inner), base).toString(), inner.toString());
            // As shown in the path bar: with a trailing slash
            assert.strictEqual(parseShortcutPath(shortcutPath(inner) + '/', base).toString(), inner.toString());
            const root = archiveUri(zip, '/');
            assert.strictEqual(parseShortcutPath(shortcutPath(root), base).toString(), root.toString());
            const nested = archiveUri(archiveUri(zip, '/in.tar'), '/deep');
            assert.strictEqual(parseShortcutPath(shortcutPath(nested), base).toString(), nested.toString());
        });

        it('keeps URIs of other schemes', () => {
            const u = 'sftp://host/home/me';
            assert.strictEqual(parseShortcutPath(u, base).toString(), vscode.Uri.parse(u).toString());
        });
    });

    describe('settings dialog value', () => {
        const base = vscode.Uri.file(os.tmpdir());

        it('toEdited lists all slots in keyboard order with paths and names', () => {
            const slots = emptySlots();
            slots[3] = [{ uri: vscode.Uri.file(abs('p')), name: 'P' }, { uri: vscode.Uri.file(abs('q')) }];
            const edited = toEdited(slots);
            assert.deepStrictEqual(
                edited.map(e => e.slot),
                [1, 2, 3, 4, 5, 6, 7, 8, 9, 0],
            );
            assert.deepStrictEqual(edited[2].items, [
                { path: vscode.Uri.file(abs('p')).fsPath, name: 'P' },
                { path: vscode.Uri.file(abs('q')).fsPath, name: '' },
            ]);
        });

        it('fromEdited replaces the edited slots, drops items without a path, keeps order', () => {
            const current = emptySlots();
            current[5] = [{ uri: vscode.Uri.file(abs('kept')) }];
            current[1] = [{ uri: vscode.Uri.file(abs('old')) }];
            const json = JSON.stringify([
                {
                    slot: 1,
                    items: [
                        { path: abs('second'), name: ' Second ' },
                        { path: '   ', name: 'empty' },
                        { path: abs('first'), name: '' },
                    ],
                },
                { slot: 42, items: [{ path: abs('bad') }] },
            ]);
            const next = fromEdited(json, base, current);
            assert.deepStrictEqual(
                next[1].map(s => [s.uri.fsPath, s.name]),
                [
                    [vscode.Uri.file(abs('second')).fsPath, 'Second'],
                    [vscode.Uri.file(abs('first')).fsPath, undefined],
                ],
            );
            assert.strictEqual(next[5][0].uri.fsPath, vscode.Uri.file(abs('kept')).fsPath, 'slot not in the value');
            assert.strictEqual(current[1][0].uri.fsPath, vscode.Uri.file(abs('old')).fsPath, 'input unchanged');
        });

        it('fromEdited ignores a value that is not a list', () => {
            const current = emptySlots();
            current[2] = [{ uri: vscode.Uri.file(abs('x')) }];
            assert.strictEqual(fromEdited('not json', base, current), current);
            assert.strictEqual(fromEdited('{"a":1}', base, current), current);
        });

        it('sameSlots compares paths and names', () => {
            const a = emptySlots();
            const b = emptySlots();
            a[1] = [{ uri: vscode.Uri.file(abs('x')) }];
            b[1] = [{ uri: vscode.Uri.file(abs('x')), name: 'X' }];
            assert.ok(!sameSlots(a, b));
            b[1][0].name = undefined;
            assert.ok(sameSlots(a, b));
        });
    });
});
