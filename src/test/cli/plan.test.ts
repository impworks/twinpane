// Pure functions of src/archive/cli.ts: planUpdate, parseLocalTime, errorText.
import * as assert from 'assert';
import { errorText, parseLocalTime, planUpdate } from '../../archive/cli';
import type { ArchiveItem, ArchiveReader, EntryWriteOptions, WriteItem } from '../../archive/types';

const file = (p: string, extra: Partial<ArchiveItem> = {}): ArchiveItem => ({
    path: p,
    dir: false,
    size: 1,
    mtime: 0,
    encrypted: false,
    ...extra,
});
const folder = (p: string): ArchiveItem => ({ path: p, dir: true, size: 0, mtime: 0, encrypted: false });

const reader = (items: ArchiveItem[]): ArchiveReader => ({
    items,
    read: async () => Buffer.alloc(0),
});

const keep = (item: ArchiveItem, p = item.path): WriteItem => ({ kind: 'keep', path: p, item });
const dir = (p: string, mtime = 0): WriteItem => ({ kind: 'dir', path: p, mtime });
const add = (p: string, options: Partial<EntryWriteOptions> = {}): WriteItem => ({
    kind: 'new',
    path: p,
    mtime: 1000,
    data: async () => Buffer.from(p),
    options: { compression: 'normal', encrypt: false, ...options },
});

const TMP = /^(.*)\.~tp[0-9a-f]{8}$/;

