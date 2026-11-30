import * as assert from 'assert';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { makeTempDir } from '../helpers';
import { IconResolver, IconThemeLocation, locateIconTheme } from '../../icons';

/* eslint-disable @typescript-eslint/no-explicit-any */

const toWebview = (uri: vscode.Uri) => uri.with({ scheme: 'https', authority: 'webview.test' });

/** CSS class of the n-th icon definition that has an icon (classes are numbered in definition order). */
function classOf(n: number): string {
    return 'd' + n.toString(36);
}

describe('icons', () => {
    let tmp: Awaited<ReturnType<typeof makeTempDir>>;
    beforeEach(async () => {
        tmp = await makeTempDir('tp-panel-icons-');
    });
    afterEach(async () => {
        await tmp.cleanup();
    });

    async function load(doc: unknown, raw?: string): Promise<IconResolver> {
        const dir = path.join(tmp.dir, 'theme');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'icons.json');
        fs.writeFileSync(file, raw ?? JSON.stringify(doc));
        const loc: IconThemeLocation = { id: 'test-theme', extensionUri: tmp.uri, file: vscode.Uri.file(file) };
        return IconResolver.load(loc, toWebview);
    }

    describe('locateIconTheme', () => {
        const cfg = () => vscode.workspace.getConfiguration('workbench');
        let before: unknown;
        beforeEach(() => {
            before = cfg().inspect('iconTheme')?.globalValue;
        });
        afterEach(async () => {
            await cfg().update('iconTheme', before, vscode.ConfigurationTarget.Global);
        });

        it('finds the built-in Seti theme', async () => {
            await cfg().update('iconTheme', 'vs-seti', vscode.ConfigurationTarget.Global);
            const loc = locateIconTheme();
            assert.ok(loc);
            assert.strictEqual(loc.id, 'vs-seti');
            assert.ok(fs.existsSync(loc.file.fsPath), loc.file.fsPath);
            assert.ok(loc.file.fsPath.toLowerCase().startsWith(loc.extensionUri.fsPath.toLowerCase()));
        });

        it('returns undefined without an icon theme or for an unknown one', async () => {
            await cfg().update('iconTheme', null, vscode.ConfigurationTarget.Global);
            assert.strictEqual(locateIconTheme(), undefined);
            await cfg().update('iconTheme', 'no-such-theme-xyz', vscode.ConfigurationTarget.Global);
            assert.strictEqual(locateIconTheme(), undefined);
        });

        it('the Seti theme loads (it has no folder icon: built-in folder icon)', async () => {
            await cfg().update('iconTheme', 'vs-seti', vscode.ConfigurationTarget.Global);
            const r = await IconResolver.load(locateIconTheme(), toWebview);
            assert.ok(r.styles.css.includes('@font-face'));
            assert.strictEqual(r.styles.folder, '_folder');
            assert.notStrictEqual(r.resolve('x.ts', false), '_file');
        });
    });

    describe('IconResolver', () => {
        it('without a theme uses the built-in icons', async () => {
            const r = await IconResolver.load(undefined, toWebview);
            assert.deepStrictEqual(r.styles, { css: '', folder: '_folder', file: '_file' });
            assert.strictEqual(r.resolve('a.ts', false), '_file');
            assert.strictEqual(r.resolve('src', true), '_folder');
            assert.strictEqual(new IconResolver().resolve('x', true), '_folder');
        });

        it('never throws: a missing or broken theme file gives the built-in icons', async () => {
            const missing: IconThemeLocation = {
                id: 'missing',
                extensionUri: tmp.uri,
                file: vscode.Uri.file(path.join(tmp.dir, 'nope.json')),
            };
            const warn = console.warn;
            console.warn = () => undefined;
            try {
                const r1 = await IconResolver.load(missing, toWebview);
                assert.strictEqual(r1.styles.css, '');
                assert.strictEqual(r1.resolve('a.txt', false), '_file');
                const r2 = await load(undefined, '{ this is not json');
                assert.strictEqual(r2.styles.css, '');
                assert.strictEqual(r2.resolve('dir', true), '_folder');
            } finally {
                console.warn = warn;
            }
        });

        const theme = {
            iconDefinitions: {
                _file: { iconPath: './img/file.svg' },
                _folder: { iconPath: './img/folder.svg' },
                _ts: { iconPath: './img/ts.svg' },
                _testts: { iconPath: './img/test-ts.svg' },
                _pkg: { iconPath: './img/package.svg' },
                _src: { iconPath: './img/src.svg' },
                _js: { iconPath: './img/js.svg' },
                _empty: {},
                _lightTs: { iconPath: './img/light-ts.svg' },
            },
            file: '_file',
            folder: '_folder',
            fileExtensions: { ts: '_ts', 'TEST.ts': '_testts', broken: '_empty' },
            fileNames: { 'package.json': '_pkg' },
            folderNames: { SRC: '_src' },
            languageIds: { javascript: '_js' },
            light: { fileExtensions: { ts: '_lightTs' } },
        };
        // Definition order -> class: d0 _file, d1 _folder, d2 _ts, d3 _testts, d4 _pkg, d5 _src, d6 _js,
        // (_empty is skipped and gets no class), d7 _lightTs
        const cls = classOf;

        it('builds CSS rules with webview URIs for image icons', async () => {
            const r = await load(theme);
            const css = r.styles.css;
            assert.ok(css.includes(`.ti-${cls(0)}{background-image:url("https://webview.test/`), css);
            assert.ok(css.includes('/theme/img/file.svg")}'));
            assert.ok(!css.includes('_empty'));
            assert.strictEqual(r.styles.file, cls(0));
            assert.strictEqual(r.styles.folder, cls(1));
        });

        it('resolves file names before extensions, longest extension first, case-insensitively', async () => {
            const r = await load(theme);
            const dark = vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark ||
                vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.HighContrast;
            assert.strictEqual(r.resolve('package.json', false), cls(4));
            assert.strictEqual(r.resolve('PACKAGE.JSON', false), cls(4));
            assert.strictEqual(r.resolve('a.test.ts', false), cls(3));
            assert.strictEqual(r.resolve('A.TEST.TS', false), cls(3));
            assert.strictEqual(r.resolve('main.ts', false), dark ? cls(2) : cls(7));
        });

        it('falls back to the language of the file, then to the default file icon', async () => {
            const r = await load(theme);
            // .js is not in fileExtensions; the built-in JavaScript language contributes ".js"
            assert.strictEqual(r.resolve('app.js', false), cls(6));
            assert.strictEqual(r.resolve('readme.unknownext', false), cls(0));
            assert.strictEqual(r.resolve('noext', false), cls(0));
            // An extension mapped to a definition without an icon is ignored
            assert.strictEqual(r.resolve('x.broken', false), cls(0));
        });

        it('resolves folder names, ignoring file associations', async () => {
            const r = await load(theme);
            assert.strictEqual(r.resolve('src', true), cls(5));
            assert.strictEqual(r.resolve('Src', true), cls(5));
            assert.strictEqual(r.resolve('other', true), cls(1));
            assert.strictEqual(r.resolve('package.json', true), cls(1));
        });

        it('without default file / folder icons in the theme uses the built-in ones', async () => {
            const r = await load({ iconDefinitions: { _ts: { iconPath: 'ts.svg' } }, fileExtensions: { ts: '_ts' } });
            assert.strictEqual(r.styles.file, '_file');
            assert.strictEqual(r.styles.folder, '_folder');
            assert.strictEqual(r.resolve('x.ts', false), cls(0));
            assert.strictEqual(r.resolve('x.md', false), '_file');
            assert.strictEqual(r.resolve('d', true), '_folder');
        });

        it('builds font icons with font-face, color and size; rejects unsafe CSS values', async () => {
            const r = await load({
                fonts: [
                    { id: 'my font', src: [{ path: './f.woff2', format: 'woff2' }, { path: './f.woff' }], size: '120%' },
                ],
                iconDefinitions: {
                    _a: { fontCharacter: '\\E001', fontColor: '#ff0000' },
                    _b: { fontCharacter: 'say "hi"\n', fontColor: 'red;} body{display:none', fontSize: '1em;}x{' },
                    _c: { fontCharacter: 'c', fontId: 'other', fontSize: '90%' },
                },
                file: '_a',
            });
            const css = r.styles.css;
            assert.ok(css.includes('@font-face{font-family:"tpi-my_font";src:url("https://webview.test/'), css);
            assert.ok(css.includes('/theme/f.woff2") format("woff2"), url('));
            assert.ok(css.includes('/theme/f.woff") format("woff")'), 'format defaults to woff');
            assert.ok(css.includes('font-weight:normal;font-style:normal;font-display:block}'));
            assert.ok(css.includes(`.ti-d0::before{content:"\\E001";font-family:"tpi-my_font";color:#ff0000;font-size:120%}`), css);
            // Quotes escaped, newline removed, unsafe color and size dropped (no fallback to the font size)
            assert.ok(css.includes(`.ti-d1::before{content:"say \\"hi\\"";font-family:"tpi-my_font"}`), css);
            assert.ok(!css.includes('display:none'));
            assert.ok(css.includes(`.ti-d2::before{content:"c";font-family:"tpi-other";font-size:90%}`), css);
            assert.strictEqual(r.styles.file, 'd0');
        });

        it('accepts JSON with comments and trailing commas', async () => {
            const raw = `{
                // comment
                "iconDefinitions": { "_f": { "iconPath": "f.svg", }, },
                /* block */ "file": "_f",
            }`;
            const r = await load(undefined, raw);
            assert.strictEqual(r.styles.file, 'd0');
            assert.strictEqual(r.resolve('x.y', false), 'd0');
        });

        it('applies the light / high contrast sections according to the color theme', async function () {
            this.timeout(20000);
            const cfg = vscode.workspace.getConfiguration('workbench');
            const before = cfg.inspect('colorTheme')?.globalValue;
            const waitKind = (kinds: vscode.ColorThemeKind[]) =>
                new Promise<void>(resolve => {
                    if (kinds.includes(vscode.window.activeColorTheme.kind)) {
                        return resolve();
                    }
                    const d = vscode.window.onDidChangeActiveColorTheme(t => {
                        if (kinds.includes(t.kind)) {
                            d.dispose();
                            resolve();
                        }
                    });
                });
            const doc = {
                iconDefinitions: { _dark: { iconPath: 'd.svg' }, _light: { iconPath: 'l.svg' }, _hc: { iconPath: 'h.svg' } },
                fileExtensions: { ts: '_dark' },
                light: { fileExtensions: { ts: '_light' } },
                highContrast: { fileExtensions: { ts: '_hc' } },
            };
            try {
                await cfg.update('colorTheme', 'Default Light Modern', vscode.ConfigurationTarget.Global);
                await waitKind([vscode.ColorThemeKind.Light]);
                assert.strictEqual((await load(doc)).resolve('x.ts', false), 'd1');
                await cfg.update('colorTheme', 'Default High Contrast', vscode.ConfigurationTarget.Global);
                await waitKind([vscode.ColorThemeKind.HighContrast]);
                assert.strictEqual((await load(doc)).resolve('x.ts', false), 'd2');
                await cfg.update('colorTheme', 'Default Dark Modern', vscode.ConfigurationTarget.Global);
                await waitKind([vscode.ColorThemeKind.Dark]);
                assert.strictEqual((await load(doc)).resolve('x.ts', false), 'd0');
            } finally {
                await cfg.update('colorTheme', before, vscode.ConfigurationTarget.Global);
            }
        });
    });
});
