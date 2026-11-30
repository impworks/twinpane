// A small SFTP server for the tests, built with the server side of ssh2. It serves a local
// folder as "/" and accepts one user with a password or a public key.
import * as fs from 'fs';
import * as path from 'path';
import { AddressInfo } from 'net';
import { Attributes, Connection, Server, SFTPWrapper, utils } from 'ssh2';

const { OPEN_MODE, STATUS_CODE } = utils.sftp;

export interface TestServerOptions {
    /** Folder served as "/". */
    root: string;
    user: string;
    password: string;
    /** Public key (OpenSSH format) accepted for the user. */
    publicKey?: string;
    /** Host key; a new one is generated if not given. */
    hostKey?: string;
    /** Home folder reported for ".", below root. */
    home?: string;
}

export interface TestServer {
    port: number;
    hostKey: string;
    /** Number of accepted logins. */
    logins: number;
    /** Ends all connections from clients (the server keeps listening). */
    dropClients(): void;
    close(): Promise<void>;
}

function toAttrs(st: fs.Stats): Attributes {
    return {
        mode: st.mode,
        uid: 0,
        gid: 0,
        size: st.size,
        atime: Math.floor(st.atimeMs / 1000),
        mtime: Math.floor(st.mtimeMs / 1000),
    };
}

function status(e: unknown): number {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : code === 'EACCES' || code === 'EPERM' ? STATUS_CODE.PERMISSION_DENIED : STATUS_CODE.FAILURE;
}

function openFlags(flags: number): string {
    const w = flags & OPEN_MODE.WRITE;
    const r = flags & OPEN_MODE.READ;
    if (!w) {
        return 'r';
    }
    if (flags & OPEN_MODE.TRUNC) {
        return r ? 'w+' : 'w';
    }
    if (flags & OPEN_MODE.APPEND) {
        return r ? 'a+' : 'a';
    }
    return 'r+';
}

function serveSftp(sftp: SFTPWrapper, root: string, home: string): void {
    const local = (p: string) => path.join(root, ...path.posix.normalize('/' + p).split('/').filter(Boolean));
    const handles = new Map<number, { fd?: number; dir?: string[] | null; path: string }>();
    let next = 0;
    const newHandle = (h: { fd?: number; dir?: string[] | null; path: string }) => {
        const id = next++;
        handles.set(id, h);
        const b = Buffer.alloc(4);
        b.writeUInt32BE(id);
        return b;
    };
    const get = (b: Buffer) => (b.length === 4 ? handles.get(b.readUInt32BE(0)) : undefined);
    const run = (reqid: number, fn: () => void) => {
        try {
            fn();
        } catch (e) {
            sftp.status(reqid, status(e));
        }
    };

    sftp.on('OPEN', (reqid, filename, flags) =>
        run(reqid, () => {
            const file = local(filename);
            if (flags & OPEN_MODE.CREAT && !fs.existsSync(file) && !(flags & OPEN_MODE.TRUNC)) {
                fs.writeFileSync(file, '');
            }
            const fd = fs.openSync(file, openFlags(flags));
            sftp.handle(reqid, newHandle({ fd, path: file }));
        }),
    );
    sftp.on('READ', (reqid, handle, offset, length) =>
        run(reqid, () => {
            const h = get(handle);
            if (h?.fd === undefined) {
                sftp.status(reqid, STATUS_CODE.FAILURE);
                return;
            }
            const buf = Buffer.alloc(length);
            const n = fs.readSync(h.fd, buf, 0, length, offset);
            if (n === 0) {
                sftp.status(reqid, STATUS_CODE.EOF);
            } else {
                sftp.data(reqid, buf.subarray(0, n));
            }
        }),
    );
    sftp.on('WRITE', (reqid, handle, offset, data) =>
        run(reqid, () => {
            const h = get(handle);
            if (h?.fd === undefined) {
                sftp.status(reqid, STATUS_CODE.FAILURE);
                return;
            }
            fs.writeSync(h.fd, data, 0, data.length, offset);
            sftp.status(reqid, STATUS_CODE.OK);
        }),
    );
    sftp.on('FSTAT', (reqid, handle) =>
        run(reqid, () => {
            const h = get(handle);
            if (h?.fd === undefined) {
                sftp.status(reqid, STATUS_CODE.FAILURE);
                return;
            }
            sftp.attrs(reqid, toAttrs(fs.fstatSync(h.fd)));
        }),
    );
    sftp.on('CLOSE', (reqid, handle) =>
        run(reqid, () => {
            const h = get(handle);
            if (!h) {
                sftp.status(reqid, STATUS_CODE.FAILURE);
                return;
            }
            if (h.fd !== undefined) {
                fs.closeSync(h.fd);
            }
            handles.delete(handle.readUInt32BE(0));
            sftp.status(reqid, STATUS_CODE.OK);
        }),
    );
    sftp.on('STAT', (reqid, p) => run(reqid, () => sftp.attrs(reqid, toAttrs(fs.statSync(local(p))))));
    sftp.on('LSTAT', (reqid, p) => run(reqid, () => sftp.attrs(reqid, toAttrs(fs.lstatSync(local(p))))));
    sftp.on('OPENDIR', (reqid, p) =>
        run(reqid, () => {
            const dir = local(p);
            if (!fs.statSync(dir).isDirectory()) {
                sftp.status(reqid, STATUS_CODE.FAILURE);
                return;
            }
            sftp.handle(reqid, newHandle({ dir: fs.readdirSync(dir), path: dir }));
        }),
    );
    sftp.on('READDIR', (reqid, handle) =>
        run(reqid, () => {
            const h = get(handle);
            if (!h || h.dir === undefined) {
                sftp.status(reqid, STATUS_CODE.FAILURE);
                return;
            }
            if (h.dir === null) {
                sftp.status(reqid, STATUS_CODE.EOF);
                return;
            }
            const names = h.dir.map(name => {
                const st = fs.lstatSync(path.join(h.path, name));
                return { filename: name, longname: name, attrs: toAttrs(st) };
            });
            h.dir = null;
            sftp.name(reqid, names);
        }),
    );
    sftp.on('MKDIR', (reqid, p) =>
        run(reqid, () => {
            fs.mkdirSync(local(p));
            sftp.status(reqid, STATUS_CODE.OK);
        }),
    );
    sftp.on('RMDIR', (reqid, p) =>
        run(reqid, () => {
            fs.rmdirSync(local(p));
            sftp.status(reqid, STATUS_CODE.OK);
        }),
    );
    sftp.on('REMOVE', (reqid, p) =>
        run(reqid, () => {
            fs.unlinkSync(local(p));
            sftp.status(reqid, STATUS_CODE.OK);
        }),
    );
    sftp.on('RENAME', (reqid, from, to) =>
        run(reqid, () => {
            // SFTP version 3: an existing target is a failure
            if (fs.existsSync(local(to))) {
                sftp.status(reqid, STATUS_CODE.FAILURE);
                return;
            }
            fs.renameSync(local(from), local(to));
            sftp.status(reqid, STATUS_CODE.OK);
        }),
    );
    sftp.on('SETSTAT', (reqid, p, attrs) =>
        run(reqid, () => {
            if (attrs.mtime !== undefined) {
                fs.utimesSync(local(p), attrs.atime ?? attrs.mtime, attrs.mtime);
            }
            sftp.status(reqid, STATUS_CODE.OK);
        }),
    );
    sftp.on('REALPATH', (reqid, p) =>
        run(reqid, () => {
            const abs = p === '.' || p === '' ? home : path.posix.normalize(p.startsWith('/') ? p : `${home}/${p}`);
            sftp.name(reqid, [{ filename: abs, longname: abs, attrs: {} as Attributes }]);
        }),
    );
}