describe('cli planUpdate', () => {
    describe('without a source archive', () => {
        it('returns an empty plan for no items', () => {
            const plan = planUpdate([], undefined);
            assert.deepStrictEqual(plan, { deleteFirst: [], renames: [], deleteLate: [], renamesBack: [], groups: [] });
        });

        it('puts all new files with the same options into one group, in order', () => {
            const plan = planUpdate([add('a.txt'), add('d/b.txt'), add('c.txt')], undefined);
            assert.strictEqual(plan.groups.length, 1);
            assert.deepStrictEqual(
                plan.groups[0].files.map(f => f.path),
                ['a.txt', 'd/b.txt', 'c.txt'],
            );
            assert.strictEqual(plan.groups[0].compression, 'normal');
            assert.strictEqual(plan.groups[0].password, undefined);
            assert.deepStrictEqual(plan.groups[0].dirs, []);
            assert.deepStrictEqual(plan.deleteFirst, []);
            assert.deepStrictEqual(plan.renames, []);
        });

        it('groups by compression level and by password', () => {
            const plan = planUpdate(
                [
                    add('a', { compression: 'store' }),
                    add('b', { compression: 'best' }),
                    add('c', { compression: 'store' }),
                    add('d', { compression: 'store', encrypt: true, password: 'x' }),
                    add('e', { compression: 'store', encrypt: true, password: 'y' }),
                    add('f', { compression: 'store', encrypt: true, password: 'x' }),
                ],
                undefined,
            );
            const summary = plan.groups.map(g => [g.compression, g.password, g.files.map(f => f.path)]);
            assert.deepStrictEqual(summary, [
                ['store', undefined, ['a', 'c']],
                ['best', undefined, ['b']],
                ['store', 'x', ['d', 'f']],
                ['store', 'y', ['e']],
            ]);
        });

        it('ignores the password of entries that are not to be encrypted', () => {
            const plan = planUpdate([add('a', { password: 'secret' }), add('b')], undefined);
            assert.strictEqual(plan.groups.length, 1);
            assert.strictEqual(plan.groups[0].password, undefined);
            assert.strictEqual(plan.groups[0].files.length, 2);
        });

        it('encrypt without a password groups like an unencrypted entry', () => {
            const plan = planUpdate([add('a', { encrypt: true })], undefined);
            assert.strictEqual(plan.groups.length, 1);
            assert.strictEqual(plan.groups[0].password, undefined);
        });

        it('adds empty folders to the first group', () => {
            const plan = planUpdate([add('a', { compression: 'best' }), add('b', { compression: 'store' }), dir('empty', 5)], undefined);
            assert.strictEqual(plan.groups.length, 2);
            assert.deepStrictEqual(plan.groups[0].dirs, [{ kind: 'dir', path: 'empty', mtime: 5 }]);
            assert.deepStrictEqual(plan.groups[1].dirs, []);
        });

        it('creates a "normal" group without password for empty folders alone', () => {
            const plan = planUpdate([dir('x'), dir('x/y'), dir('z')], undefined);
            assert.strictEqual(plan.groups.length, 1);
            assert.strictEqual(plan.groups[0].compression, 'normal');
            assert.strictEqual(plan.groups[0].password, undefined);
            assert.deepStrictEqual(plan.groups[0].files, []);
            // "x" contains "x/y", so only the leaves need entries
            assert.deepStrictEqual(
                plan.groups[0].dirs.map(d => d.path),
                ['x/y', 'z'],
            );
        });

        it('does not add folders that exist through their content', () => {
            const plan = planUpdate([dir('a'), dir('a/b'), add('a/b/c.txt'), dir('d'), add('d/e.txt')], undefined);
            assert.deepStrictEqual(plan.groups[0].dirs, []);
        });

        it('a file deep inside makes all its ancestors non-empty', () => {
            const plan = planUpdate([dir('a'), dir('a/b'), dir('a/b/c'), add('a/b/c/d/e.txt')], undefined);
            assert.deepStrictEqual(plan.groups[0].dirs, []);
        });

        it('a folder whose name is only a prefix of another path is still empty', () => {
            const plan = planUpdate([dir('ab'), add('abc/x.txt')], undefined);
            assert.deepStrictEqual(
                plan.groups[0].dirs.map(d => d.path),
                ['ab'],
            );
        });
    });

    describe('with a source archive', () => {
        it('returns an empty plan when everything is kept unchanged', () => {
            const a = file('a.txt');
            const d = folder('d');
            const b = file('d/b.txt');
            const plan = planUpdate([keep(a), dir('d'), keep(b)], reader([a, d, b]));
            assert.deepStrictEqual(plan, { deleteFirst: [], renames: [], deleteLate: [], renamesBack: [], groups: [] });
        });

        it('deletes files that are not kept', () => {
            const a = file('a.txt');
            const b = file('b.txt');
            const c = file('c.txt');
            const plan = planUpdate([keep(b)], reader([a, b, c]));
            assert.deepStrictEqual(plan.deleteFirst, ['a.txt', 'c.txt']);
            assert.deepStrictEqual(plan.deleteLate, []);
            assert.deepStrictEqual(plan.groups, []);
        });

        it('identifies kept items by object, not by path', () => {
            const a = file('a.txt');
            // Same path but another object: the original is deleted
            const plan = planUpdate([keep(file('a.txt'))], reader([a]));
            assert.deepStrictEqual(plan.deleteFirst, ['a.txt']);
        });

        it('deletes everything when the new content is empty', () => {
            const items = [folder('d'), file('d/x'), file('y'), folder('e')];
            const plan = planUpdate([], reader(items));
            assert.deepStrictEqual(plan.deleteFirst, ['d/x', 'y', 'd', 'e']);
            assert.deepStrictEqual(plan.groups, []);
        });

        it('deletes folders that are no longer present, files first', () => {
            const d = folder('d');
            const x = file('d/x');
            const y = file('y');
            const plan = planUpdate([keep(y)], reader([d, x, y]));
            assert.deepStrictEqual(plan.deleteFirst, ['d/x', 'd']);
        });

        it('keeps source folders that are still there as "dir" items', () => {
            const d = folder('d');
            const e = folder('e');
            const plan = planUpdate([dir('d'), dir('e')], reader([d, e]));
            assert.deepStrictEqual(plan.deleteFirst, []);
            // Existing folders get no new entry
            assert.deepStrictEqual(plan.groups, []);
        });

        it('replaces a file: the old entry is deleted and the new one added', () => {
            const a = file('a.txt');
            const plan = planUpdate([add('a.txt')], reader([a]));
            assert.deepStrictEqual(plan.deleteFirst, ['a.txt']);
            assert.strictEqual(plan.groups.length, 1);
            assert.deepStrictEqual(
                plan.groups[0].files.map(f => f.path),
                ['a.txt'],
            );
        });

        it('renames kept items whose path changed', () => {
            const a = file('a.txt');
            const b = file('b.txt');
            const plan = planUpdate([keep(a, 'renamed.txt'), keep(b)], reader([a, b]));
            assert.deepStrictEqual(plan.renames, [['a.txt', 'renamed.txt']]);
            assert.deepStrictEqual(plan.deleteFirst, []);
            assert.deepStrictEqual(plan.renamesBack, []);
        });

        it('moves a file into a new folder without an entry for the folder', () => {
            const a = file('a.txt');
            const plan = planUpdate([dir('new'), keep(a, 'new/a.txt')], reader([a]));
            assert.deepStrictEqual(plan.renames, [['a.txt', 'new/a.txt']]);
            assert.deepStrictEqual(plan.groups, []);
        });

        it('renaming a folder deletes the old folder entry after the renames', () => {
            const d = folder('d');
            const x = file('d/x.txt');
            const sub = folder('d/sub');
            const y = file('d/sub/y.txt');
            const plan = planUpdate(
                [dir('e'), keep(x, 'e/x.txt'), dir('e/sub'), keep(y, 'e/sub/y.txt')],
                reader([d, x, sub, y]),
            );
            assert.deepStrictEqual(plan.deleteFirst, []);
            assert.deepStrictEqual(plan.renames, [
                ['d/x.txt', 'e/x.txt'],
                ['d/sub/y.txt', 'e/sub/y.txt'],
            ]);
            assert.deepStrictEqual(plan.deleteLate, ['d', 'd/sub']);
            assert.deepStrictEqual(plan.renamesBack, []);
            assert.deepStrictEqual(plan.groups, []);
        });

        it('only folders that contain a rename source are deleted late', () => {
            const d = folder('d');
            const x = file('d/x');
            const e = folder('e');
            const plan = planUpdate([keep(x, 'x')], reader([d, x, e]));
            assert.deepStrictEqual(plan.deleteLate, ['d']);
            assert.deepStrictEqual(plan.deleteFirst, ['e']);
        });

        it('a folder whose name is a prefix of a rename source is not "inside"', () => {
            const d = folder('d');
            const x = file('dx/a');
            const plan = planUpdate([keep(x, 'b')], reader([d, x]));
            assert.deepStrictEqual(plan.deleteLate, []);
            assert.deepStrictEqual(plan.deleteFirst, ['d']);
        });

        it('swapping two names goes through temporary names', () => {
            const a = file('a');
            const b = file('b');
            const plan = planUpdate([keep(a, 'b'), keep(b, 'a')], reader([a, b]));
            assert.strictEqual(plan.renames.length, 2);
            const [[f1, t1], [f2, t2]] = plan.renames;
            assert.strictEqual(f1, 'a');
            assert.strictEqual(f2, 'b');
            assert.strictEqual(TMP.exec(t1)?.[1], 'b');
            assert.strictEqual(TMP.exec(t2)?.[1], 'a');
            assert.deepStrictEqual(plan.renamesBack, [
                [t1, 'b'],
                [t2, 'a'],
            ]);
            assert.deepStrictEqual(plan.deleteFirst, []);
        });

        it('uses one random tag per plan, different between plans', () => {
            const a = file('a');
            const b = file('b');
            const p1 = planUpdate([keep(a, 'b'), keep(b, 'a')], reader([a, b]));
            const p2 = planUpdate([keep(a, 'b'), keep(b, 'a')], reader([a, b]));
            const tag = (s: string) => /\.~tp([0-9a-f]{8})$/.exec(s)![1];
            assert.strictEqual(tag(p1.renames[0][1]), tag(p1.renames[1][1]));
            assert.notStrictEqual(tag(p1.renames[0][1]), tag(p2.renames[0][1]));
        });

        it('a rename chain only uses a temporary name where the target is still taken', () => {
            const a = file('a');
            const b = file('b');
            // a -> b while b -> c: b is still taken when a is renamed
            const plan = planUpdate([keep(a, 'b'), keep(b, 'c')], reader([a, b]));
            assert.strictEqual(plan.renames[0][0], 'a');
            assert.strictEqual(TMP.exec(plan.renames[0][1])?.[1], 'b');
            assert.deepStrictEqual(plan.renames[1], ['b', 'c']);
            assert.deepStrictEqual(plan.renamesBack, [[plan.renames[0][1], 'b']]);
        });

        it('a rename onto the name of a folder that is deleted late uses a temporary name', () => {
            const d = folder('d');
            const x = file('d/x');
            // The file d/x becomes "d": the folder d still exists while renaming
            const plan = planUpdate([keep(x, 'd')], reader([d, x]));
            assert.deepStrictEqual(plan.deleteLate, ['d']);
            assert.strictEqual(plan.renames.length, 1);
            assert.strictEqual(plan.renames[0][0], 'd/x');
            assert.strictEqual(TMP.exec(plan.renames[0][1])?.[1], 'd');
            assert.deepStrictEqual(plan.renamesBack, [[plan.renames[0][1], 'd']]);
        });

        it('a rename onto the name of a file that is deleted first is direct', () => {
            const a = file('a');
            const b = file('b');
            const plan = planUpdate([keep(a, 'b')], reader([a, b]));
            assert.deepStrictEqual(plan.deleteFirst, ['b']);
            assert.deepStrictEqual(plan.renames, [['a', 'b']]);
            assert.deepStrictEqual(plan.renamesBack, []);
        });

        it('rename plus a new file under the old name', () => {
            const a = file('a');
            const plan = planUpdate([keep(a, 'b'), add('a')], reader([a]));
            assert.deepStrictEqual(plan.deleteFirst, []);
            assert.deepStrictEqual(plan.renames, [['a', 'b']]);
            assert.deepStrictEqual(
                plan.groups[0].files.map(f => f.path),
                ['a'],
            );
        });

        it('combines deletes, renames, new files and empty folders', () => {
            const d = folder('d');
            const x = file('d/x');
            const y = file('y');
            const z = file('z');
            const old = folder('old');
            const plan = planUpdate(
                [dir('d'), keep(x), keep(y, 'd/y'), add('n1', { compression: 'best' }), dir('empty'), dir('old')],
                reader([d, x, y, z, old]),
            );
            assert.deepStrictEqual(plan.deleteFirst, ['z']);
            assert.deepStrictEqual(plan.renames, [['y', 'd/y']]);
            assert.deepStrictEqual(plan.deleteLate, []);
            assert.strictEqual(plan.groups.length, 1);
            assert.strictEqual(plan.groups[0].compression, 'best');
            assert.deepStrictEqual(
                plan.groups[0].dirs.map(i => i.path),
                ['empty'],
            );
        });

        it('a source folder that becomes empty is not re-added', () => {
            const d = folder('d');
            const x = file('d/x');
            const plan = planUpdate([dir('d')], reader([d, x]));
            assert.deepStrictEqual(plan.deleteFirst, ['d/x']);
            assert.deepStrictEqual(plan.groups, []);
        });

        it('a folder that exists only implicitly in the source gets an entry when it becomes empty', () => {
            // Archives may hold "d/x" without an entry for "d"
            const x = file('d/x');
            const plan = planUpdate([dir('d')], reader([x]));
            assert.deepStrictEqual(plan.deleteFirst, ['d/x']);
            assert.strictEqual(plan.groups.length, 1);
            assert.deepStrictEqual(
                plan.groups[0].dirs.map(i => i.path),
                ['d'],
            );
        });
    });
});

