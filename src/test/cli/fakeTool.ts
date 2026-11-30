// Fake console programs for the cli tests.
//
// runTool spawns programs without a shell, so a .cmd script cannot be used. Instead the real
// node.exe is run with NODE_OPTIONS="--require fake.js": the preloaded script prints canned
// output (or emulates a tiny stateful RAR) and exits before node would load its "script"
// (which is really the first argument of the fake program, e.g. "l" or "lt").
// The behavior is read from a JSON file named in the TP_FAKE environment variable, so tests
// can change it between runs without touching the environment again.

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';

export interface FakeRule {
    /** Base name of the program without .exe (lower case), e.g. "7z" for a hard link named 7z.exe. */
    exe?: string;
    /** Only when the program is run without arguments. */
    noArgs?: boolean;
    /** Regular expression tested against the arguments joined by single spaces. */
    args?: string;
    stdout?: string;
    stdoutB64?: string;
    /** How stdout text is encoded. */
    encoding?: 'utf8' | 'utf16le' | 'utf16bom';
    stderr?: string;
    code?: number;
    sleepMs?: number;
}

export interface FakeConfig {
    /** File that gets one JSON line { exe, args, cwd } per run. */
    log?: string;
    rules?: FakeRule[];
    /** Emulate RAR commands (lt, a, d, rn, p) on a JSON "archive" file when no rule matched. */
    rar?: boolean;
}

export interface FakeCall {
    exe: string;
    args: string[];
    cwd: string;
}

