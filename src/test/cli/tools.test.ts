// src/tools.ts: TOOLS.identify, runTool, ToolRunError and ExternalTools (discovery through
// the settings and PATH), with real node.exe, fake programs and the real 7-Zip.
import * as assert from 'assert';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { ExternalTools, TOOLS, ToolRunError, ToolStatus, runTool } from '../../tools';
import { findSevenZip, makeTempDir, rejects } from '../helpers';
import { FakeTool, RAR_BANNER, SEVEN_ZIP_BANNER, findNode, resetIntegrations, setIntegration, waitFor } from './fakeTool';

const WIN = process.platform === 'win32';

describe('tools TOOLS.identify', () => {
    const sz = TOOLS.sevenZip;
    const rar = TOOLS.rar;

    it('describes both programs', () => {
        assert.deepStrictEqual(Object.keys(TOOLS).sort(), ['rar', 'sevenZip']);
        assert.strictEqual(sz.name, '7-Zip');
        assert.strictEqual(sz.setting, 'sevenZipPath');
        assert.deepStrictEqual(sz.candidates, ['7z', '7zz', '7za']);
        assert.strictEqual(rar.name, 'WinRAR');
        assert.strictEqual(rar.setting, 'rarPath');
        assert.deepStrictEqual(rar.candidates, ['rar']);
    });

    it('7-Zip: reads the version of the full console program', () => {
        assert.deepStrictEqual(sz.identify('\n7-Zip 23.01 (x64) : Copyright (c) 1999-2023 Igor Pavlov'), {
            version: '23.01',
            note: undefined,
        });
        assert.deepStrictEqual(sz.identify('7-Zip (z) 24.08 (x64)'), { version: '24.08', note: undefined });
        assert.deepStrictEqual(sz.identify('   7-Zip 9.20  Copyright'), { version: '9.20', note: undefined });
    });
    it('7-Zip: p7zip banner with bitness', () => {
        assert.deepStrictEqual(sz.identify('p7zip info\n7-Zip [64] 16.02 : Copyright'), { version: '16.02', note: undefined });
    });
    it('7-Zip: notes for the standalone and reduced versions', () => {
        const a = sz.identify('7-Zip (a) 23.01 (x64)');
        assert.ok(a && 'version' in a);
        assert.strictEqual(a.version, '23.01');
        assert.match(a.note!, /Standalone version \(7za\)/);
        const r = sz.identify('7-Zip (r) 23.01');
        assert.ok(r && 'version' in r);
        assert.match(r.note!, /Reduced version \(7zr\): only 7z archives/);
    });
    it('7-Zip: unknown output is not identified', () => {
        assert.strictEqual(sz.identify(''), undefined);
        assert.strictEqual(sz.identify('Usage: 7z'), undefined);
        assert.strictEqual(sz.identify('Some 7-Zip 23.01 mention in the middle of a line'), undefined);
        assert.strictEqual(sz.identify('7-Zip x.y'), undefined);
        assert.strictEqual(sz.identify(RAR_BANNER), undefined);
    });
    it('RAR: reads the version', () => {
        assert.deepStrictEqual(rar.identify(RAR_BANNER), { version: '7.01' });
        assert.deepStrictEqual(rar.identify('RAR 5.50   Copyright'), { version: '5.50' });
    });
    it('RAR: UnRAR is rejected with an explanation', () => {
        const r = rar.identify('\nUNRAR 7.01 freeware      Copyright (c) 1993-2024 Alexander Roshal\n');
        assert.ok(r && 'problem' in r);
        assert.match(r.problem, /UnRAR, which can only extract/);
    });
    it('RAR: unknown output is not identified', () => {
        assert.strictEqual(rar.identify(''), undefined);
        assert.strictEqual(rar.identify(SEVEN_ZIP_BANNER), undefined);
        assert.strictEqual(rar.identify('WinRAR 7.01'), undefined);
    });
});

