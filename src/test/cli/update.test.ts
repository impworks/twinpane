// updateArchive (src/archive/cli.ts) driven through an in-memory fake CliArchiver that keeps
// the "archive" as a JSON file, so the order of commands, the temporary copy, staging and
// the final verification can be observed without a real archiver.
import * as assert from 'assert';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { CliAddOptions, CliArchiver, CliPasswords, updateArchive } from '../../archive/cli';
import type { ArchiveItem, ArchiveReader, EntryWriteOptions, WriteItem } from '../../archive/types';
import { makeTempDir, rejects } from '../helpers';

interface Entry {
    dir: boolean;
    data: string;
    mtime: number;
}
type State = Record<string, Entry>;

interface Call {
    op: 'delete' | 'rename' | 'add' | 'list';
    archive: string;
    paths?: string[];
    pairs?: [string, string][];
    passwords?: CliPasswords;
    options?: CliAddOptions;
    cwd?: string;
    staged?: Record<string, { dir: boolean; data?: string; mtime: number }>;
}

class FakeArchiver implements CliArchiver {
    readonly label = 'Fake';
    readonly extension = '.fake';
    readonly calls: Call[] = [];
    /** Throws in the given operation. */
    failIn?: Call['op'];
    /** Extra paths listFiles reports, or paths it hides. */
    extra: string[] = [];
    hide: string[] = [];
    /** Do not create the archive on add (simulates a program that writes nothing). */
    addCreatesNothing = false;

    private load(archive: string): State {
        return JSON.parse(fs.readFileSync(archive, 'utf8')) as State;
    }
    private save(archive: string, s: State) {
        fs.writeFileSync(archive, JSON.stringify(s));
    }
    private check(op: Call['op']) {
        if (this.failIn === op) {
            throw new Error(`fake ${op} failed`);
        }
    }

    async delete(archive: string, paths: string[], passwords: CliPasswords) {
        this.calls.push({ op: 'delete', archive, paths, passwords });
        this.check('delete');
        const s = this.load(archive);
        for (const p of paths) {
            delete s[p];
        }
        this.save(archive, s);
    }
    async rename(archive: string, pairs: [string, string][], passwords: CliPasswords) {
        this.calls.push({ op: 'rename', archive, pairs, passwords });
        this.check('rename');
        const s = this.load(archive);
        for (const [a, b] of pairs) {
            s[b] = s[a];
            delete s[a];
        }
        this.save(archive, s);
    }
    async add(archive: string, cwd: string, paths: string[], options: CliAddOptions) {
        const staged: Call['staged'] = {};
        for (const p of paths) {
            const full = path.join(cwd, ...p.split('/'));
            const st = await fsp.stat(full);
            staged[p] = { dir: st.isDirectory(), mtime: st.mtimeMs, data: st.isDirectory() ? undefined : await fsp.readFile(full, 'utf8') };
        }
        this.calls.push({ op: 'add', archive, cwd, paths, options, staged });
        this.check('add');
        if (this.addCreatesNothing) {
            return;
        }
        const s: State = fs.existsSync(archive) ? this.load(archive) : {};
        for (const [p, e] of Object.entries(staged)) {
            s[p] = { dir: e.dir, data: e.data ?? '', mtime: e.mtime };
        }
        this.save(archive, s);
    }
    async listFiles(archive: string, passwords: CliPasswords) {
        this.calls.push({ op: 'list', archive, passwords });
        this.check('list');
        const s = this.load(archive);
        return [...Object.keys(s).filter(k => !s[k].dir && !this.hide.includes(k)), ...this.extra];
    }
}

const item = (p: string, dir = false): ArchiveItem => ({ path: p, dir, size: 0, mtime: 0, encrypted: false });
const keep = (it: ArchiveItem, p = it.path): WriteItem => ({ kind: 'keep', path: p, item: it });
const dirItem = (p: string, mtime = Date.UTC(2020, 0, 1)): WriteItem => ({ kind: 'dir', path: p, mtime });
const add = (p: string, data: string, options: Partial<EntryWriteOptions> = {}, mtime = Date.UTC(2021, 5, 15, 12)): WriteItem => ({
    kind: 'new',
    path: p,
    mtime,
    data: async () => Buffer.from(data),
    options: { compression: 'normal', encrypt: false, ...options },
});

