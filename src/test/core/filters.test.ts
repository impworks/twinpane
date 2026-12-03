import * as assert from 'assert';
import {
    compileFilter,
    compileNameMask,
    dateRange,
    FileFilter,
    filterNameProblem,
    filtersFromStored,
    filtersToStored,
    ItemInfo,
    ItemMatcher,
    parseSelection,
    sizeText,
    sortFilters,
} from '../../filters';
import { parseDate } from '../../util';

function filter(props: Partial<FileFilter> = {}): FileFilter {
    return { id: props.name ?? 'f', name: 'f', files: true, dirs: true, mask: '', dateKind: 'write', attrs: {}, ...props };
}

const file = (name: string, props: Partial<ItemInfo> = {}): ItemInfo => ({ name, dir: false, size: 100, times: {}, ...props });
const dir = (name: string, props: Partial<ItemInfo> = {}): ItemInfo => ({ name, dir: true, times: {}, ...props });
const at = (text: string) => parseDate(text)!;

describe('filters (model)', () => {
    describe('name masks', () => {
        it('treats * and ? as placeholders and everything else literally', () => {
            const m = compileNameMask('foo.??r');
            assert.ok(m('foo.bar'));
            assert.ok(!m('foo.ba'));
            assert.ok(!m('fooxbar'), '"." is literal');
            const literal = compileNameMask('a+b(1)[x]$');
            assert.ok(literal('a+b(1)[x]$'));
            assert.ok(!literal('aab(1)x$'));
        });

        it('matches the whole name, case-insensitively', () => {
            const m = compileNameMask('bin');
            assert.ok(m('bin'));
            assert.ok(m('BIN'));
            assert.ok(!m('bin2'), 'no substring match');
            assert.ok(!m('robin'));
        });

        it('splits on semicolons and ignores empty parts', () => {
            const m = compileNameMask(' *.tmp ; ;*.bak ');
            assert.ok(m('x.tmp'));
            assert.ok(m('y.BAK'));
            assert.ok(!m('z.txt'));
            assert.ok(compileNameMask('')('anything'));
            assert.ok(compileNameMask(' ; ')('anything'));
        });

        it('lets * match no characters and dots', () => {
            const m = compileNameMask('*.*');
            assert.ok(m('a.b.c'));
            assert.ok(m('.x'));
            assert.ok(!m('noext'), '"." is required by the mask');
        });
    });

    describe('one filter', () => {
        it('only matches the kinds it applies to', () => {
            assert.ok(!compileFilter(filter({ dirs: false }))(dir('d')));
            assert.ok(compileFilter(filter({ dirs: false }))(file('f')));
            assert.ok(!compileFilter(filter({ files: false }))(file('f')));
            assert.ok(compileFilter(filter({ files: false }))(dir('d')));
        });

        it('compares the size inclusively; folders never meet a size condition', () => {
            const t = compileFilter(filter({ minSize: 100, maxSize: 200 }));
            assert.ok(t(file('a', { size: 100 })));
            assert.ok(t(file('a', { size: 200 })));
            assert.ok(!t(file('a', { size: 99 })));
            assert.ok(!t(file('a', { size: 201 })));
            assert.ok(!t(file('a', { size: undefined })), 'unknown size');
            assert.ok(!t(dir('d')));
            // A folder-only filter has no size condition (the inputs are disabled)
            assert.ok(compileFilter(filter({ files: false, minSize: 100 }))(dir('d')));
        });

        it('uses the chosen kind of date, inclusive to the end of what is typed', () => {
            const t = compileFilter(filter({ dateFrom: '2026-01-10', dateTo: '2026-01-20', dateKind: 'creation' }));
            assert.ok(t(file('a', { times: { creation: at('2026-01-10') } })));
            assert.ok(t(file('a', { times: { creation: at('2026-01-20 23:59:59') + 999 } })));
            assert.ok(!t(file('a', { times: { creation: at('2026-01-21') } })));
            assert.ok(!t(file('a', { times: { creation: at('2026-01-09 23:59:59') } })));
            assert.ok(!t(file('a', { times: { write: at('2026-01-15') } })), 'the creation time is not known');
            assert.ok(t(dir('d', { times: { creation: at('2026-01-15') } })), 'dates apply to folders');
        });

        it('extends an end time without seconds to the whole minute', () => {
            const { from, to } = dateRange({ dateFrom: '2026-01-10 12:00', dateTo: '2026-01-10 12:30' });
            assert.strictEqual(from, at('2026-01-10 12:00'));
            assert.strictEqual(to, at('2026-01-10 12:31') - 1);
            assert.strictEqual(dateRange({ dateTo: '2026-01-10 12:30:15' }).to, at('2026-01-10 12:30:15') + 999);
        });

        it('requires the attributes it sets, and does not match where they are unknown', () => {
            const t = compileFilter(filter({ attrs: { hidden: true, readonly: false } }));
            assert.ok(t(file('a', { attrs: { hidden: true, readonly: false } })));
            assert.ok(!t(file('a', { attrs: { hidden: false, readonly: false } })));
            assert.ok(!t(file('a', { attrs: { hidden: true, readonly: true } })));
            assert.ok(!t(file('a', { attrs: { hidden: true } })), 'read-only unknown');
            assert.ok(!t(file('a')), 'no attributes (archive, server)');
            // Without attribute conditions, attributes do not matter
            assert.ok(compileFilter(filter())(file('a')));
        });
    });

    describe('include and exclude', () => {
        const tmp = filter({ id: 'tmp', name: 'Temp', mask: '*.tmp' });
        const big = filter({ id: 'big', name: 'Big', minSize: 1000 });
        const bin = filter({ id: 'bin', name: 'Bin', mask: 'bin', files: false });

        it('matches all included filters and none of the excluded ones', () => {
            const m = new ItemMatcher([tmp, big], [bin]);
            assert.ok(m.matches(file('a.tmp', { size: 5000 })));
            assert.ok(!m.matches(file('a.tmp', { size: 10 })));
            assert.ok(!m.matches(file('a.txt', { size: 5000 })));
            assert.ok(m.excludes(dir('bin')));
            assert.ok(!m.excludes(file('bin')));
        });

        it('takes the filters chosen in the picker that still exist', () => {
            assert.strictEqual(ItemMatcher.from([tmp], undefined), undefined);
            assert.strictEqual(ItemMatcher.from([tmp], { include: ['gone'], exclude: [] }), undefined);
            const m = ItemMatcher.from([tmp, bin], { include: [], exclude: ['tmp', 'gone'] })!;
            assert.ok(m.matches(file('a.txt')));
            assert.ok(!m.matches(file('a.tmp')));
            assert.strictEqual(m.needsAttributes, false);
            assert.strictEqual(ItemMatcher.from([filter({ id: 'h', attrs: { hidden: true } })], { include: ['h'], exclude: [] })!.needsAttributes, true);
        });

        it('reads the value of the picker', () => {
            assert.strictEqual(parseSelection(undefined), undefined);
            assert.strictEqual(parseSelection('not json'), undefined);
            assert.strictEqual(parseSelection('{"include":[],"exclude":[]}'), undefined);
            assert.deepStrictEqual(parseSelection('{"include":["a",1],"exclude":["a","b"]}'), { include: ['a'], exclude: ['b'] });
        });
    });

    describe('storage and names', () => {
        it('round-trips and drops what is malformed', () => {
            const f = filter({ id: 'x', name: 'X', mask: '*.a', minSize: 5, dateFrom: '2026-01-01', dateKind: 'access', attrs: { hidden: false } });
            assert.deepStrictEqual(filtersFromStored(filtersToStored([f])), [{ ...f, maxSize: undefined, dateTo: undefined }]);
            const read = filtersFromStored([
                null,
                { id: 1, name: 'n' },
                { id: 'a', name: '  ' },
                { id: 'b', name: 'B', files: false, dirs: false, minSize: -1, dateFrom: 'nope', dateKind: 'x', attrs: { hidden: 'yes', system: true } },
            ]);
            assert.strictEqual(read.length, 1);
            assert.deepStrictEqual(read[0], {
                id: 'b',
                name: 'B',
                files: true, // at least one kind
                dirs: false,
                mask: '',
                minSize: undefined,
                maxSize: undefined,
                dateFrom: undefined,
                dateTo: undefined,
                dateKind: 'write',
                attrs: { system: true },
            });
            assert.deepStrictEqual(filtersFromStored('nonsense'), []);
        });

        it('sorts by name and checks names', () => {
            const list = [filter({ id: '1', name: 'beta' }), filter({ id: '2', name: 'Alpha' }), filter({ id: '3', name: 'item 10' }), filter({ id: '4', name: 'item 9' })];
            assert.deepStrictEqual(
                sortFilters(list).map(f => f.name),
                ['Alpha', 'beta', 'item 9', 'item 10'],
            );
            assert.ok(filterNameProblem(' ', list));
            assert.ok(filterNameProblem('ALPHA', list));
            assert.strictEqual(filterNameProblem('ALPHA', list, '2'), undefined);
            assert.strictEqual(filterNameProblem('Gamma', list), undefined);
        });

        it('writes sizes as they are typed', () => {
            assert.strictEqual(sizeText(2 * 1024 * 1024), '2MB');
            assert.strictEqual(sizeText(1500), '1500');
        });
    });
});
