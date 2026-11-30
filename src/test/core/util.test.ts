import * as assert from 'assert';
import { Cancelled, DATE_PATTERN, errorMessage, formatBytes, formatDate, parseDate, stripJsonc, withTimeout } from '../../util';

describe('util', () => {
    describe('formatBytes', () => {
        it('shows bytes without decimals', () => {
            assert.strictEqual(formatBytes(0), '0 B');
            assert.strictEqual(formatBytes(123), '123 B');
            assert.strictEqual(formatBytes(1023), '1023 B');
        });
        it('switches units at 1024 with one decimal', () => {
            assert.strictEqual(formatBytes(1024), '1.0 KB');
            assert.strictEqual(formatBytes(1536), '1.5 KB');
            assert.strictEqual(formatBytes(15.2 * 1024), '15.2 KB');
            assert.strictEqual(formatBytes(1024 ** 2), '1.0 MB');
            assert.strictEqual(formatBytes(2.3 * 1024 ** 3), '2.3 GB');
            assert.strictEqual(formatBytes(1024 ** 4), '1.0 TB');
        });
        it('stays at TB for huge values', () => {
            assert.strictEqual(formatBytes(2048 * 1024 ** 4), '2048.0 TB');
        });
    });

    describe('errorMessage', () => {
        it('uses the message of errors and stringifies everything else', () => {
            assert.strictEqual(errorMessage(new Error('boom')), 'boom');
            assert.strictEqual(errorMessage('text'), 'text');
            assert.strictEqual(errorMessage(42), '42');
            assert.strictEqual(errorMessage(undefined), 'undefined');
        });
        it('Cancelled is an Error with a fixed message', () => {
            const c = new Cancelled();
            assert.ok(c instanceof Error);
            assert.strictEqual(errorMessage(c), 'Cancelled');
        });
    });

    describe('withTimeout', () => {
        it('returns the value when the promise is fast enough', async () => {
            assert.strictEqual(await withTimeout(Promise.resolve(5), 1000), 5);
        });
        it('returns undefined after the timeout', async () => {
            const slow = new Promise<number>(resolve => setTimeout(() => resolve(1), 500));
            assert.strictEqual(await withTimeout(slow, 10), undefined);
        });
        it('passes rejections through', async () => {
            await assert.rejects(withTimeout(Promise.reject(new Error('x')), 1000), /x/);
        });
    });

    describe('formatDate / parseDate', () => {
        it('formats local time as YYYY-MM-DD HH:mm:ss', () => {
            const ms = new Date(2026, 0, 5, 7, 8, 9).getTime();
            assert.strictEqual(formatDate(ms), '2026-01-05 07:08:09');
        });
        it('round-trips', () => {
            const ms = new Date(2024, 1, 29, 23, 59, 58).getTime();
            assert.strictEqual(parseDate(formatDate(ms)), ms);
        });
        it('accepts a date alone, with minutes, or with seconds', () => {
            assert.strictEqual(parseDate('2026-03-04'), new Date(2026, 2, 4).getTime());
            assert.strictEqual(parseDate('2026-03-04 10:20'), new Date(2026, 2, 4, 10, 20).getTime());
            assert.strictEqual(parseDate(' 2026-03-04 10:20:30 '), new Date(2026, 2, 4, 10, 20, 30).getTime());
        });
        it('rejects impossible dates and times instead of rolling them over', () => {
            assert.strictEqual(parseDate('2026-02-30'), undefined);
            assert.strictEqual(parseDate('2025-02-29'), undefined);
            assert.strictEqual(parseDate('2026-13-01'), undefined);
            assert.strictEqual(parseDate('2026-01-01 24:00'), undefined);
            assert.strictEqual(parseDate('2026-01-01 10:60'), undefined);
            assert.strictEqual(parseDate('2026-01-01 10:00:60'), undefined);
        });
        it('rejects other syntax', () => {
            for (const s of ['', '2026-1-1', '26-01-01', '2026/01/01', '2026-01-01T10:00', '2026-01-01 10', 'abc']) {
                assert.strictEqual(parseDate(s), undefined, s);
            }
        });
        it('DATE_PATTERN accepts the same syntax as parseDate', () => {
            const re = new RegExp(DATE_PATTERN);
            for (const s of ['2026-03-04', '2026-03-04 10:20', ' 2026-03-04 10:20:30 ']) {
                assert.ok(re.test(s), s);
            }
            for (const s of ['2026/03/04', '2026-03-04 10', '2026-03-04T10:20']) {
                assert.ok(!re.test(s), s);
            }
        });
    });

    describe('stripJsonc', () => {
        const parse = (s: string) => JSON.parse(stripJsonc(s));
        it('removes line and block comments', () => {
            assert.deepStrictEqual(parse('{ // c\n "a": 1, /* b\n c */ "b": 2 }'), { a: 1, b: 2 });
        });
        it('removes trailing commas in objects and arrays', () => {
            assert.deepStrictEqual(parse('{ "a": [1, 2, ], "b": { "c": 3, }, }'), { a: [1, 2], b: { c: 3 } });
        });
        it('removes trailing commas followed by a comment', () => {
            assert.deepStrictEqual(parse('{ "a": 1, // last\n }'), { a: 1 });
        });
        it('keeps comment markers and commas inside strings', () => {
            const obj = { url: 'http://x/*y*/', s: 'a,}', t: 'q\\"//' };
            assert.deepStrictEqual(parse(JSON.stringify(obj)), obj);
        });
        it('handles an unterminated block comment', () => {
            assert.strictEqual(stripJsonc('{"a":1} /* open'), '{"a":1} ');
        });
        it('leaves plain JSON unchanged', () => {
            const s = '{"a":[1,{"b":null}],"c":"d"}';
            assert.strictEqual(stripJsonc(s), s);
        });
    });
});