describe('tools runTool', function () {
    let node: string | undefined;
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;

    before(async function () {
        node = findNode();
        tmp = await makeTempDir('tp-cli-run-');
    });
    after(async () => {
        await tmp?.cleanup();
    });
    beforeEach(function () {
        if (!node) {
            this.skip();
        }
    });

    it('collects stdout and stderr as buffers and returns the exit code', async () => {
        const r = await runTool(node!, ['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exitCode = 7']);
        assert.ok(Buffer.isBuffer(r.stdout));
        assert.strictEqual(r.stdout.toString(), 'out');
        assert.strictEqual(r.stderr.toString(), 'err');
        assert.strictEqual(r.code, 7);
    });

    it('passes arguments as they are, without a shell', async () => {
        const args = ['a b', '"quoted"', '%PATH%', '$HOME', 'x&y|z', '<>', 'äöü', ''];
        const r = await runTool(node!, ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...args]);
        assert.deepStrictEqual(JSON.parse(r.stdout.toString()), args);
    });

    it('handles binary output', async () => {
        const r = await runTool(node!, ['-e', 'process.stdout.write(Buffer.from([0,1,2,255,254,0]))']);
        assert.deepStrictEqual([...r.stdout], [0, 1, 2, 255, 254, 0]);
    });

    it('handles large output', async () => {
        const r = await runTool(node!, ['-e', 'process.stdout.write("x".repeat(3000000))']);
        assert.strictEqual(r.stdout.length, 3000000);
    });

    it('runs in the given working folder', async () => {
        const r = await runTool(node!, ['-e', 'process.stdout.write(process.cwd())'], { cwd: tmp.dir });
        assert.strictEqual(fs.realpathSync(r.stdout.toString()).toLowerCase(), fs.realpathSync(tmp.dir).toLowerCase());
    });

    it('closes stdin, so a program reading it gets end of file', async () => {
        const r = await runTool(node!, ['-e', 'let n=0; process.stdin.on("data",b=>n+=b.length); process.stdin.on("end",()=>process.stdout.write("eof "+n))'], {
            timeoutMs: 10000,
        });
        assert.strictEqual(r.stdout.toString(), 'eof 0');
    });

    it('writes stdout to a file when asked, leaving stdout in the result empty', async () => {
        const file = path.join(tmp.dir, 'out.bin');
        const r = await runTool(node!, ['-e', 'process.stdout.write("y".repeat(100000)); process.stderr.write("e")'], { stdoutFile: file });
        assert.strictEqual(r.stdout.length, 0);
        assert.strictEqual(r.stderr.toString(), 'e');
        assert.strictEqual((await fsp.readFile(file, 'utf8')).length, 100000);
    });

    it('rejects when the stdout file cannot be written', async () => {
        const file = path.join(tmp.dir, 'no-such-folder', 'out.bin');
        const err = await rejects(runTool(node!, ['-e', 'process.stdout.write("x")'], { stdoutFile: file }));
        assert.ok(!(err instanceof ToolRunError) || /ENOENT/.test(err.message));
    });

    it('a missing program rejects with ToolRunError', async () => {
        const exe = path.join(tmp.dir, 'does-not-exist.exe');
        const err = await rejects(runTool(exe, []));
        assert.ok(err instanceof ToolRunError);
        assert.ok(err instanceof Error);
        assert.ok(err.message.startsWith(`Cannot run ${exe}: `), err.message);
    });

    // spawn() throws synchronously for a file that is not a program (EFTYPE on Windows);
    // that must reject with a ToolRunError like a start error reported through 'error'.
    it('a file that is not a program rejects with ToolRunError', async function () {
        if (!WIN) {
            this.skip();
        }
        const txt = path.join(tmp.dir, 'readme.txt');
        await fsp.writeFile(txt, 'text');
        const err = await rejects(runTool(txt, []));
        assert.ok(err instanceof ToolRunError, String(err));
        assert.ok(err.message.startsWith(`Cannot run ${txt}: `), err.message);
    });

    it('a program that does not finish in time is killed and rejects', async function () {
        this.timeout(10000);
        const start = Date.now();
        const err = await rejects(runTool(node!, ['-e', 'setTimeout(()=>{}, 60000)'], { timeoutMs: 500 }));
        assert.ok(err instanceof ToolRunError);
        assert.strictEqual(err.message, `${path.basename(node!)} did not finish within 0.5 seconds.`);
        assert.ok(Date.now() - start < 5000);
    });

    it('a fast program is not affected by the timeout', async () => {
        const r = await runTool(node!, ['-e', 'process.stdout.write("ok")'], { timeoutMs: 10000 });
        assert.strictEqual(r.stdout.toString(), 'ok');
    });
});

