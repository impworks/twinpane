import * as assert from 'assert';
import * as vscode from 'vscode';
import * as path from 'path';
import { basename, displayDir, displayPath, isInside, isRoot, isSame, parentOf, parseUserPath } from '../../uriUtil';
import { archiveUri } from '../../archive/uri';

const win = process.platform === 'win32';
const f = (p: string) => vscode.Uri.file(p);

describe('uriUtil', () => {
    describe('isRoot', () => {
        it('recognizes drive roots with and without slash, any case', function () {
            if (!win) {
                this.skip();
            }
            assert.strictEqual(isRoot(f('C:\\')), true);
            assert.strictEqual(isRoot(vscode.Uri.from({ scheme: 'file', path: '/c:' })), true);
            assert.strictEqual(isRoot(vscode.Uri.from({ scheme: 'file', path: '/D:/' })), true);
            assert.strictEqual(isRoot(f('C:\\Windows')), false);
        });
        it('recognizes "/" and the empty path for any scheme', () => {
            assert.strictEqual(isRoot(vscode.Uri.from({ scheme: 'file', path: '/' })), true);
            assert.strictEqual(isRoot(vscode.Uri.parse('mem:/')), true);
            assert.strictEqual(isRoot(vscode.Uri.from({ scheme: 'mem', authority: 'x', path: '' })), true);
            assert.strictEqual(isRoot(vscode.Uri.parse('mem:/a')), false);
        });
        it('treats a drive-like path as root only for the file scheme', () => {
            assert.strictEqual(isRoot(vscode.Uri.from({ scheme: 'mem', path: '/c:/' })), false);
        });
        it('archive roots are roots, folders inside are not', () => {
            const zip = f(path.join(process.cwd(), 'x.zip'));
            assert.strictEqual(isRoot(archiveUri(zip)), true);
            assert.strictEqual(isRoot(archiveUri(zip, '/a')), false);
        });
        it('UNC share root is a root (path "/")', function () {
            if (!win) {
                this.skip();
            }
            assert.strictEqual(isRoot(f('\\\\server\\share\\')), false);
            assert.strictEqual(isRoot(vscode.Uri.from({ scheme: 'file', authority: 'server', path: '/' })), true);
        });
    });

    describe('parentOf', () => {
        it('returns the folder above', () => {
            assert.strictEqual(parentOf(vscode.Uri.parse('mem:/a/b/c'))!.path, '/a/b');
            assert.strictEqual(parentOf(vscode.Uri.parse('mem:/a'))!.path, '/');
        });
        it('ignores trailing slashes', () => {
            assert.strictEqual(parentOf(vscode.Uri.parse('mem:/a/b/'))!.path, '/a');
            assert.strictEqual(parentOf(vscode.Uri.parse('mem:/a/b///'))!.path, '/a');
        });
        it('keeps a slash after a drive letter', function () {
            if (!win) {
                this.skip();
            }
            const p = parentOf(f('C:\\Windows'))!;
            assert.ok(isRoot(p));
            assert.strictEqual(p.path.toLowerCase(), '/c:/');
            assert.strictEqual(p.fsPath.toLowerCase(), 'c:\\');
        });
        it('is undefined at a root', () => {
            assert.strictEqual(parentOf(vscode.Uri.parse('mem:/')), undefined);
            if (win) {
                assert.strictEqual(parentOf(f('C:\\')), undefined);
            }
        });
        it('keeps scheme, authority, query of the URI', () => {
            const p = parentOf(vscode.Uri.parse('mem://host/a/b?q=1'))!;
            assert.strictEqual(p.scheme, 'mem');
            assert.strictEqual(p.authority, 'host');
            assert.strictEqual(p.path, '/a');
        });
        it('goes up inside archives and stops at the archive root', () => {
            const zip = f(path.join(process.cwd(), 'x.zip'));
            const inner = archiveUri(zip, '/a/b');
            assert.strictEqual(parentOf(inner)!.toString(), archiveUri(zip, '/a').toString());
            assert.strictEqual(parentOf(archiveUri(zip, '/a'))!.toString(), archiveUri(zip).toString());
            assert.strictEqual(parentOf(archiveUri(zip)), undefined);
        });
    });

    describe('basename', () => {
        it('returns the last segment', () => {
            assert.strictEqual(basename(vscode.Uri.parse('mem:/a/b.txt')), 'b.txt');
            assert.strictEqual(basename(f(path.join(process.cwd(), 'file name.ext'))), 'file name.ext');
        });
        it('ignores trailing slashes', () => {
            assert.strictEqual(basename(vscode.Uri.parse('mem:/a/dir/')), 'dir');
            assert.strictEqual(basename(vscode.Uri.parse('mem:/a/dir//')), 'dir');
        });
        it('is empty for the root', () => {
            assert.strictEqual(basename(vscode.Uri.parse('mem:/')), '');
        });
        it('works for drive roots and archive entries', function () {
            assert.strictEqual(basename(archiveUri(f(path.join(process.cwd(), 'x.zip')), '/in/file.txt')), 'file.txt');
            if (win) {
                assert.strictEqual(basename(f('C:\\')).toLowerCase(), 'c:');
            }
        });
    });

    describe('displayPath / displayDir', () => {
        it('uses the file system path for files', () => {
            const p = path.join(process.cwd(), 'some', 'file.txt');
            assert.strictEqual(displayPath(f(p)).toLowerCase(), p.toLowerCase());
        });
        it('uses the readable URI for other schemes', () => {
            assert.strictEqual(displayPath(vscode.Uri.parse('mem://host/a b/c')), 'mem://host/a b/c');
        });
        it('shows archive contents as "file > /inner"', () => {
            const p = path.join(process.cwd(), 'x.zip');
            const zip = f(p);
            assert.strictEqual(displayPath(archiveUri(zip, '/a/b.txt')).toLowerCase(), `${p} > /a/b.txt`.toLowerCase());
            assert.strictEqual(displayPath(archiveUri(zip)).toLowerCase(), `${p} > /`.toLowerCase());
        });
        it('shows nested archives recursively', () => {
            const p = path.join(process.cwd(), 'outer.zip');
            const inner = archiveUri(archiveUri(f(p), '/inner.zip'), '/x');
            assert.strictEqual(displayPath(inner).toLowerCase(), `${p} > /inner.zip > /x`.toLowerCase());
        });
        it('displayDir adds a slash only for folders inside archives', () => {
            const p = path.join(process.cwd(), 'x.zip');
            const zip = f(p);
            assert.ok(displayDir(archiveUri(zip, '/a')).endsWith(' > /a/'));
            assert.ok(displayDir(archiveUri(zip)).endsWith(' > /'));
            assert.ok(!displayDir(archiveUri(zip)).endsWith('//'));
            const dir = path.join(process.cwd(), 'folder');
            assert.strictEqual(displayDir(f(dir)), displayPath(f(dir)));
            assert.strictEqual(displayDir(vscode.Uri.parse('mem:/a')), 'mem:/a');
        });
        it('an archive URI with an invalid authority is shown as URI', () => {
            const bad = vscode.Uri.from({ scheme: 'archive', authority: 'zz-not-hex', path: '/a' });
            assert.strictEqual(displayPath(bad), bad.toString(true));
            assert.strictEqual(displayDir(bad), bad.toString(true));
        });
    });

    describe('parseUserPath', () => {
        const base = f(path.join(process.cwd(), 'base'));
        it('takes absolute paths as they are', function () {
            if (!win) {
                this.skip();
            }
            assert.strictEqual(parseUserPath('C:\\Windows\\System32', base).fsPath.toLowerCase(), 'c:\\windows\\system32');
            assert.strictEqual(parseUserPath('d:/x/y', base).fsPath.toLowerCase(), 'd:\\x\\y');
        });
        it('trims whitespace', function () {
            if (!win) {
                this.skip();
            }
            assert.strictEqual(parseUserPath('   C:\\x  ', base).fsPath.toLowerCase(), 'c:\\x');
        });
        it('takes a rooted path without drive as absolute', () => {
            const u = parseUserPath('/tmp/abc', base);
            assert.strictEqual(u.scheme, 'file');
            assert.strictEqual(u.path, '/tmp/abc');
        });
        it('takes "\\" as a folder separator also in absolute paths (Linux, macOS)', function () {
            if (win) {
                this.skip();
            }
            assert.strictEqual(parseUserPath('/tmp\\a\\b\\', base).path, '/tmp/a/b/');
            assert.strictEqual(parseUserPath('a\\b', base).path, base.path + '/a/b');
        });
        it('parses UNC paths with the server as authority', function () {
            if (!win) {
                this.skip();
            }
            const u = parseUserPath('\\\\server\\share\\dir', base);
            assert.strictEqual(u.scheme, 'file');
            assert.strictEqual(u.authority, 'server');
            assert.strictEqual(u.path, '/share/dir');
        });
        it('parses URIs with a scheme', () => {
            const u = parseUserPath('https://example.com/a/b?x=1', base);
            assert.strictEqual(u.scheme, 'https');
            assert.strictEqual(u.authority, 'example.com');
            assert.strictEqual(u.path, '/a/b');
            assert.strictEqual(u.query, 'x=1');
            assert.strictEqual(parseUserPath('vscode-remote://wsl+ubuntu/home', base).scheme, 'vscode-remote');
        });
        it('round-trips archive URIs', () => {
            const a = archiveUri(f(path.join(process.cwd(), 'x.zip')), '/dir/file');
            assert.strictEqual(parseUserPath(a.toString(), base).toString(), a.toString());
        });
        it('does not take a drive letter for a URI scheme', function () {
            if (!win) {
                this.skip();
            }
            // "c://x" would match a one-letter scheme; the regex needs at least two characters
            const u = parseUserPath('c://x', base);
            assert.strictEqual(u.scheme, 'file');
            assert.ok(u.fsPath.toLowerCase().startsWith('c:\\'));
            assert.ok(u.fsPath.endsWith('x'));
        });
        it('resolves relative paths against the base, with either slash', () => {
            assert.strictEqual(parseUserPath('sub/dir', base).path, base.path + '/sub/dir');
            assert.strictEqual(parseUserPath('sub\\dir\\file.txt', base).path, base.path + '/sub/dir/file.txt');
        });
        it('normalizes "." and ".." in relative paths', () => {
            assert.strictEqual(parseUserPath('..', base).path, parentOf(base)!.path);
            assert.strictEqual(parseUserPath('..\\other', base).path, parentOf(base)!.path + '/other');
            assert.strictEqual(parseUserPath('./a/../b', base).path, base.path + '/b');
        });
        it('keeps the scheme of a non-file base', () => {
            const arch = archiveUri(f(path.join(process.cwd(), 'x.zip')), '/dir');
            const u = parseUserPath('inner\\file.txt', arch);
            assert.strictEqual(u.scheme, 'archive');
            assert.strictEqual(u.authority, arch.authority);
            assert.strictEqual(u.path, '/dir/inner/file.txt');
        });
        it('returns the base for empty input', () => {
            assert.strictEqual(parseUserPath('', base).path, base.path);
            assert.strictEqual(parseUserPath('   ', base).path, base.path);
        });
    });

    describe('isSame', () => {
        it('compares file paths case-insensitively on Windows', function () {
            if (!win) {
                this.skip();
            }
            assert.ok(isSame(f('C:\\Temp\\ABC'), f('c:\\temp\\abc')));
            assert.ok(!isSame(f('C:\\Temp\\ABC'), f('C:\\Temp\\ABD')));
        });
        it('ignores trailing slashes', () => {
            assert.ok(isSame(vscode.Uri.parse('mem:/a/b/'), vscode.Uri.parse('mem:/a/b')));
            assert.ok(isSame(vscode.Uri.parse('mem:/a/b///'), vscode.Uri.parse('mem:/a/b')));
        });
        it('is case-sensitive for paths of other schemes', () => {
            assert.ok(!isSame(vscode.Uri.parse('mem:/A'), vscode.Uri.parse('mem:/a')));
        });
        it('compares the authority case-insensitively', () => {
            assert.ok(isSame(vscode.Uri.from({ scheme: 'mem', authority: 'HOST', path: '/a' }), vscode.Uri.parse('mem://host/a')));
        });
        it('distinguishes schemes and authorities', () => {
            assert.ok(!isSame(vscode.Uri.parse('mem:/a'), vscode.Uri.parse('other:/a')));
            assert.ok(!isSame(vscode.Uri.parse('mem://x/a'), vscode.Uri.parse('mem://y/a')));
        });
        it('distinguishes archives and paths inside archives (case-sensitive)', () => {
            const zip = f(path.join(process.cwd(), 'x.zip'));
            const other = f(path.join(process.cwd(), 'y.zip'));
            assert.ok(isSame(archiveUri(zip, '/a/'), archiveUri(zip, '/a')));
            assert.ok(!isSame(archiveUri(zip, '/a'), archiveUri(zip, '/A')));
            assert.ok(!isSame(archiveUri(zip, '/a'), archiveUri(other, '/a')));
        });
        it('drive root with and without slash', function () {
            if (!win) {
                this.skip();
            }
            assert.ok(isSame(f('C:\\'), vscode.Uri.from({ scheme: 'file', path: '/c:' })));
        });
    });

    describe('isInside', () => {
        it('is true for direct and deep children', () => {
            assert.ok(isInside(vscode.Uri.parse('mem:/a/b'), vscode.Uri.parse('mem:/a')));
            assert.ok(isInside(vscode.Uri.parse('mem:/a/b/c/d'), vscode.Uri.parse('mem:/a')));
        });
        it('is false for the folder itself and for siblings with the same prefix', () => {
            assert.ok(!isInside(vscode.Uri.parse('mem:/a'), vscode.Uri.parse('mem:/a')));
            assert.ok(!isInside(vscode.Uri.parse('mem:/a/'), vscode.Uri.parse('mem:/a')));
            assert.ok(!isInside(vscode.Uri.parse('mem:/abc'), vscode.Uri.parse('mem:/a')));
            assert.ok(!isInside(vscode.Uri.parse('mem:/a'), vscode.Uri.parse('mem:/a/b')));
        });
        it('ignores trailing slashes of the parent', () => {
            assert.ok(isInside(vscode.Uri.parse('mem:/a/b'), vscode.Uri.parse('mem:/a/')));
        });
        it('everything is inside the root', () => {
            assert.ok(isInside(vscode.Uri.parse('mem:/a'), vscode.Uri.parse('mem:/')));
            if (win) {
                assert.ok(isInside(f('C:\\x\\y'), f('C:\\')));
                assert.ok(!isInside(f('D:\\x'), f('C:\\')));
            }
        });
        it('is case-insensitive for files on Windows', function () {
            if (!win) {
                this.skip();
            }
            assert.ok(isInside(f('C:\\TEMP\\Sub\\x'), f('c:\\temp\\sub')));
        });
        it('is case-sensitive for other schemes', () => {
            assert.ok(!isInside(vscode.Uri.parse('mem:/A/b'), vscode.Uri.parse('mem:/a')));
        });
        it('does not cross schemes or archives', () => {
            const zip = f(path.join(process.cwd(), 'x.zip'));
            assert.ok(!isInside(archiveUri(zip, '/a'), f(path.join(process.cwd(), 'x.zip'))));
            assert.ok(isInside(archiveUri(zip, '/a/b'), archiveUri(zip, '/a')));
            assert.ok(isInside(archiveUri(zip, '/a'), archiveUri(zip)));
        });
    });
});