describe('cli parseLocalTime', () => {
    it('parses 7-Zip times with 7 fraction digits (local time)', () => {
        assert.strictEqual(parseLocalTime('2026-11-30 14:03:18.6925373'), new Date(2026, 10, 30, 14, 3, 18, 692).getTime());
    });
    it('parses RAR times with a comma and 9 fraction digits', () => {
        assert.strictEqual(parseLocalTime('2026-11-30 14:03:18,123456789'), new Date(2026, 10, 30, 14, 3, 18, 123).getTime());
    });
    it('pads short fractions', () => {
        assert.strictEqual(parseLocalTime('2020-01-02 03:04:05.5'), new Date(2020, 0, 2, 3, 4, 5, 500).getTime());
        assert.strictEqual(parseLocalTime('2020-01-02 03:04:05.05'), new Date(2020, 0, 2, 3, 4, 5, 50).getTime());
        assert.strictEqual(parseLocalTime('2020-01-02 03:04:05.007'), new Date(2020, 0, 2, 3, 4, 5, 7).getTime());
    });
    it('rounds every millisecond value down exactly', () => {
        for (let i = 0; i < 1000; i++) {
            const frac = String(i).padStart(3, '0') + '9999';
            assert.strictEqual(parseLocalTime(`2020-01-02 03:04:05.${frac}`), new Date(2020, 0, 2, 3, 4, 5, i).getTime(), frac);
        }
    });
    it('accepts times without fraction and without seconds', () => {
        assert.strictEqual(parseLocalTime('2021-06-07 08:09:10'), new Date(2021, 5, 7, 8, 9, 10).getTime());
        assert.strictEqual(parseLocalTime('2021-06-07 08:09'), new Date(2021, 5, 7, 8, 9, 0).getTime());
    });
    it('accepts a "T" between date and time', () => {
        assert.strictEqual(parseLocalTime('2021-06-07T08:09:10'), new Date(2021, 5, 7, 8, 9, 10).getTime());
    });
    it('finds the time inside a longer text', () => {
        assert.strictEqual(parseLocalTime('mtime: 2021-06-07 08:09:10,5 extra'), new Date(2021, 5, 7, 8, 9, 10, 500).getTime());
    });
    it('returns 0 for undefined, empty and unparsable values', () => {
        assert.strictEqual(parseLocalTime(undefined), 0);
        assert.strictEqual(parseLocalTime(''), 0);
        assert.strictEqual(parseLocalTime('yesterday'), 0);
        assert.strictEqual(parseLocalTime('2021-6-7 08:09:10'), 0);
        assert.strictEqual(parseLocalTime('2021-06-07'), 0);
        assert.strictEqual(parseLocalTime('30.11.2026 14:03'), 0);
    });
});

