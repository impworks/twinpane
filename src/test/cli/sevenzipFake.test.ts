// src/archive/sevenzip.ts with a fake 7z program: parsing of "7z l -slt" output, the command
// lines, the mapping of exit codes and messages to errors, and the format classes.
import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';
import { NO_PASSWORD, SEVEN_ZIP_HINT, SevenZipArchive, SevenZipFormat, SevenZipReadOnlyFormat, SevenZipTarFormat } from '../../archive/sevenzip';
import { ArchiveItem, PasswordRequiredError } from '../../archive/types';
import { ExternalTools } from '../../tools';
import { makeTempDir, rejects } from '../helpers';
import { FakeTool, SEVEN_ZIP_BANNER, findNode, resetIntegrations, setIntegration } from './fakeTool';

const WIN = process.platform === 'win32';
const CHARSET = WIN ? ['-sccUTF-8', '-scsUTF-8'] : ['-scsUTF-8'];

const HEAD = '\n7-Zip 23.01 (x64) : Copyright (c) 1999-2023 Igor Pavlov : 2023-06-20\n\nScanning the drive for archives:\n1 file, 171 bytes (1 KiB)\n\nListing archive: x.7z\n\n--\nPath = x.7z\nType = 7z\nPhysical Size = 171\n\n----------\n';

const block = (fields: Record<string, string>) =>
    Object.entries(fields)
        .map(([k, v]) => `${k} = ${v}`)
        .join('\n') + '\n\n';

