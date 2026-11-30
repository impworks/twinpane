import * as vscode from 'vscode';
import { stripJsonc } from './util';

/**
 * Reads the file icon theme selected in VS Code (workbench.iconTheme) and turns it into
 * CSS for the webview, so the panes show the same icons as the Explorer.
 * If no theme is selected, or a theme has no folder icon (Seti), built-in icons from
 * media/main.css are used (classes ti-_folder and ti-_file).
 */

interface Associations {
    file?: string;
    folder?: string;
    fileExtensions?: Record<string, string>;
    fileNames?: Record<string, string>;
    folderNames?: Record<string, string>;
    languageIds?: Record<string, string>;
}

interface IconDefinition {
    iconPath?: string;
    fontCharacter?: string;
    fontColor?: string;
    fontId?: string;
    fontSize?: string;
}

interface FontDefinition {
    id: string;
    src: { path: string; format?: string }[];
    weight?: string;
    style?: string;
    size?: string;
}

interface IconThemeDocument extends Associations {
    fonts?: FontDefinition[];
    iconDefinitions?: Record<string, IconDefinition>;
    light?: Associations;
    highContrast?: Associations;
}

/** Associations of one theme section with lower-cased keys. */
interface Layer {
    file?: string;
    folder?: string;
    fileExtensions: Map<string, string>;
    fileNames: Map<string, string>;
    folderNames: Map<string, string>;
    languageIds: Map<string, string>;
}

export interface IconThemeLocation {
    id: string;
    /** Root of the contributing extension; must be in the webview's localResourceRoots. */
    extensionUri: vscode.Uri;
    file: vscode.Uri;
}

/** What the webview needs: a stylesheet and the icon ids to use for ".." and unknown items. */
export interface IconStyles {
    css: string;
    folder: string;
    file: string;
}