export function startServer(o: TestServerOptions): Promise<TestServer> {
    const hostKey = o.hostKey ?? utils.generateKeyPairSync('ed25519').private;
    const allowed = o.publicKey ? utils.parseKey(o.publicKey) : undefined;
    if (allowed instanceof Error) {
        throw allowed;
    }
    const clients = new Set<Connection>();
    const result: TestServer = {
        port: 0,
        hostKey,
        logins: 0,
        dropClients: () => clients.forEach(c => c.end()),
        close: () =>
            new Promise(resolve => {
                clients.forEach(c => c.end());
                server.close(() => resolve());
            }),
    };
    const server = new Server({ hostKeys: [hostKey] }, client => {
        clients.add(client);
        client.on('close', () => clients.delete(client));
        client.on('error', () => undefined);
        client.on('authentication', ctx => {
            if (ctx.username !== o.user) {
                ctx.reject();
            } else if (ctx.method === 'password' && ctx.password === o.password) {
                ctx.accept();
            } else if (ctx.method === 'publickey' && allowed) {
                const key = Array.isArray(allowed) ? allowed[0] : allowed;
                if (ctx.key.algo !== key.type || !ctx.key.data.equals(key.getPublicSSH())) {
                    ctx.reject();
                } else if (!ctx.signature) {
                    ctx.accept(); // "would this key be accepted?"
                } else if (ctx.blob && key.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true) {
                    ctx.accept();
                } else {
                    ctx.reject();
                }
            } else {
                ctx.reject(allowed ? ['password', 'publickey'] : ['password']);
            }
        });
        client.on('ready', () => {
            result.logins++;
            client.on('session', accept => {
                const session = accept();
                session.on('sftp', acceptSftp => serveSftp(acceptSftp(), o.root, o.home ?? '/'));
            });
        });
    });
    return new Promise(resolve =>
        server.listen(0, '127.0.0.1', () => {
            result.port = (server.address() as AddressInfo).port;
            resolve(result);
        }),
    );
}