describe('cli errorText', () => {
    it('returns an empty string for no output', () => {
        assert.strictEqual(errorText(), '');
        assert.strictEqual(errorText(''), '');
        assert.strictEqual(errorText('', '\r\n\n  \n'), '');
    });
    it('trims lines and joins them with spaces', () => {
        assert.strictEqual(errorText('  first  \r\n\r\n second\n'), 'first second');
    });
    it('keeps only the last four meaningful lines', () => {
        assert.strictEqual(errorText('1\n2\n3\n4\n5\n6'), '3 4 5 6');
    });
    it('joins several outputs in order', () => {
        assert.strictEqual(errorText('err1\nerr2', 'out1'), 'err1 err2 out1');
    });
    it('drops the banners, copyright, scanning and archive property lines', () => {
        const text = [
            '',
            '7-Zip 26.06 (x64) : Copyright (c) 1999-2026 Igor Pavlov : 2026-11-06',
            'Copyright (c) 1993-2024 Alexander Roshal',
            'RAR 7.01   x64',
            'UNRAR 7.01 freeware',
            'Scanning the drive for archives:',
            'Open archive: x.7z',
            'Path = x.7z',
            'Type = 7z',
            '----------',
            'ERROR: x.7z : Cannot open the file as archive',
        ].join('\n');
        assert.strictEqual(errorText(text), 'ERROR: x.7z : Cannot open the file as archive');
    });
    it('filters case-insensitively, but only at the start of a line', () => {
        assert.strictEqual(errorText('scanning\nSCANNING x\nthe path = x'), 'the path = x');
    });
    it('keeps lines that only look similar to a banner', () => {
        // "7-Zip" without a version number is not a banner
        assert.strictEqual(errorText('7-Zip cannot open'), '7-Zip cannot open');
        assert.strictEqual(errorText('RAR: failed'), 'RAR: failed');
    });
});