describe('sevenzip with a fake 7z', function () {
    this.timeout(20000);
    let node: string | undefined;
    let fake: FakeTool;
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let archive: string;

    before(async function () {
        node = findNode();
        if (!node) {
            this.skip();
        }
        tmp = await makeTempDir('tp-cli-7zfake-');
        archive = path.join(tmp.dir, 'x.7z');
        fake = new FakeTool(tmp.dir, node);
        await fake.install();
    });
    after(async () => {
        fake?.uninstall();
        await tmp?.cleanup();
    });

    /** Answers "l" with `stdout` (exit code `code`). */
    const listing = (stdout: string, code = 0, stderr = '') => fake.set({ rules: [{ args: '^l ', stdout, code, stderr }] });
    const open = (password?: string, file = archive) => SevenZipArchive.open(node!, file, password);

    describe('listing', () => {
        it('runs "l -slt" with UTF-8 switches, -y and "--" before the file', async () => {
            await listing(HEAD);
            await open();
            const [call] = await fake.calls();
            assert.deepStrictEqual(call.args, ['l', '-slt', ...CHARSET, '-y', '--', archive]);
        });

        it('passes the password only when one is given', async () => {
            await listing(HEAD);
            const a = await open('p w');
            const [call] = await fake.calls();
            assert.deepStrictEqual(call.args, ['l', '-slt', ...CHARSET, '-pp w', '-y', '--', archive]);
            assert.strictEqual(a.headerEncrypted, true);
            assert.strictEqual(a.file, archive);
        });

        it('an empty password is still a password', async () => {
            await listing(HEAD);
            const a = await open('');
            assert.deepStrictEqual((await fake.calls())[0].args.slice(2 + CHARSET.length, 3 + CHARSET.length), ['-p']);
            assert.strictEqual(a.headerEncrypted, true);
        });

        it('opened without password, the archive is not header encrypted', async () => {
            await listing(HEAD);
            assert.strictEqual((await open()).headerEncrypted, false);
        });

        it('parses files and folders with size, time and encryption', async () => {
            await listing(
                HEAD +
                    block({ Path: 'dir', Folder: '+', Size: '0', Modified: '2026-11-30 14:03:18.6925373', Attributes: 'D', Encrypted: '-' }) +
                    block({ Path: 'dir\\a.txt', Folder: '-', Size: '1234', Modified: '2020-01-02 03:04:05.5', Attributes: 'A', Encrypted: '+' }) +
                    block({ Path: 'b.txt', Size: '7', Modified: '', Attributes: 'A' }),
            );
            const a = await open();
            assert.deepStrictEqual(a.items, [
                { path: 'dir', dir: true, size: 0, mtime: new Date(2026, 10, 30, 14, 3, 18, 692).getTime(), encrypted: false },
                {
                    path: WIN ? 'dir/a.txt' : 'dir\\a.txt',
                    dir: false,
                    size: 1234,
                    mtime: new Date(2020, 0, 2, 3, 4, 5, 500).getTime(),
                    encrypted: true,
                },
                { path: 'b.txt', dir: false, size: 7, mtime: 0, encrypted: false },
            ]);
        });

        it('recognizes folders by Windows and Unix attributes', async () => {
            await listing(
                HEAD +
                    block({ Path: 'w1', Attributes: 'D' }) +
                    block({ Path: 'w2', Attributes: 'D....' }) +
                    block({ Path: 'w3', Attributes: 'R.HD.' }) +
                    block({ Path: 'w4', Attributes: 'D_ drwxr-xr-x' }) +
                    block({ Path: 'u1', Attributes: '_ drwxr-xr-x' }) +
                    block({ Path: 'u2', Attributes: 'A_ d---------' }) +
                    block({ Path: 'f1', Attributes: 'A' }) +
                    block({ Path: 'f2', Attributes: 'A_ -rw-r--r--' }) +
                    block({ Path: 'f3', Attributes: 'RHA' }) +
                    block({ Path: 'f4', Attributes: '' }) +
                    block({ Path: 'f5', Folder: '-', Attributes: 'A' }) +
                    block({ Path: 'f6' }),
            );
            const a = await open();
            assert.deepStrictEqual(
                a.items.map(i => [i.path, i.dir]),
                [
                    ['w1', true],
                    ['w2', true],
                    ['w3', true],
                    ['w4', true],
                    ['u1', true],
                    ['u2', true],
                    ['f1', false],
                    ['f2', false],
                    ['f3', false],
                    ['f4', false],
                    ['f5', false],
                    ['f6', false],
                ],
            );
        });

        it('folders always have size 0; unparsable sizes become 0', async () => {
            await listing(HEAD + block({ Path: 'd', Folder: '+', Size: '4096' }) + block({ Path: 'f', Size: 'n/a' }) + block({ Path: 'g', Size: '' }));
            const a = await open();
            assert.deepStrictEqual(
                a.items.map(i => i.size),
                [0, 0, 0],
            );
        });

        it('strips leading and trailing slashes and drops entries without a name', async () => {
            await listing(HEAD + block({ Path: '/abs/x/' }) + block({ Path: '/' }) + block({ Path: 'y//' }));
            const a = await open();
            assert.deepStrictEqual(
                a.items.map(i => i.path),
                ['abs/x', 'y'],
            );
        });

        // Real output of 7-Zip 26.06 for a .bz2 (and .xz) file: the entry block has no "Path"
        // line at all, while the archive block before "----------" has one.
        it('a BZIP2 entry without a "Path" line is named after the archive', async () => {
            const bz2 = path.join(tmp.dir, 'one.txt.bz2');
            await listing(
                '\n7-Zip 26.06 (x64)\n\nListing archive: one.txt.bz2\n\n--\nPath = one.txt.bz2\nType = bzip2\n\n----------\nSize = \nPacked Size = \n\n',
            );
            const a = await open(undefined, bz2);
            assert.deepStrictEqual(
                a.items.map(i => i.path),
                ['one.txt'],
            );
        });

        it('a compressed single file without a stored name is named after the archive', async () => {
            const gz = path.join(tmp.dir, 'some.data.gz');
            await listing(HEAD + block({ Path: '', Size: '5' }));
            const a = await open(undefined, gz);
            assert.deepStrictEqual(
                a.items.map(i => i.path),
                ['some.data'],
            );
        });

        it('values may contain " = " and keys may contain spaces', async () => {
            await listing(HEAD + block({ Path: 'a = b.txt', 'Packed Size': '3', Size: '9' }));
            const a = await open();
            assert.strictEqual(a.items[0].path, 'a = b.txt');
            assert.strictEqual(a.items[0].size, 9);
        });

        it('handles CRLF line endings and UTF-8 names', async () => {
            const text = (HEAD + block({ Path: 'äöüß\\€.txt', Size: '2' }) + block({ Path: '日本', Folder: '+' })).replace(/\n/g, '\r\n');
            await listing(text);
            const a = await open();
            assert.deepStrictEqual(
                a.items.map(i => [i.path, i.dir, i.size]),
                [
                    [WIN ? 'äöüß/€.txt' : 'äöüß\\€.txt', false, 2],
                    ['日本', true, 0],
                ],
            );
        });

        it('ignores blocks without a Path (e.g. warnings after the list)', async () => {
            await listing(HEAD + block({ Path: 'a' }) + 'Warnings: 1\n\n');
            const a = await open();
            assert.deepStrictEqual(
                a.items.map(i => i.path),
                ['a'],
            );
        });

        it('returns no items when there is no "----------" line', async () => {
            await listing('\n7-Zip 23.01\n\n--\nPath = x.7z\nType = 7z\n\n');
            assert.deepStrictEqual((await open()).items, []);
        });

        it('the archive properties before the line are not entries', async () => {
            await listing(HEAD);
            assert.deepStrictEqual((await open()).items, []);
        });

        it('accepts exit code 1 (warnings) when listing', async () => {
            await listing(HEAD + block({ Path: 'a' }), 1, 'WARNING: There are data after the end of archive');
            assert.strictEqual((await open()).items.length, 1);
        });
    });

    describe('errors', () => {
        it('"Enter password" means a password is required', async () => {
            await listing(HEAD.replace(/--[\s\S]*$/, '') + '\nEnter password (will not be echoed):\n', 2);
            const err = await rejects(open());
            assert.ok(err instanceof PasswordRequiredError, String(err));
            assert.strictEqual(err.wrong, false);
            assert.strictEqual(err.message, 'A password is required.');
        });

        it('"Enter password" in stderr counts too', async () => {
            await listing('', 2, 'Enter password (will not be echoed):');
            const err = await rejects(open());
            assert.ok(err instanceof PasswordRequiredError);
        });

        it('"Wrong password?" with a password means the password is wrong', async () => {
            await listing('', 2, '\nErrors: 1\n\nERROR: x.7z : Cannot open encrypted archive. Wrong password?\n');
            const err = await rejects(open('bad'));
            assert.ok(err instanceof PasswordRequiredError);
            assert.strictEqual(err.wrong, true);
            assert.strictEqual(err.message, 'Wrong password.');
        });

        it('"Cannot open encrypted archive" without a password means one is required', async () => {
            await listing('', 2, 'ERROR: x.7z : Cannot open encrypted archive');
            const err = await rejects(open());
            assert.ok(err instanceof PasswordRequiredError);
            assert.strictEqual(err.wrong, false);
        });

        it('a headers error is a wrong password only when a password was used', async () => {
            await listing('', 2, 'ERROR: x.7z\nHeaders Error');
            const withPw = await rejects(open('bad'));
            assert.ok(withPw instanceof PasswordRequiredError);
            assert.strictEqual(withPw.wrong, true);
            const without = await rejects(open());
            assert.ok(!(without instanceof PasswordRequiredError));
            assert.strictEqual(without.message, '7-Zip: x.7z Headers Error');
        });

        it('other errors carry the last lines of stderr, without "ERROR:"', async () => {
            await listing('', 2, '\nERROR: x.7z\nCan not open the file as archive\n\nSome detail\n');
            const err = await rejects(open());
            assert.ok(!(err instanceof PasswordRequiredError));
            assert.strictEqual(err.message, '7-Zip: x.7z Can not open the file as archive Some detail');
        });

        // Real output of 7-Zip 26.06 for "7z l -slt bad.7z" with a file that is not an archive.
        const NOT_ARCHIVE_STDOUT =
            '\n7-Zip 26.06 (x64) : Copyright (c) 1999-2026 Igor Pavlov : 2026-11-06\n\nScanning the drive for archives:\n1 file, 8 bytes (1 KiB)\n\nListing archive: bad.7z\n\n\nErrors: 1\n';
        const NOT_ARCHIVE_STDERR = '\nERROR: bad.7z : bad.7z\nOpen ERROR: Cannot open the file as [7z] archive\n\n\nERRORS:\nIs not archive\n';

        it('a file that is not an archive is a normal error, not a password problem', async () => {
            await listing(NOT_ARCHIVE_STDOUT, 2, NOT_ARCHIVE_STDERR);
            const err = await rejects(open());
            assert.ok(!(err instanceof PasswordRequiredError));
            assert.ok(err.message.startsWith('7-Zip: '), err.message);
        });

        // The progress lines of stdout ("1 file, 8 bytes (1 KiB)", "Listing archive: ...",
        // "Errors: 1") must not push the actual error from stderr out of the message.
        it('the message of a file that is not an archive shows the error, not the progress lines', async () => {
            await listing(NOT_ARCHIVE_STDOUT, 2, NOT_ARCHIVE_STDERR);
            const err = await rejects(open());
            assert.match(err.message, /Cannot open the file as \[7z\] archive/);
            assert.doesNotMatch(err.message, /1 file, 8 bytes|Listing archive/);
        });

        it('without any output the exit code is reported', async () => {
            await listing('', 7);
            const err = await rejects(open());
            assert.strictEqual(err.message, '7-Zip: failed with exit code 7.');
        });

        it('a program that cannot be started rejects', async () => {
            const err = await rejects(SevenZipArchive.open(path.join(tmp.dir, 'missing.exe'), archive, undefined));
            assert.match(err.message, /^Cannot run /);
        });
    });

    describe('reading entries', () => {
        const file: ArchiveItem = { path: 'dir/a.txt', dir: false, size: 3, mtime: 0, encrypted: false };
        const enc: ArchiveItem = { ...file, path: 'secret.txt', encrypted: true };
        const folder: ArchiveItem = { path: 'dir', dir: true, size: 0, mtime: 0, encrypted: false };

        it('extracts to stdout with -so, without recursion and wildcards, using a dummy password', async () => {
            await fake.set({ rules: [{ args: '^l ', stdout: HEAD }, { args: '^e ', stdoutB64: Buffer.from([0, 1, 2, 0xff]).toString('base64') }] });
            const a = await open();
            const data = await a.read(file, undefined);
            assert.deepStrictEqual([...data], [0, 1, 2, 0xff]);
            const calls = await fake.calls();
            assert.deepStrictEqual(calls[1].args, ['e', '-so', '-r-', '-spd', ...CHARSET, `-p${NO_PASSWORD}`, '-y', '--', archive, 'dir/a.txt']);
        });

        it('NO_PASSWORD is random and recognizable', () => {
            assert.match(NO_PASSWORD, /^no-password-[0-9a-f]{24}$/);
        });

        it('passes the given password', async () => {
            await fake.set({ rules: [{ args: '^l ', stdout: HEAD }, { args: '^e ', stdout: 'plain' }] });
            const a = await open();
            assert.strictEqual((await a.read(enc, 'sesame')).toString(), 'plain');
            assert.ok((await fake.calls())[1].args.includes('-psesame'));
        });

        it('folders read as empty without running 7-Zip', async () => {
            await fake.set({ rules: [{ args: '^l ', stdout: HEAD }] });
            const a = await open();
            const data = await a.read(folder, undefined);
            assert.strictEqual(data.length, 0);
            assert.strictEqual((await fake.calls()).length, 1);
        });

        it('an encrypted entry without password fails without running 7-Zip', async () => {
            await fake.set({ rules: [{ args: '^l ', stdout: HEAD }] });
            const a = await open();
            const err = await rejects(a.read(enc, undefined));
            assert.ok(err instanceof PasswordRequiredError);
            assert.strictEqual(err.wrong, false);
            assert.strictEqual((await fake.calls()).length, 1);
        });

        it('a data error of an encrypted entry means a wrong password', async () => {
            await fake.set({ rules: [{ args: '^l ', stdout: HEAD }, { args: '^e ', code: 2, stderr: 'ERROR: Data Error : secret.txt' }] });
            const a = await open();
            const err = await rejects(a.read(enc, 'bad'));
            assert.ok(err instanceof PasswordRequiredError);
            assert.strictEqual(err.wrong, true);
        });

        it('a CRC error in a header encrypted archive means a wrong password', async () => {
            await fake.set({ rules: [{ args: '^l ', stdout: HEAD }, { args: '^e ', code: 2, stderr: 'ERROR: CRC Failed : dir/a.txt' }] });
            const a = await open('pw');
            const err = await rejects(a.read(file, 'other'));
            assert.ok(err instanceof PasswordRequiredError);
            assert.strictEqual(err.wrong, true);
        });

        it('a data error of a plain entry is a normal error', async () => {
            await fake.set({ rules: [{ args: '^l ', stdout: HEAD }, { args: '^e ', code: 2, stderr: 'ERROR: Data Error : dir/a.txt' }] });
            const a = await open();
            const err = await rejects(a.read(file, undefined));
            assert.ok(!(err instanceof PasswordRequiredError));
            assert.strictEqual(err.message, '7-Zip: Data Error : dir/a.txt');
        });

        it('binary stdout is not used for messages or password detection', async () => {
            await fake.set({ rules: [{ args: '^l ', stdout: HEAD }, { args: '^e ', code: 2, stdout: 'Enter password: Wrong password?' }] });
            const a = await open();
            const err = await rejects(a.read(file, undefined));
            assert.ok(!(err instanceof PasswordRequiredError));
            assert.strictEqual(err.message, '7-Zip: failed with exit code 2.');
        });

        it('exit code 1 is an error when reading', async () => {
            await fake.set({ rules: [{ args: '^l ', stdout: HEAD }, { args: '^e ', code: 1, stdout: 'partial', stderr: 'WARNING: something' }] });
            const a = await open();
            const err = await rejects(a.read(file, undefined));
            assert.strictEqual(err.message, '7-Zip: WARNING: something');
        });
    });

    describe('formats', () => {
        let tools: ExternalTools;
        afterEach(async () => {
            tools?.dispose();
            await resetIntegrations();
        });

        const uri = (name: string) => vscode.Uri.file(path.join(tmp.dir, name));

        it('SevenZipFormat: properties and canOpen', () => {
            const f = new SevenZipFormat(new ExternalTools());
            assert.strictEqual(f.id, '7z');
            assert.strictEqual(f.label, '7Z');
            assert.strictEqual(f.extension, '.7z');
            assert.deepStrictEqual(f.capabilities, {
                compression: ['store', 'fastest', 'normal', 'best'],
                encryption: ['none', 'files', 'filesAndHeader'],
                volumes: false,
                encryptionMethod: 'AES-256',
            });
            assert.ok(f.canOpen(uri('a.7z')));
            assert.ok(f.canOpen(uri('A.7Z')));
            assert.ok(!f.canOpen(uri('a.7z.001')));
            assert.ok(!f.canOpen(uri('a.zip')));
            assert.ok(!f.canOpen(uri('a7z')));
        });

        it('SevenZipFormat without 7-Zip: no writing, helpful errors', async () => {
            await setIntegration('sevenZipPath', path.join(tmp.dir, 'missing', '7z.exe'));
            tools = new ExternalTools();
            await tools.checkAll(true);
            const f = new SevenZipFormat(tools);
            assert.strictEqual(f.write, undefined);
            assert.strictEqual(f.writeUnavailable, `To create and change 7Z archives, ${SEVEN_ZIP_HINT}`);
            const err = await rejects(f.open(uri('x.7z'), undefined));
            assert.strictEqual(err.message, `To open 7Z archives, ${SEVEN_ZIP_HINT}`);
        });

        it('SevenZipFormat with 7-Zip: opens through it and offers writing', async () => {
            await fake.set({ rules: [{ noArgs: true, stdout: SEVEN_ZIP_BANNER }, { args: '^l ', stdout: HEAD + block({ Path: 'q' }) }] });
            await setIntegration('sevenZipPath', node);
            tools = new ExternalTools();
            await tools.checkAll(true);
            const f = new SevenZipFormat(tools);
            assert.strictEqual(typeof f.write, 'function');
            assert.strictEqual(f.writeUnavailable, undefined);
            const r = await f.open(uri('x.7z'), undefined);
            assert.deepStrictEqual(
                r.items.map(i => i.path),
                ['q'],
            );
        });

        it('SevenZipFormat: write fails with a hint when 7-Zip disappeared', async () => {
            await fake.set({ rules: [{ noArgs: true, stdout: SEVEN_ZIP_BANNER }] });
            await setIntegration('sevenZipPath', node);
            tools = new ExternalTools();
            await tools.checkAll(true);
            const write = new SevenZipFormat(tools).write!;
            await fake.set({ rules: [{ noArgs: true, stdout: 'gone' }] });
            await tools.check('sevenZip', true);
            const err = await rejects(write(uri('y.7z'), [], undefined, {}));
            assert.strictEqual(err.message, `To create and change 7Z archives, ${SEVEN_ZIP_HINT}`);
        });

        it('SevenZipReadOnlyFormat: all read-only types, matched by extension', () => {
            const all = SevenZipReadOnlyFormat.all(new ExternalTools());
            assert.deepStrictEqual(
                all.map(f => f.id),
                ['cab', 'iso', 'wim', 'arj', 'lzh', 'cpio', 'rpm', 'deb', 'dmg', 'vhd', 'msi', 'chm', 'xar', 'squashfs', 'gz', 'bz2', 'xz', 'lzma', 'z'],
            );
            for (const f of all) {
                assert.strictEqual(f.extension, '.' + f.id);
                assert.deepStrictEqual(f.capabilities, { compression: [], encryption: ['none'], volumes: false });
                assert.strictEqual((f as { write?: unknown }).write, undefined, f.id);
                assert.ok(f.canOpen(uri('file' + f.extension)), f.id);
                assert.ok(f.canOpen(uri('FILE' + f.extension.toUpperCase())), f.id);
                assert.ok(!f.canOpen(uri('file' + f.extension + '.txt')), f.id);
            }
            const by = (id: string) => all.find(f => f.id === id)!;
            assert.strictEqual(by('squashfs').label, 'SquashFS');
            for (const name of ['a.swm', 'a.esd']) {
                assert.ok(by('wim').canOpen(uri(name)), name);
            }
            assert.ok(by('lzh').canOpen(uri('a.lha')));
            assert.ok(by('vhd').canOpen(uri('a.vhdx')));
            // ".z" must not match other endings
            assert.ok(!by('z').canOpen(uri('a.7z')));
            assert.ok(!by('z').canOpen(uri('a.xz')));
            assert.ok(!by('gz').canOpen(uri('a.tgz')));
        });

        it('SevenZipReadOnlyFormat without 7-Zip: helpful error', async () => {
            await setIntegration('sevenZipPath', path.join(tmp.dir, 'missing', '7z.exe'));
            tools = new ExternalTools();
            await tools.checkAll(true);
            const iso = SevenZipReadOnlyFormat.all(tools).find(f => f.id === 'iso')!;
            const err = await rejects(iso.open(uri('x.iso'), undefined));
            assert.strictEqual(err.message, `To open ISO files, ${SEVEN_ZIP_HINT}`);
        });

        it('SevenZipTarFormat: compressed TARs, matched by extension', () => {
            const all = SevenZipTarFormat.all(new ExternalTools());
            assert.deepStrictEqual(
                all.map(f => [f.id, f.label, f.extension]),
                [
                    ['tbz2', 'TAR.BZ2', '.tar.bz2'],
                    ['txz', 'TAR.XZ', '.tar.xz'],
                    ['tlz', 'TAR.LZMA', '.tar.lzma'],
                    ['taz', 'TAR.Z', '.tar.z'],
                ],
            );
            const by = (id: string) => all.find(f => f.id === id)!;
            for (const n of ['a.tar.bz2', 'a.tbz', 'a.tbz2', 'a.tb2', 'A.TAR.BZ2']) {
                assert.ok(by('tbz2').canOpen(uri(n)), n);
            }
            for (const n of ['a.tar.xz', 'a.txz']) {
                assert.ok(by('txz').canOpen(uri(n)), n);
            }
            for (const n of ['a.tar.lzma', 'a.tlz']) {
                assert.ok(by('tlz').canOpen(uri(n)), n);
            }
            for (const n of ['a.tar.Z', 'a.taz']) {
                assert.ok(by('taz').canOpen(uri(n)), n);
            }
            assert.ok(!by('tbz2').canOpen(uri('a.bz2')));
            assert.ok(!by('txz').canOpen(uri('a.xz')));
            for (const f of all) {
                assert.deepStrictEqual(f.capabilities, { compression: [], encryption: ['none'], volumes: false });
                assert.ok(!f.canOpen(uri('a.tar.gz')));
                assert.ok(!f.canOpen(uri('a.tar')));
            }
        });

        it('SevenZipTarFormat without 7-Zip: helpful error', async () => {
            await setIntegration('sevenZipPath', path.join(tmp.dir, 'missing', '7z.exe'));
            tools = new ExternalTools();
            await tools.checkAll(true);
            const txz = SevenZipTarFormat.all(tools).find(f => f.id === 'txz')!;
            const err = await rejects(txz.open(uri('x.tar.xz')));
            assert.strictEqual(err.message, `To open TAR.XZ archives, ${SEVEN_ZIP_HINT}`);
        });

        it('SevenZipTarFormat: unpacks with "e -so" to a temporary file', async () => {
            await fake.set({ rules: [{ noArgs: true, stdout: SEVEN_ZIP_BANNER }, { args: '^e ', code: 2, stderr: 'ERROR: broken' }] });
            await setIntegration('sevenZipPath', node);
            tools = new ExternalTools();
            await tools.checkAll(true);
            await fake.set({ rules: [{ args: '^e ', code: 2, stderr: 'ERROR: broken' }] });
            const tbz = SevenZipTarFormat.all(tools).find(f => f.id === 'tbz2')!;
            const file = vscode.Uri.file(path.join(tmp.dir, 'x.tar.bz2')).fsPath;
            const err = await rejects(tbz.open(vscode.Uri.file(file)));
            assert.strictEqual(err.message, '7-Zip: broken');
            // Version checks (no arguments) started by the constructor and the settings change
            // can still finish after the log was cleared; only the real command counts
            const calls = (await fake.calls()).filter(c => c.args.length > 0);
            assert.strictEqual(calls.length, 1);
            assert.deepStrictEqual(calls[0].args, ['e', '-so', ...CHARSET, `-p${NO_PASSWORD}`, '-y', '--', file]);
        });
    });
});