/** Writes a fake archive file and returns a reader for it. */
async function makeSource(file: string, s: State): Promise<ArchiveReader> {
    await fsp.writeFile(file, JSON.stringify(s));
    return {
        items: Object.entries(s).map(([p, e]) => item(p, e.dir)),
        read: async () => Buffer.alloc(0),
    };
}
const f = (data: string): Entry => ({ dir: false, data, mtime: 0 });
const d = (): Entry => ({ dir: true, data: '', mtime: 0 });

describe('cli updateArchive (fake archiver)', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let target: string;
    let fake: FakeArchiver;

    beforeEach(async () => {
        tmp = await makeTempDir('tp-cli-update-');
        target = path.join(tmp.dir, 'arch.fake');
        fake = new FakeArchiver();
    });
    afterEach(async () => {
        await tmp.cleanup();
    });

    const leftovers = async () => (await fsp.readdir(tmp.dir)).filter(n => n !== 'arch.fake');
    const content = async () => JSON.parse(await fsp.readFile(target, 'utf8')) as State;

    it('creates a new archive from new files and empty folders', async () => {
        await updateArchive(fake, target, [add('a.txt', 'A'), dirItem('sub'), add('sub/b.txt', 'B'), dirItem('empty')], undefined, {});
        const s = await content();
        assert.deepStrictEqual(Object.keys(s).sort(), ['a.txt', 'empty', 'sub/b.txt']);
        assert.strictEqual(s['a.txt'].data, 'A');
        assert.strictEqual(s['empty'].dir, true);
        assert.deepStrictEqual(
            fake.calls.map(c => c.op),
            ['add', 'list'],
        );
        assert.deepStrictEqual(await leftovers(), []);
    });

    it('works on a temporary copy next to the target with the archiver extension', async () => {
        await updateArchive(fake, target, [add('a.txt', 'A')], undefined, {});
        const temp = fake.calls[0].archive;
        assert.strictEqual(path.dirname(temp), tmp.dir);
        assert.match(path.basename(temp), /^\.arch\.fake\.[0-9a-f]{8}\.tmp\.fake$/);
        assert.strictEqual(fake.calls[1].archive, temp);
        assert.ok(!fs.existsSync(temp));
    });

    it('stages new files with their modification time below a temporary folder that is removed', async () => {
        const mtime = Date.UTC(2019, 2, 3, 4, 5, 6);
        await updateArchive(fake, target, [add('x/y/z.txt', 'Z', {}, mtime), dirItem('e', mtime)], undefined, {});
        const call = fake.calls[0];
        assert.deepStrictEqual(call.paths, ['x/y/z.txt', 'e']);
        assert.strictEqual(call.staged!['x/y/z.txt'].data, 'Z');
        assert.strictEqual(Math.round(call.staged!['x/y/z.txt'].mtime / 1000), mtime / 1000);
        assert.strictEqual(Math.round(call.staged!['e'].mtime / 1000), mtime / 1000);
        assert.ok(!fs.existsSync(call.cwd!), 'staging folder removed');
    });

    it('passes compression, file password and header password to add, one call per group', async () => {
        await updateArchive(
            fake,
            target,
            [add('a', '1', { compression: 'store' }), add('b', '2', { compression: 'best', encrypt: true, password: 'pw' })],
            undefined,
            { headerPassword: 'hp', sourcePassword: 'sp' },
        );
        const adds = fake.calls.filter(c => c.op === 'add');
        assert.deepStrictEqual(
            adds.map(c => c.options),
            [
                { compression: 'store', password: undefined, headerPassword: 'hp' },
                { compression: 'best', password: 'pw', headerPassword: 'hp' },
            ],
        );
        assert.notStrictEqual(adds[0].cwd, adds[1].cwd);
        const list = fake.calls.find(c => c.op === 'list')!;
        assert.deepStrictEqual(list.passwords, { header: 'hp', source: 'sp' });
    });

    it('does nothing at all when the source is unchanged', async () => {
        const src = await makeSource(target, { 'a.txt': f('A'), d: d(), 'd/b': f('B') });
        const before = await fsp.stat(target);
        await updateArchive(fake, target, [keep(src.items[0]), dirItem('d'), keep(src.items[2])], src, {});
        assert.deepStrictEqual(fake.calls, []);
        assert.strictEqual((await fsp.stat(target)).mtimeMs, before.mtimeMs);
        assert.deepStrictEqual(await leftovers(), []);
    });

    it('applies delete, rename, late delete, rename back and add in this order', async () => {
        const src = await makeSource(target, {
            gone: f('G'),
            olddir: d(),
            'olddir/x': f('X'),
            a: f('A'),
            b: f('B'),
        });
        const [, , x, a, b] = src.items;
        await updateArchive(
            fake,
            target,
            [keep(x, 'newdir/x'), dirItem('newdir'), keep(a, 'b'), keep(b, 'a'), add('n', 'N')],
            src,
            { sourcePassword: 'sp' },
        );
        assert.deepStrictEqual(
            fake.calls.map(c => c.op),
            ['delete', 'rename', 'delete', 'rename', 'add', 'list'],
        );
        assert.deepStrictEqual(fake.calls[0].paths, ['gone']);
        assert.deepStrictEqual(fake.calls[2].paths, ['olddir']);
        assert.deepStrictEqual(fake.calls[0].passwords, { header: undefined, source: 'sp' });
        const s = await content();
        assert.deepStrictEqual(Object.keys(s).sort(), ['a', 'b', 'n', 'newdir/x']);
        assert.strictEqual(s['a'].data, 'B');
        assert.strictEqual(s['b'].data, 'A');
        assert.strictEqual(s['newdir/x'].data, 'X');
    });

    it('does not create a staging folder when nothing is added', async () => {
        const src = await makeSource(target, { a: f('A'), b: f('B') });
        await updateArchive(fake, target, [keep(src.items[0])], src, {});
        assert.deepStrictEqual(
            fake.calls.map(c => c.op),
            ['delete', 'list'],
        );
        assert.deepStrictEqual(Object.keys(await content()), ['a']);
    });

    it('a failure leaves the archive unchanged and removes the temporary copy', async () => {
        for (const op of ['delete', 'rename', 'add', 'list'] as const) {
            const src = await makeSource(target, { a: f('A'), b: f('B') });
            const original = await fsp.readFile(target, 'utf8');
            fake = new FakeArchiver();
            fake.failIn = op;
            const err = await rejects(updateArchive(fake, target, [keep(src.items[0], 'c'), add('n', 'N')], src, {}));
            assert.strictEqual(err.message, `fake ${op} failed`);
            assert.strictEqual(await fsp.readFile(target, 'utf8'), original, op);
            assert.deepStrictEqual(await leftovers(), [], op);
            const addCall = fake.calls.find(c => c.op === 'add');
            if (addCall) {
                assert.ok(!fs.existsSync(addCall.cwd!), 'staging removed after ' + op);
            }
        }
    });

    it('a failure when creating leaves no file behind', async () => {
        fake.failIn = 'add';
        await rejects(updateArchive(fake, target, [add('a', 'A')], undefined, {}));
        assert.deepStrictEqual(await fsp.readdir(tmp.dir), []);
    });

    it('refuses to create an empty archive', async () => {
        const err = await rejects(updateArchive(fake, target, [], undefined, {}));
        assert.strictEqual(err.message, 'Fake archives cannot be empty. Delete the archive file instead.');
        assert.deepStrictEqual(await fsp.readdir(tmp.dir), []);
    });

    it('reports an empty result when the program wrote no archive', async () => {
        fake.addCreatesNothing = true;
        const err = await rejects(updateArchive(fake, target, [add('a', 'A')], undefined, {}));
        assert.match(err.message, /cannot be empty/);
    });

    it('verifies the result: missing entries leave the archive unchanged', async () => {
        const src = await makeSource(target, { a: f('A') });
        const original = await fsp.readFile(target, 'utf8');
        fake.hide = ['a'];
        const err = await rejects(updateArchive(fake, target, [keep(src.items[0]), add('b', 'B')], src, {}));
        assert.strictEqual(err.message, 'Fake: the archive did not come out as expected, so it was left unchanged. Missing: a.');
        assert.strictEqual(await fsp.readFile(target, 'utf8'), original);
        assert.deepStrictEqual(await leftovers(), []);
    });

    it('verifies the result: unexpected entries are reported, at most three by name', async () => {
        fake.extra = ['u1', 'u2', 'u3', 'u4', 'u5'];
        fake.hide = ['a', 'b'];
        const err = await rejects(updateArchive(fake, target, [add('a', 'A'), add('b', 'B')], undefined, {}));
        assert.strictEqual(
            err.message,
            'Fake: the archive did not come out as expected, so it was left unchanged. Missing: a, b. Unexpected: u1, u2, u3, ... (5).',
        );
        assert.deepStrictEqual(await fsp.readdir(tmp.dir), []);
    });

    it('folders are not part of the verification', async () => {
        // listFiles never reports folders; "dir" items must not count as missing
        await updateArchive(fake, target, [dirItem('d'), dirItem('d/e'), add('d/f', 'F')], undefined, {});
        assert.deepStrictEqual(Object.keys(await content()).sort(), ['d/e', 'd/f']);
    });

    describe('invalid paths of new entries', () => {
        const bad = ['../x', 'a/../b', './a', 'a//b', '/abs', 'a/', 'C:/x', 'c:x'];
        for (const p of bad) {
            it(`refuses "${p}"`, async () => {
                const err = await rejects(updateArchive(fake, target, [add(p, 'X')], undefined, {}));
                assert.strictEqual(err.message, `"${p}" cannot be added: invalid path inside the archive.`);
                assert.deepStrictEqual(await fsp.readdir(tmp.dir), []);
            });
        }
        it('refuses an invalid empty folder path', async () => {
            const err = await rejects(updateArchive(fake, target, [dirItem('..')], undefined, {}));
            assert.match(err.message, /invalid path inside the archive/);
        });

        const winBad = ['a<b', 'a>b', 'ab/c:d', 'a"b', 'a|b', 'a?b', 'a*b', 'a\u0001b', 'dir./x', 'dir /x', 'name.', 'name '];
        for (const p of winBad) {
            it(`refuses ${JSON.stringify(p)} on Windows`, async function () {
                if (process.platform !== 'win32') {
                    this.skip();
                }
                const err = await rejects(updateArchive(fake, target, [add(p, 'X')], undefined, {}));
                assert.strictEqual(
                    err.message,
                    `"${p}" cannot be added: the name contains characters that Windows does not allow in file names.`,
                );
            });
        }

        it('accepts unusual but valid names', async () => {
            const names = ['-dash.txt', 'with space.txt', 'äöüß.txt', '.hidden', 'a.b.c', 'x/..y', 'x/y..z'];
            await updateArchive(
                fake,
                target,
                names.map(n => add(n, n)),
                undefined,
                {},
            );
            assert.deepStrictEqual(Object.keys(await content()).sort(), [...names].sort());
        });

        it('only new entries are checked; kept entries may keep odd names', async () => {
            const src = await makeSource(target, { 'odd?.txt': f('O') });
            await updateArchive(fake, target, [keep(src.items[0], 'renamed.txt')], src, {});
            assert.deepStrictEqual(Object.keys(await content()), ['renamed.txt']);
        });
    });
});
