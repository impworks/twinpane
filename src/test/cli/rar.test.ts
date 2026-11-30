// src/archive/rar.ts. RAR is not installed, so rar.exe is replaced by a fake program: canned
// "rar lt" listings test the parser, and a small stateful emulation (archive kept as JSON)
// tests the command lines of reading and of updateArchive. Reading real .rar files through
// 7-Zip needs a .rar fixture, which cannot be made without RAR (skipped unless rar exists).
import * as assert from 'assert';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { RarArchive, RarFormat } from '../../archive/rar';
import { SevenZipArchive } from '../../archive/sevenzip';
import { ArchiveItem, ArchiveReader, EntryWriteOptions, PasswordRequiredError, WriteItem } from '../../archive/types';
import { ExternalTools } from '../../tools';
import { findRar, findSevenZip, makeTempDir, rejects } from '../helpers';
import { FakeTool, RAR_BANNER, findNode, resetIntegrations, setIntegration } from './fakeTool';

const WIN = process.platform === 'win32';
const SCUR = WIN ? ['-scur'] : [];
const nat = (p: string) => (WIN ? p.replace(/\//g, '\\') : p);

const RAR_HINT =
    'make sure rar (from WinRAR) is in your PATH environment variable, or select it in the Twin Pane settings (F9), Integrations tab.';
const OPEN_HINT =
    'To open RAR archives, make sure rar (from WinRAR) or 7z (7-Zip) is in your PATH environment variable, or select one of them in the Twin Pane settings (F9), Integrations tab.';

const LT_HEAD = '\nRAR 7.01   Copyright (c) 1993-2024 Alexander Roshal   12 May 2024\nTrial version             Type \'rar -?\' for help\n\nArchive: C:\\x.rar\nDetails: RAR 5\n\n';

const entry = (fields: Record<string, string>) =>
    Object.entries(fields)
        .map(([k, v]) => `${k.padStart(12)}: ${v}`)
        .join('\n') + '\n\n';

const add = (p: string, data: string, options: Partial<EntryWriteOptions> = {}, mtime = new Date(2022, 1, 3, 4, 5, 6).getTime()): WriteItem => ({
    kind: 'new',
    path: p,
    mtime,
    data: async () => Buffer.from(data),
    options: { compression: 'normal', encrypt: false, ...options },
});
const dirItem = (p: string): WriteItem => ({ kind: 'dir', path: p, mtime: 0 });
const keep = (item: ArchiveItem, p = item.path): WriteItem => ({ kind: 'keep', path: p, item });
const get = (r: ArchiveReader, p: string) => {
    const it = r.items.find(i => i.path === p);
    assert.ok(it, `no ${p} in ${r.items.map(i => i.path).join(', ')}`);
    return it;
};
const names = (r: ArchiveReader) => r.items.map(i => i.path + (i.dir ? '/' : '')).sort();

describe('rar with a fake rar', function () {
    this.timeout(30000);
    let node: string | undefined;
    let fake: FakeTool;
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let archive: string;

    before(async function () {
        node = findNode();
        if (!node) {
            this.skip();
        }
        tmp = await makeTempDir('tp-cli-rar-');
        archive = path.join(tmp.dir, 'x.rar');
        fake = new FakeTool(tmp.dir, node);
        await fake.install();
    });
    after(async () => {
        fake?.uninstall();
        await resetIntegrations();
        await tmp?.cleanup();
    });

    const lt = (stdout: string, encoding: 'utf8' | 'utf16le' | 'utf16bom' = 'utf8', code = 0, stderr = '') =>
        fake.set({ rules: [{ args: '^lt ', stdout, encoding, code, stderr }] });
    const open = (password?: string) => RarArchive.open(node!, archive, password);

    describe('listing', () => {
        it('runs "lt" with a dummy password, -y and "--"', async () => {
            await lt(LT_HEAD);
            const a = await open();
            const [call] = await fake.calls();
            assert.strictEqual(call.args[0], 'lt');
            assert.deepStrictEqual(call.args.slice(1, 1 + SCUR.length), SCUR);
            assert.match(call.args[1 + SCUR.length], /^-pno-password-[0-9a-f]{24}$/);
            assert.deepStrictEqual(call.args.slice(2 + SCUR.length), ['-y', '--', archive]);
            assert.strictEqual(a.headerEncrypted, false);
            assert.strictEqual(a.file, archive);
            assert.deepStrictEqual(a.items, []);
        });

        it('passes the given password and marks the archive header encrypted', async () => {
            await lt(LT_HEAD);
            const a = await open('se cret');
            assert.ok((await fake.calls())[0].args.includes('-pse cret'));
            assert.strictEqual(a.headerEncrypted, true);
        });

        it('parses files and folders', async () => {
            await lt(
                LT_HEAD +
                    entry({ Name: 'docs', Type: 'Directory', mtime: '2026-11-30 14:03:18,123456789', Attributes: 'D' }) +
                    entry({ Name: 'docs\\readme.txt', Type: 'File', Size: '1234', 'Packed size': '600', mtime: '2020-01-02 03:04:05,5', Attributes: 'A' }) +
                    entry({ Name: 'top.bin', Type: 'File', Size: '7', Modified: '2021-06-07 08:09:10' }),
            );
            const a = await open();
            assert.deepStrictEqual(a.items, [
                { path: 'docs', dir: true, size: 0, mtime: new Date(2026, 10, 30, 14, 3, 18, 123).getTime(), encrypted: false },
                {
                    path: WIN ? 'docs/readme.txt' : 'docs\\readme.txt',
                    dir: false,
                    size: 1234,
                    mtime: new Date(2020, 0, 2, 3, 4, 5, 500).getTime(),
                    encrypted: false,
                },
                { path: 'top.bin', dir: false, size: 7, mtime: new Date(2021, 5, 7, 8, 9, 10).getTime(), encrypted: false },
            ]);
        });

        it('"mtime" wins over "Modified"; no time gives 0', async () => {
            await lt(
                LT_HEAD +
                    entry({ Name: 'a', Type: 'File', mtime: '2020-01-01 00:00:00', Modified: '2021-01-01 00:00:00' }) +
                    entry({ Name: 'b', Type: 'File' }),
            );
            const a = await open();
            assert.strictEqual(a.items[0].mtime, new Date(2020, 0, 1).getTime());
            assert.strictEqual(a.items[1].mtime, 0);
        });

        it('recognizes encrypted files by any line mentioning encryption, but not by the name', async () => {
            await lt(
                LT_HEAD +
                    entry({ Name: 'enc1', Type: 'File', Flags: 'encrypted' }) +
                    entry({ Name: 'enc2', Type: 'File', Compression: 'RAR 5.0(v50) -m3 -md=128K encrypted' }) +
                    entry({ Name: 'encrypted-name.txt', Type: 'File' }) +
                    entry({ Name: 'encdir', Type: 'Directory', Flags: 'encrypted' }),
            );
            const a = await open();
            assert.deepStrictEqual(
                a.items.map(i => [i.path, i.encrypted]),
                [
                    ['enc1', true],
                    ['enc2', true],
                    ['encrypted-name.txt', false],
                    ['encdir', false],
                ],
            );
        });

        it('skips service headers (e.g. the archive comment) and the archive header block', async () => {
            await lt(LT_HEAD + entry({ Name: 'CMT', Type: 'Service', Size: '10' }) + entry({ Name: 'f', Type: 'File' }));
            const a = await open();
            assert.deepStrictEqual(
                a.items.map(i => i.path),
                ['f'],
            );
        });

        it('"Folder" types are folders too; folder size is 0; bad sizes are 0', async () => {
            await lt(LT_HEAD + entry({ Name: 'fo', Type: 'Folder', Size: '99' }) + entry({ Name: 'bad', Type: 'File', Size: '?' }));
            const a = await open();
            assert.deepStrictEqual(
                a.items.map(i => [i.path, i.dir, i.size]),
                [
                    ['fo', true, 0],
                    ['bad', false, 0],
                ],
            );
        });

        it('strips slashes and drops entries without a name', async () => {
            await lt(LT_HEAD + entry({ Name: '\\lead\\', Type: 'Directory' }) + entry({ Name: '', Type: 'File' }) + entry({ Name: '/x/', Type: 'File' }));
            const a = await open();
            assert.deepStrictEqual(
                a.items.map(i => i.path),
                WIN ? ['lead', 'x'] : ['\\lead\\', 'x'],
            );
        });

        it('names may contain colons', async () => {
            await lt(LT_HEAD + entry({ Name: 'a: b.txt', Type: 'File', Size: '3' }));
            const a = await open();
            assert.strictEqual(a.items[0].path, 'a: b.txt');
        });

        for (const encoding of ['utf8', 'utf16le', 'utf16bom'] as const) {
            it(`decodes ${encoding} output`, async () => {
                await lt((LT_HEAD + entry({ Name: 'äöü\\日本.txt', Type: 'File', Size: '5' })).replace(/\n/g, '\r\n'), encoding);
                const a = await open();
                assert.deepStrictEqual(
                    a.items.map(i => i.path),
                    [WIN ? 'äöü/日本.txt' : 'äöü\\日本.txt'],
                );
            });
        }

        it('exit code 1 (warning) is accepted', async () => {
            await lt(LT_HEAD + entry({ Name: 'w', Type: 'File' }), 'utf8', 1);
            assert.strictEqual((await open()).items.length, 1);
        });
    });

    describe('errors', () => {
        it('exit code 11 without a password: a password is required', async () => {
            await lt('', 'utf8', 11);
            const err = await rejects(open());
            assert.ok(err instanceof PasswordRequiredError);
            assert.strictEqual(err.wrong, false);
        });

        it('exit code 11 with a password: the password is wrong', async () => {
            await lt('', 'utf8', 11);
            const err = await rejects(open('x'));
            assert.ok(err instanceof PasswordRequiredError);
            assert.strictEqual(err.wrong, true);
        });

        it('"The specified password is incorrect." with another exit code is a password error', async () => {
            await lt('', 'utf8', 3, 'The specified password is incorrect.');
            const err = await rejects(open('x'));
            assert.ok(err instanceof PasswordRequiredError);
            assert.strictEqual(err.wrong, true);
        });

        it('other errors carry the output of the program', async () => {
            await lt('', 'utf8', 6, '\nCannot open C:\\x.rar\nThe system cannot find the file specified.\n');
            const err = await rejects(open());
            assert.ok(!(err instanceof PasswordRequiredError));
            assert.strictEqual(err.message, 'RAR: Cannot open C:\\x.rar The system cannot find the file specified.');
        });

        it('UTF-16 error output is decoded', async () => {
            await fake.set({ rules: [{ args: '^lt ', code: 2, stdout: 'Fatal: something broke', encoding: 'utf16bom' }] });
            const err = await rejects(open());
            assert.strictEqual(err.message, 'RAR: Fatal: something broke');
        });

        const exits: [number, string][] = [
            [2, 'a fatal error occurred.'],
            [3, 'the archive is damaged (CRC error).'],
            [4, 'the archive is locked.'],
            [5, 'cannot write to the disk.'],
            [6, 'cannot open a file.'],
            [7, 'wrong command line.'],
            [8, 'not enough memory.'],
            [9, 'cannot create a file.'],
            [10, 'no files matching the given names.'],
            [255, 'cancelled.'],
            [42, 'failed with exit code 42.'],
        ];
        for (const [code, text] of exits) {
            it(`exit code ${code} without output: "${text}"`, async () => {
                await lt('', 'utf8', code);
                const err = await rejects(open());
                assert.ok(!(err instanceof PasswordRequiredError));
                assert.strictEqual(err.message, `RAR: ${text}`);
            });
        }

        it('a CRC error is a wrong password only for encrypted entries', async () => {
            await fake.set({
                rules: [
                    { args: '^lt ', stdout: LT_HEAD },
                    { args: '^p ', code: 3 },
                ],
            });
            const a = await open();
            const enc: ArchiveItem = { path: 'e', dir: false, size: 1, mtime: 0, encrypted: true };
            const plain: ArchiveItem = { ...enc, path: 'p', encrypted: false };
            const e1 = await rejects(a.read(enc, 'bad'));
            assert.ok(e1 instanceof PasswordRequiredError);
            assert.strictEqual(e1.wrong, true);
            const e2 = await rejects(a.read(plain, undefined));
            assert.ok(!(e2 instanceof PasswordRequiredError));
            assert.strictEqual(e2.message, 'RAR: the archive is damaged (CRC error).');
        });

        it('binary output of "p" is not used for messages', async () => {
            await fake.set({
                rules: [
                    { args: '^lt ', stdout: LT_HEAD },
                    { args: '^p ', code: 2, stdout: 'wrong password' },
                ],
            });
            const a = await open();
            const err = await rejects(a.read({ path: 'p', dir: false, size: 1, mtime: 0, encrypted: false }, undefined));
            assert.ok(!(err instanceof PasswordRequiredError));
            assert.strictEqual(err.message, 'RAR: a fatal error occurred.');
        });
    });

    describe('reading entries', () => {
        it('prints the entry with "p -inul", native path separators and "-p-" without password', async () => {
            await fake.set({
                rules: [
                    { args: '^lt ', stdout: LT_HEAD },
                    { args: '^p ', stdoutB64: Buffer.from([1, 0, 2, 0xfe]).toString('base64') },
                ],
            });
            const a = await open();
            const data = await a.read({ path: 'd/e/f.bin', dir: false, size: 4, mtime: 0, encrypted: false }, undefined);
            assert.deepStrictEqual([...data], [1, 0, 2, 0xfe]);
            const calls = await fake.calls();
            assert.deepStrictEqual(calls[1].args, ['p', '-inul', '-p-', '-y', '--', archive, nat('d/e/f.bin')]);
        });

        it('passes the password when given', async () => {
            await fake.set({ rules: [{ args: '^lt ', stdout: LT_HEAD }, { args: '^p ', stdout: 'x' }] });
            const a = await open();
            await a.read({ path: 'f', dir: false, size: 1, mtime: 0, encrypted: true }, 'pw');
            assert.ok((await fake.calls())[1].args.includes('-ppw'));
        });

        it('folders read as empty and encrypted entries need a password, without running rar', async () => {
            await fake.set({ rules: [{ args: '^lt ', stdout: LT_HEAD }] });
            const a = await open();
            assert.strictEqual((await a.read({ path: 'd', dir: true, size: 0, mtime: 0, encrypted: false }, undefined)).length, 0);
            const err = await rejects(a.read({ path: 'f', dir: false, size: 1, mtime: 0, encrypted: true }, undefined));
            assert.ok(err instanceof PasswordRequiredError);
            assert.strictEqual(err.wrong, false);
            assert.strictEqual((await fake.calls()).length, 1);
        });
    });

    describe('RarFormat', () => {
        let tools: ExternalTools | undefined;
        afterEach(async () => {
            tools?.dispose();
            tools = undefined;
            await resetIntegrations();
        });
        const missing = () => path.join(tmp.dir, 'missing', 'x.exe');

        async function makeTools(rar: string | undefined, sevenZip: string | undefined, rules = [{ noArgs: true, stdout: RAR_BANNER }]) {
            await fake.set({ rules, rar: true });
            await setIntegration('rarPath', rar);
            await setIntegration('sevenZipPath', sevenZip);
            tools = new ExternalTools();
            await tools.checkAll(true);
            return new RarFormat(tools);
        }

        it('properties and canOpen', () => {
            const f = new RarFormat(new ExternalTools());
            assert.strictEqual(f.id, 'rar');
            assert.strictEqual(f.label, 'RAR');
            assert.strictEqual(f.extension, '.rar');
            assert.deepStrictEqual(f.capabilities, {
                compression: ['store', 'fastest', 'normal', 'best'],
                encryption: ['none', 'files', 'filesAndHeader'],
                volumes: false,
                encryptionMethod: 'AES-256',
            });
            assert.ok(f.canOpen(vscode.Uri.file('C:\\a.rar')));
            assert.ok(f.canOpen(vscode.Uri.file('C:\\A.RAR')));
            assert.ok(!f.canOpen(vscode.Uri.file('C:\\a.part1.rar.bak')));
            assert.ok(!f.canOpen(vscode.Uri.file('C:\\a.r00')));
        });

        it('with neither program: cannot open, cannot write', async () => {
            const f = await makeTools(missing(), missing());
            assert.strictEqual(f.write, undefined);
            assert.strictEqual(f.writeUnavailable, `To create and change RAR archives, ${RAR_HINT}`);
            const err = await rejects(f.open(vscode.Uri.file(archive), undefined));
            assert.strictEqual(err.message, OPEN_HINT);
        });

        it('with only 7-Zip: opens with 7-Zip, cannot write', async function () {
            const sz = findSevenZip();
            if (!sz) {
                this.skip();
            }
            const f = await makeTools(missing(), sz);
            assert.strictEqual(f.write, undefined);
            assert.strictEqual(
                f.writeUnavailable,
                `RAR archives are opened with 7-Zip, which cannot change them. To create and change RAR archives, ${RAR_HINT}`,
            );
            // Not a real RAR file: the error comes from 7-Zip, which shows that 7-Zip was used
            const file = path.join(tmp.dir, 'notreally.rar');
            await fsp.writeFile(file, 'not a rar archive');
            const err = await rejects(f.open(vscode.Uri.file(file), undefined));
            assert.ok(err.message.startsWith('7-Zip: '), err.message);
        });

        it('with RAR: opens with RAR and can write', async () => {
            const f = await makeTools(node, missing());
            assert.strictEqual(typeof f.write, 'function');
            assert.strictEqual(f.writeUnavailable, undefined);
            await fsp.writeFile(archive, JSON.stringify({ entries: [{ name: 'k.txt', dir: false, data: Buffer.from('K').toString('base64'), mtime: 0 }] }));
            const r = await f.open(vscode.Uri.file(archive), undefined);
            assert.ok(r instanceof RarArchive);
            assert.deepStrictEqual(names(r), ['k.txt']);
            assert.strictEqual((await r.read(r.items[0], undefined)).toString(), 'K');
        });

        it('write fails with a hint when RAR disappeared', async () => {
            const f = await makeTools(node, missing());
            const write = f.write!;
            await fake.set({ rules: [{ noArgs: true, stdout: 'not rar any more' }] });
            await tools!.check('rar', true);
            const err = await rejects(write(vscode.Uri.file(path.join(tmp.dir, 'n.rar')), [add('a', 'A')], undefined, {}));
            assert.strictEqual(err.message, `To create and change RAR archives, ${RAR_HINT}`);
        });

        describe('writing through the emulated RAR', () => {
            let f: RarFormat;
            let file: vscode.Uri;
            let k = 0;
            beforeEach(async () => {
                f = await makeTools(node, missing());
                file = vscode.Uri.file(path.join(tmp.dir, `w${++k}.rar`));
            });

            const cmds = async () => (await fake.calls()).filter(c => c.args.length > 0);
            const temps = async () => (await fsp.readdir(tmp.dir)).filter(x => x.includes('.tmp'));

            it('creates an archive: "a" in the staging folder with level, "-p-" and native paths', async () => {
                await fake.set({ rules: [], rar: true });
                await f.write!(file, [add('a.txt', 'A', { compression: 'best' }), dirItem('d'), add('d/b.txt', 'B', { compression: 'best' }), dirItem('e')], undefined, {});
                const calls = await cmds();
                assert.deepStrictEqual(
                    calls.map(c => c.args[0]),
                    ['a', 'lt'],
                );
                const a = calls[0];
                assert.deepStrictEqual(a.args.slice(0, 6), ['a', '-idq', '-m5', '-p-', '-y', '--']);
                assert.match(path.basename(a.args[6]), /^\.w\d+\.rar\.[0-9a-f]{8}\.tmp\.rar$/);
                assert.deepStrictEqual(a.args.slice(7), ['a.txt', nat('d/b.txt'), 'e']);
                assert.match(a.cwd, /twin-pane-add-/);
                const r = await f.open(file, undefined);
                assert.deepStrictEqual(names(r), ['a.txt', 'd/b.txt', 'e/']);
                assert.strictEqual((await r.read(get(r, 'd/b.txt'), undefined)).toString(), 'B');
                assert.deepStrictEqual(await temps(), []);
            });

            it('maps the compression levels', async () => {
                await fake.set({ rules: [], rar: true });
                await f.write!(
                    file,
                    [add('s', '1', { compression: 'store' }), add('f', '2', { compression: 'fastest' }), add('n', '3', { compression: 'normal' }), add('b', '4', { compression: 'best' })],
                    undefined,
                    {},
                );
                const levels = (await cmds()).filter(c => c.args[0] === 'a').map(c => c.args[2]);
                assert.deepStrictEqual(levels, ['-m0', '-m1', '-m3', '-m5']);
            });

            it('encrypts files with -p and the header with -hp', async () => {
                await fake.set({ rules: [], rar: true });
                await f.write!(file, [add('e.txt', 'E', { encrypt: true, password: 'fp' })], undefined, {});
                let a = (await cmds()).find(c => c.args[0] === 'a')!;
                assert.strictEqual(a.args[3], '-pfp');
                const r = await f.open(file, undefined);
                assert.strictEqual(get(r, 'e.txt').encrypted, true);
                assert.ok((await rejects(r.read(get(r, 'e.txt'), undefined))) instanceof PasswordRequiredError);
                const wrong = await rejects(r.read(get(r, 'e.txt'), 'xx'));
                assert.ok(wrong instanceof PasswordRequiredError && wrong.wrong);
                assert.strictEqual((await r.read(get(r, 'e.txt'), 'fp')).toString(), 'E');

                const hfile = vscode.Uri.file(path.join(tmp.dir, `hdr${k}.rar`));
                await fake.set({ rules: [], rar: true });
                await f.write!(hfile, [add('h.txt', 'H', { encrypt: true, password: 'ignored' })], undefined, { headerPassword: 'hp' });
                a = (await cmds()).find(c => c.args[0] === 'a')!;
                assert.strictEqual(a.args[3], '-hphp');
                // listFiles for the verification uses the header password
                const ltCall = (await cmds()).find(c => c.args[0] === 'lt')!;
                assert.ok(ltCall.args.includes('-php'));
                const noPw = await rejects(f.open(hfile, undefined));
                assert.ok(noPw instanceof PasswordRequiredError && !noPw.wrong);
                const badPw = await rejects(f.open(hfile, 'bad'));
                assert.ok(badPw instanceof PasswordRequiredError && badPw.wrong);
                const hr = await f.open(hfile, 'hp');
                assert.strictEqual(hr.headerEncrypted, true);
                assert.strictEqual((await hr.read(get(hr, 'h.txt'), 'hp')).toString(), 'H');
            });

            it('updates: delete, rename (also through temporary names), add', async () => {
                await fake.set({ rules: [], rar: true });
                await f.write!(file, [add('a', 'A'), add('b', 'B'), add('c', 'C'), dirItem('d'), add('d/x', 'X')], undefined, {});
                const r = await f.open(file, undefined);
                await fake.set({ rules: [], rar: true });
                await f.write!(
                    file,
                    [keep(get(r, 'a'), 'b'), keep(get(r, 'b'), 'a'), dirItem('e'), keep(get(r, 'd/x'), 'e/x'), add('n', 'N')],
                    r,
                    { sourcePassword: 'sp' },
                );
                const calls = await cmds();
                assert.deepStrictEqual(
                    calls.map(c => c.args[0]),
                    ['d', 'rn', 'rn', 'a', 'lt'],
                );
                const [del, rn1, rn2] = calls;
                assert.deepStrictEqual(del.args.slice(0, 5), ['d', '-idq', '-psp', '-y', '--']);
                assert.deepStrictEqual(del.args.slice(6), ['c']);
                assert.strictEqual(rn1.args[2], '-psp');
                assert.strictEqual(rn1.args.length, 5 + 1 + 6);
                assert.deepStrictEqual(rn1.args.slice(10), [nat('d/x'), nat('e/x')]);
                assert.deepStrictEqual(rn2.args.slice(6).length, 4);
                // "d" is a folder in the source only implicitly here (no entry), so nothing is deleted late
                const r2 = await f.open(file, undefined);
                assert.deepStrictEqual(names(r2), ['a', 'b', 'e/x', 'n']);
                assert.strictEqual((await r2.read(get(r2, 'a'), undefined)).toString(), 'B');
                assert.strictEqual((await r2.read(get(r2, 'b'), undefined)).toString(), 'A');
                assert.deepStrictEqual(await temps(), []);
            });

            it('a header-encrypted archive is updated with -hp everywhere', async () => {
                await fake.set({ rules: [], rar: true });
                await f.write!(file, [add('a', 'A'), add('b', 'B')], undefined, { headerPassword: 'hp' });
                const r = await f.open(file, 'hp');
                await fake.set({ rules: [], rar: true });
                await f.write!(file, [keep(get(r, 'a'), 'a2'), add('c', 'C')], r, { headerPassword: 'hp', sourcePassword: 'hp' });
                const calls = await cmds();
                assert.deepStrictEqual(
                    calls.map(c => [c.args[0], c.args.find(x => /^-(h?p)/.test(x))]),
                    [
                        ['d', '-hphp'],
                        ['rn', '-hphp'],
                        ['a', '-hphp'],
                        ['lt', '-php'],
                    ],
                );
                const r2 = await f.open(file, 'hp');
                assert.deepStrictEqual(names(r2), ['a2', 'c']);
            });

            it('without the header password the update fails and the archive stays', async () => {
                await fake.set({ rules: [], rar: true });
                await f.write!(file, [add('a', 'A'), add('b', 'B')], undefined, { headerPassword: 'hp' });
                const r = await f.open(file, 'hp');
                const before = await fsp.readFile(file.fsPath, 'utf8');
                const err = await rejects(f.write!(file, [keep(get(r, 'a'))], r, {}));
                assert.ok(err instanceof PasswordRequiredError, String(err));
                assert.strictEqual(await fsp.readFile(file.fsPath, 'utf8'), before);
                assert.deepStrictEqual(await temps(), []);
            });

            it('a delete that matches nothing (exit code 10) is accepted, the verification catches the rest', async () => {
                await fake.set({ rules: [], rar: true });
                await f.write!(file, [add('a', 'A'), add('b', 'B')], undefined, {});
                const r = await f.open(file, undefined);
                // Pretend the source still lists "ghost", which the archive does not contain
                const ghost: ArchiveItem = { path: 'ghost', dir: false, size: 0, mtime: 0, encrypted: false };
                const src: ArchiveReader = { items: [...r.items, ghost], read: r.read.bind(r) };
                await fake.set({ rules: [], rar: true });
                await f.write!(file, [keep(get(r, 'a')), keep(get(r, 'b'))], src, {});
                const d = (await cmds()).find(c => c.args[0] === 'd')!;
                assert.deepStrictEqual(d.args.slice(6), ['ghost']);
                const r2 = await f.open(file, undefined);
                assert.deepStrictEqual(names(r2), ['a', 'b']);
            });

            it('splits long argument lists into several calls', async () => {
                // 400 names of 100 characters exceed the 24000 characters per call
                const entries = Array.from({ length: 400 }, (_, i) => ({
                    name: `${String(i).padStart(3, '0')}-${'x'.repeat(96)}`,
                    dir: false,
                    data: '',
                    mtime: 0,
                }));
                await fsp.writeFile(file.fsPath, JSON.stringify({ entries: [...entries, { name: 'stay', dir: false, data: '', mtime: 0 }] }));
                const r = await f.open(file, undefined);
                assert.strictEqual(r.items.length, 401);
                await fake.set({ rules: [], rar: true });
                await f.write!(file, [keep(get(r, 'stay'))], r, {});
                const dels = (await cmds()).filter(c => c.args[0] === 'd');
                assert.ok(dels.length >= 2, `${dels.length} delete calls`);
                const deleted = dels.flatMap(c => c.args.slice(6));
                assert.strictEqual(deleted.length, 400);
                for (const c of dels) {
                    assert.ok(c.args.slice(6).join(' ').length < 24000 + 400);
                }
                const r2 = await f.open(file, undefined);
                assert.deepStrictEqual(names(r2), ['stay']);
            });

            it('splits long rename lists into several calls, keeping pairs together', async () => {
                const entries = Array.from({ length: 200 }, (_, i) => ({
                    name: `${String(i).padStart(3, '0')}-${'y'.repeat(96)}`,
                    dir: false,
                    data: Buffer.from(String(i)).toString('base64'),
                    mtime: 0,
                }));
                await fsp.writeFile(file.fsPath, JSON.stringify({ entries }));
                const r = await f.open(file, undefined);
                await fake.set({ rules: [], rar: true });
                await f.write!(
                    file,
                    r.items.map(i => keep(i, 'r-' + i.path)),
                    r,
                    {},
                );
                const rns = (await cmds()).filter(c => c.args[0] === 'rn');
                assert.ok(rns.length >= 2, `${rns.length} rename calls`);
                for (const c of rns) {
                    const pairs = c.args.slice(6);
                    assert.strictEqual(pairs.length % 2, 0);
                    for (let i = 0; i < pairs.length; i += 2) {
                        assert.strictEqual(pairs[i + 1], 'r-' + pairs[i]);
                    }
                }
                const r2 = await f.open(file, undefined);
                assert.strictEqual(r2.items.length, 200);
                assert.ok(r2.items.every(i => i.path.startsWith('r-')));
                assert.strictEqual((await r2.read(get(r2, 'r-007-' + 'y'.repeat(96)), undefined)).toString(), '7');
            });

            it('refuses to create an empty archive', async () => {
                const err = await rejects(f.write!(file, [], undefined, {}));
                assert.strictEqual(err.message, 'RAR archives cannot be empty. Delete the archive file instead.');
                assert.ok(!fs.existsSync(file.fsPath));
            });
        });
    });
});

describe('rar with real programs', function () {
    this.timeout(60000);
    it('reading a real .rar through RAR or 7-Zip needs a .rar fixture, which needs rar.exe', async function () {
        const rar = findRar();
        const sz = findSevenZip();
        if (!rar || !sz) {
            this.skip();
        }
        const tmp = await makeTempDir('tp-cli-realrar-');
        try {
            await fsp.writeFile(path.join(tmp.dir, 'f.txt'), 'real rar');
            const { runTool } = await import('../../tools');
            const file = path.join(tmp.dir, 'r.rar');
            const res = await runTool(rar!, ['a', '-idq', '--', file, 'f.txt'], { cwd: tmp.dir });
            assert.strictEqual(res.code, 0);
            const viaRar = await RarArchive.open(rar!, file, undefined);
            assert.strictEqual((await viaRar.read(get(viaRar, 'f.txt'), undefined)).toString(), 'real rar');
            const via7z = await SevenZipArchive.open(sz!, file, undefined);
            assert.strictEqual((await via7z.read(get(via7z, 'f.txt'), undefined)).toString(), 'real rar');
        } finally {
            await tmp.cleanup();
        }
    });
});