describe('tools ExternalTools', function () {
    this.timeout(30000);
    let node: string | undefined;
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let fake: FakeTool;
    let savedPath: string | undefined;
    const created: ExternalTools[] = [];

    const make = () => {
        const t = new ExternalTools();
        created.push(t);
        return t;
    };

    before(async function () {
        node = findNode();
        tmp = await makeTempDir('tp-cli-tools-');
        savedPath = process.env['PATH'];
        await resetIntegrations();
        if (node) {
            fake = new FakeTool(tmp.dir, node);
            await fake.install();
        }
    });
    after(async () => {
        fake?.uninstall();
        process.env['PATH'] = savedPath;
        await resetIntegrations();
        await tmp?.cleanup();
    });
    afterEach(async () => {
        for (const t of created.splice(0)) {
            t.dispose();
        }
        process.env['PATH'] = savedPath;
        await resetIntegrations();
    });

    function needNode(ctx: Mocha.Context) {
        if (!node) {
            ctx.skip();
        }
    }

    /** PATH with only `dir` (plus nothing else), so no real program is found. */
    const onlyPath = (...dirs: string[]) => {
        process.env['PATH'] = dirs.join(path.delimiter);
    };

    it('reports "missing" with the searched names when nothing is in PATH', async () => {
        onlyPath(path.join(tmp.dir, 'empty-path'));
        const t = make();
        const [sz, rar] = await t.checkAll(true);
        assert.deepStrictEqual(sz, {
            id: 'sevenZip',
            state: 'missing',
            configured: false,
            message: WIN ? 'Not found in PATH (looked for 7z.exe, 7zz.exe, 7za.exe).' : 'Not found in PATH (looked for 7z, 7zz, 7za).',
        });
        assert.strictEqual(rar.id, 'rar');
        assert.strictEqual(rar.state, 'missing');
        assert.strictEqual(rar.message, WIN ? 'Not found in PATH (looked for rar.exe).' : 'Not found in PATH (looked for rar).');
        assert.strictEqual(t.available('sevenZip'), undefined);
        assert.strictEqual(t.available('rar'), undefined);
        assert.strictEqual(await t.resolve('sevenZip'), undefined);
    });

    it('reports "missing" with an empty PATH', async () => {
        process.env['PATH'] = '';
        const t = make();
        const s = await t.check('rar', true);
        assert.strictEqual(s.state, 'missing');
    });

    it('a configured file that does not exist is "invalid"', async () => {
        const missing = path.join(tmp.dir, 'nope', '7z.exe');
        await setIntegration('sevenZipPath', missing);
        const t = make();
        const s = await t.check('sevenZip', true);
        assert.deepStrictEqual(s, {
            id: 'sevenZip',
            state: 'invalid',
            path: missing,
            configured: true,
            message: 'The selected file does not exist.',
        });
        assert.strictEqual(t.available('sevenZip'), undefined);
        assert.strictEqual(await t.resolve('sevenZip'), undefined);
    });

    it('a configured folder is "invalid" like a missing file', async () => {
        await setIntegration('rarPath', tmp.dir);
        const s = await make().check('rar', true);
        assert.strictEqual(s.state, 'invalid');
        assert.strictEqual(s.message, 'The selected file does not exist.');
    });

    it('a configured path is trimmed, unquoted and made absolute', async () => {
        await setIntegration('rarPath', '  "relative\\no-rar.exe"  ');
        const t = make();
        assert.strictEqual(t.configuredPath('rar'), '"relative\\no-rar.exe"');
        const s = await t.check('rar', true);
        assert.strictEqual(s.path, path.resolve('relative\\no-rar.exe'));
        assert.strictEqual(s.state, 'invalid');
    });

    it('configuredPath is empty when nothing is set', () => {
        const t = make();
        assert.strictEqual(t.configuredPath('sevenZip'), '');
        assert.strictEqual(t.configuredPath('rar'), '');
    });

    it('a configured program with unknown output is "invalid"', async function () {
        needNode(this);
        await fake.set({ rules: [{ noArgs: true, stdout: 'Hello, I am something else' }] });
        await setIntegration('sevenZipPath', node);
        const s = await make().check('sevenZip', true);
        assert.deepStrictEqual(s, {
            id: 'sevenZip',
            state: 'invalid',
            path: node,
            configured: true,
            message: 'Not supported: this is not the 7-Zip console program (7z.exe).',
        });
    });

    it('a configured file that cannot be run is "invalid" with the error as note', async function () {
        if (!WIN) {
            this.skip();
        }
        const txt = path.join(tmp.dir, 'fake7z.txt');
        await fsp.writeFile(txt, 'not a program');
        await setIntegration('sevenZipPath', txt);
        const s = await make().check('sevenZip', true);
        assert.strictEqual(s.state, 'invalid');
        assert.strictEqual(s.message, 'Not supported: this is not the 7-Zip console program (7z.exe).');
        // The note holds the start error (see the runTool test for a file that is not a program)
        assert.ok(s.note, 'note with the error');
    });

    it('a configured program that hangs is "invalid" after 5 seconds', async function () {
        needNode(this);
        this.timeout(20000);
        await fake.set({ rules: [{ noArgs: true, sleepMs: 15000, stdout: SEVEN_ZIP_BANNER }] });
        await setIntegration('sevenZipPath', node);
        const start = Date.now();
        const s = await make().check('sevenZip', true);
        assert.strictEqual(s.state, 'invalid');
        assert.match(s.note ?? '', /did not finish within 5 seconds/);
        assert.ok(Date.now() - start < 12000);
    });

    it('a configured 7-Zip is "found" with version and the output of stderr counts too', async function () {
        needNode(this);
        await fake.set({ rules: [{ noArgs: true, stderr: SEVEN_ZIP_BANNER, code: 7 }] });
        await setIntegration('sevenZipPath', node);
        const t = make();
        await t.checkAll();
        await fake.set({ rules: [{ noArgs: true, stderr: SEVEN_ZIP_BANNER, code: 7 }] });
        const s = await t.check('sevenZip', true);
        assert.deepStrictEqual(s, {
            id: 'sevenZip',
            state: 'found',
            path: node,
            version: '23.01',
            configured: true,
            message: '7-Zip 23.01 found.',
            note: undefined,
        });
        assert.strictEqual(t.available('sevenZip'), node);
        assert.strictEqual(await t.resolve('sevenZip'), node);
        // Verification runs the program without arguments
        assert.deepStrictEqual(
            (await fake.calls()).map(c => c.args),
            [[]],
        );
    });

    it('the standalone 7za gets its note', async function () {
        needNode(this);
        await fake.set({ rules: [{ noArgs: true, stdout: '7-Zip (a) 23.01 (x64) : Copyright' }] });
        await setIntegration('sevenZipPath', node);
        const s = await make().check('sevenZip', true);
        assert.strictEqual(s.state, 'found');
        assert.match(s.note ?? '', /Standalone/);
    });

    it('a configured UnRAR is "invalid" with the problem in the message', async function () {
        needNode(this);
        await fake.set({ rules: [{ noArgs: true, stdout: 'UNRAR 7.01 freeware' }] });
        await setIntegration('rarPath', node);
        const s = await make().check('rar', true);
        assert.strictEqual(s.state, 'invalid');
        assert.strictEqual(s.configured, true);
        assert.strictEqual(s.message, 'Not supported. This is UnRAR, which can only extract. Select rar.exe from the WinRAR folder instead.');
    });

    it('a configured RAR is "found"', async function () {
        needNode(this);
        await fake.set({ rules: [{ noArgs: true, stdout: RAR_BANNER }] });
        await setIntegration('rarPath', node);
        const s = await make().check('rar', true);
        assert.strictEqual(s.state, 'found');
        assert.strictEqual(s.version, '7.01');
        assert.strictEqual(s.message, 'WinRAR 7.01 found.');
    });

    it('finds programs in PATH (quoted folders too)', async function () {
        needNode(this);
        const binDir = path.join(tmp.dir, 'bin path');
        const exe = await fake.linkAs(binDir, 'rar');
        await fake.set({ rules: [{ exe: 'rar', noArgs: true, stdout: RAR_BANNER }] });
        onlyPath(path.join(tmp.dir, 'empty-path'), `"${binDir}"`);
        const s = await make().check('rar', true);
        assert.deepStrictEqual(s, {
            id: 'rar',
            state: 'found',
            path: exe,
            version: '7.01',
            configured: false,
            message: 'WinRAR 7.01 found in PATH.',
            note: undefined,
        });
    });

    it('skips candidates in PATH that are not the expected program', async function () {
        needNode(this);
        const dir1 = path.join(tmp.dir, 'p1');
        const dir2 = path.join(tmp.dir, 'p2');
        await fake.linkAs(dir1, '7z');
        const za = await fake.linkAs(dir2, '7za');
        await fake.set({
            rules: [
                { exe: '7z', noArgs: true, stdout: 'I am not 7-Zip' },
                { exe: '7za', noArgs: true, stdout: '7-Zip (a) 9.20' },
            ],
        });
        onlyPath(dir1, dir2);
        const t = make();
        await t.checkAll();
        await fake.set({
            rules: [
                { exe: '7z', noArgs: true, stdout: 'I am not 7-Zip' },
                { exe: '7za', noArgs: true, stdout: '7-Zip (a) 9.20' },
            ],
        });
        const s = await t.check('sevenZip', true);
        assert.strictEqual(s.state, 'found');
        assert.strictEqual(s.path, za);
        assert.strictEqual(s.version, '9.20');
        assert.deepStrictEqual(
            (await fake.calls()).map(c => c.exe),
            ['7z', '7za'],
        );
    });

    it('prefers 7z over 7zz and 7za, and the first PATH folder', async function () {
        needNode(this);
        const dir1 = path.join(tmp.dir, 'q1');
        const dir2 = path.join(tmp.dir, 'q2');
        await fake.linkAs(dir1, '7za');
        const first = await fake.linkAs(dir1, '7z');
        await fake.linkAs(dir2, '7z');
        await fake.set({ rules: [{ noArgs: true, stdout: SEVEN_ZIP_BANNER }] });
        onlyPath(dir1, dir2);
        const s = await make().check('sevenZip', true);
        assert.strictEqual(s.path, first);
    });

    it('all candidates in PATH invalid means "missing"', async function () {
        needNode(this);
        const dir = path.join(tmp.dir, 'r1');
        await fake.linkAs(dir, '7zz');
        await fake.set({ rules: [{ noArgs: true, stdout: 'nothing useful' }] });
        onlyPath(dir);
        const s = await make().check('sevenZip', true);
        assert.strictEqual(s.state, 'missing');
    });

    it('a configured path is used instead of PATH, even if it is invalid', async function () {
        needNode(this);
        const dir = path.join(tmp.dir, 's1');
        await fake.linkAs(dir, 'rar');
        await fake.set({ rules: [{ noArgs: true, stdout: RAR_BANNER }] });
        onlyPath(dir);
        await setIntegration('rarPath', path.join(tmp.dir, 'missing-rar.exe'));
        const s = await make().check('rar', true);
        assert.strictEqual(s.state, 'invalid');
        assert.strictEqual(s.configured, true);
    });

    describe('caching', () => {
        it('current() is undefined until the first check finished', async () => {
            onlyPath(path.join(tmp.dir, 'empty-path'));
            const t = make();
            assert.strictEqual(t.current('rar'), undefined);
            const s = await t.check('rar');
            assert.strictEqual(t.current('rar'), s);
        });

        it('the constructor checks both programs and fires onDidChange for each', async () => {
            onlyPath(path.join(tmp.dir, 'empty-path'));
            const t = make();
            const fired: string[] = [];
            t.onDidChange(id => fired.push(id));
            await waitFor(() => fired.length >= 2);
            assert.deepStrictEqual(fired.sort(), ['rar', 'sevenZip']);
            assert.strictEqual(t.current('sevenZip')?.state, 'missing');
        });

        it('check() returns the cached status unless forced', async function () {
            needNode(this);
            await fake.set({ rules: [{ noArgs: true, stdout: RAR_BANNER }] });
            await setIntegration('rarPath', node);
            const t = make();
            await t.checkAll();
            const s1 = await t.check('rar', true);
            await fake.set({ rules: [{ noArgs: true, stdout: RAR_BANNER }] }); // clears the log
            const s2 = await t.check('rar');
            assert.strictEqual(s2, s1);
            assert.deepStrictEqual(await fake.calls(), []);
            const s3 = await t.check('rar', true);
            assert.notStrictEqual(s3, s1);
            assert.deepStrictEqual(s3, s1);
            assert.strictEqual((await fake.calls()).length, 1);
        });

        it('a normal check during a forced one returns the cached status', async function () {
            needNode(this);
            await fake.set({ rules: [{ noArgs: true, stdout: RAR_BANNER }] });
            await setIntegration('rarPath', node);
            const t = make();
            await t.check('rar', true);
            await fake.set({ rules: [{ noArgs: true, stdout: RAR_BANNER, sleepMs: 300 }] });
            const p1 = t.check('rar', true);
            // While a forced check runs, a normal check returns the cached status at once
            const cached = await t.check('rar');
            assert.strictEqual(cached.state, 'found');
            const s1 = await p1;
            assert.strictEqual(s1.state, 'found');
            assert.strictEqual(t.current('rar'), s1);
        });

        it('a forced check replaces a running one; only the last result is stored', async function () {
            needNode(this);
            await fake.set({ rules: [{ noArgs: true, stdout: RAR_BANNER }] });
            await setIntegration('rarPath', node);
            const t = make();
            await t.checkAll();
            await fake.set({ rules: [{ noArgs: true, stdout: RAR_BANNER, sleepMs: 800 }] });
            const slow = t.check('rar', true);
            // Wait until the slow run has read its behavior
            await waitFor(async () => (await fake.calls()).length > 0);
            await fake.set({ rules: [{ noArgs: true, stdout: 'garbage' }] });
            const fast = await t.check('rar', true);
            assert.strictEqual(fast.state, 'invalid');
            const old = await slow;
            assert.strictEqual(old.state, 'found');
            // The older result does not overwrite the newer one
            assert.strictEqual(t.current('rar'), fast);
        });

        it('resolve() checks again when the program was missing (it may have been installed)', async function () {
            needNode(this);
            const dir = path.join(tmp.dir, 'later');
            onlyPath(dir);
            const t = make();
            assert.strictEqual((await t.check('rar', true)).state, 'missing');
            const exe = await fake.linkAs(dir, 'rar');
            await fake.set({ rules: [{ noArgs: true, stdout: RAR_BANNER }] });
            assert.strictEqual(t.available('rar'), undefined);
            assert.strictEqual(await t.resolve('rar'), exe);
            assert.strictEqual(t.available('rar'), exe);
        });

        it('resolve() does not retry a configured program that is invalid', async function () {
            needNode(this);
            await fake.set({ rules: [{ noArgs: true, stdout: 'garbage' }] });
            await setIntegration('rarPath', node);
            const t = make();
            await t.checkAll();
            assert.strictEqual((await t.check('rar', true)).state, 'invalid');
            await fake.set({ rules: [{ noArgs: true, stdout: RAR_BANNER }] });
            assert.strictEqual(await t.resolve('rar'), undefined);
            assert.deepStrictEqual(await fake.calls(), []);
        });

        it('a change of the setting triggers a new check and onDidChange', async function () {
            needNode(this);
            await fake.set({ rules: [{ noArgs: true, stdout: RAR_BANNER }] });
            onlyPath(path.join(tmp.dir, 'empty-path'));
            const t = make();
            await t.checkAll();
            assert.strictEqual((await t.check('rar', true)).state, 'missing');
            const fired: string[] = [];
            t.onDidChange(id => fired.push(id));
            await setIntegration('rarPath', node);
            await waitFor(() => t.current('rar')?.state === 'found');
            assert.ok(fired.includes('rar'));
            assert.ok(!fired.includes('sevenZip'), 'only the changed program is checked');
        });

        it('configure() stores the path globally, checks it, and undefined clears it', async function () {
            needNode(this);
            await fake.set({ rules: [{ noArgs: true, stdout: RAR_BANNER }] });
            onlyPath(path.join(tmp.dir, 'empty-path'));
            const t = make();
            const s: ToolStatus = await t.configure('rar', node);
            assert.strictEqual(s.state, 'found');
            assert.strictEqual(t.configuredPath('rar'), node);
            const cleared = await t.configure('rar', undefined);
            assert.strictEqual(t.configuredPath('rar'), '');
            assert.strictEqual(cleared.state, 'missing');
            // An empty string also means "search PATH"
            await t.configure('rar', '');
            assert.strictEqual(t.configuredPath('rar'), '');
        });

        it('dispose() stops listening to setting changes', async function () {
            needNode(this);
            onlyPath(path.join(tmp.dir, 'empty-path'));
            const t = new ExternalTools();
            await t.checkAll();
            t.dispose();
            await fake.set({ rules: [{ noArgs: true, stdout: RAR_BANNER }] });
            await setIntegration('rarPath', node);
            await new Promise(r => setTimeout(r, 500));
            assert.strictEqual(t.current('rar')?.state, 'missing');
        });
    });

    describe('with the real 7-Zip', () => {
        const sevenZip = findSevenZip();
        it('identifies the installed 7-Zip when configured', async function () {
            if (!sevenZip) {
                this.skip();
            }
            await setIntegration('sevenZipPath', sevenZip);
            const s = await make().check('sevenZip', true);
            assert.strictEqual(s.state, 'found', s.message);
            assert.match(s.version!, /^\d+\.\d+$/);
            assert.strictEqual(s.message, `7-Zip ${s.version} found.`);
            assert.strictEqual(s.note, undefined);
        });
        it('finds the installed 7-Zip through PATH', async function () {
            if (!sevenZip) {
                this.skip();
            }
            onlyPath(path.dirname(sevenZip!));
            const s = await make().check('sevenZip', true);
            assert.strictEqual(s.state, 'found');
            assert.strictEqual(s.configured, false);
            assert.strictEqual(s.path!.toLowerCase(), sevenZip!.toLowerCase());
            assert.match(s.message, / found in PATH\.$/);
        });
    });
});
