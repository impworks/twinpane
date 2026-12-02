// Remote servers over FTP / FTPS, against in-process ftp-srv servers (ftpServer.ts):
// connecting (password, certificates), listings with and without MLSD, file name encodings,
// the file system provider, transfers, cancelling and the connection dialog.
import * as assert from 'assert';
import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as iconv from 'iconv-lite';
import { makeTempDir, readTree, writeTree } from '../helpers';
import { dialogDefaults, field, messages, PanelHarness, until } from '../panel/harness';
import { FtpTestServer, FtpTestServerOptions, rawName, startFtpServer } from './ftpServer';
import { Connection, ConnectionStore } from '../../remote/connections';
import type { RemoteManager } from '../../remote/manager';
import { homePath, nameCodec, parseFactTime, parseListDate, parseMlst } from '../../remote/ftp';
import { remoteUri } from '../../remote/uri';
import { transfer } from '../../fsops';
import { Cancelled } from '../../util';

/* eslint-disable @typescript-eslint/no-explicit-any */

const USER = 'tester';
const PASSWORD = 'ftp pass';

describe('remote servers (FTP)', function () {
    this.timeout(30000);
    let srv: Awaited<ReturnType<typeof makeTempDir>>;
    let local: Awaited<ReturnType<typeof makeTempDir>>;
    let h: PanelHarness;
    let remote: RemoteManager;
    let store: ConnectionStore;
    let seq = 0;
    const servers: FtpTestServer[] = [];

    const progress = { report: () => undefined };
    const token = () => new vscode.CancellationTokenSource().token;
    const onServer = (...parts: string[]) => path.join(srv.dir, 'home', ...parts);

    async function server(o: Partial<FtpTestServerOptions> = {}): Promise<FtpTestServer> {
        const s = await startFtpServer({ root: srv.dir, user: USER, password: PASSWORD, home: '/home', ...o });
        servers.push(s);
        return s;
    }

    async function addConn(s: FtpTestServer, over: Partial<Connection> = {}, secret: string | null = PASSWORD): Promise<Connection> {
        const conn: Connection = {
            id: ConnectionStore.newId(),
            name: `ftp-${++seq}`,
            type: 'ftp',
            host: '127.0.0.1',
            port: s.port,
            user: USER,
            auth: 'password',
            savePassword: true,
            ftpEncryption: 'none',
            mlsd: 'auto',
            encoding: 'utf8',
            ...over,
        };
        await store.save(conn, secret);
        return conn;
    }

    before(async () => {
        srv = await makeTempDir('twin-pane-ftp-');
        local = await makeTempDir('twin-pane-ftp-local-');
        await writeTree(srv.dir, { 'home/a.txt': 'hello', 'home/sub/b.txt': 'bbb', 'home/.hidden': 'h' });
        const work = path.join(local.dir, 'work');
        fs.mkdirSync(work);
        h = await PanelHarness.open(vscode.Uri.file(work), vscode.Uri.file(work));
        remote = h.services.remote;
        store = remote.store;
    });

    afterEach(async () => {
        for (const pane of [0, 1]) {
            await h.p.navigate(pane, vscode.Uri.file(path.join(local.dir, 'work')));
        }
        h.messages.length = 0;
        remote.allowRetry();
        for (const c of store.list()) {
            await store.remove(c.id);
        }
        for (const s of servers.splice(0)) {
            await s.close();
        }
    });

    after(async () => {
        await h?.close();
        await srv?.cleanup();
        await local?.cleanup();
    });

    // ---------------------------------------------------------------- helpers

    describe('helpers', () => {
        it('reads the dates of LIST lines', () => {
            const now = new Date(2026, 5, 15, 12, 0);
            const at = (y: number, mo: number, d: number, hh = 0, mm = 0) => new Date(y, mo, d, hh, mm).getTime() / 1000;
            assert.strictEqual(parseListDate('Jan 12 2024', now), at(2024, 0, 12));
            assert.strictEqual(parseListDate('Mar  3 10:30', now), at(2026, 2, 3, 10, 30));
            assert.strictEqual(parseListDate('Dec 24 18:00', now), at(2025, 11, 24, 18, 0), 'without a year: not in the future');
            assert.strictEqual(parseListDate('12 Jan 2024', now), at(2024, 0, 12));
            assert.strictEqual(parseListDate('2024-01-12 10:30', now), at(2024, 0, 12, 10, 30));
            assert.strictEqual(parseListDate('01-12-24 10:30PM', now), at(2024, 0, 12, 22, 30));
            assert.strictEqual(parseListDate('01-12-24 12:05AM', now), at(2024, 0, 12, 0, 5));
            assert.strictEqual(parseListDate('garbage', now), 0);
        });

        it('reads MLST answers and fact times', () => {
            const st = parseMlst('250-Listing /x\n type=file;size=42;modify=20200102030405; /x\n250 End');
            assert.ok(st && !st.isDirectory() && !st.isSymbolicLink());
            assert.strictEqual(st.size, 42);
            assert.strictEqual(st.mtime, Date.UTC(2020, 0, 2, 3, 4, 5) / 1000);
            assert.ok(parseMlst('250-x\n Type=cdir;Modify=20200102030405.123; /d\n250 End')?.isDirectory());
            assert.ok(parseMlst('250-x\n type=OS.unix=slink:/target; /l\n250 End')?.isSymbolicLink());
            assert.strictEqual(parseMlst('250 nothing'), undefined);
            assert.strictEqual(parseFactTime('nope'), 0);
        });

        it('converts names in code pages and leaves UTF-8 alone', () => {
            const utf8 = nameCodec('utf8');
            assert.strictEqual(utf8.socketEncoding, 'utf8');
            assert.strictEqual(utf8.encode('Привет'), 'Привет');
            for (const [enc, name] of [
                ['win1251', 'Привет, Ёж.txt'],
                ['cp866', 'Файл.txt'],
                ['cp437', 'Ümlaut ä ß.txt'],
                ['win1252', 'Café €.txt'],
            ]) {
                const c = nameCodec(enc);
                const wire = c.encode(name);
                assert.ok(Buffer.from(wire, 'latin1').equals(iconv.encode(name, enc)), enc);
                assert.strictEqual(c.decode(wire), name, enc);
            }
            assert.throws(() => nameCodec('no-such-encoding'), /Unknown file name encoding/);
        });

        it('normalizes the home folder', () => {
            assert.strictEqual(homePath('/home/u'), '/home/u');
            assert.strictEqual(homePath('\\home'), '/home');
            assert.strictEqual(homePath('/'), '/');
            assert.strictEqual(homePath('pub'), '/pub');
        });
    });

    // ------------------------------------------------------------- connecting

    describe('connecting', () => {
        it('opens the home folder without questions and needs no host key', async () => {
            const s = await server();
            const conn = await addConn(s);
            assert.ok(await remote.canConnectQuietly(conn.id));
            assert.strictEqual((await remote.home(conn.id)).path, '/home');
            await h.run(() => h.p.navigate(1, remoteUri(conn.id, '/home')));
            assert.deepStrictEqual(h.names(1).sort(), ['.hidden', 'a.txt', 'sub']);
            assert.strictEqual(h.listing(1).path, `${conn.name}:/home`);
            assert.deepStrictEqual(h.errors(), []);
        });

        it('asks for a password that is not saved, again if wrong', async () => {
            const s = await server();
            const conn = await addConn(s, { savePassword: false }, null);
            const ds = await h.run(() => h.p.navigate(1, remoteUri(conn.id, '/home')), { values: { secret: 'wrong' } }, { values: { secret: PASSWORD } });
            assert.ok(JSON.stringify(ds[1].spec.fields).includes('Wrong password'));
            assert.ok(h.names(1).includes('a.txt'));
            assert.strictEqual(s.logins, 1);
        });

        it('anonymous FTP sends the usual password without asking', async () => {
            const s = await server({ user: 'anonymous', password: 'anonymous@' });
            const conn = await addConn(s, { user: 'anonymous', savePassword: false }, null);
            assert.ok(await remote.canConnectQuietly(conn.id));
            await h.run(() => h.p.navigate(1, remoteUri(conn.id, '/home')));
            assert.ok(h.names(1).includes('a.txt'));
        });

        it('reconnects after the server dropped the connection', async () => {
            const s = await server();
            const conn = await addConn(s);
            const uri = remoteUri(conn.id, '/home');
            await h.run(() => h.p.navigate(1, uri));
            await s.dropClients();
            await until(() => !remote.isConnected(conn.id), 'connection dropped');
            await h.run(() => h.p.navigate(1, remoteUri(conn.id, '/home/sub')));
            assert.deepStrictEqual(h.names(1), ['b.txt']);
            assert.strictEqual(s.logins, 2);
            assert.deepStrictEqual(h.errors(), []);
        });

        it('an unreachable server is reported in a dialog that offers to retry', async () => {
            const s = await server();
            const conn = await addConn(s, { port: 1 });
            const [d] = await h.run(() => h.p.navigate(1, remoteUri(conn.id, '/home')), 'cancel');
            assert.strictEqual(d.spec.title, 'Connection failed');
            assert.ok(messages(d.spec).some(t => t.includes('ECONNREFUSED')), JSON.stringify(d.spec));
            assert.deepStrictEqual(h.errors(), [], 'cancelling is no error');
        });

        for (const tls of ['explicit', 'implicit'] as const) {
            it(`FTPS (${tls}): a self-signed certificate is asked about, remembered, and a changed one refused`, async () => {
                const s = await server({ tls });
                const conn = await addConn(s, { ftpEncryption: tls });
                const uri = remoteUri(conn.id, '/home');
                const [d] = await h.run(() => h.p.navigate(1, uri), { button: 'trust' });
                assert.strictEqual(d.spec.title, 'Certificate cannot be verified');
                const text = JSON.stringify(d.spec.fields);
                assert.ok(text.includes(s.fingerprint!), 'shows the fingerprint');
                assert.ok(text.includes('self-signed'), text);
                assert.ok(h.names(1).includes('a.txt'));
                assert.strictEqual(store.get(conn.id)?.hostKey, s.fingerprint);
                assert.ok(s.commands.includes('PROT P'), 'data connections encrypted');

                // Transfers use a second connection with the same certificate, without asking
                const data = crypto.randomBytes(200000);
                await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(uri, 'tls.bin'), data);
                assert.ok(Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(uri, 'tls.bin'))).equals(data));
                fs.rmSync(onServer('tls.bin'));

                // Another certificate: refused by default, nothing sent
                remote.disconnect(conn.id);
                await store.setHostKey(conn.id, 'AA:BB');
                const logins = s.logins;
                const [changed] = await h.run(() => h.p.navigate(1, remoteUri(conn.id, '/home/sub')), 'cancel');
                assert.strictEqual(changed.spec.title, 'Certificate changed');
                assert.strictEqual(changed.spec.buttons.find((b: any) => b.primary)?.id, 'cancel');
                assert.strictEqual(s.logins, logins, 'the password was not sent');
                assert.deepStrictEqual(h.errors(), [], 'cancelling is no error');
            });
        }

        it('FTPS: a server without TLS is reported', async () => {
            const s = await server();
            const conn = await addConn(s, { ftpEncryption: 'explicit' });
            const [d] = await h.run(() => h.p.navigate(1, remoteUri(conn.id, '/home')), 'cancel');
            assert.strictEqual(d.spec.title, 'Connection failed');
            assert.ok(messages(d.spec).some(t => t.includes('AUTH TLS')), JSON.stringify(d.spec));
        });
    });

    // ------------------------------------------------------------ file system

    describe('file system', () => {
        for (const extensions of [true, false]) {
            it(`reads, writes, creates, renames and deletes (${extensions ? 'MLSD, MLST, MFMT' : 'LIST only'})`, async () => {
                const s = await server({ extensions });
                const conn = await addConn(s);
                const base = remoteUri(conn.id, '/home');
                const fsw = vscode.workspace.fs;
                const data = crypto.randomBytes(700 * 1024 + 123);
                const big = vscode.Uri.joinPath(base, 'big file.bin');
                await fsw.writeFile(big, data);
                assert.ok(fs.readFileSync(onServer('big file.bin')).equals(data), 'written');
                assert.ok(Buffer.from(await fsw.readFile(big)).equals(data), 'read back');
                assert.strictEqual((await fsw.stat(big)).size, data.length);

                await fsw.createDirectory(vscode.Uri.joinPath(base, 'x/y z'));
                assert.ok(fs.statSync(onServer('x', 'y z')).isDirectory());
                await fsw.writeFile(vscode.Uri.joinPath(base, 'x/y z/f.txt'), Buffer.from('f'));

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
                await assert.rejects(Promise.resolve(fsw.stat(vscode.Uri.joinPath(base, 'missing'))), (e: any) => e.code === 'FileNotFound');

                const mtime = Date.UTC(2020, 0, 2, 3, 4, 5);
                await remote.setMtime(r2, mtime);
                if (extensions) {
                    assert.strictEqual((await fsw.stat(r2)).mtime, mtime, 'MFMT');
                } else {
                    // LIST shows the server's time without a zone (this server: UTC), taken as local time
                    assert.ok(Math.abs((await fsw.stat(r2)).mtime - Date.now()) < 15 * 3600000, 'LIST time');
                }

                const entries = await remote.readEntries(base);
                assert.strictEqual(entries.find(e => e.name === '.hidden')?.hidden, true);
                assert.strictEqual(entries.find(e => e.name === 'big file.bin')?.size, data.length);
                assert.strictEqual(entries.find(e => e.name === 'sub')?.dir, true);
                assert.strictEqual(
                    s.commands.some(c => c.startsWith('MLSD')),
                    extensions,
                    'MLSD used if offered',
                );

                fs.rmSync(onServer('big file.bin'));
                fs.rmSync(onServer('r2.txt'));
            });
        }

        it('MLSD "off" lists with LIST although the server has MLSD', async () => {
            const s = await server();
            const conn = await addConn(s, { mlsd: 'off' });
            assert.ok((await remote.readEntries(remoteUri(conn.id, '/home'))).some(e => e.name === 'a.txt'));
            assert.ok(!s.commands.some(c => /^ML[SD]/.test(c)), s.commands.join(', '));
        });

        it('MLSD "on" fails on a server without it', async () => {
            const s = await server({ extensions: false });
            const conn = await addConn(s, { mlsd: 'on' });
            await assert.rejects(remote.readEntries(remoteUri(conn.id, '/home')));
        });

        it('file names in a code page (Windows-1251)', async () => {
            const s = await server({ latin1: true });
            const conn = await addConn(s, { encoding: 'win1251' });
            const enc = (n: string) => iconv.encode(n, 'win1251');
            fs.writeFileSync(onServer(rawName('Привет.txt', enc)), 'hi');
            const base = remoteUri(conn.id, '/home');
            assert.ok((await remote.readEntries(base)).some(e => e.name === 'Привет.txt'));
            assert.strictEqual(Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(base, 'Привет.txt'))).toString(), 'hi');
            await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(base, 'Ёж.txt'), Buffer.from('yo'));
            assert.strictEqual(fs.readFileSync(onServer(rawName('Ёж.txt', enc)), 'utf8'), 'yo');
            assert.ok(!s.commands.some(c => /^OPTS UTF8/i.test(c)), 'UTF-8 is not switched on');
            fs.rmSync(onServer(rawName('Привет.txt', enc)));
            fs.rmSync(onServer(rawName('Ёж.txt', enc)));
        });

        it('copies to the server and back, keeping modification times', async () => {
            const s = await server();
            const conn = await addConn(s);
            const base = remoteUri(conn.id, '/home');
            const src = path.join(local.dir, 'up');
            await writeTree(src, { 'f.txt': 'file', 'deep/g.txt': 'gg', 'empty.txt': '' });
            const t = new Date(2021, 4, 6, 7, 8, 9);
            fs.utimesSync(path.join(src, 'f.txt'), t, t);
            const ask = async () => undefined;

            await transfer('copy', [vscode.Uri.file(src)], base, true, { strategy: 'overwrite', ask }, progress, token());
            assert.deepStrictEqual(await readTree(onServer('up')), ['deep/', 'deep/g.txt', 'empty.txt', 'f.txt']);
            assert.strictEqual(Math.floor(fs.statSync(onServer('up', 'f.txt')).mtimeMs / 1000), t.getTime() / 1000);

            const back = path.join(local.dir, 'back');
            fs.mkdirSync(back);
            await transfer('copy', [vscode.Uri.joinPath(base, 'up')], vscode.Uri.file(back), true, { strategy: 'overwrite', ask }, progress, token());
            assert.deepStrictEqual(await readTree(back), ['up/', 'up/deep/', 'up/deep/g.txt', 'up/empty.txt', 'up/f.txt']);
            assert.strictEqual(fs.statSync(path.join(back, 'up', 'f.txt')).mtimeMs, t.getTime());

            // Move on the same server is a rename
            await transfer('move', [vscode.Uri.joinPath(base, 'up')], vscode.Uri.joinPath(base, 'sub'), true, { strategy: 'ask', ask }, progress, token());
            assert.ok(fs.existsSync(onServer('sub', 'up', 'deep', 'g.txt')));
            assert.ok(!fs.existsSync(onServer('up')));
            assert.ok(s.commands.some(c => c.startsWith('RNFR')));
            fs.rmSync(onServer('sub', 'up'), { recursive: true });
            fs.rmSync(back, { recursive: true });
            fs.rmSync(src, { recursive: true });
        });

        it('a cancelled download stops; listing and the next transfer still work', async () => {
            const s = await server();
            const conn = await addConn(s);
            fs.writeFileSync(onServer('large.bin'), crypto.randomBytes(8 * 1024 * 1024));
            const uri = remoteUri(conn.id, '/home/large.bin');
            let got = 0;
            const watch = {
                onBytes: (n: number) => (got += n),
                check: () => {
                    if (got > 0) {
                        throw new Cancelled();
                    }
                },
            };
            await assert.rejects(remote.readFileWatched(uri, watch), (e: unknown) => e instanceof Cancelled);
            assert.ok(got < 8 * 1024 * 1024, 'stopped early');
            assert.ok((await remote.readEntries(remoteUri(conn.id, '/home'))).some(e => e.name === 'large.bin'), 'still connected');
            assert.strictEqual((await remote.readFile(remoteUri(conn.id, '/home/a.txt'))).toString(), 'hello');
            fs.rmSync(onServer('large.bin'));
        });
    });

    // ---------------------------------------------------------------- dialogs

    describe('connection dialog', () => {
        it('adds an FTPS connection; "Test" trusts the certificate, which is saved', async () => {
            const s = await server({ tls: 'explicit' });
            const settings = h.p.settings();
            const d = await h.nextDialog();
            const adding = h.send({ type: 'dialogAction', id: d.id, field: 'servers', action: 'add:ftp' });
            const add = await h.nextDialog();
            assert.strictEqual(add.spec.title, 'Add FTP / FTPS connection');
            const port = field(add.spec, 'port');
            assert.strictEqual(port.value, '21');
            assert.deepStrictEqual(port.valueFrom, { id: 'ftpEncryption', map: { none: '21', explicit: '21', implicit: '990' } });
            assert.deepStrictEqual(
                field(add.spec, 'encoding').options.map((o: any) => o.value),
                ['utf8', 'win1251', 'win1252', 'cp866', 'cp437', 'latin1'],
            );
            const footer = () => h.posted.filter(m => m.type === 'dialogUpdate' && m.id === add.id && m.field.kind === 'footer').pop()?.field;
            const entered = { host: '127.0.0.1', port: String(s.port), user: USER, password: PASSWORD, ftpEncryption: 'explicit', mlsd: 'off' };

            const testing = h.send({ type: 'dialogAction', id: add.id, field: 'test', action: 'test', values: { ...dialogDefaults(add.spec.fields), ...entered } });
            const cert = await h.nextDialog();
            assert.strictEqual(cert.spec.title, 'Certificate cannot be verified');
            await h.answer(cert, 'trust');
            await testing;
            assert.strictEqual(footer().state, 'ok', footer().text);
            assert.strictEqual(footer().text, 'Connected. Home folder: /home');
            assert.deepStrictEqual(store.list(), [], 'nothing saved by the test');

            await h.answer(add, 'ok', { name: 'secure', ...entered, encoding: 'cp437' });
            await adding;
            const conn = store.list().find(c => c.name === 'secure');
            assert.ok(conn, 'saved');
            assert.strictEqual(conn.type, 'ftp');
            assert.strictEqual(conn.ftpEncryption, 'explicit');
            assert.strictEqual(conn.mlsd, 'off');
            assert.strictEqual(conn.encoding, 'cp437');
            assert.strictEqual(conn.hostKey, s.fingerprint, 'the certificate trusted while testing is saved');
            assert.strictEqual(await store.getSecret(conn.id), PASSWORD);

            // Listed with its type; editing opens the FTP dialog with the saved values
            const items = h.posted.filter(m => m.type === 'dialogUpdate' && m.id === d.id && m.field.id === 'servers').pop().field.items;
            assert.ok(items[0].description.startsWith('FTP / FTPS'), items[0].description);
            const editing = h.send({ type: 'dialogAction', id: d.id, field: 'servers', action: `edit:${conn.id}` });
            const edit = await h.nextDialog();
            assert.strictEqual(field(edit.spec, 'ftpEncryption').value, 'explicit');
            assert.strictEqual(field(edit.spec, 'encoding').value, 'cp437');
            await h.cancel(edit);
            await editing;
            await h.cancel(d);
            await settings;
        });

        it('an empty user name means anonymous, without a password', async () => {
            const settings = h.p.settings();
            const d = await h.nextDialog();
            const adding = h.send({ type: 'dialogAction', id: d.id, field: 'servers', action: 'add:ftp' });
            const add = await h.nextDialog();
            await h.answer(add, 'ok', { name: 'anon', host: 'ftp.example.com', user: '', password: '' });
            await adding;
            const conn = store.list().find(c => c.name === 'anon');
            assert.ok(conn, 'saved');
            assert.strictEqual(conn.user, 'anonymous');
            assert.strictEqual(conn.port, 21);
            assert.strictEqual(await store.getSecret(conn.id), undefined);
            await h.cancel(d);
            await settings;
        });
    });
});
