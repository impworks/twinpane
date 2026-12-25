// "Run in folder": starting a real command in a folder (launch in src/run.ts).
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { isElevated, launch, launchWithVerb } from '../../run';
import { makeTempDir } from '../helpers';

const isWin = process.platform === 'win32';

/** Polls until the file has content; the command runs in a process of its own. */
async function fileText(file: string, timeoutMs = 15000): Promise<string> {
    const end = Date.now() + timeoutMs;
    for (;;) {
        const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
        if (text) {
            return text;
        }
        if (Date.now() > end) {
            throw new Error(`Timed out waiting for ${file}`);
        }
        await new Promise(r => setTimeout(r, 50));
    }
}

describe('run in folder: launch', function () {
    this.timeout(30000);
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    let dir: string;

    beforeEach(async () => {
        tmp = await makeTempDir('tp-run-');
        // A name the shell must not trip over
        dir = path.join(tmp.dir, 'my folder & (1)');
        fs.mkdirSync(dir);
    });
    afterEach(async () => {
        await tmp.cleanup();
    });

    it('starts the command in the folder', async () => {
        // Windows: "/min" is an option of "start", so the console window of the test stays out of the way
        const command = isWin ? '/min cmd /c "cd > where.txt"' : 'pwd > where.txt';
        assert.strictEqual(await launch(command, dir), true);
        const where = await fileText(path.join(dir, 'where.txt'));
        assert.strictEqual(fs.realpathSync(where).toLowerCase(), fs.realpathSync(dir).toLowerCase());
    });

    it('rejects if the folder does not exist', async () => {
        await assert.rejects(launch(isWin ? '/min cmd /c exit' : 'true', path.join(tmp.dir, 'missing')), /does not exist/);
    });

    if (isWin) {
        it('Windows: passes the command on as typed; operators are for the window it opens', async () => {
            // An internal command: "start" runs it with a command processor of its own, which gets
            // the redirection and the second command ("exit" closes its window again)
            assert.strictEqual(await launch('/min echo one two> out.txt & exit', dir), true);
            assert.strictEqual(await fileText(path.join(dir, 'out.txt')), 'one two');
        });

        // "Run as administrator" with the verb "open" instead of "runas": the same way through
        // PowerShell and two command processors, without the question of Windows
        describe('Windows: the way a command takes as administrator', () => {
            it('starts the command in the folder', async () => {
                assert.strictEqual(await launchWithVerb('open', '/min cmd /c "cd > where.txt"', dir), true);
                const where = await fileText(path.join(dir, 'where.txt'));
                assert.strictEqual(fs.realpathSync(where).toLowerCase(), fs.realpathSync(dir).toLowerCase());
            });

            it('passes the command on as typed, quoted parts included', async () => {
                assert.strictEqual(await launchWithVerb('open', '/min echo one "x&y" two> out.txt & exit', dir), true);
                assert.strictEqual(await fileText(path.join(dir, 'out.txt')), 'one "x&y" two');
            });

            it('rejects without the folder, and never runs the command elsewhere', async () => {
                const marker = path.join(tmp.dir, 'ran.txt');
                const command = `/min cmd /c "echo ran > "${marker}""`;
                await assert.rejects(launchWithVerb('open', command, path.join(tmp.dir, 'missing')), /does not exist/);
                // A path that exists but cannot be entered, like a network drive the administrator does not have
                const file = path.join(dir, 'file.txt');
                fs.writeFileSync(file, 'x');
                await assert.rejects(launchWithVerb('open', command, file), /cannot be opened as administrator/);
                const percent = path.join(tmp.dir, '100%');
                fs.mkdirSync(percent);
                await assert.rejects(launchWithVerb('open', command, percent), /"%"/);
                await new Promise(r => setTimeout(r, 500));
                assert.ok(!fs.existsSync(marker), 'the command was not run');
            });

            it('rejects if Windows cannot start the command processor', async () => {
                await assert.rejects(launchWithVerb('twin-pane-no-such-verb', '/min cmd /c exit', dir), /could not be started/);
            });

            it('knows whether VS Code has administrator rights', async () => {
                assert.strictEqual(typeof (await isElevated()), 'boolean');
            });

            it('without the option nothing changes', async () => {
                assert.strictEqual(await launch('/min cmd /c "cd > plain.txt"', dir, { elevated: false }), true);
                await fileText(path.join(dir, 'plain.txt'));
            });
        });
    } else {
        it('rejects a command that is not found', async () => {
            await assert.rejects(launch('twin-pane-no-such-program-123 --x', dir), /could not be run/);
        });

        it('does not wait for a command that keeps running', async () => {
            const started = Date.now();
            assert.strictEqual(await launch('sleep 3', dir), true);
            assert.ok(Date.now() - started < 2500, 'resolved before the command ended');
        });
    }
});
