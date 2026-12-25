// "Run in folder" (Ctrl+Shift+R): a command typed by the user is started in a folder, in a
// window of its own. Up to ten predefined commands (Alt+1...9, 0 while the dialog is open)
// and the commands run so far (suggested while typing) are kept in globalState. The dialog
// itself is in the webview (media/main.js, media/run.js).
import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/** A predefined command of the run dialog. */
export interface RunCommand {
    command: string;
    /** Shown in front of the command if set. */
    name?: string;
}

/** One per key: Alt+1...9, 0. */
export const MAX_RUN_COMMANDS = 10;

/** Reads a list of predefined commands; anything malformed is skipped, more than ten are cut off. */
function cleanCommands(raw: unknown): RunCommand[] {
    const out: RunCommand[] = [];
    if (!Array.isArray(raw)) {
        return out;
    }
    for (const item of raw) {
        const command = typeof item?.command === 'string' ? item.command.trim() : '';
        if (!command) {
            continue;
        }
        const name = typeof item.name === 'string' ? item.name.trim() : '';
        out.push(name ? { command, name } : { command });
        if (out.length === MAX_RUN_COMMANDS) {
            break;
        }
    }
    return out;
}

/** The predefined commands as stored in globalState. */
export function commandsFromStored(raw: unknown): RunCommand[] {
    return cleanCommands(raw);
}

/** Reads the value of the settings dialog (JSON of { command, name }[]); `current` if it is not one. */
export function commandsFromEdited(json: string, current: RunCommand[]): RunCommand[] {
    let edited: unknown;
    try {
        edited = JSON.parse(json);
    } catch {
        return current;
    }
    return Array.isArray(edited) ? cleanCommands(edited) : current;
}

export function sameCommands(a: RunCommand[], b: RunCommand[]): boolean {
    return JSON.stringify(cleanCommands(a)) === JSON.stringify(cleanCommands(b));
}

/** The command history as stored in globalState: most recent first, each command once. */
export function historyFromStored(raw: unknown): string[] {
    if (!Array.isArray(raw)) {
        return [];
    }
    const seen = new Set<string>();
    for (const item of raw) {
        const command = typeof item === 'string' ? item.trim() : '';
        if (command) {
            seen.add(command);
        }
    }
    return [...seen];
}

/** The history with `command` as the most recent one; it has no limit. */
export function addToHistory(history: string[], command: string): string[] {
    const c = command.trim();
    return c ? [c, ...history.filter(h => h !== c)] : history;
}

/**
 * Makes cmd.exe pass a command on as typed: outside of double quotes, the characters it
 * would act on itself (& | < > ^) are escaped. Variables (%NAME%) are still replaced.
 */
export function escapeForCmd(command: string): string {
    let out = '';
    let quoted = false;
    for (const c of command) {
        if (c === '"') {
            quoted = !quoted;
        } else if (!quoted && '&|<>^'.includes(c)) {
            out += '^';
        }
        out += c;
    }
    return out;
}

/** How long a command is watched for "not found" on systems other than Windows. */
const START_GRACE_MS = 400;

export interface LaunchOptions {
    /**
     * Windows: with administrator rights. Windows asks for them (UAC) unless VS Code has them
     * already, in which case every command it starts has them anyway.
     */
    elevated?: boolean;
}

/** Starts `command` in the folder `cwd`; see launch. */
export type Launcher = (command: string, cwd: string, options?: LaunchOptions) => Promise<boolean>;

/**
 * Programs of Windows by their full path, so nothing of that name in a folder or in PATH is taken.
 * Always a Windows path, also where the code only runs in tests (path.join would use "/" there).
 */
function system32(...parts: string[]): string {
    return path.win32.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', ...parts);
}

/**
 * True if the output of "whoami /groups" lists the integrity level of a process with
 * administrator rights (high) or of the system.
 */
export function hasAdminRights(whoamiGroups: string): boolean {
    return /\bS-1-16-(12288|16384)\b/.test(whoamiGroups);
}

let elevation: Promise<boolean> | undefined;

/** Windows: VS Code runs with administrator rights ("Run as administrator"). Asked once. */
export function isElevated(): Promise<boolean> {
    if (process.platform !== 'win32') {
        return Promise.resolve(false);
    }
    elevation ??= new Promise<boolean>(resolve => {
        cp.execFile(system32('whoami.exe'), ['/groups', '/fo', 'csv', '/nh'], { windowsHide: true }, (err, stdout) =>
            resolve(!err && hasAdminRights(String(stdout))),
        );
    });
    return elevation;
}

/** Exit code of the elevated command processor if it cannot enter the folder. */
const EXIT_NO_FOLDER = 3;
/** Exit code of ELEVATE_SCRIPT if the question of Windows (UAC) was answered with "No". */
const EXIT_DECLINED = 1223;

/**
 * Arguments of the cmd.exe that is started with administrator rights: it enters the folder
 * (its own start folder is not reliably the one asked for) and runs "start" as launch does.
 * It is started hidden, and a hidden cmd.exe would hide the message box of "start" too, so
 * that runs in a second cmd.exe. The command is therefore read twice and escaped twice.
 */