const FALLBACK_FOLDER = '_folder';
const FALLBACK_FILE = '_file';
/** Rejects values that could break out of a CSS declaration. */
const SAFE_CSS_VALUE = /^[#\w\s().,%-]+$/;

export function locateIconTheme(): IconThemeLocation | undefined {
    const id = vscode.workspace.getConfiguration('workbench').get<string | null>('iconTheme');
    if (!id) {
        return undefined;
    }
    for (const ext of vscode.extensions.all) {
        const themes: unknown = ext.packageJSON?.contributes?.iconThemes;
        if (!Array.isArray(themes)) {
            continue;
        }
        const theme = themes.find(t => t?.id === id && typeof t.path === 'string');
        if (theme) {
            return { id, extensionUri: ext.extensionUri, file: vscode.Uri.joinPath(ext.extensionUri, theme.path) };
        }
    }
    return undefined;
}

function toLayer(a: Associations | undefined): Layer | undefined {
    if (!a) {
        return undefined;
    }
    const lower = (r?: Record<string, string>) =>
        new Map(Object.entries(r ?? {}).map(([k, v]) => [k.toLowerCase(), v] as [string, string]));
    return {
        file: a.file,
        folder: a.folder,
        fileExtensions: lower(a.fileExtensions),
        fileNames: lower(a.fileNames),
        folderNames: lower(a.folderNames),
        languageIds: new Map(Object.entries(a.languageIds ?? {})),
    };
}

function cssString(s: string): string {
    // fontCharacter is already a CSS escape such as \E001; only quotes and newlines need care
    return s.replace(/"/g, '\\"').replace(/[\r\n]/g, '');
}

const fontFamily = (id: string) => `tpi-${id.replace(/[^\w-]/g, '_')}`;

export class IconResolver {
    private layers: Layer[] = [];
    /** Theme icon definition id -> short CSS class suffix. */
    private readonly ids = new Map<string, string>();
    private readonly langByName = new Map<string, string>();
    private readonly langByExt = new Map<string, string>();
    styles: IconStyles = { css: '', folder: FALLBACK_FOLDER, file: FALLBACK_FILE };

    /** Never throws: on any problem the built-in icons are used. */
    static async load(
        location: IconThemeLocation | undefined,
        toWebviewUri: (uri: vscode.Uri) => vscode.Uri,
    ): Promise<IconResolver> {
        const resolver = new IconResolver();
        if (location) {
            try {
                await resolver.init(location, toWebviewUri);
            } catch (e) {
                console.warn(`Twin Pane: cannot load icon theme ${location.id}`, e);
                return new IconResolver();
            }
        }
        return resolver;
    }

    private async init(location: IconThemeLocation, toWebviewUri: (uri: vscode.Uri) => vscode.Uri): Promise<void> {
        const bytes = await vscode.workspace.fs.readFile(location.file);
        const doc = JSON.parse(stripJsonc(Buffer.from(bytes).toString('utf8'))) as IconThemeDocument;
        const dir = vscode.Uri.joinPath(location.file, '..');
        const url = (rel: string) => `url("${toWebviewUri(vscode.Uri.joinPath(dir, rel)).toString()}")`;
        const rules: string[] = [];

        const fonts = doc.fonts ?? [];
        for (const f of fonts) {
            const src = (f.src ?? []).map(s => `${url(s.path)} format("${s.format ?? 'woff'}")`).join(', ');
            rules.push(
                `@font-face{font-family:"${fontFamily(f.id)}";src:${src};` +
                    `font-weight:${f.weight ?? 'normal'};font-style:${f.style ?? 'normal'};font-display:block}`,
            );
        }
        const fontSize = new Map(fonts.map(f => [f.id, f.size]));

        let n = 0;
        for (const [defId, def] of Object.entries(doc.iconDefinitions ?? {})) {
            const cls = 'd' + (n++).toString(36);
            if (def.iconPath) {
                rules.push(`.ti-${cls}{background-image:${url(def.iconPath)}}`);
            } else if (def.fontCharacter) {
                const fontId = def.fontId ?? fonts[0]?.id;
                const decl = [`content:"${cssString(def.fontCharacter)}"`];
                if (fontId) {
                    decl.push(`font-family:"${fontFamily(fontId)}"`);
                }
                if (def.fontColor && SAFE_CSS_VALUE.test(def.fontColor)) {
                    decl.push(`color:${def.fontColor}`);
                }
                const size = def.fontSize ?? (fontId ? fontSize.get(fontId) : undefined);
                if (size && SAFE_CSS_VALUE.test(size)) {
                    decl.push(`font-size:${size}`);
                }
                rules.push(`.ti-${cls}::before{${decl.join(';')}}`);
            } else {
                continue;
            }
            this.ids.set(defId, cls);
        }

        // Light / high contrast sections override the base associations
        const kind = vscode.window.activeColorTheme.kind;
        const light = kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight;
        const contrast = kind === vscode.ColorThemeKind.HighContrast || kind === vscode.ColorThemeKind.HighContrastLight;
        this.layers = [contrast ? doc.highContrast : undefined, light ? doc.light : undefined, doc]
            .map(toLayer)
            .filter((l): l is Layer => !!l);

        this.loadLanguages();
        this.styles = {
            css: rules.join('\n'),
            folder: this.lookup(l => l.folder) ?? FALLBACK_FOLDER,
            file: this.lookup(l => l.file) ?? FALLBACK_FILE,
        };
    }

    /** File name / extension -> language id, from all installed language contributions. */
    private loadLanguages(): void {
        for (const ext of vscode.extensions.all) {
            const languages: unknown = ext.packageJSON?.contributes?.languages;
            if (!Array.isArray(languages)) {
                continue;
            }
            for (const lang of languages) {
                if (typeof lang?.id !== 'string') {
                    continue;
                }
                for (const e of Array.isArray(lang.extensions) ? lang.extensions : []) {
                    const key = String(e).toLowerCase();
                    if (!this.langByExt.has(key)) {
                        this.langByExt.set(key, lang.id);
                    }
                }
                for (const f of Array.isArray(lang.filenames) ? lang.filenames : []) {
                    const key = String(f).toLowerCase();
                    if (!this.langByName.has(key)) {
                        this.langByName.set(key, lang.id);
                    }
                }
            }
        }
    }

    private lookup(get: (l: Layer) => string | undefined): string | undefined {
        for (const layer of this.layers) {
            const defId = get(layer);
            const cls = defId !== undefined ? this.ids.get(defId) : undefined;
            if (cls) {
                return cls;
            }
        }
        return undefined;
    }

    private language(lower: string): string | undefined {
        const byName = this.langByName.get(lower);
        if (byName) {
            return byName;
        }
        for (let i = lower.indexOf('.'); i >= 0; i = lower.indexOf('.', i + 1)) {
            const lang = this.langByExt.get(lower.slice(i));
            if (lang) {
                return lang;
            }
        }
        return undefined;
    }

    /** Same precedence as the Explorer: file name, longest extension, language, default. */
    resolve(name: string, dir: boolean): string {
        if (!this.layers.length) {
            return dir ? FALLBACK_FOLDER : FALLBACK_FILE;
        }
        const lower = name.toLowerCase();
        if (dir) {
            return this.lookup(l => l.folderNames.get(lower)) ?? this.styles.folder;
        }
        let cls = this.lookup(l => l.fileNames.get(lower));
        for (let i = lower.indexOf('.'); !cls && i >= 0; i = lower.indexOf('.', i + 1)) {
            const ext = lower.slice(i + 1);
            cls = this.lookup(l => l.fileExtensions.get(ext));
        }
        if (!cls) {
            const lang = this.language(lower);
            cls = lang ? this.lookup(l => l.languageIds.get(lang)) : undefined;
        }
        return cls ?? this.styles.file;
    }
}
