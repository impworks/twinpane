import * as assert from 'assert';
import {
    COMPRESSION_LABELS,
    ENCRYPTION_LABELS,
    MIN_VOLUME_SIZE,
    parseSize,
    PasswordRequiredError,
    SIZE_PATTERN,
} from '../../archive/types';

describe('archive/types', () => {
    describe('parseSize', () => {
        it('parses plain numbers as bytes', () => {
            assert.strictEqual(parseSize('65536'), 65536);
            assert.strictEqual(parseSize('0'), 0);
            assert.strictEqual(parseSize(' 123 '), 123);
        });
        it('parses B, KB, MB, GB, TB with binary units', () => {
            assert.strictEqual(parseSize('123B'), 123);
            assert.strictEqual(parseSize('1KB'), 1024);
            assert.strictEqual(parseSize('2MB'), 2 * 1024 ** 2);
            assert.strictEqual(parseSize('3 GB'), 3 * 1024 ** 3);
            assert.strictEqual(parseSize('1TB'), 1024 ** 4);
        });
        it('accepts the unit letter alone, "iB" forms and any case', () => {
            assert.strictEqual(parseSize('4k'), 4096);
            assert.strictEqual(parseSize('4 KiB'), 4096);
            assert.strictEqual(parseSize('4 mib'), 4 * 1024 ** 2);
            assert.strictEqual(parseSize('4 gB'), 4 * 1024 ** 3);
        });
        it('accepts decimals with dot or comma and rounds down to whole bytes', () => {
            assert.strictEqual(parseSize('4.7 GB'), Math.floor(4.7 * 1024 ** 3));
            assert.strictEqual(parseSize('1,5 MB'), 1.5 * 1024 ** 2);
            assert.strictEqual(parseSize('1.5'), 1);
        });
        it('rejects invalid input', () => {
            for (const s of ['', 'abc', 'MB', '-1', '1.', '.5', '1 PB', '1 KBB', '1e3', '1 000']) {
                assert.strictEqual(parseSize(s), undefined, JSON.stringify(s));
            }
        });
        it('SIZE_PATTERN matches exactly what parseSize accepts', () => {
            const re = new RegExp(SIZE_PATTERN);
            const samples = ['65536', '123B', '4k', '4 KiB', '4.7 GB', '1,5 MB', ' 2mb ', '', 'abc', 'MB', '-1', '1.', '1 PB', '1 KBB', '1 iB'];
            for (const s of samples) {
                assert.strictEqual(re.test(s), parseSize(s) !== undefined, JSON.stringify(s));
            }
        });
    });

    describe('PasswordRequiredError', () => {
        it('distinguishes a missing from a wrong password', () => {
            const missing = new PasswordRequiredError(false);
            const wrong = new PasswordRequiredError(true);
            assert.ok(missing instanceof Error);
            assert.strictEqual(missing.wrong, false);
            assert.strictEqual(wrong.wrong, true);
            assert.notStrictEqual(missing.message, wrong.message);
            assert.match(wrong.message, /wrong/i);
        });
    });

    describe('constants', () => {
        it('has labels for every compression level and encryption mode', () => {
            assert.deepStrictEqual(Object.keys(COMPRESSION_LABELS).sort(), ['best', 'fastest', 'normal', 'store']);
            assert.deepStrictEqual(Object.keys(ENCRYPTION_LABELS).sort(), ['files', 'filesAndHeader', 'none']);
            for (const label of [...Object.values(COMPRESSION_LABELS), ...Object.values(ENCRYPTION_LABELS)]) {
                assert.ok(label.length > 0);
            }
        });
        it('MIN_VOLUME_SIZE is 64 KB', () => {
            assert.strictEqual(MIN_VOLUME_SIZE, 65536);
        });
    });
});