export function elevatedArguments(command: string, cwd: string): string {
    const line = escapeForCmd(escapeForCmd(command));
    return `/d /s /c "cd /d "${cwd}" || exit ${EXIT_NO_FOLDER} & "${system32('cmd.exe')}" /d /c start "" ${line}"`;
}

/**
 * Run by a hidden PowerShell: starts a program through the shell with a verb ("runas" asks
 * for administrator rights), waits for it and passes its exit code on. File, arguments and
 * verb come from the environment, so nothing has to be quoted. No double quotes in here: the
 * script is one command line argument.
 */
const ELEVATE_SCRIPT = [
    '$i = New-Object System.Diagnostics.ProcessStartInfo',
    '$i.FileName = $env:TWINPANE_RUN_FILE',
    '$i.Arguments = $env:TWINPANE_RUN_ARGS',
    '$i.Verb = $env:TWINPANE_RUN_VERB',
    '$i.UseShellExecute = $true',
    '$i.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden',
    'try { $p = [System.Diagnostics.Process]::Start($i) } catch {' +
        ' $e = $_.Exception;' +
        ' while ($e -and -not ($e -is [System.ComponentModel.Win32Exception])) { $e = $e.InnerException };' +
        ` if ($e -and $e.NativeErrorCode -eq ${EXIT_DECLINED}) { exit ${EXIT_DECLINED} };` +
        ' exit 2 }',
    'if (-not $p) { exit 0 }',
    // The exit code of a program with more rights may be out of reach: then it did start
    'try { $p.WaitForExit(); exit $p.ExitCode } catch { exit 0 }',
].join('; ');

/**
 * Windows: starts `command` in the folder `cwd` like launch, through a cmd.exe started with
 * the shell verb `verb`: "runas" asks for administrator rights ("open" does the same without
 * them). Resolves to false if the user declined, or if the command was not found and the
 * system has said so.
 */
export function launchWithVerb(verb: string, command: string, cwd: string): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
        if (!fs.existsSync(cwd)) {
            reject(new Error(`The folder ${cwd} does not exist.`));
            return;
        }
        // cmd.exe replaces %NAME% also inside quotes; the command must not end up in another folder
        if (cwd.includes('%')) {
            reject(new Error(`As administrator, commands cannot be run in a folder with "%" in its path: ${cwd}`));
            return;
        }
        const child = cp.spawn(
            system32('WindowsPowerShell', 'v1.0', 'powershell.exe'),
            ['-NoProfile', '-NonInteractive', '-Command', ELEVATE_SCRIPT],
            {
                env: {
                    ...process.env,
                    TWINPANE_RUN_FILE: system32('cmd.exe'),
                    TWINPANE_RUN_ARGS: elevatedArguments(command, cwd),
                    TWINPANE_RUN_VERB: verb,
                },
                windowsHide: true,
                stdio: 'ignore',
            },
        );
        child.once('error', reject);
        child.once('exit', code => {
            if (code === 0) {
                resolve(true);
            } else if (code === 1 || code === EXIT_DECLINED) {
                resolve(false);
            } else if (code === EXIT_NO_FOLDER) {
                reject(new Error(`The folder ${cwd} cannot be opened as administrator (network drives may not be connected there).`));
            } else {
                reject(new Error('The command could not be started as administrator.'));
            }
        });
    });
}

/**
 * Starts `command` in the folder `cwd`, detached from VS Code. Resolves to true once it was
 * started; false if it could not be and the system has told the user itself.
 *
 * Windows: like the "Run" box of the system, through "start" of cmd.exe. Programs get a
 * window of their own (console programs a new console), documents and URLs open with their
 * application, internal commands and batch files run in a console window that stays open.
 * cmd.exe itself runs without a console, so no window flashes; if the command is not found,
 * it shows the message box of the system and waits for it.
 *
 * With `elevated` (and unless VS Code has administrator rights itself), Windows asks for them
 * first; declining resolves to false. See launchWithVerb.
 *
 * Elsewhere the command is run by the shell without a terminal: programs with a window show
 * it, others need a terminal program in the command (e.g. "gnome-terminal -- top").
 */
export const launch: Launcher = async (command, cwd, options = {}) => {
    const line = command.replace(/[\r\n]+/g, ' ').trim();
    const windows = process.platform === 'win32';
    if (windows && options.elevated && !(await isElevated())) {
        return launchWithVerb('runas', line, cwd);
    }
    return new Promise<boolean>((resolve, reject) => {
        // The empty title keeps "start" from taking a quoted program path for the title
        const child = cp.spawn(windows ? `start "" ${escapeForCmd(line)}` : line, {
            cwd,
            shell: true,
            detached: true,
            stdio: 'ignore',
        });
        // A missing folder is reported as the program (the shell) not being found
        child.once('error', e => reject(fs.existsSync(cwd) ? e : new Error(`The folder ${cwd} does not exist.`)));
        if (windows) {
            child.once('exit', code => resolve(code === 0));
        } else {
            const timer = setTimeout(() => resolve(true), START_GRACE_MS);
            child.once('exit', code => {
                clearTimeout(timer);
                // The exit codes of the shell for "not found" and "cannot be run"
                if (code === 127 || code === 126) {
                    reject(new Error(`The command could not be run: ${line}`));
                } else {
                    resolve(true);
                }
            });
        }
        // It outlives VS Code
        child.unref();
    });
};
