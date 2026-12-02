// Remote servers over SFTP, against an in-process SSH server (sftpServer.ts): connecting
// (host key, password, key), the file system provider, transfers and the settings dialog.
import * as assert from 'assert';
import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { utils } from 'ssh2';
import { makeTempDir, readTree, writeTree } from '../helpers';
import { dialogDefaults, field, messages, PanelHarness, until } from '../panel/harness';
import { startServer, TestServer } from './sftpServer';
import { Connection, ConnectionStore } from '../../remote/connections';
import type { RemoteManager } from '../../remote/manager';
import { describeHostKey } from '../../remote/sftp';
import { REMOTE_SCHEME, remoteUri } from '../../remote/uri';
import { transfer } from '../../fsops';
import * as u from '../../uriUtil';

/* eslint-disable @typescript-eslint/no-explicit-any */

const USER = 'tester';
const PASSWORD = 's3cret pass';
const PASSPHRASE = 'key-pass';

describe('remote servers (SFTP)', function () {
    this.timeout(30000);
    let server: TestServer;
    let srv: Awaited<ReturnType<typeof makeTempDir>>;
    let local: Awaited<ReturnType<typeof makeTempDir>>;
    let h: PanelHarness;
    let remote: RemoteManager;
    let store: ConnectionStore;
    let fingerprint: string;
    let keyFile: string;
    let seq = 0;

    const progress = { report: () => undefined };
    const token = () => new vscode.CancellationTokenSource().token;
    const onServer = (...parts: string[]) => path.join(srv.dir, 'home', ...parts);

    async function addConn(over: Partial<Connection> = {}, secret: string | null = PASSWORD): Promise<Connection> {
        const conn: Connection = {
            id: ConnectionStore.newId(),
            name: `test-${++seq}`,
            type: 'ssh',
            host: '127.0.0.1',
            port: server.port,
            user: USER,
            auth: 'password',
            savePassword: true,
            hostKey: fingerprint,
            ...over,
        };
        await store.save(conn, secret);
        return conn;
    }

    before(async () => {
        srv = await makeTempDir('twin-pane-sftp-');
        local = await makeTempDir('twin-pane-local-');
        await writeTree(srv.dir, { 'home/a.txt': 'hello', 'home/sub/b.txt': 'bbb', 'home/.hidden': 'h' });
        const keys = utils.generateKeyPairSync('ed25519', { passphrase: PASSPHRASE, cipher: 'aes256-ctr', rounds: 4 });
        keyFile = path.join(local.dir, 'id_test');
        fs.writeFileSync(keyFile, keys.private);
        server = await startServer({ root: srv.dir, user: USER, password: PASSWORD, publicKey: keys.public, home: '/home' });
        const parsed = utils.parseKey(server.hostKey);
        fingerprint = describeHostKey((Array.isArray(parsed) ? parsed[0] : parsed).getPublicSSH()).fingerprint;
        const work = path.join(local.dir, 'work');
        fs.mkdirSync(work);
        h = await PanelHarness.open(vscode.Uri.file(work), vscode.Uri.file(work));
        remote = h.services.remote;
        store = remote.store;
    });

    afterEach(async () => {
        // Panes leave the servers before their connections are deleted
        for (const pane of [0, 1]) {
            await h.p.navigate(pane, vscode.Uri.file(path.join(local.dir, 'work')));
        }
        h.messages.length = 0;
        remote.allowRetry();
        for (const c of store.list()) {
            await store.remove(c.id);
        }
        await vscode.workspace.getConfiguration('twinPane.remote').update('confirmFilesLargerThan', undefined, vscode.ConfigurationTarget.Global);
    });

    /** A server that accepts connections and never answers. */
    async function silentServer(): Promise<{ port: number; close(): Promise<void> }> {
        const sockets = new Set<net.Socket>();
        const srv = net.createServer(sock => {
            sockets.add(sock);
            sock.on('close', () => sockets.delete(sock));
            sock.on('error', () => undefined);
        });
        await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
        return {
            port: (srv.address() as net.AddressInfo).port,
            close: () => {
                sockets.forEach(s => s.destroy());
                return new Promise(resolve => srv.close(() => resolve()));
            },
        };
    }

    after(async () => {
        await h?.close();
        await server?.close();
        await srv?.cleanup();
        await local?.cleanup();
    });

    // ------------------------------------------------------------ connecting

    describe('connecting', () => {
        it('asks to trust an unknown host key and remembers it', async () => {
            const conn = await addConn({ hostKey: undefined });
            const uri = remoteUri(conn.id, '/home');
            const [d] = await h.run(() => h.p.navigate(1, uri), { button: 'trust' });
            assert.strictEqual(d.spec.title, 'Unknown host key');
            assert.ok(JSON.stringify(d.spec.fields).includes(fingerprint), 'shows the fingerprint');
            assert.deepStrictEqual(h.names(1).sort(), ['.hidden', 'a.txt', 'sub']);
            assert.strictEqual(store.get(conn.id)?.hostKey, fingerprint);
            assert.strictEqual(h.listing(1).path, `${conn.name}:/home`);

            remote.disconnect(conn.id);
            await h.run(() => h.p.navigate(1, uri)); // no question the second time
            assert.deepStrictEqual(h.errors(), []);
        });

        it('a changed host key is refused by default (Enter = Cancel)', async () => {
            const conn = await addConn({ hostKey: 'SHA256:somethingelse' });
            const before = h.path(1);
            const [d] = await h.run(() => h.p.navigate(1, remoteUri(conn.id, '/home')), 'cancel');
            assert.strictEqual(d.spec.title, 'Host key changed');
            assert.strictEqual(d.spec.buttons.find((b: any) => b.primary)?.id, 'cancel');
            assert.strictEqual(store.get(conn.id)?.hostKey, 'SHA256:somethingelse');
            assert.strictEqual(h.path(1).toString(), before.toString(), 'pane unchanged');
            assert.deepStrictEqual(h.errors(), [], 'cancelling is no error');
        });

        it('asks for a password that is not saved, again if wrong, and keeps it for the session', async () => {
            const conn = await addConn({ savePassword: false }, null);
            const uri = remoteUri(conn.id, '/home');
            const ds = await h.run(() => h.p.navigate(1, uri), { values: { secret: 'wrong' } }, { values: { secret: PASSWORD } });
            assert.ok(!JSON.stringify(ds[0].spec.fields).includes('Wrong password'));
            assert.ok(JSON.stringify(ds[1].spec.fields).includes('Wrong password'));
            assert.ok(h.names(1).includes('a.txt'));
            assert.strictEqual(await store.getSecret(conn.id), undefined, 'not saved');

            // Dropped connection: reconnects with the password entered before
            server.dropClients();
            await until(() => !remote.isConnected(conn.id), 'connection dropped');
            await h.run(() => h.p.navigate(1, uri));
            assert.ok(h.names(1).includes('a.txt'));
        });

        it('a cancelled password prompt is not repeated until the next user action', async () => {
            const conn = await addConn({ savePassword: false }, null);
            const uri = remoteUri(conn.id, '/home/sub');
            await h.run(() => h.p.navigate(1, uri), { values: { secret: PASSWORD } });
            remote.disconnect(conn.id); // also forgets the password

            // Refresh tries the folder and its parents: one question, not one per folder
            await h.run(() => h.p.refresh(1), 'cancel');
            await h.run(() => h.p.navigate(1, uri)); // fails at once, without asking
            assert.strictEqual(h.path(1).toString(), uri.toString(), 'the pane stays');
            remote.allowRetry();
            await h.run(() => h.p.refresh(1), { values: { secret: PASSWORD } });
            assert.deepStrictEqual(h.names(1), ['b.txt']);
            assert.deepStrictEqual(h.errors(), []);
        });

        it('a saved password that is rejected is asked for and saved again', async () => {
            const conn = await addConn({}, 'outdated');
            const [d] = await h.run(() => h.p.navigate(1, remoteUri(conn.id, '/home')), { values: { secret: PASSWORD } });
            assert.ok(JSON.stringify(d.spec.fields).includes('Wrong password'));
            assert.strictEqual(await store.getSecret(conn.id), PASSWORD);
        });

        it('signs in with a private key and asks for its passphrase', async () => {
            const conn = await addConn({ auth: 'key', keyFile, savePassword: false }, null);
            const ds = await h.run(
                () => h.p.navigate(1, remoteUri(conn.id, '/home')),
                { values: { secret: 'not it' } },
                { values: { secret: PASSPHRASE } },
            );
            assert.ok(JSON.stringify(ds[0].spec.fields).includes('Passphrase'));
            assert.ok(JSON.stringify(ds[1].spec.fields).includes('Wrong passphrase'));
            assert.ok(h.names(1).includes('a.txt'));
        });

        it('an unreachable server is reported in a dialog that offers to retry, once per user action', async () => {
            const conn = await addConn({ port: 1 });
            const uri = remoteUri(conn.id, '/home');
            const before = h.path(1);
            const ds = await h.run(() => h.p.navigate(1, uri), { button: 'retry' }, 'cancel');
            assert.strictEqual(ds[0].spec.title, 'Connection failed');
            assert.ok(messages(ds[0].spec).some(t => t.includes('ECONNREFUSED')), JSON.stringify(ds[0].spec));
            assert.deepStrictEqual(ds[0].spec.buttons.map((b: any) => b.id), ['retry', 'cancel']);
            assert.strictEqual(ds[1].spec.title, 'Connection failed', 'tried again');
            assert.strictEqual(h.path(1).toString(), before.toString(), 'pane unchanged');
            assert.deepStrictEqual(h.errors(), [], 'cancelling is no error');

            // The rest of the user action fails at once, without asking again
            await h.run(() => h.p.navigate(1, uri));
            assert.deepStrictEqual(h.errors(), []);
        });

        it('a connection lost during an operation asks to retry, which reconnects and repeats it', async () => {
            const conn = await addConn();
            const uri = remoteUri(conn.id, '/home');
            await h.run(() => h.p.navigate(1, uri));
            const s = await (remote as any).sessions.get(conn.id);
            const readdir = s.readdir;
            s.readdir = async () => {
                s.close();
                throw new Error('read ECONNRESET');
            };
            fs.writeFileSync(onServer('new.txt'), 'n');
            try {
                const [d] = await h.run(() => h.p.refresh(1), { button: 'retry' });
                assert.strictEqual(d.spec.title, 'Connection lost');
                assert.ok(JSON.stringify(d.spec.fields).includes('ECONNRESET'));
                assert.ok(JSON.stringify(d.spec.fields).includes('/home'), 'names the path');
            } finally {
                s.readdir = readdir;
                fs.rmSync(onServer('new.txt'));
            }
            assert.ok(h.names(1).includes('new.txt'), 'listed after reconnecting');
            assert.deepStrictEqual(h.errors(), []);
        });

        it('several operations failing at once share one question', async () => {
            const conn = await addConn({ port: 1 });
            const ds = await h.run(
                () => Promise.all([0, 1].map(i => h.p.navigate(i, remoteUri(conn.id, `/home/${i}`)))),
                'cancel',
            );
            assert.strictEqual(ds.length, 1);
            assert.deepStrictEqual(h.errors(), []);
        });

        it('shows "Connecting to..." over the pane; Cancel stops waiting', async () => {
            const hang = await silentServer();
            try {
                const conn = await addConn({ port: hang.port });
                const before = h.path(1);
                const mark = h.posted.length;
                const done = h.p.navigate(1, remoteUri(conn.id, '/home'));
                const shown = await until(
                    () => h.posted.find(m => m.type === 'connecting' && m.panes[1]?.id === conn.id),
                    'connecting box',
                );
                assert.strictEqual(shown.panes[1].name, conn.name);
                assert.strictEqual(shown.panes[0], null, 'not over the other pane');
                await h.send({ type: 'cancelConnect', id: conn.id });
                assert.strictEqual(await done, false);
                assert.strictEqual(h.path(1).toString(), before.toString(), 'pane unchanged');
                const last = h.posted.filter(m => m.type === 'connecting').pop();
                assert.deepStrictEqual(last.panes, [null, null], 'box gone');
                assert.deepStrictEqual(h.errors(), [], 'cancelling is no error');
                assert.ok(!h.posted.slice(mark).some(m => m.type === 'dialog'), 'no dialog');
            } finally {
                await hang.close();
            }
        });

        it('at startup, a pane waiting for its server does not hold up the other one', async () => {
            const hang = await silentServer();
            const work = vscode.Uri.file(path.join(local.dir, 'work'));
            try {
                const conn = await addConn({ port: hang.port });
                const uri = remoteUri(conn.id, '/home');
                const opening = PanelHarness.open(uri, work);
                // Only the new panel shows this (the messages of the old one are still recorded
                // until the new one is created)
                await until(() => h.posted.find(m => m.type === 'connecting' && m.panes[0]?.id === conn.id), 'connecting box');
                const placeholder = h.posted.find(m => m.type === 'listing' && m.pane === 0);
                assert.strictEqual(placeholder?.path, u.displayDir(uri), 'the remote pane shows where it is going');
                assert.deepStrictEqual(placeholder.entries, []);
                // The local pane is listed while the server is still being connected
                await until(() => h.posted.find(m => m.type === 'listing' && m.pane === 1 && m.path === u.displayDir(work)), 'local pane');
                assert.ok(remote.connecting().some(c => c.id === conn.id), 'still connecting');
                remote.cancelConnecting(conn.id);
                h = await opening;
                assert.strictEqual(h.path(0).toString(), vscode.Uri.file(os.homedir()).toString(), 'falls back to the home folder');
                assert.strictEqual(h.path(1).toString(), work.toString());
                assert.deepStrictEqual(h.errors(), []);
            } finally {
                await hang.close();
            }
        });
    });

    // --------------------------------------------------------------- provider

    describe('file system', () => {
        it('reads, writes, creates, renames and deletes through vscode.workspace.fs', async () => {
            const conn = await addConn();
            const base = remoteUri(conn.id, '/home');
            const fsw = vscode.workspace.fs;
            const data = crypto.randomBytes(700 * 1024 + 123); // several chunks in flight
            const big = vscode.Uri.joinPath(base, 'big.bin');
            await fsw.writeFile(big, data);
            assert.ok(fs.readFileSync(onServer('big.bin')).equals(data), 'written');
            assert.ok(Buffer.from(await fsw.readFile(big)).equals(data), 'read back');
            assert.strictEqual((await fsw.stat(big)).size, data.length);

            await fsw.createDirectory(vscode.Uri.joinPath(base, 'x/y/z'));
            assert.ok(fs.statSync(onServer('x', 'y', 'z')).isDirectory());

            const r1 = vscode.Uri.joinPath(base, 'r1.txt');
            const r2 = vscode.Uri.joinPath(base, 'r2.txt');
            await fsw.writeFile(r1, Buffer.from('one'));
            await fsw.writeFile(r2, Buffer.from('two'));
            await assert.rejects(Promise.resolve(fsw.rename(r1, r2, { overwrite: false })));
            await fsw.rename(r1, r2, { overwrite: true });
            assert.strictEqual(fs.readFileSync(onServer('r2.txt'), 'utf8'), 'one');
            assert.ok(!fs.existsSync(onServer('r1.txt')));

            await fsw.delete(vscode.Uri.joinPath(base, 'x'), { recursive: true });
            assert.ok(!fs.existsSync(onServer('x')));
            await assert.rejects(Promise.resolve(fsw.stat(vscode.Uri.joinPath(base, 'missing'))));

            const mtime = Date.UTC(2020, 0, 2, 3, 4, 5);
            await remote.setMtime(r2, mtime);
            assert.strictEqual((await fsw.stat(r2)).mtime, mtime);

            const entries = await remote.readEntries(base);
            const hidden = entries.find(e => e.name === '.hidden');
            assert.strictEqual(hidden?.hidden, true);
            assert.strictEqual(entries.find(e => e.name === 'big.bin')?.size, data.length);
            assert.strictEqual(entries.find(e => e.name === 'sub')?.dir, true);

            fs.rmSync(onServer('big.bin'));
            fs.rmSync(onServer('r2.txt'));
        });

        it('copies to the server and back, keeping modification times', async () => {
            const conn = await addConn();
            const base = remoteUri(conn.id, '/home');
            const src = path.join(local.dir, 'up');
            await writeTree(src, { 'f.txt': 'file', 'deep/g.txt': 'gg' });
            const t = new Date(2021, 4, 6, 7, 8, 9);
            fs.utimesSync(path.join(src, 'f.txt'), t, t);
            const ask = async () => undefined;

            await transfer('copy', [vscode.Uri.file(src)], base, true, { strategy: 'overwrite', ask }, progress, token());
            assert.deepStrictEqual(await readTree(onServer('up')), ['deep/', 'deep/g.txt', 'f.txt']);
            assert.strictEqual(Math.floor(fs.statSync(onServer('up', 'f.txt')).mtimeMs / 1000), t.getTime() / 1000);

            const back = path.join(local.dir, 'back');
            fs.mkdirSync(back);
            await transfer('copy', [vscode.Uri.joinPath(base, 'up')], vscode.Uri.file(back), true, { strategy: 'overwrite', ask }, progress, token());
            assert.deepStrictEqual(await readTree(back), ['up/', 'up/deep/', 'up/deep/g.txt', 'up/f.txt']);
            assert.strictEqual(fs.statSync(path.join(back, 'up', 'f.txt')).mtimeMs, t.getTime());

            // Move on the same server is a rename
            await transfer('move', [vscode.Uri.joinPath(base, 'up')], vscode.Uri.joinPath(base, 'sub'), true, { strategy: 'ask', ask }, progress, token());
            assert.ok(fs.existsSync(onServer('sub', 'up', 'deep', 'g.txt')));
            assert.ok(!fs.existsSync(onServer('up')));
            fs.rmSync(onServer('sub', 'up'), { recursive: true });
        });
    });

    // ------------------------------------------------------------------ panel

    describe('panel', () => {
        it('Alt+F1 lists the servers; picking one opens its home folder', async () => {
            const conn = await addConn({ name: 'pick-me' });
            await h.select(0, undefined);
            const mark = h.mark();
            await h.p.showSources();
            const popup = h.since(mark, 'showSources')[0];
            const index = popup.items.findIndex((i: any) => i.group === 'Servers' && i.label === 'pick-me');
            assert.ok(index >= 0, JSON.stringify(popup.items));
            assert.strictEqual(popup.items[index].description, `${USER}@127.0.0.1:${server.port}`);
            await h.send({ type: 'pickSource', pane: 0, index });
            assert.strictEqual(h.path(0).toString(), remoteUri(conn.id, '/home').toString());
            assert.strictEqual(h.listing(0).path, 'pick-me:/home');
            await h.p.navigate(0, vscode.Uri.file(local.dir));
        });

        it('large files are confirmed when opened, not when copied or moved', async () => {
            await vscode.workspace.getConfiguration('twinPane.remote').update('confirmFilesLargerThan', 1000, vscode.ConfigurationTarget.Global);
            const conn = await addConn();
            const mv = path.join(local.dir, 'mv');
            await writeTree(mv, { 'pack/small.txt': 'small', 'pack/large.bin': Buffer.alloc(5000, 1) });
            await h.p.navigate(0, vscode.Uri.file(mv));
            await h.p.navigate(1, remoteUri(conn.id, '/home'));

            await h.select(0, 'pack');
            const ds = await h.run(() => h.p.copyOrMove('move'), { button: 'ok' });
            assert.strictEqual(ds.length, 1, 'only the move dialog');
            assert.strictEqual(field(ds[0].spec, 'target').value, `${conn.name}:/home`);
            assert.deepStrictEqual(await readTree(onServer('pack')), ['large.bin', 'small.txt']);
            assert.strictEqual(fs.statSync(onServer('pack', 'large.bin')).size, 5000);
            assert.deepStrictEqual(await readTree(mv), [], 'moved completely');

            // And back from the server
            await h.p.navigate(1, remoteUri(conn.id, '/home'));
            await h.select(1, 'pack');
            const back = await h.run(() => h.p.copyOrMove('copy'), { button: 'ok' });
            assert.strictEqual(back.length, 1, 'only the copy dialog');
            assert.deepStrictEqual(h.errors(), []);
            assert.strictEqual(fs.statSync(path.join(mv, 'pack', 'large.bin')).size, 5000);

            // F4 on a large remote file asks first
            await h.p.navigate(1, remoteUri(conn.id, '/home/pack'));
            await h.select(1, 'large.bin');
            const [d] = await h.run(() => h.p.edit(), 'cancel');
            assert.strictEqual(d.spec.title, 'Large file');
            assert.ok(!vscode.window.visibleTextEditors.some(e => e.document.uri.scheme === REMOTE_SCHEME), 'not opened');

            fs.rmSync(onServer('pack'), { recursive: true });
            await h.p.navigate(0, vscode.Uri.file(local.dir));
            await h.p.navigate(1, vscode.Uri.file(local.dir));
        });

        it('settings: adds, tests and deletes connections in the Servers tab', async () => {
            const settings = h.p.settings();
            const d = await h.nextDialog();
            assert.deepStrictEqual(field(d.spec, 'servers').items, []);
            assert.strictEqual(field(d.spec, 'largeFiles').value, '1MB');
            const lastUpdate = () => h.posted.filter(m => m.type === 'dialogUpdate' && m.id === d.id && m.field.id === 'servers').pop();
            const action = async (name: string, answer: (dlg: any) => Promise<void>) => {
                const done = h.send({ type: 'dialogAction', id: d.id, field: 'servers', action: name });
                await answer(await h.nextDialog());
                await done;
            };

            assert.deepStrictEqual(
                field(d.spec, 'servers').actions[0].menu.map((m: any) => m.id),
                ['ssh', 'ftp'],
                '"Add" asks for the connection type',
            );
            await action('add:ssh', async add => {
                assert.strictEqual(add.spec.title, 'Add SSH (SFTP) connection');
                assert.ok(!JSON.stringify(add.spec.fields).includes('"id":"type"'), 'no type dropdown');
                await h.answer(add, 'ok', { name: 'added', host: '127.0.0.1', port: String(server.port), user: USER, password: PASSWORD });
            });
            const conn = store.list().find(c => c.name === 'added');
            assert.ok(conn, 'saved');
            assert.strictEqual(await store.getSecret(conn.id), PASSWORD);
            assert.deepStrictEqual(lastUpdate().field.items.map((i: any) => i.label), ['added']);

            // The same name again: the dialog comes back with the problem
            await action('add:ssh', async add => {
                await h.answer(add, 'ok', { name: 'ADDED', host: 'h', user: 'u', password: 'p' });
                const again = await h.nextDialog();
                assert.ok(JSON.stringify(again.spec.fields).includes('already exists'));
                await h.cancel(again);
            });
            assert.strictEqual(store.list().length, 1);

            await action(`test:${conn.id}`, async hostKey => {
                assert.strictEqual(hostKey.spec.title, 'Unknown host key');
                await h.answer(hostKey, 'trust');
            });
            const tested = lastUpdate().field.items[0];
            assert.strictEqual(tested.state, 'ok', tested.status);
            assert.strictEqual(tested.status, 'Connected. Home folder: /home');

            await action(`delete:${conn.id}`, async del => h.answer(del, 'ok'));
            assert.deepStrictEqual(store.list(), []);

            await h.answer(d, 'ok', { largeFiles: '2MB' });
            await settings;
            assert.strictEqual(vscode.workspace.getConfiguration('twinPane.remote').get('confirmFilesLargerThan'), 2 * 1024 * 1024);
        });

        it('settings: a key file that cannot be read is reported', async () => {
            const settings = h.p.settings();
            const d = await h.nextDialog();
            const done = h.send({ type: 'dialogAction', id: d.id, field: 'servers', action: 'add:ssh' });
            const add = await h.nextDialog();
            await h.answer(add, 'ok', {
                name: 'keyed',
                host: 'h',
                user: 'u',
                auth: 'key',
                keyFile: path.join(local.dir, 'missing-key'),
            });
            const again = await h.nextDialog();
            assert.ok(JSON.stringify(again.spec.fields).includes('Cannot read the private key'));
            assert.strictEqual(field(again.spec, 'auth').value, 'key', 'keeps the entered values');
            await h.cancel(again);
            await done;
            await h.cancel(d);
            await settings;
            assert.deepStrictEqual(store.list(), []);
        });
    });

    describe('connection dialog', () => {
        it('"Test" connects with the entered values before they are saved', async () => {
            const settings = h.p.settings();
            const d = await h.nextDialog();
            const adding = h.send({ type: 'dialogAction', id: d.id, field: 'servers', action: 'add:ssh' });
            const add = await h.nextDialog();
            assert.strictEqual(add.spec.footer.id, 'test');
            const footer = () => h.posted.filter(m => m.type === 'dialogUpdate' && m.id === add.id && m.field.kind === 'footer').pop()?.field;
            const values = (extra: Record<string, string | boolean>) => ({ ...dialogDefaults(add.spec.fields), ...extra });
            const entered = { host: '127.0.0.1', port: String(server.port), user: USER };

            // Wrong password, unsaved: asked for again, cancelled - no result
            const wrong = h.send({ type: 'dialogAction', id: add.id, field: 'test', action: 'test', values: values({ ...entered, password: 'nope' }) });
            const hostKey = await h.nextDialog();
            assert.strictEqual(hostKey.spec.title, 'Unknown host key');
            await h.answer(hostKey, 'trust');
            await h.cancel(await h.nextDialog());
            await wrong;
            assert.strictEqual(footer().text, '');

            // The host key trusted above is not asked for again
            await h.send({ type: 'dialogAction', id: add.id, field: 'test', action: 'test', values: values({ ...entered, password: PASSWORD }) });
            assert.strictEqual(footer().state, 'ok', footer().text);
            assert.strictEqual(footer().text, 'Connected. Home folder: /home');
            assert.deepStrictEqual(store.list(), [], 'nothing saved by the test');

            await h.answer(add, 'ok', { name: 'tested', ...entered, password: PASSWORD });
            await adding;
            const conn = store.list().find(c => c.name === 'tested');
            assert.ok(conn, 'saved');
            assert.strictEqual(conn.hostKey, fingerprint, 'the host key trusted while testing is saved');
            await h.cancel(d);
            await settings;
            await store.remove(conn.id);
        });
    });

    // ------------------------------------------------------------------ paths

    describe('paths', () => {
        it('shows and parses "server:/path"', async () => {
            const conn = await addConn({ name: 'Box' });
            const uri = remoteUri(conn.id, '/var/log');
            assert.strictEqual(u.displayPath(uri), 'Box:/var/log');
            const local = vscode.Uri.file(path.resolve('/'));
            assert.strictEqual(u.parseUserPath('box:/etc', local).toString(), remoteUri(conn.id, '/etc').toString());
            assert.strictEqual(u.parseUserPath('Box:', local).toString(), remoteUri(conn.id, '/').toString());
            // On the server, "/x" is absolute there and relative paths stay there
            assert.strictEqual(u.parseUserPath('/etc', uri).toString(), remoteUri(conn.id, '/etc').toString());
            assert.strictEqual(u.parseUserPath('nginx', uri).toString(), remoteUri(conn.id, '/var/log/nginx').toString());
            // Unknown names and drive letters are not servers
            assert.notStrictEqual(u.parseUserPath('nobox:/x', local).scheme, uri.scheme);
            if (process.platform === 'win32') {
                assert.strictEqual(u.parseUserPath('C:/x', uri).scheme, 'file');
            }
        });
    });
});