const FAKE_JS = String.raw`
'use strict';
const fs = require('fs');
const path = require('path');
const cfgFile = process.env.TP_FAKE;
if (cfgFile) {
    main();
}
function out(fd, data) {
    let off = 0;
    while (off < data.length) {
        try {
            off += fs.writeSync(fd, data, off, data.length - off);
        } catch (e) {
            if (e.code !== 'EAGAIN') { throw e; }
        }
    }
}
function finish(code, stdout, stderr) {
    if (stdout && stdout.length) { out(1, stdout); }
    if (stderr && stderr.length) { out(2, Buffer.from(stderr, 'utf8')); }
    process.exit(code);
}
function encode(text, enc) {
    if (enc === 'utf16le') { return Buffer.from(text, 'utf16le'); }
    if (enc === 'utf16bom') { return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]); }
    return Buffer.from(text, 'utf8');
}
function main() {
    const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    const exe = path.basename(process.execPath).toLowerCase().replace(/\.exe$/, '');
    const args = process.argv.length > 1 ? [path.basename(process.argv[1]), ...process.argv.slice(2)] : [];
    if (cfg.log) {
        fs.appendFileSync(cfg.log, JSON.stringify({ exe, args, cwd: process.cwd() }) + '\n');
    }
    const joined = args.join(' ');
    for (const r of cfg.rules || []) {
        if (r.exe !== undefined && r.exe !== exe) { continue; }
        if (r.noArgs !== undefined && r.noArgs !== (args.length === 0)) { continue; }
        if (r.args !== undefined && !new RegExp(r.args).test(joined)) { continue; }
        if (r.sleepMs) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, r.sleepMs); }
        const stdout = r.stdoutB64 !== undefined ? Buffer.from(r.stdoutB64, 'base64') : encode(r.stdout || '', r.encoding);
        finish(r.code || 0, stdout, r.stderr || '');
    }
    if (cfg.rar) {
        rar(args);
    }
    finish(99, Buffer.alloc(0), 'fake: no rule for ' + joined);
}
function two(n) { return String(n).padStart(2, '0'); }
function stamp(ms) {
    const d = new Date(ms);
    return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()) + ' ' + two(d.getHours()) + ':' +
        two(d.getMinutes()) + ':' + two(d.getSeconds()) + ',' + String(d.getMilliseconds()).padStart(3, '0') + '000000';
}
function rar(args) {
    const cmd = args[0];
    const sw = [];
    let i = 1;
    for (; i < args.length; i++) {
        if (args[i] === '--') { i++; break; }
        if (!args[i].startsWith('-')) { break; }
        sw.push(args[i]);
    }
    const archive = path.resolve(args[i]);
    const names = args.slice(i + 1);
    const hp = (sw.find(s => s.startsWith('-hp')) || '').slice(3) || undefined;
    const pSw = sw.find(s => /^-p/.test(s));
    const p = pSw === undefined || pSw === '-p-' ? undefined : pSw.slice(2);
    const given = hp !== undefined ? hp : p;
    const unicode = sw.includes('-scur');
    const exists = fs.existsSync(archive);
    let state = exists ? JSON.parse(fs.readFileSync(archive, 'utf8')) : { entries: [] };
    const save = () => fs.writeFileSync(archive, JSON.stringify(state));
    if (!exists && cmd !== 'a') {
        finish(6, Buffer.alloc(0), 'Cannot open ' + archive + '\nThe system cannot find the file specified.');
    }
    if (state.hp !== undefined && given !== state.hp) {
        finish(11, Buffer.alloc(0), 'The specified password is incorrect.');
    }
    if (cmd === 'lt') {
        let text = '\nRAR 7.01   Copyright (c) 1993-2024 Alexander Roshal\n\nArchive: ' + archive + '\nDetails: RAR 5\n\n';
        for (const e of state.entries) {
            text += '        Name: ' + e.name + '\n';
            text += '        Type: ' + (e.dir ? 'Directory' : 'File') + '\n';
            if (!e.dir) { text += '        Size: ' + Buffer.from(e.data, 'base64').length + '\n'; }
            text += '       mtime: ' + stamp(e.mtime) + '\n';
            text += '  Attributes: ' + (e.dir ? 'D' : 'A') + '\n';
            if (e.pw !== undefined) { text += '       Flags: encrypted\n'; }
            text += '\n';
        }
        finish(0, encode(text, unicode ? 'utf16bom' : 'utf8'), '');
    }
    if (cmd === 'p') {
        const e = state.entries.find(x => x.name === names[0]);
        if (!e) { finish(10, Buffer.alloc(0), 'No files to extract'); }
        if (e.pw !== undefined && p !== e.pw) { finish(11, Buffer.alloc(0), ''); }
        finish(0, Buffer.from(e.data, 'base64'), '');
    }
    if (cmd === 'a') {
        if (!exists && hp !== undefined) { state.hp = hp; }
        const cwd = process.cwd();
        for (const n of names) {
            const full = path.join(cwd, n);
            const st = fs.statSync(full);
            const e = { name: n, dir: st.isDirectory(), data: st.isDirectory() ? '' : fs.readFileSync(full).toString('base64'), mtime: st.mtimeMs };
            if (given !== undefined && !e.dir) { e.pw = given; }
            state.entries = state.entries.filter(x => x.name !== n);
            state.entries.push(e);
        }
        save();
        finish(0, Buffer.alloc(0), '');
    }
    if (cmd === 'd') {
        const before = state.entries.length;
        state.entries = state.entries.filter(x => !names.some(n => x.name === n || x.name.startsWith(n + '\\')));
        save();
        finish(before === state.entries.length ? 10 : 0, Buffer.alloc(0), '');
    }
    if (cmd === 'rn') {
        for (let k = 0; k + 1 < names.length; k += 2) {
            for (const e of state.entries) {
                if (e.name === names[k]) { e.name = names[k + 1]; }
                else if (e.name.startsWith(names[k] + '\\')) { e.name = names[k + 1] + e.name.slice(names[k].length); }
            }
        }
        save();
        finish(0, Buffer.alloc(0), '');
    }
}
`;

/** Path of node.exe in PATH, or undefined. */
export function findNode(): string | undefined {
    const dirs = (process.env['PATH'] ?? '').split(path.delimiter).filter(Boolean);
    for (const dir of dirs) {
        const full = path.join(dir.replace(/^"(.*)"$/, '$1'), process.platform === 'win32' ? 'node.exe' : 'node');
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
            return full;
        }
    }
    return undefined;
}

