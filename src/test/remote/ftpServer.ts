// A small FTP server for the tests, built with ftp-srv. It serves a local folder as "/" for
// one user, optionally with FTPS (explicit or implicit, self-signed certificate). ftp-srv has
// no MLSD, MLST and MFMT; they are added here, so both kinds of listings can be tested.
import * as fs from 'fs';
import * as net from 'net';
import * as crypto from 'crypto';
/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any */
const { FtpSrv } = require('ftp-srv');
const registry: Record<string, any> = require('ftp-srv/src/commands/registry');

export interface FtpTestServerOptions {
    /** Folder served as "/". */
    root: string;
    user: string;
    password: string;
    /** Folder the user starts in, below root. */
    home?: string;
    tls?: 'explicit' | 'implicit';
    /** Offer MLSD, MLST and MFMT (default true). */
    extensions?: boolean;
    /** Names on the control and data connections are latin1 instead of UTF-8 (code page tests). */
    latin1?: boolean;
}

export interface FtpTestServer {
    port: number;
    /** SHA-256 fingerprint of the certificate as Node shows it ("AB:CD:..."), if TLS. */
    fingerprint?: string;
    /** Number of accepted logins. */
    logins: number;
    /** Commands received (without PASS arguments). */
    commands: string[];
    /** Ends all connections from clients (the server keeps listening). */
    dropClients(): Promise<void>;
    close(): Promise<void>;
}

function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => {
            const port = (s.address() as net.AddressInfo).port;
            s.close(() => resolve(port));
        });
    });
}

function factTime(ms: number): string {
    return new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

function facts(st: fs.Stats): string {
    return `type=${st.isDirectory() ? 'dir' : 'file'};size=${st.isDirectory() ? 0 : st.size};modify=${factTime(st.mtimeMs)};`;
}

/** The added commands; they only exist for servers with `extensions` (see FEAT below). */
function addExtensions(): void {
    if (registry.MLSD) {
        return;
    }
    const enabled = (conn: any) => conn.server.options.extensions !== false;
    const originalFeat = registry.FEAT.handler;
    registry.FEAT = {
        ...registry.FEAT,
        handler: function (this: any, ...args: any[]) {
            if (!enabled(this)) {
                return originalFeat.apply(this, args);
            }
            const feats = ['EPSV', 'MDTM', 'MFMT', 'MLST type*;size*;modify*;', 'PASV', 'REST STREAM', 'SIZE', 'UTF8'];
            if (this.server.isTLS || this.server.options.tls) {
                feats.push('AUTH TLS', 'PBSZ', 'PROT');
            }
            return this.reply(211, 'Extensions supported', ...feats.map(f => ({ message: ` ${f}`, raw: true })), 'End');
        },
    };
    const notEnabled = (conn: any, cmd: string) => conn.reply(502, `Command not allowed: ${cmd}`);
    registry.MLSD = {
        directive: 'MLSD',
        handler: function (this: any, { command }: any) {
            if (!enabled(this)) {
                return notEnabled(this, 'MLSD');
            }
            const dir = command.arg || '.';
            return this.connector
                .waitForConnection()
                .tap(() => this.commandSocket.pause())
                .then(() => this.fs.list(dir))
                .then((files: (fs.Stats & { name: string })[]) => files.map(f => ({ raw: true, message: `${facts(f)} ${f.name}`, socket: this.connector.socket })))
                .tap(() => this.reply(150))
                .then((lines: any[]) => (lines.length ? this.reply({}, ...lines) : this.reply({ socket: this.connector.socket, useEmptyMessage: true })))
                .tap(() => this.reply(226))
                .catch((err: Error) => this.reply(550, err.message || 'No directory'))
                .then(() => {
                    this.connector.end();
                    this.commandSocket.resume();
                });
        },
    };
    registry.MLST = {
        directive: 'MLST',
        handler: function (this: any, { command }: any) {
            if (!enabled(this)) {
                return notEnabled(this, 'MLST');
            }
            return Promise.resolve(this.fs.get(command.arg || '.'))
                .then((st: fs.Stats) =>
                    this.reply(250, 'Listing', { message: ` ${facts(st)} ${command.arg}`, raw: true }, 'End'),
                )
                .catch((err: Error) => this.reply(550, `No such file: ${err.message}`));
        },
    };
    registry.MFMT = {
        directive: 'MFMT',
        handler: function (this: any, { command }: any) {
            if (!enabled(this)) {
                return notEnabled(this, 'MFMT');
            }
            const m = /^(\d{14})\s+(.+)$/.exec(command.arg ?? '');
            if (!m) {
                return this.reply(501);
            }
            const t = m[1];
            const when = new Date(Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8), +t.slice(8, 10), +t.slice(10, 12), +t.slice(12, 14)));
            const { fsPath } = this.fs._resolvePath(m[2]);
            return fs.promises
                .utimes(fsPath, when, when)
                .then(() => this.reply(213, `Modify=${t}; ${m[2]}`))
                .catch((err: Error) => this.reply(550, err.message));
        },
    };
}

export async function startFtpServer(o: FtpTestServerOptions): Promise<FtpTestServer> {
    addExtensions();
    const port = await freePort();
    let tls: { key: string; cert: string } | undefined;
    let fingerprint: string | undefined;
    if (o.tls) {
        const { generate } = require('selfsigned');
        const pems = await generate([{ name: 'commonName', value: 'twin-pane-test' }], { keySize: 2048, algorithm: 'sha256', days: 30 });
        tls = { key: pems.private, cert: pems.cert };
        fingerprint = new crypto.X509Certificate(pems.cert).fingerprint256;
    }
    // ftp-srv adds SIGTERM / SIGINT / SIGQUIT handlers that exit the process; removed on close
    const signals = ['SIGTERM', 'SIGINT', 'SIGQUIT'] as const;
    const before = new Map(signals.map(sig => [sig, new Set(process.listeners(sig))]));
    const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return silent; } };
    const server = new FtpSrv({
        url: `${o.tls === 'implicit' ? 'ftps' : 'ftp'}://127.0.0.1:${port}`,
        pasv_url: '127.0.0.1',
        pasv_min: 40000,
        pasv_max: 49999,
        tls: tls ?? false,
        anonymous: false,
        greeting: 'Twin Pane test server',
        log: silent,
        extensions: o.extensions !== false,
    });
    const added = signals.flatMap(sig => process.listeners(sig).filter(l => !before.get(sig)?.has(l)).map(l => [sig, l] as const));
    const state: FtpTestServer = {
        port,
        fingerprint,
        logins: 0,
        commands: [],
        dropClients: async () => {
            await Promise.all(Object.keys(server.connections).map(id => server.disconnectClient(id).catch(() => undefined)));
        },
        close: async () => {
            await state.dropClients();
            await server.close().catch(() => undefined);
            for (const [sig, l] of added) {
                process.removeListener(sig, l);
            }
        },
    };
    server.on('connect', ({ connection }: any) => {
        if (o.latin1) {
            connection.encoding = 'latin1';
        }
        const handle = connection.commands.handle.bind(connection.commands);
        connection.commands.handle = (command: any) => {
            const text = typeof command === 'string' ? command : command.raw;
            state.commands.push(/^PASS /i.test(text) ? 'PASS ***' : text);
            // Without OPTS UTF8 OFF/ON from the client, a code page server stays as it is
            if (o.latin1 && /^OPTS UTF8/i.test(text)) {
                return connection.reply(501, 'Not supported');
            }
            return handle(command);
        };
    });
    server.on('login', ({ username, password }: any, resolve: (c: any) => void, reject: (e: Error) => void) => {
        if (username === o.user && password === o.password) {
            state.logins++;
            resolve({ root: o.root, cwd: o.home ?? '/' });
        } else {
            reject(new Error('Login incorrect.'));
        }
    });
    await server.listen();
    return state;
}

/** A local file name whose latin1 bytes are `name` in `encoding` (for a latin1 server). */
export function rawName(name: string, encode: (s: string) => Buffer): string {
    return encode(name).toString('latin1');
}