/**
 * The fake program environment. install() sets NODE_OPTIONS and TP_FAKE in this process
 * (children inherit them), uninstall() restores the previous values.
 */
export class FakeTool {
    readonly script: string;
    readonly configFile: string;
    readonly logFile: string;
    private saved: { nodeOptions?: string; fake?: string } = {};

    constructor(
        readonly dir: string,
        readonly node: string,
    ) {
        this.script = path.join(dir, 'fake.js');
        this.configFile = path.join(dir, 'fake.json');
        this.logFile = path.join(dir, 'fake.log');
    }

    async install(): Promise<void> {
        await fsp.writeFile(this.script, FAKE_JS, 'utf8');
        await this.set({ rules: [] });
        this.saved = { nodeOptions: process.env['NODE_OPTIONS'], fake: process.env['TP_FAKE'] };
        process.env['NODE_OPTIONS'] = `--require "${this.script.replace(/\\/g, '/')}"`;
        process.env['TP_FAKE'] = this.configFile;
    }

    uninstall(): void {
        restoreEnv('NODE_OPTIONS', this.saved.nodeOptions);
        restoreEnv('TP_FAKE', this.saved.fake);
    }

    /** Replaces the behavior; the log is always written to logFile and cleared. */
    async set(cfg: FakeConfig): Promise<void> {
        await fsp.writeFile(this.configFile, JSON.stringify({ log: this.logFile, ...cfg }), 'utf8');
        await fsp.rm(this.logFile, { force: true });
    }

    async calls(): Promise<FakeCall[]> {
        try {
            const text = await fsp.readFile(this.logFile, 'utf8');
            return text
                .split('\n')
                .filter(Boolean)
                .map(l => JSON.parse(l) as FakeCall);
        } catch {
            return [];
        }
    }

    /** A copy of node.exe (hard link if possible) named `name` + .exe in `dir`. */
    async linkAs(dir: string, name: string): Promise<string> {
        await fsp.mkdir(dir, { recursive: true });
        const target = path.join(dir, process.platform === 'win32' ? name + '.exe' : name);
        try {
            await fsp.link(this.node, target);
        } catch {
            await fsp.copyFile(this.node, target);
        }
        return target;
    }
}

function restoreEnv(key: string, value: string | undefined): void {
    if (value === undefined) {
        delete process.env[key];
    } else {
        process.env[key] = value;
    }
}

const CONFIG = 'twinPane.integrations';

/** Sets a twinPane.integrations setting globally (undefined removes it). */
export async function setIntegration(key: 'sevenZipPath' | 'rarPath', value: string | undefined): Promise<void> {
    await vscode.workspace.getConfiguration(CONFIG).update(key, value, vscode.ConfigurationTarget.Global);
}

/** Removes both integration settings again. */
export async function resetIntegrations(): Promise<void> {
    await setIntegration('sevenZipPath', undefined);
    await setIntegration('rarPath', undefined);
}

/** Banner lines as printed by the real programs when run without arguments. */
export const SEVEN_ZIP_BANNER = '\n7-Zip 23.01 (x64) : Copyright (c) 1999-2023 Igor Pavlov : 2023-06-20\n\nUsage: 7z <command> [<switches>...] <archive_name>\n';
export const RAR_BANNER = '\nRAR 7.01 x64   Copyright (c) 1993-2024 Alexander Roshal   12 May 2024\nTrial version             Type \'rar -?\' for help\n';

/** Waits until `fn` returns true (polling), or fails after `ms`. */
export async function waitFor(fn: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
    const end = Date.now() + ms;
    while (!(await fn())) {
        if (Date.now() > end) {
            throw new Error('Timed out waiting for condition');
        }
        await new Promise(r => setTimeout(r, 20));
    }
}
