// Webview side of Twin Pane: rendering, keyboard navigation, cursor, selection and dialogs.
// File operations live in the extension host; F-keys arrive there as VS Code keybindings.
// @ts-check
(function () {
    // @ts-ignore
    const vscode = acquireVsCodeApi();
    /** Ctrl+digit keys, see media/hotkeys.js. */
    const hotkeys = /** @type {any} */ (window).twinPaneHotkeys;
    const ctrlKeys = hotkeys.createCtrlTracker();
    /** Keys and suggestions of "Run in folder", see media/run.js. */
    const runKeys = /** @type {any} */ (window).twinPaneRun;

    const fontSize = parseFloat(getComputedStyle(document.body).fontSize) || 13;
    const ROW_H = Math.ceil(fontSize * 1.6);
    document.documentElement.style.setProperty('--row-h', ROW_H + 'px');

    /** Icon width plus paddings of a brief view cell, in px (see .row in main.css). */
    const BRIEF_EXTRA = 16 + 6 + 6 + 12;
    const BRIEF_MIN_W = 90;

    /** Width of the Modified column per date format, in ch. */
    const DATE_WIDTH = { 'YYYY-MM-DD': 10, 'YYYY-MM-DD HH:mm': 16, 'YYYY-MM-DD HH:mm:ss': 19 };

    /**
     * `task`: id of the running task that blocks the item; `stub`: an item the task is creating,
     * which does not exist yet.
     * @typedef {{ name: string, dir: boolean, size?: number, mtime?: number, link?: boolean,
     *   hidden?: boolean, icon?: string, up?: boolean, task?: number, stub?: boolean }} Entry
     * @typedef {'name' | 'ext' | 'size' | 'mtime'} SortKey
     * @typedef {{ rows: number, cols: { left: number, width: number }[], total: number }} BriefLayout
     * @typedef {{ all?: number, blocked: Record<string, number>,
     *   stubs: { name: string, dir: boolean, size?: number, icon?: string, task: number }[] }} FolderTasks
     * @typedef {{ index: number, el: HTMLElement, header: HTMLElement, cols: HTMLElement, list: HTMLElement,
     *   spacer: HTMLElement, status: HTMLElement, path: string, isRoot: boolean, raw: Entry[], entries: Entry[],
     *   cursor: number, selected: Set<string>, view: 'brief' | 'detailed', sortKey: SortKey, sortDesc: boolean,
     *   shiftMode: boolean | null, widths: number[] | null, layout: BriefLayout | null, layoutKey: string,
     *   tasks: FolderTasks, tasksKey: string, connecting: HTMLElement, connectingId: string | null }} Pane
     * @typedef {{ id: number, title: string, detail?: string, percent?: number, speed?: number }} TaskView
     */

    /** @type {Pane[]} */
    const panes = Array.from(document.querySelectorAll('.pane')).map((el, index) => ({
        index,
        el: /** @type {HTMLElement} */ (el),
        header: /** @type {HTMLElement} */ (el.querySelector('.path')),
        cols: /** @type {HTMLElement} */ (el.querySelector('.cols')),
        list: /** @type {HTMLElement} */ (el.querySelector('.list')),
        spacer: /** @type {HTMLElement} */ (el.querySelector('.spacer')),
        status: /** @type {HTMLElement} */ (el.querySelector('.status')),
        path: '',
        isRoot: true,
        raw: [],
        entries: [],
        cursor: 0,
        selected: new Set(),
        view: 'detailed',
        sortKey: 'name',
        sortDesc: false,
        shiftMode: null,
        widths: null,
        layout: null,
        layoutKey: '',
        tasks: noTasks(),
        tasksKey: '',
        connecting: /** @type {HTMLElement} */ (el.querySelector('.connecting')),
        connectingId: null,
    }));
    let active = 0;

    /** @returns {FolderTasks} */
    function noTasks() {
        return { blocked: {}, stubs: [] };
    }

    /** Running tasks, updated by the host twice a second. @type {TaskView[]} */
    let taskList = [];
    /** @type {Map<number, TaskView>} */
    let taskById = new Map();

    let config = { showExt: false, dateFormat: 'YYYY-MM-DD HH:mm', showHidden: true };
    let icons = { folder: '_folder', file: '_file' };

    const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

    /** @type {Popup | null} */
    let popup = null;
    const popupEl = /** @type {HTMLElement} */ (document.getElementById('popup'));

    let modalSent = false;
    let dialogSent = false;
    /**
     * Tells the host whether a dialog or popup is open. Keys typed there still reach VS Code
     * keybindings (Delete, F5...), which the host ignores while this is set. Over a popup
     * (not a dialog) the host still takes Alt+F1 / Alt+F2, which replace the popup.
     */
    function syncModal() {
        const open = !!(dialog || popup || tasksPopup);
        const inDialog = !!dialog;
        if (open !== modalSent || inDialog !== dialogSent) {
            modalSent = open;
            dialogSent = inDialog;
            vscode.postMessage({ type: 'modal', open, dialog: inDialog });
        }
    }

    // ------------------------------------------------------------ formatting

    /** @param {number} n */
    const pad = n => String(n).padStart(2, '0');

    /** @param {number | undefined} ms */
    function fmtDate(ms) {
        if (ms === undefined) return '';
        const d = new Date(ms);
        let s = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        if (config.dateFormat !== 'YYYY-MM-DD') s += ` ${pad(d.getHours())}:${pad(d.getMinutes())}`;
        if (config.dateFormat === 'YYYY-MM-DD HH:mm:ss') s += `:${pad(d.getSeconds())}`;
        return s;
    }

    const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

    /** @param {number} n */
    function fmtSize(n) {
        let i = 0;
        while (n >= 1024 && i < UNITS.length - 1) {
            n /= 1024;
            i++;
        }
        return `${i === 0 ? n : n.toFixed(1)} ${UNITS[i]}`;
    }

    /** Bytes per second. @param {number} n */
    function fmtSpeed(n) {
        return `${fmtSize(Math.round(n))}/s`;
    }

    /**
     * Keeps a CSS animation in phase when its element is re-created (rows are re-rendered on
     * every change): a negative delay starts it where it would be now.
     * @param {HTMLElement} node @param {number} periodMs
     */
    function syncAnimation(node, periodMs) {
        node.style.animationDelay = `-${Date.now() % periodMs}ms`;
        return node;
    }

    /**
     * A progress bar with the percentage over it; without a percentage it is indeterminate.
     * @param {number | undefined} percent
     */
    function progressBar(percent) {
        const bar = el('span', 'progress' + (percent === undefined ? ' indeterminate' : ''));
        const fill = el('span', 'fill');
        if (percent === undefined) syncAnimation(fill, 1500);
        else fill.style.width = `${percent}%`;
        bar.append(fill);
        if (percent !== undefined) bar.append(el('span', 'pct', `${Math.floor(percent)}%`));
        return bar;
    }

    /** The progress of the task that blocks an item. @param {Entry} e */
    const taskPercent = e => (e.task === undefined ? undefined : taskById.get(e.task)?.percent);

    /** CSS class for the size colour: B, KB, MB, GB+. @param {number} n */
    const sizeClass = n => (n < 1024 ? 'sz-b' : n < 1024 * 1024 ? 'sz-kb' : n < 1024 * 1024 * 1024 ? 'sz-mb' : 'sz-gb');

    /** Extension without the dot; dot files and folders have none. @param {Entry} e */
    function extOf(e) {
        if (e.dir) return '';
        const dot = e.name.lastIndexOf('.');
        return dot > 0 ? e.name.slice(dot + 1) : '';
    }

    /**
     * @param {string} tag @param {string} [cls] @param {string} [text]
     * @returns {HTMLElement}
     */
    function el(tag, cls, text) {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    /**
     * Far-style masks: "*.ts;*.json", "?" and "*" wildcards, case-insensitive.
     * A mask without wildcards matches as a substring of the name.
     * @param {string} text @returns {(name: string) => boolean}
     */
    function compileMask(text) {
        const parts = text
            .split(/[;,]/)
            .map(s => s.trim())
            .filter(Boolean)
            .map(p => (p === '*.*' ? '*' : /[*?]/.test(p) ? p : `*${p}*`));
        if (!parts.length) return () => true;
        const res = parts.map(p => {
            const src = p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
            return new RegExp(`^${src}$`, 'i');
        });
        return name => res.some(r => r.test(name));
    }

    // ---------------------------------------------------------------- sorting

    /** Entries of the listing that are shown (hidden ones only if enabled). @param {Pane} p */
    const visibleRaw = p => (config.showHidden ? p.raw.slice() : p.raw.filter(e => !e.hidden));

    /** @param {Pane} p */
    function sortEntries(p) {
        const key = p.sortKey;
        const dir = p.sortDesc ? -1 : 1;
        /** @param {Entry} a @param {Entry} b */
        const cmp = (a, b) => {
            if (a.dir !== b.dir) return a.dir ? -1 : 1; // folders always first
            let r = 0;
            if (key === 'ext') r = collator.compare(extOf(a), extOf(b));
            else if (key === 'size' && !a.dir) r = (a.size ?? -1) - (b.size ?? -1);
            else if (key === 'mtime') r = (a.mtime ?? 0) - (b.mtime ?? 0);
            return (r || collator.compare(a.name, b.name)) * dir;
        };
        // Items blocked by a running task, and the ones it is creating (stubs)
        const t = p.tasks;
        const listed = visibleRaw(p).map(e => {
            const task = t.all ?? t.blocked[e.name];
            return task === undefined ? e : { ...e, task };
        });
        const names = new Set(listed.map(e => e.name));
        for (const s of t.stubs) {
            if (!names.has(s.name)) listed.push({ name: s.name, dir: s.dir, size: s.size, icon: s.icon, task: s.task, stub: true });
        }
        /** @type {Entry[]} */
        const entries = p.isRoot ? [] : [{ name: '..', dir: true, up: true }];
        entries.push(...listed.sort(cmp));
        p.entries = entries;
        p.widths = null;
        p.layoutKey = '';
    }

    /** Re-sorts and keeps the cursor on the same item. @param {Pane} p */
    function resort(p) {
        const name = p.entries[p.cursor]?.name;
        const prev = p.cursor;
        sortEntries(p);
        const i = p.entries.findIndex(e => e.name === name);
        // The item may have been hidden; stay near the old position then
        p.cursor = i >= 0 ? i : Math.max(0, Math.min(prev, p.entries.length - 1));
        renderHeader(p);
        ensureVisible(p);
        render(p);
        postState();
    }

    /** @param {Pane} p @param {SortKey} key */
    function sortBy(p, key) {
        if (p.sortKey === key) p.sortDesc = !p.sortDesc;
        else {
            p.sortKey = key;
            p.sortDesc = false;
        }
        resort(p);
        postViewState();
    }

    // ------------------------------------------------------------- rendering

    /** Column header of the detailed view. @param {Pane} p */
    function renderHeader(p) {
        const brief = p.view === 'brief';
        p.el.classList.toggle('brief', brief);
        p.el.classList.toggle('show-ext', config.showExt);
        const cols = ['minmax(0, 1fr)'];
        if (config.showExt) cols.push('7ch');
        cols.push('9ch', `${DATE_WIDTH[/** @type {keyof DATE_WIDTH} */ (config.dateFormat)] ?? 16}ch`);
        p.el.style.setProperty('--grid', cols.join(' '));

        /** @type {[SortKey, string, string][]} */
        const defs = [['name', 'Name', 'name']];
        if (config.showExt) defs.push(['ext', 'Ext', 'ext']);
        defs.push(['size', 'Size', 'size'], ['mtime', 'Modified', 'date']);
        p.cols.replaceChildren(
            ...defs.map(([key, label, cls]) => {
                const h = el('span', cls + (p.sortKey === key ? ' sorted' : ''), label);
                if (p.sortKey === key) h.append(el('i', 'arrow', p.sortDesc ? '▼' : '▲'));
                h.title = `Sort by ${label.toLowerCase()} (click again to reverse)`;
                h.addEventListener('mousedown', ev => {
                    ev.preventDefault();
                    if (active !== p.index) setActive(p.index);
                    sortBy(p, key);
                });
                return h;
            }),
        );
    }

    /** @param {Pane} p @param {number} i */
    function makeRow(p, i) {
        const e = p.entries[i];
        const row = el('div');
        row.className =
            'row' +
            (e.dir ? ' dir' : '') +
            (e.link ? ' link' : '') +
            (e.hidden ? ' hidden' : '') +
            (e.task !== undefined ? ' blocked' : '') +
            (p.selected.has(e.name) ? ' selected' : '') +
            (i === p.cursor ? ' cursor' : '');
        row.dataset.index = String(i);
        return row;
    }

    /** @param {Entry} e @param {string} text */
    function nameCell(e, text) {
        const name = el('span', 'name');
        const icon = e.icon ?? (e.dir ? icons.folder : icons.file);
        // A blocked item spins instead of its icon
        const iconEl =
            e.task !== undefined ? syncAnimation(el('span', 'icon spinner'), 900) : el('span', `icon ti-${e.up ? icons.folder : icon}`);
        name.append(iconEl, el('span', 'text', text));
        return name;
    }

    /** @param {Pane} p */
    function render(p) {
        if (p.view === 'brief') renderBrief(p);
        else renderDetailed(p);
        renderStatus(p);
    }

    /** @param {Pane} p */
    function renderDetailed(p) {
        const n = p.entries.length;
        p.spacer.style.height = n * ROW_H + 'px';
        p.spacer.style.width = '';
        const top = p.list.scrollTop;
        const first = Math.max(0, Math.floor(top / ROW_H) - 2);
        const last = Math.min(n, Math.ceil((top + p.list.clientHeight) / ROW_H) + 2);
        const frag = document.createDocumentFragment();
        for (let i = first; i < last; i++) {
            const e = p.entries[i];
            const row = makeRow(p, i);
            row.style.top = i * ROW_H + 'px';
            const ext = config.showExt ? extOf(e) : '';
            row.append(nameCell(e, ext ? e.name.slice(0, -ext.length - 1) : e.name));
            if (config.showExt) row.append(el('span', 'ext', ext));
            const size = el('span', 'size');
            if (e.task !== undefined) {
                size.append(progressBar(taskPercent(e)));
            } else if (!e.dir && e.size !== undefined) {
                size.textContent = fmtSize(e.size);
                size.classList.add(sizeClass(e.size));
            }
            row.append(size, el('span', 'date', e.up || e.task !== undefined ? '' : fmtDate(e.mtime)));
            frag.append(row);
        }
        p.spacer.replaceChildren(frag);
    }

    /** Items per column in the brief view. @param {Pane} p */
    const rowsPerCol = p => Math.max(1, Math.floor(p.list.clientHeight / ROW_H));

    const measureCtx = /** @type {CanvasRenderingContext2D} */ (document.createElement('canvas').getContext('2d'));

    /**
     * Brief view: items flow top to bottom, then into the next column. Each column is as wide
     * as its longest name (capped at the pane width).
     * @param {Pane} p @returns {BriefLayout}
     */
    function briefLayout(p) {
        const rows = rowsPerCol(p);
        const maxW = Math.max(BRIEF_MIN_W, p.list.clientWidth - 2);
        const key = `${rows}:${maxW}`;
        if (p.layout && p.layoutKey === key) return p.layout;
        if (!p.widths) {
            // Measured semibold, the weight of the cursor row, so the name fits when highlighted
            const cs = getComputedStyle(p.list);
            measureCtx.font = `600 ${cs.fontSize} ${cs.fontFamily}`;
            p.widths = p.entries.map(e => measureCtx.measureText(e.name).width);
        }
        const cols = [];
        let left = 0;
        for (let start = 0; start < p.entries.length; start += rows) {
            let w = 0;
            for (let i = start; i < Math.min(p.entries.length, start + rows); i++) w = Math.max(w, p.widths[i]);
            const width = Math.min(maxW, Math.max(BRIEF_MIN_W, Math.ceil(w) + BRIEF_EXTRA));
            cols.push({ left, width });
            left += width;
        }
        p.layout = { rows, cols, total: left };
        p.layoutKey = key;
        return p.layout;
    }

    /** @param {Pane} p */
    function renderBrief(p) {
        const layout = briefLayout(p);
        p.spacer.style.height = '100%';
        p.spacer.style.width = layout.total + 'px';
        const sl = p.list.scrollLeft;
        const sr = sl + p.list.clientWidth;
        const frag = document.createDocumentFragment();
        layout.cols.forEach((col, c) => {
            if (col.left + col.width < sl || col.left > sr) return;
            for (let r = 0; r < layout.rows; r++) {
                const i = c * layout.rows + r;
                if (i >= p.entries.length) break;
                const row = makeRow(p, i);
                row.style.top = r * ROW_H + 'px';
                row.style.left = col.left + 'px';
                row.style.width = col.width + 'px';
                row.title = p.entries[i].name;
                row.append(nameCell(p.entries[i], p.entries[i].name));
                frag.append(row);
            }
        });
        p.spacer.replaceChildren(frag);
    }

    /** "Size: ..., files: ..., folders: ..." for the folder, or for the selection (in red). @param {Pane} p */
    function renderStatus(p) {
        const sel = p.selected.size > 0;
        let bytes = 0;
        let files = 0;
        let dirs = 0;
        // Stubs of running tasks do not exist yet
        for (const e of visibleRaw(p)) {
            if (sel && !p.selected.has(e.name)) continue;
            if (e.dir) dirs++;
            else {
                files++;
                bytes += e.size || 0;
            }
        }
        p.status.textContent = `Size: ${fmtSize(bytes)}, files: ${files}, folders: ${dirs}`;
        p.status.classList.toggle('has-selection', sel);
    }

    /** @param {Pane} p */
    function ensureVisible(p) {
        const l = p.list;
        if (p.view === 'brief') {
            const layout = briefLayout(p);
            const col = layout.cols[Math.floor(p.cursor / layout.rows)];
            if (!col) return;
            if (col.left < l.scrollLeft) l.scrollLeft = col.left;
            else if (col.left + col.width > l.scrollLeft + l.clientWidth) l.scrollLeft = col.left + col.width - l.clientWidth;
            return;
        }
        const y = p.cursor * ROW_H;
        if (y < l.scrollTop) l.scrollTop = y;
        else if (y + ROW_H > l.scrollTop + l.clientHeight) l.scrollTop = y + ROW_H - l.clientHeight;
    }

    /** Items per screen. @param {Pane} p */
    function pageSize(p) {
        if (p.view === 'detailed') return Math.max(1, Math.floor(p.list.clientHeight / ROW_H) - 1);
        const layout = briefLayout(p);
        const sl = p.list.scrollLeft;
        const sr = sl + p.list.clientWidth;
        const visible = layout.cols.filter(c => c.left >= sl - 1 && c.left + c.width <= sr + 1).length;
        return layout.rows * Math.max(1, visible);
    }

    /** Left / Right: one column in the brief view, one page in the detailed view. @param {Pane} p */
    const sideStep = p => (p.view === 'brief' ? rowsPerCol(p) : pageSize(p));

    function postState() {
        vscode.postMessage({
            type: 'state',
            state: {
                active,
                panes: panes.map(p => ({ cursor: p.entries[p.cursor]?.name, selected: [...p.selected] })),
            },
        });
    }

    function postViewState() {
        vscode.postMessage({
            type: 'viewState',
            panes: panes.map(p => ({ view: p.view, sortKey: p.sortKey, sortDesc: p.sortDesc })),
        });
    }

    /** @param {Pane} p @param {'brief' | 'detailed'} view */
    function setView(p, view) {
        if (p.view === view) return;
        p.view = view;
        p.layoutKey = '';
        p.list.scrollTop = 0;
        p.list.scrollLeft = 0;
        renderHeader(p);
        ensureVisible(p);
        render(p);
        postViewState();
    }

    /** @param {number} i */
    function setActive(i) {
        active = i;
        for (const p of panes) {
            p.el.classList.toggle('active', p.index === i);
            render(p);
        }
        postState();
    }

    // ------------------------------------------------------------- selection
    // Persistent: plain cursor movement and clicks never change the selection.

    /** @param {Pane} p @param {number} i @param {boolean} on */
    function setSelected(p, i, on) {
        const e = p.entries[i];
        // Items of a running task cannot be selected
        if (!e || e.up || (on && e.task !== undefined)) return;
        if (on) p.selected.add(e.name);
        else p.selected.delete(e.name);
    }

    /** @param {Pane} p @param {number} i */
    const isSelected = (p, i) => p.selected.has(p.entries[i]?.name ?? '');

    /** @param {Pane} p @param {number} i */
    const toggle = (p, i) => setSelected(p, i, !isSelected(p, i));

    /** @param {Pane} p @param {number} idx */
    function clampIndex(p, idx) {
        return Math.max(0, Math.min(p.entries.length - 1, idx));
    }

    /** @param {Pane} p @param {number} idx */
    function setCursor(p, idx) {
        if (!p.entries.length) return;
        p.cursor = clampIndex(p, idx);
        ensureVisible(p);
        render(p);
        postState();
    }

    /**
     * Shift+movement (Far style): the first item decides whether this Shift sequence selects
     * or deselects; every item the cursor leaves gets that state. At the end of the list the
     * item under the cursor is marked.
     * @param {Pane} p @param {number} idx
     */
    function shiftMove(p, idx) {
        if (!p.entries.length) return;
        const from = p.cursor;
        const to = clampIndex(p, idx);
        if (p.shiftMode === null) p.shiftMode = !isSelected(p, from);
        if (to === from) setSelected(p, from, p.shiftMode);
        const step = to > from ? 1 : -1;
        for (let i = from; i !== to; i += step) setSelected(p, i, p.shiftMode);
        setCursor(p, to);
    }

    /** @param {Pane} p @param {number} idx @param {KeyboardEvent} e */
    function move(p, idx, e) {
        if (e.shiftKey) shiftMove(p, idx);
        else setCursor(p, idx);
    }

    /** @param {Pane} p */
    function activate(p) {
        const e = p.entries[p.cursor];
        // Items of a running task cannot be opened (the host checks this as well)
        if (e && e.task === undefined) vscode.postMessage({ type: 'activate', pane: p.index, name: e.name });
    }

    let lastMask = '*.*';
    let lastMaskDirs = false;

    /** Numpad +/-: select or deselect by mask. @param {Pane} p @param {boolean} select */
    function maskDialog(p, select) {
        const verb = select ? 'Select' : 'Deselect';
        openDialog(
            {
                title: verb,
                fields: [
                    { kind: 'text', id: 'mask', label: 'File mask(s), separated by ; or ,', value: lastMask, mono: true, required: true },
                    { kind: 'checkbox', id: 'dirs', label: 'Include folders', value: lastMaskDirs },
                ],
                buttons: [
                    { id: 'ok', label: verb, primary: true },
                    { id: 'cancel', label: 'Cancel' },
                ],
            },
            result => {
                if (!result) return;
                lastMask = String(result.values.mask);
                lastMaskDirs = result.values.dirs === true;
                const matches = compileMask(lastMask);
                p.entries.forEach((e, i) => {
                    if ((!e.dir || lastMaskDirs) && matches(e.name)) setSelected(p, i, select);
                });
                render(p);
                postState();
            },
        );
    }

    /** Numpad *: invert the selection of files. @param {Pane} p */
    function invertSelection(p) {
        p.entries.forEach((e, i) => {
            if (!e.dir) toggle(p, i);
        });
        render(p);
        postState();
    }

    // -------------------------------------------------------------- keyboard

    window.addEventListener('keydown', e => {
        if (dialog) {
            dialogKey(e);
            return;
        }
        if (popup) {
            popupKey(e);
            return;
        }
        if (tasksPopup) {
            tasksKey(e);
            return;
        }
        const hotkey = hotkeys.classify(e, ctrlKeys.side());
        if (hotkey) {
            e.preventDefault();
            if (!e.repeat) runHotkey(hotkey);
            return;
        }
        if (e.altKey) return; // Alt+F1, Alt+F7 ... are VS Code keybindings
        const p = panes[active];
        const ctrl = e.ctrlKey || e.metaKey;

        switch (e.code) {
            case 'NumpadAdd':
            case 'NumpadSubtract':
                if (ctrl) return;
                e.preventDefault();
                maskDialog(p, e.code === 'NumpadAdd');
                return;
            case 'NumpadMultiply':
                if (ctrl) return;
                e.preventDefault();
                invertSelection(p);
                return;
        }

        switch (e.key) {
            case 'Tab':
                if (ctrl) return;
                setActive(1 - active);
                break;
            case 'ArrowUp':
                if (ctrl) return; // Ctrl+Up = go up (keybinding)
                move(p, p.cursor - 1, e);
                break;
            case 'ArrowDown':
                move(p, p.cursor + 1, e);
                break;
            case 'ArrowLeft':
                move(p, p.cursor - sideStep(p), e);
                break;
            case 'ArrowRight':
                move(p, p.cursor + sideStep(p), e);
                break;
            case 'PageUp':
                if (ctrl) return; // Ctrl+PageUp = go up (keybinding)
                move(p, p.cursor - pageSize(p), e);
                break;
            case 'PageDown':
                if (ctrl) return; // Ctrl+PageDown = enter archive (keybinding)
                move(p, p.cursor + pageSize(p), e);
                break;
            case 'Home':
                move(p, 0, e);
                break;
            case 'End':
                move(p, p.entries.length - 1, e);
                break;
            case 'Enter':
                if (ctrl) return;
                if (e.shiftKey) {
                    // Shift+Enter: open the folder in the system's file manager
                    const entry = p.entries[p.cursor];
                    if (entry && entry.task === undefined) vscode.postMessage({ type: 'openExternal', pane: p.index, name: entry.name });
                    break;
                }
                activate(p);
                break;
            case 'Backspace':
                vscode.postMessage({ type: 'up', pane: active });
                break;
            case 'Insert':
                if (ctrl || e.shiftKey) return;
                toggle(p, p.cursor);
                setCursor(p, p.cursor + 1);
                break;
            case ' ':
                toggle(p, p.cursor);
                render(p);
                postState();
                break;
            case 'a':
            case 'A':
                // Attributes: a VS Code keybinding, which also keeps VS Code's own "Select All" from
                // running (it would select the text of the page, including the dialog it opens)
                if (!ctrl) return;
                break;
            case 'Escape':
                if (p.connectingId) {
                    cancelConnect(p);
                    break;
                }
                if (!p.selected.size) return;
                p.selected.clear();
                render(p);
                postState();
                break;
            default:
                return;
        }
        e.preventDefault();
    });

    window.addEventListener('keyup', e => {
        if (e.key === 'Shift') for (const p of panes) p.shiftMode = null;
    });

    // Capture phase: also while a dialog or popup is open, which stop other handlers
    window.addEventListener('keydown', e => ctrlKeys.update(e), true);
    window.addEventListener('keyup', e => ctrlKeys.update(e), true);

    /**
     * Left Ctrl+1/2: view; Right Ctrl+N: open folder shortcut N; Left Ctrl+Shift+N: add the
     * current folder to it. The keybindings of these keys in package.json do nothing.
     * @param {{ kind: string, view?: 'brief' | 'detailed', slot?: number }} k
     */
    function runHotkey(k) {
        switch (k.kind) {
            case 'view':
                setView(panes[active], /** @type {'brief' | 'detailed'} */ (k.view));
                break;
            case 'open':
                vscode.postMessage({ type: 'openShortcut', slot: k.slot });
                break;
            case 'add':
                vscode.postMessage({ type: 'addShortcut', slot: k.slot });
                break;
        }
    }

    // ----------------------------------------------------------------- mouse

    /** The item hit by the first click of a possible double click: pane, folder and name. */
    let firstClick = '';

    for (const p of panes) {
        p.list.addEventListener('mousedown', e => {
            if (e.button !== 0) return;
            if (active !== p.index) setActive(p.index);
            const row = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (e.target).closest('.row'));
            if (!row) {
                firstClick = '';
                return;
            }
            const i = Number(row.dataset.index);
            const ctrl = e.ctrlKey || e.metaKey;
            if (e.shiftKey) {
                // Range from the cursor to the clicked item; the clicked item decides select / deselect
                const on = !isSelected(p, i);
                for (let k = Math.min(p.cursor, i); k <= Math.max(p.cursor, i); k++) setSelected(p, k, on);
            } else if (ctrl) {
                toggle(p, i);
            }
            p.cursor = i;
            render(p);
            postState();
            // Rows are re-created on every render, so the browser's dblclick event never fires
            // on them; the click count of mousedown is reliable. It keeps growing while the
            // clicks go on (four fast clicks on ".." count 1, 2, 3, 4), so every second click
            // is a double click: two levels up. Both clicks have to hit the same item, as the
            // folder opened by the double click before may have replaced the list in between.
            const entry = p.entries[i];
            const hit = entry && !e.shiftKey && !ctrl ? JSON.stringify([p.index, p.path, entry.name]) : '';
            if (e.detail % 2 === 1) {
                firstClick = hit;
            } else {
                if (hit && hit === firstClick) activate(p);
                firstClick = '';
            }
        });
        p.list.addEventListener('scroll', () => render(p));
        p.header.addEventListener('click', () => {
            setActive(p.index);
            vscode.postMessage({ type: 'command', id: 'sources' });
        });
    }

    // ---------------------------------------------------------------- key bar

    /**
     * Labels and commands of F1..F10 per modifier combination (see the keybindings in
     * package.json). A combination without an entry shows an empty bar.
     * @type {Record<string, Record<string, [string, string]>>}
     */
    const keyLayers = {
        '': {
            F4: ['Edit', 'edit'],
            F5: ['Copy', 'copy'],
            F6: ['Move', 'move'],
            F7: ['Folder', 'mkdir'],
            F8: ['Delete', 'delete'],
            F9: ['Settings', 'settings'],
            F10: ['Tasks', 'tasks'],
        },
        shift: {
            F1: ['Archive', 'createArchive'],
            F4: ['New file', 'createFile'],
            F6: ['Rename', 'rename'],
            F8: ['Purge', 'deletePermanently'],
        },
        alt: {
            F1: ['Source L', 'sourcesLeft'],
            F2: ['Source R', 'sourcesRight'],
            F6: ['Link', 'link'],
            F7: ['Find', 'search'],
            F8: ['Filter del', 'deleteFiltered'],
        },
    };
    const keyButtons = /** @type {HTMLButtonElement[]} */ ([...document.querySelectorAll('#keys button')]);
    let keyLayer = /** @type {string | null} */ (null);

    /** Shows the layer of the held modifier keys. @param {KeyboardEvent | MouseEvent | null} e */
    function updateKeyBar(e) {
        const mods = e ? [e.ctrlKey || e.metaKey ? 'ctrl' : '', e.altKey ? 'alt' : '', e.shiftKey ? 'shift' : ''] : [];
        const layer = mods.filter(Boolean).join('+');
        if (layer === keyLayer) return;
        keyLayer = layer;
        const keys = keyLayers[layer] || {};
        for (const btn of keyButtons) {
            const [label, cmd] = keys[/** @type {string} */ (btn.dataset.key)] || ['', ''];
            /** @type {HTMLElement} */ (btn.lastElementChild).textContent = label;
            btn.dataset.cmd = cmd;
            btn.disabled = !cmd;
        }
        updateTaskCount();
    }

    /** The number of running tasks next to "Tasks" (F10). */
    function updateTaskCount() {
        const btn = keyButtons.find(b => b.dataset.cmd === 'tasks');
        for (const b of keyButtons) b.querySelector('.count')?.remove();
        if (btn && taskList.length) btn.append(el('span', 'count', String(taskList.length)));
    }

    for (const btn of keyButtons) {
        btn.addEventListener('click', () => {
            if (btn.dataset.cmd) vscode.postMessage({ type: 'command', id: btn.dataset.cmd });
        });
    }
    // Capture phase: the other handlers may stop or skip the event (dialogs, popup, Alt keys)
    window.addEventListener('keydown', updateKeyBar, true);
    window.addEventListener('keyup', updateKeyBar, true);
    // Modifiers pressed or released while the panel had no focus
    window.addEventListener('mousemove', updateKeyBar, true);
    window.addEventListener('mousedown', updateKeyBar, true);
    updateKeyBar(null);

    // ------------------------------------------------------------------ popups
    // The source list (Alt+F1 / Alt+F2) and the menu of a folder shortcut with several folders.

    /**
     * @typedef {{ label: string, group?: string, description?: string, title?: string, separator?: boolean }} PopupItem
     * @typedef {{ pane: number, items: PopupItem[], index: number, centered: boolean,
     *   onPick: (i: number) => void }} Popup
     */

    /** @param {{pane: number, items: {group: string, label: string, description: string}[], current: number}} m */
    function openSources(m) {
        openPopup({
            pane: m.pane,
            items: m.items,
            index: Math.max(0, m.current),
            centered: false,
            onPick: i => vscode.postMessage({ type: 'pickSource', pane: m.pane, index: i }),
        });
    }

    /**
     * Folders of a shortcut, then "Edit list...". Paths can be long, so the menu is centered
     * in the whole window instead of the pane.
     * @param {{pane: number, slot: number, items: {label: string, title: string}[]}} m
     */
    function openShortcuts(m) {
        const group = `Folder shortcut ${m.slot}`;
        openPopup({
            pane: m.pane,
            items: [
                ...m.items.map(it => ({ group, label: it.label, title: it.title })),
                { label: 'Edit list...', separator: true },
            ],
            index: 0,
            centered: true,
            onPick: i =>
                vscode.postMessage(
                    i < m.items.length
                        ? { type: 'pickShortcut', pane: m.pane, slot: m.slot, index: i }
                        : { type: 'editShortcuts', slot: m.slot },
                ),
        });
    }

    /** @param {Popup} p */
    function openPopup(p) {
        if (!p.items.length) return;
        closeTasks();
        setActive(p.pane);
        popup = p;
        renderPopup();
        syncModal();
    }

    function closePopup() {
        popup = null;
        popupEl.hidden = true;
        popupEl.className = '';
        popupEl.replaceChildren();
        syncModal();
    }

    /** @param {number} i */
    function pickPopup(i) {
        if (!popup) return;
        const { onPick } = popup;
        // Closed first: the host ignores some messages while the popup is open (modal)
        closePopup();
        onPick(i);
    }

    function renderPopup() {
        if (!popup) return;
        const frag = document.createDocumentFragment();
        let group = '';
        popup.items.forEach((item, i) => {
            if (item.separator) frag.append(el('div', 'separator'));
            if (item.group && item.group !== group) {
                group = item.group;
                frag.append(el('span', 'group', group));
            }
            const row = el('div', 'item' + (i === popup?.index ? ' current' : ''));
            row.append(el('span', 'label', item.label), el('span', 'desc', item.description ?? ''));
            if (item.title) row.title = item.title;
            row.addEventListener('mousedown', ev => {
                ev.preventDefault();
                pickPopup(i);
            });
            frag.append(row);
        });
        popupEl.replaceChildren(frag);
        popupEl.className = popup.centered ? 'centered' : '';
        popupEl.hidden = false;
        if (popup.centered) {
            popupEl.style.left = Math.max(4, (window.innerWidth - popupEl.offsetWidth) / 2) + 'px';
            popupEl.style.top = Math.max(4, (window.innerHeight - popupEl.offsetHeight) / 2) + 'px';
        } else {
            const rect = panes[popup.pane].el.getBoundingClientRect();
            popupEl.style.left = Math.max(4, rect.left + (rect.width - popupEl.offsetWidth) / 2) + 'px';
            popupEl.style.top = rect.top + 2 * ROW_H + 'px';
        }
        popupEl.querySelector('.current')?.scrollIntoView({ block: 'nearest' });
    }

    /** @param {KeyboardEvent} e */
    function popupKey(e) {
        if (!popup) return;
        if (e.altKey) return;
        const n = popup.items.length;
        switch (e.key) {
            case 'ArrowUp':
                popup.index = (popup.index - 1 + n) % n;
                break;
            case 'ArrowDown':
                popup.index = (popup.index + 1) % n;
                break;
            case 'Home':
            case 'PageUp':
                popup.index = 0;
                break;
            case 'End':
            case 'PageDown':
                popup.index = n - 1;
                break;
            case 'Enter':
                e.preventDefault();
                pickPopup(popup.index);
                return;
            case 'Escape':
                e.preventDefault();
                closePopup();
                return;
            default: {
                // Letter: jump to the next item starting with it; a drive letter picks it directly
                if (e.key.length !== 1 || e.ctrlKey || e.metaKey) {
                    e.preventDefault();
                    return;
                }
                const k = e.key.toLowerCase();
                const drive = popup.items.findIndex(it => it.label.toLowerCase() === k + ':');
                if (drive >= 0) {
                    e.preventDefault();
                    pickPopup(drive);
                    return;
                }
                for (let step = 1; step <= n; step++) {
                    const i = (popup.index + step) % n;
                    if (popup.items[i].label.toLowerCase().startsWith(k)) {
                        popup.index = i;
                        break;
                    }
                }
            }
        }
        e.preventDefault();
        renderPopup();
    }

    document.addEventListener(
        'mousedown',
        e => {
            if (popup && !popupEl.contains(/** @type {Node} */ (e.target))) closePopup();
            if (tasksPopup && !popupEl.contains(/** @type {Node} */ (e.target))) closeTasks();
        },
        true,
    );

    // ------------------------------------------------------------- task list
    // F10: the running operations with their progress; Delete or the X button cancels one
    // (after a confirmation), Escape closes the list. Updated with every "tasks" message.

    /** The open task list; `current`: id of the highlighted task. @type {{ current: number | undefined } | null} */
    let tasksPopup = null;

    function openTasks() {
        if (dialog) return;
        closePopup();
        tasksPopup = { current: taskList[0]?.id };
        renderTasks(true);
        syncModal();
    }

    function closeTasks() {
        if (!tasksPopup) return;
        tasksPopup = null;
        popupEl.hidden = true;
        popupEl.className = '';
        popupEl.replaceChildren();
        syncModal();
    }

    /**
     * Fills the task list. Rows of tasks that are still there are updated in place, so the
     * bars do not jump and a click on X is not lost; `center` positions the list again.
     * @param {boolean} [center]
     */
    function renderTasks(center) {
        if (!tasksPopup) return;
        if (!taskById.has(/** @type {number} */ (tasksPopup.current))) tasksPopup.current = taskList[0]?.id;
        const ids = taskList.map(t => t.id).join(',');
        if (popupEl.dataset.ids !== ids || !popupEl.classList.contains('tasks')) {
            const frag = document.createDocumentFragment();
            frag.append(el('span', 'group', 'Running operations'));
            if (!taskList.length) frag.append(el('div', 'empty', 'No operations are running.'));
            for (const t of taskList) {
                const row = el('div', 'task');
                row.dataset.id = String(t.id);
                const head = el('div', 'task-head');
                const cancel = /** @type {HTMLButtonElement} */ (el('button', 'cancel', '✕'));
                cancel.type = 'button';
                cancel.tabIndex = -1;
                cancel.title = 'Cancel (Delete)';
                cancel.addEventListener('mousedown', ev => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    confirmCancel(t.id);
                });
                head.append(el('span', 'title', t.title), el('span', 'speed'), cancel);
                row.append(head, el('div', 'bar'), el('div', 'detail'));
                row.addEventListener('mousedown', ev => {
                    ev.preventDefault();
                    if (tasksPopup) tasksPopup.current = t.id;
                    renderTasks();
                });
                frag.append(row);
            }
            popupEl.replaceChildren(frag);
            popupEl.dataset.ids = ids;
            popupEl.className = 'centered tasks';
            popupEl.hidden = false;
            center = true;
        }
        for (const row of /** @type {NodeListOf<HTMLElement>} */ (popupEl.querySelectorAll('.task'))) {
            const t = taskById.get(Number(row.dataset.id));
            if (!t) continue;
            row.classList.toggle('current', t.id === tasksPopup.current);
            /** @type {HTMLElement} */ (row.querySelector('.speed')).textContent = t.speed !== undefined ? fmtSpeed(t.speed) : '';
            const detail = /** @type {HTMLElement} */ (row.querySelector('.detail'));
            // Shown right to left (end of long paths visible); the LTR marks keep the text in order
            detail.textContent = t.detail ? '‎' + t.detail + '‎' : '';
            detail.title = t.detail ?? '';
            const bar = /** @type {HTMLElement} */ (row.querySelector('.bar'));
            const fill = bar.querySelector('.fill');
            const pct = bar.querySelector('.pct');
            // Rebuilt only when it changes between determinate and indeterminate
            if (!bar.firstChild || (t.percent === undefined) !== bar.firstElementChild?.classList.contains('indeterminate')) {
                bar.replaceChildren(progressBar(t.percent));
            } else if (t.percent !== undefined && fill instanceof HTMLElement && pct) {
                fill.style.width = `${t.percent}%`;
                pct.textContent = `${Math.floor(t.percent)}%`;
            }
        }
        if (center) {
            popupEl.style.left = Math.max(4, (window.innerWidth - popupEl.offsetWidth) / 2) + 'px';
            popupEl.style.top = Math.max(4, (window.innerHeight - popupEl.offsetHeight) / 3) + 'px';
        }
        popupEl.querySelector('.task.current')?.scrollIntoView({ block: 'nearest' });
    }

    /** Asks before a task is cancelled; the list opens again afterwards. @param {number} id */
    function confirmCancel(id) {
        const t = taskById.get(id);
        if (!t) return;
        closeTasks();
        openDialog(
            {
                title: 'Cancel operation',
                fields: [
                    { kind: 'message', text: `Cancel "${t.title}"?` },
                    { kind: 'message', text: 'What has been done so far is kept.', muted: true },
                ],
                buttons: [
                    { id: 'ok', label: 'Cancel operation', primary: true, danger: true },
                    { id: 'cancel', label: 'Continue' },
                ],
            },
            result => {
                if (result) vscode.postMessage({ type: 'cancelTask', id });
                openTasks();
                if (tasksPopup && taskById.has(id)) {
                    tasksPopup.current = id;
                    renderTasks();
                }
            },
        );
    }

    /** @param {KeyboardEvent} e */
    function tasksKey(e) {
        if (!tasksPopup) return;
        if (e.altKey) return;
        const ids = taskList.map(t => t.id);
        const i = ids.indexOf(/** @type {number} */ (tasksPopup.current));
        switch (e.key) {
            case 'ArrowUp':
                if (ids.length) tasksPopup.current = ids[(i - 1 + ids.length) % ids.length];
                break;
            case 'ArrowDown':
                if (ids.length) tasksPopup.current = ids[(i + 1) % ids.length];
                break;
            case 'Home':
            case 'PageUp':
                tasksPopup.current = ids[0];
                break;
            case 'End':
            case 'PageDown':
                tasksPopup.current = ids[ids.length - 1];
                break;
            case 'Delete':
                e.preventDefault();
                if (tasksPopup.current !== undefined) confirmCancel(tasksPopup.current);
                return;
            case 'Escape':
                e.preventDefault();
                closeTasks();
                return;
            default:
                // F-keys and the like still reach VS Code keybindings, which ignore them while this is open
                return;
        }
        e.preventDefault();
        renderTasks();
    }

    /**
     * A "tasks" message: the progress of the running tasks, and per pane the items they block
     * or create. The panes are sorted again only when those change.
     * @param {{ tasks: TaskView[], panes: FolderTasks[] }} m
     */
    function applyTasks(m) {
        taskList = m.tasks || [];
        taskById = new Map(taskList.map(t => [t.id, t]));
        panes.forEach((p, i) => {
            const next = m.panes?.[i] ?? noTasks();
            const key = JSON.stringify(next);
            if (key !== p.tasksKey) {
                p.tasks = next;
                p.tasksKey = key;
                // Blocked items leave the selection (before resort, which reports the state)
                for (const e of p.raw) if (next.all !== undefined || next.blocked[e.name] !== undefined) p.selected.delete(e.name);
                resort(p);
            } else if (p.entries.some(e => e.task !== undefined)) {
                render(p);
            }
        });
        updateTaskCount();
        renderTasks();
    }

    // ---------------------------------------------------------------- dialogs
    // Spec format: see DialogSpec in src/panel.ts.

    /**
     * @typedef {{ button: string, values: Record<string, string | boolean> }} DialogResult
     * @typedef {{ title: string, wide?: boolean, loading?: string, fields: any[],
     *   footer?: { id: string, label: string, title?: string },
     *   buttons: { id: string, label: string, primary?: boolean, danger?: boolean }[] }} DialogSpec
     */

    /**
     * @typedef {HTMLInputElement | HTMLSelectElement} DialogInput
     * @typedef {{ id: string, in?: (string | boolean)[], notIn?: (string | boolean)[] }} Condition
     * @typedef {{ input: DialogInput, wrap: HTMLElement, when?: Condition[], show?: Condition[], allowed?: { id: string, map: Record<string, string[]> },
     *   extensionFrom?: { id: string, map: Record<string, string> }, valueFrom?: { id: string, map: Record<string, string> },
     *   last?: string, lastValueFrom?: string }} DialogRule
     * @typedef {{ spec: DialogSpec, onDone: (r: DialogResult | undefined) => void, inputs: Map<string, DialogInput>,
     *   required: Set<string>, patterns: Map<string, RegExp>, rules: DialogRule[], box: HTMLElement,
     *   onAction?: (field: string, action: string, value?: string, values?: Record<string, string | boolean>) => void,
     *   updaters: Map<string, (update: any) => void>, values: Map<string, () => string>,
     *   validators: (() => boolean)[], afterShow?: (() => void)[], hostId?: number,
     *   returnFocus?: Element | null, onKey?: (e: KeyboardEvent) => boolean }} OpenDialog
     *
     * `updaters`: per field id, applies a "dialogUpdate" of the host. `values` and `validators`:
     * fields with their own value (e.g. the folder shortcuts editor) and checks run on OK.
     * `onKey`: keys of a field that work everywhere in the dialog; true if it took the key.
     */

    /** The dialog on top, which has the focus and the keys. @type {OpenDialog | null} */
    let dialog = null;
    /**
     * Dialogs below the top one, e.g. the settings while a connection is edited. They keep
     * their contents and get the focus back when the dialog above them closes.
     * @type {OpenDialog[]}
     */
    const dialogStack = [];

    /** An open dialog (top or below) by its host id. @param {number} hostId */
    function hostDialog(hostId) {
        return [dialog, ...dialogStack].find(d => d && d.hostId === hostId) ?? null;
    }
    const modalEl = /** @type {HTMLElement} */ (document.getElementById('modal'));
    let dialogSeq = 0;

    const EYE_ICON =
        '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M8 3C4.4 3 1.6 5.4.5 8c1.1 2.6 3.9 5 7.5 5s6.4-2.4 7.5-5C14.4 5.4 11.6 3 8 3zm0 8.5A3.5 3.5 0 1 1 8 4.5a3.5 3.5 0 0 1 0 7zM8 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z"/></svg>';

    const INFO_ICON =
        '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zm0 1.2a5.8 5.8 0 1 1 0 11.6A5.8 5.8 0 0 1 8 2.2zM7.3 7h1.4v4.5H7.3V7zm.7-2.6a.9.9 0 1 1 0 1.8.9.9 0 0 1 0-1.8z"/></svg>';

    /**
     * Fills a status field (see StatusField in src/panel.ts); also used to update it.
     * @param {HTMLElement} wrap @param {any} f @param {OpenDialog} d
     */
    function renderStatusField(wrap, f, d) {
        const head = el('div', 'status-head');
        const title = el('div', 'status-title');
        title.append(el('span', 'label', f.label));
        if (f.description) title.append(el('span', 'muted small', f.description));
        const actions = el('div', 'status-actions');
        for (const a of f.actions ?? []) {
            const b = /** @type {HTMLButtonElement} */ (el('button', 'secondary small', a.label));
            b.type = 'button';
            if (a.title) b.title = a.title;
            b.disabled = f.state === 'busy';
            b.dataset.action = a.id;
            b.addEventListener('click', () => d.onAction?.(f.id, a.id));
            actions.append(b);
        }
        head.append(title, actions);
        const state = el('div', `status-state ${f.state}`);
        state.append(el('span', 'dot'), el('span', '', f.text));
        wrap.replaceChildren(head, state);
        if (f.detail) wrap.append(el('div', 'muted mono small status-detail', f.detail));
        if (f.note) wrap.append(el('div', 'muted small', f.note));
    }

    /** Activates the tab of each tab panel, by panel. @type {WeakMap<HTMLElement, () => void>} */
    const tabActivators = new WeakMap();

    /** Shows the tab that contains `node`, so it can get the focus. @param {Element} node */
    function revealInTabs(node) {
        for (let n = node.parentElement; n; n = n.parentElement) tabActivators.get(n)?.();
    }

    /**
     * Renders a status or list field again (an update of the host) and keeps the focus on its
     * buttons: the same button if it is still there (and enabled), else the first one.
     * @param {HTMLElement} wrap @param {OpenDialog} d @param {() => void} render
     */
    function replaceField(wrap, d, render) {
        const focused = /** @type {HTMLElement | null} */ (wrap.contains(document.activeElement) ? document.activeElement : null);
        const action = focused?.dataset.action;
        render();
        if (focused) {
            const buttons = /** @type {HTMLButtonElement[]} */ ([...wrap.querySelectorAll('button:not(:disabled)')]);
            (buttons.find(b => b.dataset.action === action) ?? buttons[0])?.focus();
        } else if (d.returnFocus && !d.box.contains(d.returnFocus)) {
            // The button that opened the dialog above was replaced
            d.returnFocus = wrap.querySelector('button:not(:disabled)');
        }
    }

    /**
     * Fills a list field (see ListField in src/panel.ts); also used to update it. Item buttons
     * report "action:itemId", list buttons "action".
     * @param {HTMLElement} wrap @param {any} f @param {OpenDialog} d
     */
    function renderListField(wrap, f, d) {
        /** @param {any} a @param {string} action @param {boolean} disabled */
        const button = (a, action, disabled) => {
            const b = /** @type {HTMLButtonElement} */ (el('button', 'secondary small', a.label));
            b.type = 'button';
            if (a.title) b.title = a.title;
            b.disabled = disabled;
            b.dataset.action = action;
            b.addEventListener('click', () => d.onAction?.(f.id, action));
            return b;
        };
        const parts = [];
        if (f.label) parts.push(el('div', 'label', f.label));
        const list = el('div', 'list-items');
        if (!f.items.length) list.append(el('div', 'muted list-empty', f.empty ?? ''));
        for (const item of f.items) {
            const row = el('div', 'list-item');
            const head = el('div', 'status-head');
            const title = el('div', 'status-title');
            title.append(el('span', 'label', item.label));
            if (item.description) title.append(el('span', 'muted small mono', item.description));
            const actions = el('div', 'status-actions');
            for (const a of f.itemActions ?? []) actions.append(button(a, `${a.id}:${item.id}`, item.state === 'busy'));
            head.append(title, actions);
            row.append(head);
            if (item.status) {
                const state = el('div', `status-state ${item.state ?? 'ok'}`);
                state.append(el('span', 'dot'), el('span', '', item.status));
                row.append(state);
            }
            list.append(row);
        }
        parts.push(list);
        if (f.actions?.length) {
            const bar = el('div', 'list-actions');
            for (const a of f.actions) bar.append(a.menu?.length ? menuButton(f, a, d) : button(a, a.id, false));
            parts.push(bar);
        }
        wrap.replaceChildren(...parts);
    }

    /**
     * A list button with a dropdown (e.g. "Add" with the connection types); a choice is
     * reported as "action:choiceId". Opening keeps the focus on the button; Down / Up go to the
     * first / last item, arrow keys move in the menu, Escape closes it. The mouse moves the
     * focus too, so only one item is highlighted.
     * @param {any} f @param {any} a @param {OpenDialog} d
     */
    function menuButton(f, a, d) {
        const wrap = el('span', 'menu-button');
        const toggle = /** @type {HTMLButtonElement} */ (el('button', 'secondary small', a.label + ' \u25BE'));
        toggle.type = 'button';
        if (a.title) toggle.title = a.title;
        toggle.dataset.action = a.id;
        toggle.setAttribute('aria-haspopup', 'menu');
        toggle.setAttribute('aria-expanded', 'false');
        const menu = el('div', 'menu');
        menu.setAttribute('role', 'menu');
        menu.hidden = true;
        const items = /** @type {HTMLButtonElement[]} */ (
            a.menu.map((/** @type {{ id: string, label: string }} */ m) => {
                const b = /** @type {HTMLButtonElement} */ (el('button', 'menu-item', m.label));
                b.type = 'button';
                b.setAttribute('role', 'menuitem');
                b.dataset.action = `${a.id}:${m.id}`;
                b.addEventListener('mouseenter', () => b.focus());
                b.addEventListener('click', () => {
                    show(false);
                    toggle.focus();
                    d.onAction?.(f.id, `${a.id}:${m.id}`);
                });
                return b;
            })
        );
        menu.append(...items);
        /** @param {boolean} open */
        const show = open => {
            menu.hidden = !open;
            toggle.setAttribute('aria-expanded', String(open));
        };
        toggle.addEventListener('click', () => show(menu.hidden));
        toggle.addEventListener('keydown', e => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                show(true);
                items[e.key === 'ArrowDown' ? 0 : items.length - 1]?.focus();
            } else if (e.key === 'Escape' && !menu.hidden) {
                // Closes the menu only, not the dialog
                e.preventDefault();
                e.stopPropagation();
                show(false);
            }
        });
        menu.addEventListener('keydown', e => {
            const i = items.indexOf(/** @type {HTMLButtonElement} */ (e.target));
            let next = -1;
            if (e.key === 'ArrowDown') next = (i + 1) % items.length;
            else if (e.key === 'ArrowUp') next = (i - 1 + items.length) % items.length;
            else if (e.key === 'Home') next = 0;
            else if (e.key === 'End') next = items.length - 1;
            else if (e.key === 'Escape') {
                // Closes the menu only, not the dialog
                e.preventDefault();
                e.stopPropagation();
                show(false);
                toggle.focus();
                return;
            } else return;
            e.preventDefault();
            items[next].focus();
        });
        // Closes when the focus leaves it (Tab, a click elsewhere)
        wrap.addEventListener('focusout', e => {
            if (!wrap.contains(/** @type {Node | null} */ (e.relatedTarget))) show(false);
        });
        wrap.append(toggle, menu);
        return wrap;
    }

    /** @param {HTMLElement} wrap @param {string} uid @param {string | undefined} text */
    function addLabel(wrap, uid, text) {
        if (!text) return;
        const label = /** @type {HTMLLabelElement} */ (el('label', 'label', text));
        label.htmlFor = uid;
        wrap.append(label);
    }

    /**
     * @param {any[]} fields @param {HTMLElement} parent
     * @param {OpenDialog} d @param {(() => void)[]} afterShow
     */
    function buildFields(fields, parent, d, afterShow) {
        for (const f of fields) {
            const uid = `dlg-${++dialogSeq}`;
            /** @param {DialogInput} input @param {HTMLElement} wrap */
            const rule = (input, wrap) => {
                if (f.when || f.show || f.allowed || f.extensionFrom || f.valueFrom) {
                    d.rules.push({ input, wrap, when: f.when, show: f.show, allowed: f.allowed, extensionFrom: f.extensionFrom, valueFrom: f.valueFrom });
                }
            };
            switch (f.kind) {
                case 'text':
                case 'password': {
                    const wrap = el('div', 'field' + (f.inline ? ' inline' : ''));
                    const input = /** @type {HTMLInputElement} */ (el('input', f.mono ? 'mono' : ''));
                    input.type = f.kind;
                    input.id = uid;
                    input.value = f.value ?? '';
                    input.spellcheck = false;
                    input.autocomplete = f.kind === 'password' ? 'new-password' : 'off';
                    input.readOnly = !!f.readonly;
                    if (f.placeholder) input.placeholder = f.placeholder;
                    if (f.title) input.title = f.title;
                    input.addEventListener('input', () => input.classList.remove('invalid'));
                    addLabel(wrap, uid, f.label);
                    if (f.kind === 'password') {
                        // The eye button shows the password while it is toggled on
                        const row = el('div', 'password');
                        const eye = /** @type {HTMLButtonElement} */ (el('button', 'eye'));
                        eye.type = 'button';
                        eye.title = 'Show password';
                        eye.innerHTML = EYE_ICON;
                        eye.addEventListener('click', () => {
                            const show = input.type === 'password';
                            input.type = show ? 'text' : 'password';
                            eye.classList.toggle('on', show);
                            eye.title = show ? 'Hide password' : 'Show password';
                        });
                        row.append(input, eye);
                        wrap.append(row);
                    } else if (f.button) {
                        // e.g. "Browse..." next to a file path; the host may set the value
                        const row = el('div', 'with-button');
                        const b = /** @type {HTMLButtonElement} */ (el('button', 'secondary small', f.button.label));
                        b.type = 'button';
                        if (f.button.title) b.title = f.button.title;
                        b.addEventListener('click', () => d.onAction?.(f.id, f.button.id));
                        row.append(input, b);
                        wrap.append(row);
                    } else {
                        wrap.append(input);
                    }
                    parent.append(wrap);
                    d.inputs.set(f.id, input);
                    if (f.required) d.required.add(f.id);
                    if (f.pattern) d.patterns.set(f.id, new RegExp(f.pattern, 'i'));
                    rule(input, wrap);
                    if (f.kind === 'text' && !f.readonly) {
                        afterShow.push(() => {
                            if (Array.isArray(f.select)) input.setSelectionRange(f.select[0], f.select[1]);
                            else if (f.select === 'end') input.setSelectionRange(input.value.length, input.value.length);
                            else input.select();
                        });
                    }
                    break;
                }
                case 'select': {
                    const wrap = el('div', 'field inline');
                    addLabel(wrap, uid, f.label);
                    const select = /** @type {HTMLSelectElement} */ (el('select'));
                    select.id = uid;
                    if (f.title) select.title = f.title;
                    for (const o of f.options) {
                        const opt = /** @type {HTMLOptionElement} */ (el('option', '', o.label));
                        opt.value = o.value;
                        opt.disabled = !!o.disabled;
                        select.append(opt);
                    }
                    select.value = f.value;
                    // The given value may be one the format does not support
                    if (select.selectedOptions[0]?.disabled) {
                        const first = [...select.options].find(o => !o.disabled);
                        if (first) select.value = first.value;
                    }
                    // Nothing to choose (e.g. compression of a plain TAR, encryption "None" only)
                    select.disabled = [...select.options].filter(o => !o.disabled).length < 2;
                    if (select.disabled) wrap.classList.add('disabled');
                    if (f.info) {
                        // Explains disabled options; reachable with Tab so the tooltip also works without a mouse.
                        // On one line with the dropdown, which gets shorter (also when the label is above it).
                        const line = el('div', 'select-line');
                        const info = el('span', 'info-icon');
                        info.innerHTML = INFO_ICON;
                        info.title = f.info;
                        info.tabIndex = 0;
                        info.setAttribute('role', 'img');
                        info.setAttribute('aria-label', f.info);
                        line.append(select, info);
                        wrap.append(line);
                    } else {
                        wrap.append(select);
                    }
                    parent.append(wrap);
                    d.inputs.set(f.id, select);
                    rule(select, wrap);
                    break;
                }
                case 'checkbox': {
                    const wrap = el('div', 'field check');
                    const label = /** @type {HTMLLabelElement} */ (el('label'));
                    const box = /** @type {HTMLInputElement} */ (el('input'));
                    box.type = 'checkbox';
                    box.checked = f.value === true;
                    box.disabled = !!f.disabled;
                    if (f.value === 'mixed' || f.tristate) {
                        // Items differ (or "either" in a filter): cycles mixed -> on -> off -> mixed,
                        // mixed keeps each item as it is
                        box.indeterminate = f.value === 'mixed';
                        let state = f.value === 'mixed' ? 0 : f.value === true ? 1 : 2;
                        box.addEventListener('click', () => {
                            state = (state + 1) % 3;
                            box.checked = state === 1;
                            box.indeterminate = state === 0;
                            box.dispatchEvent(new Event('change'));
                        });
                    }
                    if (f.disabled) label.classList.add('disabled');
                    if (f.title) label.title = f.title;
                    label.append(box, el('span', '', f.label));
                    wrap.append(label);
                    if (f.button) {
                        const b = /** @type {HTMLButtonElement} */ (el('button', 'secondary small', f.button.label));
                        b.type = 'button';
                        b.disabled = !!f.button.disabled;
                        if (f.button.title) b.title = f.button.title;
                        wrap.append(b);
                    }
                    parent.append(wrap);
                    d.inputs.set(f.id, box);
                    rule(box, wrap);
                    break;
                }
                case 'message':
                    parent.append(
                        el('div', 'message' + (f.muted ? ' muted' : '') + (f.mono ? ' mono' : '') + (f.error ? ' error' : ''), f.text),
                    );
                    break;
                case 'info': {
                    const grid = el('div', 'info');
                    for (const [k, v] of f.rows) grid.append(el('span', 'muted', k), el('span', '', v));
                    parent.append(grid);
                    break;
                }
                case 'keys': {
                    // Keys and their actions in groups (see src/keys.ts). The list scrolls on its
                    // own, so the buttons of the dialog stay in view; it can take the focus, so
                    // the arrow and paging keys scroll it.
                    const list = el('div', 'keys');
                    list.tabIndex = 0;
                    list.setAttribute('role', 'group');
                    list.setAttribute('aria-label', 'Keys');
                    for (const g of f.groups) {
                        list.append(el('div', 'keys-group', g.label));
                        for (const r of g.rows) {
                            const keys = el('div', 'keys-keys');
                            for (const k of r.keys) keys.append(el('kbd', '', k));
                            list.append(keys, el('div', 'keys-action', r.action));
                        }
                    }
                    parent.append(list);
                    break;
                }
                case 'group': {
                    const group = el('fieldset', 'group' + (f.columns ? ' columns' : f.inline ? ' inline' : ''));
                    if (f.columns) group.style.setProperty('--columns', String(f.columns));
                    group.append(el('legend', '', f.label));
                    buildFields(f.fields, group, d, afterShow);
                    parent.append(group);
                    break;
                }
                case 'row': {
                    // Side by side, with relative widths
                    const row = el('div', 'field-row');
                    const widths = f.widths ?? f.fields.map(() => 1);
                    row.style.gridTemplateColumns = widths.map((/** @type {number} */ w) => `minmax(0, ${w}fr)`).join(' ');
                    buildFields(f.fields, row, d, afterShow);
                    parent.append(row);
                    break;
                }
                case 'tabs': {
                    const wrap = el('div', 'tabs');
                    const strip = el('div', 'tabstrip');
                    strip.setAttribute('role', 'tablist');
                    wrap.append(strip);
                    /** @type {{ tab: HTMLButtonElement, panel: HTMLElement }[]} */
                    const all = [];
                    /** @param {number} i */
                    const select = i =>
                        all.forEach((t, j) => {
                            t.tab.classList.toggle('active', i === j);
                            t.tab.setAttribute('aria-selected', String(i === j));
                            t.panel.hidden = i !== j;
                        });
                    for (const [i, t] of f.tabs.entries()) {
                        const tab = /** @type {HTMLButtonElement} */ (el('button', 'tab', t.label));
                        tab.type = 'button';
                        tab.dataset.id = t.id;
                        tab.setAttribute('role', 'tab');
                        tab.addEventListener('click', () => select(i));
                        const panel = el('div', 'tabpanel');
                        panel.setAttribute('role', 'tabpanel');
                        tabActivators.set(panel, () => select(i));
                        buildFields(t.fields, panel, d, afterShow);
                        strip.append(tab);
                        wrap.append(panel);
                        all.push({ tab, panel });
                    }
                    select(Math.max(0, f.tabs.findIndex((/** @type {any} */ t) => t.id === f.active)));
                    parent.append(wrap);
                    break;
                }
                case 'status': {
                    const wrap = el('div', 'field status-field');
                    renderStatusField(wrap, f, d);
                    // A program was selected or checked: the field is replaced
                    d.updaters.set(f.id, next => replaceField(wrap, d, () => renderStatusField(wrap, next, d)));
                    parent.append(wrap);
                    break;
                }
                case 'shortcuts':
                    buildShortcuts(f, parent, d, uid);
                    break;
                case 'filter':
                    buildFilterField(f, parent, d, uid);
                    break;
                case 'run':
                    buildRunField(f, parent, d, uid);
                    break;
                case 'commands':
                    buildCommands(f, parent, d, uid);
                    break;
                case 'list': {
                    const wrap = el('div', 'field list-field');
                    renderListField(wrap, f, d);
                    // A server was added, removed or tested: the field is replaced
                    d.updaters.set(f.id, next => replaceField(wrap, d, () => renderListField(wrap, next, d)));
                    parent.append(wrap);
                    break;
                }
            }
        }
    }

    /** Slots in keyboard order. */
    const SLOT_ORDER = [1, 2, 3, 4, 5, 6, 7, 8, 9, 0];

    /**
     * Folder shortcuts editor (see ShortcutsField in src/panel.ts): slot buttons, the folders
     * of the slot, and path / name inputs for the selected folder.
     * @param {any} f @param {HTMLElement} parent @param {OpenDialog} d @param {string} uid
     */
    function buildShortcuts(f, parent, d, uid) {
        /** @type {Map<number, {path: string, name: string}[]>} */
        const slots = new Map(SLOT_ORDER.map(n => [n, []]));
        for (const s of f.slots ?? []) {
            if (slots.has(s.slot)) {
                slots.set(
                    s.slot,
                    (s.items ?? []).map((/** @type {any} */ i) => ({ path: String(i.path ?? ''), name: String(i.name ?? '') })),
                );
            }
        }
        let slot = slots.has(f.slot) ? f.slot : 1;
        const items = () => /** @type {{path: string, name: string}[]} */ (slots.get(slot));
        let sel = items().length ? 0 : -1;

        /**
         * @param {string} label @param {string} title @param {() => void} onClick
         * @returns {HTMLButtonElement}
         */
        const button = (label, title, onClick) => {
            const b = /** @type {HTMLButtonElement} */ (el('button', 'secondary small', label));
            b.type = 'button';
            b.title = title;
            b.addEventListener('click', onClick);
            return b;
        };

        const wrap = el('div', 'field shortcuts');

        // Slot buttons; one tab stop, the arrow keys move between them
        const strip = el('div', 'slots');
        strip.setAttribute('role', 'tablist');
        strip.setAttribute('aria-label', 'Slot');
        const slotButtons = SLOT_ORDER.map(n => {
            const b = /** @type {HTMLButtonElement} */ (el('button', 'slot', String(n)));
            b.type = 'button';
            b.setAttribute('role', 'tab');
            b.addEventListener('click', () => selectSlot(n));
            b.addEventListener('keydown', e => {
                const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
                if (!step) return;
                e.preventDefault();
                const next = SLOT_ORDER[(SLOT_ORDER.indexOf(n) + step + SLOT_ORDER.length) % SLOT_ORDER.length];
                selectSlot(next);
                slotButtons[SLOT_ORDER.indexOf(next)].focus();
            });
            return b;
        });
        const slotLabel = el('span', 'label', 'Slot');
        strip.append(slotLabel, ...slotButtons);

        // Folders of the slot
        const list = el('div', 'shortcut-list');
        list.tabIndex = 0;
        list.setAttribute('role', 'listbox');
        list.setAttribute('aria-label', 'Folders');
        list.addEventListener('keydown', e => {
            const n = items().length;
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                const step = e.key === 'ArrowUp' ? -1 : 1;
                e.preventDefault();
                if (e.ctrlKey || e.altKey) moveSelected(step);
                else if (n) select(Math.max(0, Math.min(n - 1, sel + step)));
            } else if (e.key === 'Home' || e.key === 'End') {
                e.preventDefault();
                if (n) select(e.key === 'Home' ? 0 : n - 1);
            } else if (e.key === 'Delete') {
                e.preventDefault();
                remove();
            } else if (e.key === 'Insert') {
                e.preventDefault();
                add();
            }
        });

        const addBtn = button('Add', 'Add a folder (Insert); the path starts as the current folder', () => add());
        const removeBtn = button('Remove', 'Remove the selected folder (Delete)', () => remove());
        const upBtn = button('Move up', 'Move the selected folder up (Ctrl+Up)', () => moveSelected(-1));
        const downBtn = button('Move down', 'Move the selected folder down (Ctrl+Down)', () => moveSelected(1));
        const actions = el('div', 'shortcut-actions');
        actions.append(addBtn, removeBtn, upBtn, downBtn);

        // Path and name of the selected folder
        /** @param {string} label @param {string} id @param {string} placeholder */
        const input = (label, id, placeholder) => {
            const row = el('div', 'field inline');
            const inp = /** @type {HTMLInputElement} */ (el('input', 'mono'));
            inp.type = 'text';
            inp.id = `${uid}-${id}`;
            inp.spellcheck = false;
            inp.autocomplete = 'off';
            inp.placeholder = placeholder;
            addLabel(row, inp.id, label);
            row.append(inp);
            return { row, inp };
        };
        const pathField = input('Path', 'path', 'Folder path, e.g. C:\\Projects or /home/me/projects');
        const browseBtn = button('Browse...', 'Select the folder', () => d.onAction?.(f.id, 'browse', pathField.inp.value));
        pathField.row.append(browseBtn);
        const nameField = input('Name', 'name', 'Optional; shown instead of the path');
        nameField.inp.classList.remove('mono');
        pathField.inp.addEventListener('input', () => {
            if (sel < 0) return;
            items()[sel].path = pathField.inp.value;
            pathField.inp.classList.remove('invalid');
            renderList();
        });
        nameField.inp.addEventListener('input', () => {
            if (sel < 0) return;
            items()[sel].name = nameField.inp.value;
            renderList();
        });

        wrap.append(strip, list, actions, pathField.row, nameField.row);
        parent.append(wrap);

        /** @param {number} n */
        function selectSlot(n) {
            if (n === slot) return;
            slot = n;
            sel = items().length ? 0 : -1;
            refresh();
        }

        /** @param {number} i */
        function select(i) {
            sel = i;
            refresh();
        }

        function add() {
            const here = panes[active].path;
            items().push({ path: here, name: '' });
            sel = items().length - 1;
            refresh();
            pathField.inp.focus();
            pathField.inp.select();
        }

        function remove() {
            if (sel < 0) return;
            items().splice(sel, 1);
            sel = Math.min(sel, items().length - 1);
            refresh();
            if (sel < 0) addBtn.focus();
        }

        /** @param {number} step */
        function moveSelected(step) {
            const arr = items();
            const to = sel + step;
            if (sel < 0 || to < 0 || to >= arr.length) return;
            [arr[sel], arr[to]] = [arr[to], arr[sel]];
            sel = to;
            refresh();
        }

        function renderList() {
            const rows = items().map((it, i) => {
                const row = el('div', 'shortcut' + (i === sel ? ' current' : ''));
                row.setAttribute('role', 'option');
                row.setAttribute('aria-selected', String(i === sel));
                row.append(
                    el('span', 'name' + (it.name.trim() ? '' : ' muted'), it.name.trim() || '(no name)'),
                    el('span', 'path mono', it.path),
                );
                row.title = it.path;
                row.addEventListener('mousedown', () => select(i));
                return row;
            });
            if (!rows.length) {
                rows.push(el('div', 'empty muted', `No folders. Add one here or press Left Ctrl+Shift+${slot} in a folder.`));
            }
            list.replaceChildren(...rows);
            list.querySelector('.current')?.scrollIntoView({ block: 'nearest' });
            slotButtons.forEach((b, i) => {
                const n = SLOT_ORDER[i];
                const count = /** @type {any[]} */ (slots.get(n)).length;
                b.classList.toggle('active', n === slot);
                b.classList.toggle('used', count > 0);
                b.setAttribute('aria-selected', String(n === slot));
                b.tabIndex = n === slot ? 0 : -1;
                b.title = `Right Ctrl+${n}: ${count ? `${count} folder${count > 1 ? 's' : ''}` : 'empty'}`;
            });
        }

        function refresh() {
            renderList();
            const has = sel >= 0;
            const it = has ? items()[sel] : undefined;
            pathField.inp.value = it?.path ?? '';
            nameField.inp.value = it?.name ?? '';
            pathField.inp.classList.remove('invalid');
            for (const x of [pathField.inp, nameField.inp, browseBtn, removeBtn]) x.disabled = !has;
            pathField.row.classList.toggle('disabled', !has);
            nameField.row.classList.toggle('disabled', !has);
            upBtn.disabled = !has || sel === 0;
            downBtn.disabled = !has || sel === items().length - 1;
        }

        refresh();

        d.values.set(f.id, () =>
            JSON.stringify(
                SLOT_ORDER.map(n => ({
                    slot: n,
                    items: /** @type {{path: string, name: string}[]} */ (slots.get(n)).map(i => ({ path: i.path.trim(), name: i.name.trim() })),
                })),
            ),
        );
        // Every folder needs a path
        d.validators.push(() => {
            for (const n of SLOT_ORDER) {
                const i = /** @type {{path: string}[]} */ (slots.get(n)).findIndex(it => !it.path.trim());
                if (i < 0) continue;
                slot = n;
                sel = i;
                refresh();
                revealInTabs(wrap);
                pathField.inp.classList.add('invalid');
                pathField.inp.focus();
                return false;
            }
            return true;
        });
        // "Browse...": the host sends the chosen path
        d.updaters.set(f.id, (/** @type {{ path?: string }} */ u) => {
            if (typeof u.path !== 'string' || sel < 0) return;
            items()[sel].path = u.path;
            refresh();
            pathField.inp.focus();
        });
    }

    /**
     * Filter picker (see FilterField in src/panel.ts): a button with the chosen filters that
     * opens their list. Each filter is unused, included (+) or excluded (-). The list is placed
     * over the dialog (fixed), so the scrolling dialog does not cut it off. Like the dropdown of
     * a list button, opening keeps the focus on the button and no item is current; Down / Up go
     * to the first / last item. Keys in the list: Up / Down move, + or Insert include, - or
     * Delete exclude, Space cycles, Enter / Escape close it. Its value is the JSON of
     * { include, exclude }.
     * @param {any} f @param {HTMLElement} parent @param {OpenDialog} d @param {string} uid
     */
    function buildFilterField(f, parent, d, uid) {
        /** @type {{ id: string, name: string }[]} */
        let filters = f.filters ?? [];
        /** @type {Map<string, 'include' | 'exclude'>} */
        const chosen = new Map();
        /** Index of the item with the keyboard focus; -1 while the focus is on the button. */
        let current = -1;

        const wrap = el('div', 'field inline filter-field');
        addLabel(wrap, uid, f.label);
        const toggle = /** @type {HTMLButtonElement} */ (el('button', 'filter-toggle'));
        toggle.type = 'button';
        toggle.id = uid;
        toggle.setAttribute('aria-haspopup', 'listbox');
        toggle.setAttribute('aria-expanded', 'false');
        const summary = el('span', 'summary');
        toggle.append(summary, el('span', 'chevron', '▾'));
        wrap.append(toggle);
        parent.append(wrap);

        const menu = el('div', 'filter-menu');
        menu.setAttribute('role', 'listbox');
        menu.hidden = true;
        /** Set while the rows are replaced: removing the focused row is not leaving the list. */
        let rendering = false;

        function renderSummary() {
            const parts = filters
                .filter(x => chosen.has(x.id))
                .map(x => (chosen.get(x.id) === 'include' ? '+' : '−') + x.name);
            summary.textContent = parts.length ? parts.join(', ') : 'None';
            summary.classList.toggle('muted', !parts.length);
            toggle.title = parts.length ? parts.join('\n') : 'No filter: all items';
        }

        /** @param {string} id @param {'include' | 'exclude' | undefined} state */
        function set(id, state) {
            if (state) chosen.set(id, state);
            else chosen.delete(id);
            toggle.classList.remove('invalid');
            renderSummary();
            renderMenu();
        }

        /** Chooses `how`, or clears it if it is chosen. @param {string} id @param {'include' | 'exclude'} how */
        const flip = (id, how) => set(id, chosen.get(id) === how ? undefined : how);

        /** Unused -> included -> excluded -> unused. @param {string} id */
        function cycle(id) {
            const now = chosen.get(id);
            set(id, !now ? 'include' : now === 'include' ? 'exclude' : undefined);
        }

        function renderMenu() {
            const focused = menu.contains(document.activeElement);
            const rows = filters.map((x, i) => {
                const state = chosen.get(x.id);
                const row = el('div', 'filter-item' + (i === current ? ' current' : '') + (state ? ` ${state}` : ''));
                row.setAttribute('role', 'option');
                row.setAttribute('aria-selected', String(!!state));
                row.tabIndex = -1;
                /** @param {'include' | 'exclude'} how @param {string} sign @param {string} title */
                const button = (how, sign, title) => {
                    const b = /** @type {HTMLButtonElement} */ (el('button', `mark ${how}` + (state === how ? ' on' : ''), sign));
                    b.type = 'button';
                    b.tabIndex = -1;
                    b.title = title;
                    b.setAttribute('aria-pressed', String(state === how));
                    b.addEventListener('click', e => {
                        e.stopPropagation();
                        flip(x.id, how);
                    });
                    return b;
                };
                const name = el('span', 'name', x.name);
                name.title = x.name;
                row.append(button('include', '+', 'Include'), button('exclude', '−', 'Exclude'), name);
                row.addEventListener('click', () => cycle(x.id));
                // The mouse keeps the focus where it is (on the button: no item becomes current);
                // with the focus in the list, the clicked item becomes current
                row.addEventListener('mousedown', e => {
                    e.preventDefault();
                    if (menu.contains(document.activeElement)) {
                        current = i;
                        markCurrent();
                        focusRow();
                    }
                });
                return row;
            });
            if (!rows.length) rows.push(el('div', 'filter-empty muted', 'No filters yet.'));
            const edit = /** @type {HTMLButtonElement} */ (el('button', 'filter-edit', 'Edit filters...'));
            edit.type = 'button';
            edit.tabIndex = -1;
            edit.title = 'Open the settings on the Filters tab';
            edit.addEventListener('mousedown', e => e.preventDefault());
            edit.addEventListener('click', () => {
                show(false);
                toggle.focus();
                d.onAction?.(f.id, 'edit');
            });
            rendering = true;
            try {
                menu.replaceChildren(...rows, el('div', 'separator'), edit);
            } finally {
                rendering = false;
            }
            if (focused) focusRow();
        }

        function markCurrent() {
            menu.querySelectorAll('.filter-item').forEach((row, i) => row.classList.toggle('current', i === current));
        }

        /** Focuses the current item, or the button if there is none. */
        function focusRow() {
            const row = /** @type {HTMLElement | null} */ (menu.querySelector('.filter-item.current'));
            if (row) {
                row.focus();
                row.scrollIntoView({ block: 'nearest' });
            } else {
                toggle.focus();
            }
        }

        /** Below the button, or above it if there is no room. */
        function place() {
            const r = toggle.getBoundingClientRect();
            menu.style.minWidth = Math.max(r.width, 240) + 'px';
            menu.style.left = Math.max(4, Math.min(r.left, window.innerWidth - menu.offsetWidth - 4)) + 'px';
            const below = window.innerHeight - r.bottom - 8;
            const above = r.top - 8;
            const room = below >= Math.min(menu.scrollHeight, 240) || below >= above ? below : above;
            menu.style.maxHeight = Math.max(80, room) + 'px';
            menu.style.top = (room === below ? r.bottom + 2 : r.top - 2 - Math.min(menu.scrollHeight, room)) + 'px';
        }

        /** @param {boolean} open */
        function show(open) {
            if (open === !menu.hidden) return;
            if (open) {
                current = -1;
                renderMenu();
                modalEl.append(menu);
                menu.hidden = false;
                place();
            } else {
                menu.hidden = true;
                menu.remove();
            }
            toggle.setAttribute('aria-expanded', String(open));
        }

        /** Makes an item current (wrapping around) and focuses it. @param {number} i */
        function moveTo(i) {
            const n = filters.length;
            current = n ? ((i % n) + n) % n : -1;
            markCurrent();
            focusRow();
        }

        toggle.addEventListener('click', () => show(menu.hidden));
        toggle.addEventListener('keydown', e => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                show(true);
                moveTo(e.key === 'ArrowDown' ? 0 : filters.length - 1);
            } else if (e.key === 'Escape' && !menu.hidden) {
                // Closes the list only, not the dialog
                e.preventDefault();
                e.stopPropagation();
                show(false);
            }
        });
        menu.addEventListener('keydown', e => {
            const x = filters[current];
            switch (e.key) {
                case 'ArrowDown':
                case 'ArrowUp':
                    moveTo(current + (e.key === 'ArrowDown' ? 1 : -1));
                    break;
                case 'Home':
                case 'End':
                    moveTo(e.key === 'Home' ? 0 : filters.length - 1);
                    break;
                case '+':
                case 'Insert':
                    if (x) flip(x.id, 'include');
                    break;
                case '-':
                case 'Delete':
                    if (x) flip(x.id, 'exclude');
                    break;
                case ' ':
                    if (x) cycle(x.id);
                    break;
                case 'Enter':
                case 'Escape':
                case 'Tab':
                    // Closes the list only, not the dialog
                    show(false);
                    toggle.focus();
                    break;
                default:
                    return;
            }
            e.preventDefault();
            e.stopPropagation();
        });
        // Closes when the focus leaves the button and the list (Tab, a click elsewhere)
        /** @param {FocusEvent} e */
        const leave = e => {
            const next = /** @type {Node | null} */ (e.relatedTarget);
            if (!rendering && !menu.contains(next) && next !== toggle) show(false);
        };
        menu.addEventListener('focusout', leave);
        toggle.addEventListener('focusout', leave);
        d.box.addEventListener('scroll', () => show(false));

        renderSummary();

        d.values.set(f.id, () =>
            JSON.stringify({
                include: filters.filter(x => chosen.get(x.id) === 'include').map(x => x.id),
                exclude: filters.filter(x => chosen.get(x.id) === 'exclude').map(x => x.id),
            }),
        );
        if (f.required) {
            d.validators.push(() => {
                if (filters.some(x => chosen.has(x.id))) return true;
                revealInTabs(wrap);
                toggle.classList.add('invalid');
                toggle.focus();
                return false;
            });
        }
        // The filters were edited ("Edit filters..."): the choice of those that still exist stays
        d.updaters.set(f.id, (/** @type {{ filters?: any[] }} */ u) => {
            if (!Array.isArray(u.filters)) return;
            filters = u.filters;
            for (const id of [...chosen.keys()]) if (!filters.some(x => x.id === id)) chosen.delete(id);
            renderSummary();
            if (!menu.hidden) renderMenu();
        });
    }

    /** How many commands of the history are suggested at most (see buildRunField). */
    const MAX_SUGGESTIONS = 50;

    /**
     * Command input of "Run in folder" (see RunField in src/panel.ts): the predefined commands,
     * the input and, below it, the commands of the history that start with the typed text
     * (most recent first). Alt+1...9, 0 or a click runs a predefined command at once: the
     * dialog closes with the button "preset:<index>". Down / Up go through the suggestions and
     * put them into the input (Up from the first one brings the typed text back); Down without
     * suggestions lists the whole history. Enter runs what the input shows.
     * @param {any} f @param {HTMLElement} parent @param {OpenDialog} d @param {string} uid
     */
    function buildRunField(f, parent, d, uid) {
        /** @type {{ command: string, name: string }[]} */
        const presets = (f.presets ?? []).slice(0, 10);
        /** @type {string[]} */
        const history = f.history ?? [];
        const wrap = el('div', 'field run');

        const input = /** @type {HTMLInputElement} */ (el('input', 'mono'));
        input.type = 'text';
        input.id = uid;
        input.spellcheck = false;
        input.autocomplete = 'off';
        if (f.placeholder) input.placeholder = f.placeholder;
        input.setAttribute('aria-autocomplete', 'list');

        /** @param {number} i */
        const runPreset = i => {
            if (!presets[i] || d !== dialog) return;
            input.value = presets[i].command;
            finishDialog(`preset:${i}`);
        };

        if (presets.length) {
            const list = el('div', 'run-presets');
            presets.forEach((p, i) => {
                const row = el('div', 'run-preset');
                row.append(el('span', 'key', `Alt+${runKeys.keyOf(i)}`));
                if (p.name) row.append(el('span', 'name', p.name), el('span', 'command mono muted', p.command));
                else row.append(el('span', 'command mono', p.command));
                row.title = p.command;
                // Keeps the focus in the input
                row.addEventListener('mousedown', ev => ev.preventDefault());
                row.addEventListener('click', () => runPreset(i));
                list.append(row);
            });
            wrap.append(list);
        }

        const suggestions = el('div', 'run-suggestions');
        suggestions.setAttribute('role', 'listbox');
        suggestions.setAttribute('aria-label', 'Command history');
        suggestions.hidden = true;
        addLabel(wrap, uid, f.label);
        wrap.append(input, suggestions);
        parent.append(wrap);
        d.inputs.set(f.id, input);
        d.required.add(f.id);

        /** What the user typed; the input shows the highlighted suggestion instead. */
        let typed = '';
        /** @type {string[]} */
        let items = [];
        /** Highlighted suggestion; -1: none, the input shows the typed text. */
        let index = -1;

        function render() {
            suggestions.replaceChildren(
                ...items.map((text, i) => {
                    const row = el('div', 'run-suggestion mono' + (i === index ? ' current' : ''), text);
                    row.setAttribute('role', 'option');
                    row.setAttribute('aria-selected', String(i === index));
                    row.title = text;
                    // Taken over to be changed or run with Enter
                    row.addEventListener('mousedown', ev => {
                        ev.preventDefault();
                        typed = text;
                        input.value = text;
                        input.classList.remove('invalid');
                        show([]);
                        input.focus();
                    });
                    return row;
                }),
            );
            suggestions.hidden = !items.length;
            suggestions.querySelector('.current')?.scrollIntoView({ block: 'nearest' });
        }

        /** @param {string[]} next */
        function show(next) {
            items = next;
            index = -1;
            render();
        }

        /** @param {number} i */
        function highlight(i) {
            index = i;
            input.value = i >= 0 ? items[i] : typed;
            input.classList.remove('invalid');
            render();
        }

        input.addEventListener('input', () => {
            input.classList.remove('invalid');
            typed = input.value;
            show(typed.trim() ? runKeys.suggest(history, typed, MAX_SUGGESTIONS) : []);
        });
        input.addEventListener('keydown', e => {
            if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                if (!items.length) show(runKeys.suggest(history, typed, MAX_SUGGESTIONS));
                if (index < items.length - 1) highlight(index + 1);
            } else if (e.key === 'ArrowUp' && items.length) {
                e.preventDefault();
                if (index >= 0) highlight(index - 1);
            }
        });

        // Alt+digit, wherever the focus is in the dialog; also swallowed without a command on the key
        d.onKey = e => {
            const i = runKeys.presetIndex(e);
            if (i === undefined || e.getModifierState('AltGraph')) return false;
            e.preventDefault();
            if (!e.repeat) runPreset(i);
            return true;
        };
    }

    /**
     * Editor of the predefined commands of "Run in folder" (see CommandsField in src/panel.ts):
     * the commands in the order of their keys (Alt+1...9, 0), and command / name inputs for
     * the selected one.
     * @param {any} f @param {HTMLElement} parent @param {OpenDialog} d @param {string} uid
     */
    function buildCommands(f, parent, d, uid) {
        const max = typeof f.max === 'number' ? f.max : 10;
        /** @type {{ command: string, name: string }[]} */
        const items = (f.items ?? []).map((/** @type {any} */ i) => ({ command: String(i.command ?? ''), name: String(i.name ?? '') }));
        let sel = items.length ? 0 : -1;

        /**
         * @param {string} label @param {string} title @param {() => void} onClick
         * @returns {HTMLButtonElement}
         */
        const button = (label, title, onClick) => {
            const b = /** @type {HTMLButtonElement} */ (el('button', 'secondary small', label));
            b.type = 'button';
            b.title = title;
            b.addEventListener('click', onClick);
            return b;
        };

        const wrap = el('div', 'field shortcuts commands');

        const list = el('div', 'shortcut-list');
        list.tabIndex = 0;
        list.setAttribute('role', 'listbox');
        list.setAttribute('aria-label', 'Commands');
        list.addEventListener('keydown', e => {
            const n = items.length;
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                const step = e.key === 'ArrowUp' ? -1 : 1;
                e.preventDefault();
                if (e.ctrlKey || e.altKey) moveSelected(step);
                else if (n) select(Math.max(0, Math.min(n - 1, sel + step)));
            } else if (e.key === 'Home' || e.key === 'End') {
                e.preventDefault();
                if (n) select(e.key === 'Home' ? 0 : n - 1);
            } else if (e.key === 'Delete') {
                e.preventDefault();
                remove();
            } else if (e.key === 'Insert') {
                e.preventDefault();
                add();
            }
        });

        const addBtn = button('Add', 'Add a command (Insert)', () => add());
        const removeBtn = button('Remove', 'Remove the selected command (Delete)', () => remove());
        const upBtn = button('Move up', 'Move the selected command up (Ctrl+Up)', () => moveSelected(-1));
        const downBtn = button('Move down', 'Move the selected command down (Ctrl+Down)', () => moveSelected(1));
        const actions = el('div', 'shortcut-actions');
        actions.append(addBtn, removeBtn, upBtn, downBtn);

        /** @param {string} label @param {string} id @param {string} placeholder */
        const input = (label, id, placeholder) => {
            const row = el('div', 'field inline');
            const inp = /** @type {HTMLInputElement} */ (el('input'));
            inp.type = 'text';
            inp.id = `${uid}-${id}`;
            inp.spellcheck = false;
            inp.autocomplete = 'off';
            inp.placeholder = placeholder;
            addLabel(row, inp.id, label);
            row.append(inp);
            return { row, inp };
        };
        const commandField = input('Command', 'command', 'Program with arguments, e.g. wt -- claude');
        commandField.inp.classList.add('mono');
        const nameField = input('Name', 'name', 'Optional; shown in front of the command');
        commandField.inp.addEventListener('input', () => {
            if (sel < 0) return;
            items[sel].command = commandField.inp.value;
            commandField.inp.classList.remove('invalid');
            renderList();
        });
        nameField.inp.addEventListener('input', () => {
            if (sel < 0) return;
            items[sel].name = nameField.inp.value;
            renderList();
        });

        wrap.append(list, actions, commandField.row, nameField.row);
        parent.append(wrap);

        /** @param {number} i */
        function select(i) {
            sel = i;
            refresh();
        }

        function add() {
            if (items.length >= max) return;
            items.push({ command: '', name: '' });
            sel = items.length - 1;
            refresh();
            commandField.inp.focus();
        }

        function remove() {
            if (sel < 0) return;
            const focused = document.activeElement;
            items.splice(sel, 1);
            sel = Math.min(sel, items.length - 1);
            refresh();
            // The button is disabled once the list is empty
            if (sel < 0 && focused === removeBtn) addBtn.focus();
        }

        /** @param {number} step */
        function moveSelected(step) {
            const to = sel + step;
            if (sel < 0 || to < 0 || to >= items.length) return;
            const focused = document.activeElement;
            [items[sel], items[to]] = [items[to], items[sel]];
            sel = to;
            refresh();
            // At the end of the list the button gets disabled and would lose the focus
            if (focused instanceof HTMLButtonElement && focused.disabled) list.focus();
        }

        function renderList() {
            const rows = items.map((it, i) => {
                const row = el('div', 'shortcut' + (i === sel ? ' current' : ''));
                row.setAttribute('role', 'option');
                row.setAttribute('aria-selected', String(i === sel));
                row.append(
                    el('span', 'muted', `Alt+${runKeys.keyOf(i)}`),
                    el('span', 'name' + (it.name.trim() ? '' : ' muted'), it.name.trim() || '(no name)'),
                    el('span', 'command mono', it.command),
                );
                row.title = it.command;
                row.addEventListener('mousedown', () => select(i));
                return row;
            });
            if (!rows.length) rows.push(el('div', 'empty muted', `No commands. Up to ${max} can be added.`));
            list.replaceChildren(...rows);
            list.querySelector('.current')?.scrollIntoView({ block: 'nearest' });
        }

        function refresh() {
            renderList();
            const has = sel >= 0;
            const it = has ? items[sel] : undefined;
            commandField.inp.value = it?.command ?? '';
            nameField.inp.value = it?.name ?? '';
            commandField.inp.classList.remove('invalid');
            for (const x of [commandField.inp, nameField.inp, removeBtn]) x.disabled = !has;
            commandField.row.classList.toggle('disabled', !has);
            nameField.row.classList.toggle('disabled', !has);
            upBtn.disabled = !has || sel === 0;
            downBtn.disabled = !has || sel === items.length - 1;
            addBtn.disabled = items.length >= max;
            addBtn.title = items.length >= max ? `There is one key per command: ${max} at most` : 'Add a command (Insert)';
        }

        refresh();

        d.values.set(f.id, () => JSON.stringify(items.map(i => ({ command: i.command.trim(), name: i.name.trim() }))));
        // Every entry needs a command
        d.validators.push(() => {
            const i = items.findIndex(it => !it.command.trim());
            if (i < 0) return true;
            sel = i;
            refresh();
            revealInTabs(wrap);
            commandField.inp.classList.add('invalid');
            commandField.inp.focus();
            return false;
        });
    }

    /** Value of an input for conditions; disabled inputs have none. @param {DialogInput | undefined} input */
    function inputValue(input) {
        if (!input || input.disabled) return undefined;
        return input instanceof HTMLInputElement && input.type === 'checkbox' ? input.checked : input.value;
    }

    /**
     * Enables / disables fields by their conditions, restricts dropdown options and keeps the
     * file extension in sync with the format. Runs on every change; two passes settle chains
     * like format -> split -> volume size.
     * @param {OpenDialog} d
     */
    function applyRules(d) {
        for (let pass = 0; pass < 2; pass++) {
            for (const r of d.rules) {
                const { input } = r;
                if (r.allowed && input instanceof HTMLSelectElement) {
                    const key = String(inputValue(d.inputs.get(r.allowed.id)) ?? '');
                    const ok = r.allowed.map[key];
                    for (const opt of input.options) opt.disabled = !!ok && !ok.includes(opt.value);
                    if (input.selectedOptions[0]?.disabled) {
                        const first = [...input.options].find(o => !o.disabled);
                        if (first) input.value = first.value;
                    }
                }
                /** @param {Condition} c */
                const met = c => {
                    const v = inputValue(d.inputs.get(c.id));
                    if (c.in && !c.in.includes(/** @type {any} */ (v))) return false;
                    if (c.notIn && (v === undefined || c.notIn.includes(v))) return false;
                    return true;
                };
                const shown = (r.show ?? []).every(met);
                r.wrap.hidden = !shown;
                let enabled = shown && (r.when ?? []).every(met);
                // A dropdown with nothing to choose from is disabled as well
                if (input instanceof HTMLSelectElement && [...input.options].filter(o => !o.disabled).length < 2) enabled = false;
                input.disabled = !enabled;
                r.wrap.classList.toggle('disabled', !enabled);
                for (const b of r.wrap.querySelectorAll('button.eye')) /** @type {HTMLButtonElement} */ (b).disabled = !enabled;
                if (!enabled) input.classList.remove('invalid');
                if (r.extensionFrom && input instanceof HTMLInputElement) {
                    const now = String(inputValue(d.inputs.get(r.extensionFrom.id)) ?? '');
                    if (r.last !== undefined && r.last !== now) {
                        const from = r.extensionFrom.map[r.last] ?? '';
                        const to = r.extensionFrom.map[now] ?? '';
                        const v = input.value;
                        if (from && v.toLowerCase().endsWith(from.toLowerCase())) input.value = v.slice(0, -from.length) + to;
                    }
                    r.last = now;
                }
                if (r.valueFrom && input instanceof HTMLInputElement) {
                    // e.g. the default port of the chosen encryption, unless another port was typed
                    const now = String(inputValue(d.inputs.get(r.valueFrom.id)) ?? '');
                    if (r.lastValueFrom !== undefined && r.lastValueFrom !== now) {
                        const from = r.valueFrom.map[r.lastValueFrom];
                        const to = r.valueFrom.map[now];
                        if (from !== undefined && to !== undefined && input.value.trim() === from) input.value = to;
                    }
                    r.lastValueFrom = now;
                }
            }
        }
    }

    /**
     * Shows a modal dialog. Enter triggers the primary button, Escape cancels.
     * `onAction` gets clicks on field buttons (status fields, "Browse..."), which keep the dialog open.
     * @param {DialogSpec & { wide?: boolean }} spec @param {(r: DialogResult | undefined) => void} onDone
     * @param {(field: string, action: string, value?: string, values?: Record<string, string | boolean>) => void} [onAction]
     * @param {number} [hostId] Id of a dialog opened by the host.
     */
    function openDialog(spec, onDone, onAction, hostId) {
        if (dialog) {
            // Opened from a dialog (e.g. "Add..." in the settings): that one waits below
            dialog.returnFocus = document.activeElement;
            dialogStack.push(dialog);
        }
        closePopup();
        const box = el('div', spec.wide ? 'dialog wide' : 'dialog');
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-modal', 'true');
        /** @type {OpenDialog} */
        const d = {
            spec,
            onDone,
            inputs: new Map(),
            required: new Set(),
            patterns: new Map(),
            rules: [],
            box,
            onAction,
            updaters: new Map(),
            values: new Map(),
            validators: [],
            hostId,
        };
        dialog = d;
        fillDialog(d, spec);
        modalEl.replaceChildren(box);
        modalEl.hidden = false;
        syncModal();
        focusDialog(d);
    }

    /**
     * Replaces the contents of the open dialog, e.g. once its data has been loaded. The box
     * stays, so it does not animate again.
     * @param {OpenDialog} d @param {DialogSpec} spec
     */
    function replaceDialog(d, spec) {
        Object.assign(d, {
            spec,
            inputs: new Map(),
            required: new Set(),
            patterns: new Map(),
            rules: [],
            updaters: new Map(),
            values: new Map(),
            validators: [],
            onKey: undefined,
        });
        d.box.className = spec.wide ? 'dialog wide' : 'dialog';
        fillDialog(d, spec);
        if (d === dialog) focusDialog(d);
    }

    /**
     * Builds title, fields and buttons. With `spec.loading` the text is shown next to the
     * buttons, and everything but Cancel is disabled until the dialog is replaced.
     * @param {OpenDialog} d @param {DialogSpec} spec
     */
    function fillDialog(d, spec) {
        const box = d.box;
        box.replaceChildren(el('div', 'title', spec.title));
        const body = el('div', 'body');
        /** @type {(() => void)[]} */
        const afterShow = [];
        buildFields(spec.fields, body, d, afterShow);
        box.append(body);
        applyRules(d);
        body.addEventListener('input', () => applyRules(d));
        body.addEventListener('change', () => applyRules(d));

        const buttons = el('div', 'buttons');
        if (spec.footer) buttons.append(buildFooter(d, spec.footer));
        if (spec.loading) {
            buttons.append(el('span', 'loading', spec.loading));
            for (const input of body.querySelectorAll('input, select, button')) {
                /** @type {HTMLInputElement} */ (input).disabled = true;
            }
            body.querySelectorAll('.field').forEach(f => f.classList.add('disabled'));
        }
        for (const b of spec.buttons) {
            const btn = /** @type {HTMLButtonElement} */ (
                el('button', b.primary ? (b.danger ? 'primary danger' : 'primary') : b.danger ? 'secondary danger' : 'secondary', b.label)
            );
            btn.type = 'button';
            btn.dataset.id = b.id;
            btn.disabled = !!spec.loading && b.id !== 'cancel';
            btn.addEventListener('click', () => finishDialog(b.id));
            buttons.append(btn);
        }
        box.append(buttons);
        d.afterShow = afterShow;
    }

    /**
     * The button in the bottom left corner (see DialogSpec.footer in src/panel.ts) and its
     * result line, set by a "footer" update of the host.
     * @param {OpenDialog} d @param {{ id: string, label: string, title?: string }} footer
     */
    function buildFooter(d, footer) {
        const wrap = el('div', 'footer');
        const b = /** @type {HTMLButtonElement} */ (el('button', 'secondary', footer.label));
        b.type = 'button';
        b.dataset.action = footer.id;
        b.disabled = !!d.spec.loading;
        if (footer.title) b.title = footer.title;
        // Not disabled while busy: it keeps the focus, so Enter does not reach the primary button
        let busy = false;
        b.addEventListener('click', () => {
            if (busy) return;
            const values = inputValues(d);
            for (const [id, value] of d.values) values[id] = value();
            d.onAction?.(footer.id, footer.id, undefined, values);
        });
        const state = el('div', 'status-state footer-state');
        state.hidden = true;
        wrap.append(b, state);
        d.updaters.set(footer.id, (/** @type {{ state: string, text: string }} */ u) => {
            busy = u.state === 'busy';
            b.classList.toggle('busy', busy);
            b.setAttribute('aria-disabled', String(busy));
            state.className = `status-state footer-state ${u.state}`;
            state.replaceChildren(el('span', 'dot'), el('span', '', u.text));
            state.title = u.text;
            state.hidden = !u.text;
        });
        return wrap;
    }

    /** Values of all inputs, as in DialogResult. @param {OpenDialog} d */
    function inputValues(d) {
        /** @type {Record<string, string | boolean>} */
        const values = {};
        for (const [id, input] of d.inputs) {
            values[id] =
                input instanceof HTMLInputElement && input.type === 'checkbox'
                    ? input.indeterminate
                        ? 'mixed'
                        : input.checked
                    : input.value;
        }
        return values;
    }

    /** Focuses the first editable text field, else the primary button. @param {OpenDialog} d */
    function focusDialog(d) {
        // Not one on a hidden tab
        const inputs = d.box.querySelectorAll('input[type=text]:not([readonly]):not(:disabled), input[type=password]:not(:disabled)');
        const first =
            [...inputs].find(x => /** @type {HTMLElement} */ (x).offsetParent !== null) ??
            d.box.querySelector('button.primary:not(:disabled)');
        if (first) /** @type {HTMLElement} */ (first).focus();
        else {
            // While loading: an early Enter must not hit Cancel, so the box itself takes the focus
            d.box.tabIndex = -1;
            d.box.focus();
        }
        d.afterShow?.forEach(f => f());
    }

    /** @param {string | undefined} button */
    function finishDialog(button) {
        const d = dialog;
        if (!d) return;
        /** @type {DialogResult | undefined} */
        let result;
        // Enter while the data is still loading
        if (button && button !== 'cancel' && d.spec.loading) return;
        if (button && button !== 'cancel') {
            const values = inputValues(d);
            // Disabled fields are neither required nor validated
            for (const [id, input] of d.inputs) {
                if (input.disabled) continue;
                const v = String(values[id]);
                const pattern = d.patterns.get(id);
                if ((d.required.has(id) && !v.trim()) || (pattern && v.trim() && !pattern.test(v))) {
                    revealInTabs(input);
                    input.classList.add('invalid');
                    input.focus();
                    return;
                }
            }
            if (!d.validators.every(check => check())) return;
            for (const [id, value] of d.values) values[id] = value();
            result = { button, values };
        }
        dialog = dialogStack.pop() ?? null;
        if (dialog) {
            modalEl.replaceChildren(dialog.box);
            const back = /** @type {HTMLElement | null | undefined} */ (dialog.returnFocus);
            if (back && dialog.box.contains(back)) back.focus();
            else focusDialog(dialog);
        } else {
            modalEl.hidden = true;
            modalEl.replaceChildren();
        }
        d.onDone(result);
        syncModal();
    }

    /** @param {KeyboardEvent} e */
    function dialogKey(e) {
        if (!dialog) return;
        if (dialog.onKey?.(e)) return;
        const target = /** @type {HTMLElement} */ (e.target);
        switch (e.key) {
            case 'Escape':
                e.preventDefault();
                finishDialog(undefined);
                return;
            case 'Enter': {
                if (e.altKey || e.ctrlKey || e.metaKey) return;
                e.preventDefault();
                if (target instanceof HTMLButtonElement && dialog.box.contains(target)) {
                    if (!target.disabled) target.click();
                    return;
                }
                const primary = dialog.spec.buttons.find(b => b.primary) ?? dialog.spec.buttons[0];
                finishDialog(primary?.id);
                return;
            }
            case 'Tab': {
                // Keep the focus inside the dialog
                const focusable = /** @type {HTMLElement[]} */ (
                    Array.from(dialog.box.querySelectorAll('input, select, button, [tabindex="0"]')).filter(
                        // Skips disabled fields and those on hidden tabs
                        x => !(/** @type {HTMLInputElement} */ (x).disabled) && /** @type {HTMLElement} */ (x).offsetParent !== null,
                    )
                );
                if (!focusable.length) return;
                const i = focusable.indexOf(target);
                const next = e.shiftKey ? (i <= 0 ? focusable.length - 1 : i - 1) : i < 0 || i === focusable.length - 1 ? 0 : i + 1;
                e.preventDefault();
                focusable[next].focus();
                return;
            }
        }
        // Everything else (typing, arrows, Right to drop the selection...) behaves natively
    }

    // Clicking the backdrop keeps the dialog open but must not move the focus out of it
    modalEl.addEventListener('mousedown', e => {
        if (e.target === modalEl) e.preventDefault();
    });

    // ------------------------------------------------------------ connecting

    /**
     * The "Connecting to..." box over a pane whose server is being connected; the pane itself
     * (and the other one) stays usable. Cancel or Escape stops waiting.
     * @param {{ panes: ({ id: string, name: string } | null)[] }} m
     */
    function applyConnecting(m) {
        panes.forEach((p, i) => {
            const c = m.panes[i] ?? null;
            // Unchanged: the box stays, so the spinner does not restart
            if (c && c.id === p.connectingId) return;
            p.connectingId = c ? c.id : null;
            if (!c) {
                p.connecting.hidden = true;
                p.connecting.replaceChildren();
                return;
            }
            const box = el('div', 'connecting-box');
            box.setAttribute('role', 'status');
            const cancel = /** @type {HTMLButtonElement} */ (el('button', 'secondary', 'Cancel'));
            cancel.type = 'button';
            cancel.title = 'Stop connecting (Esc)';
            // Keeps the focus where the keyboard handling of the panes expects it
            cancel.addEventListener('mousedown', ev => ev.preventDefault());
            cancel.addEventListener('click', () => cancelConnect(p));
            box.append(el('span', 'spinner'), el('span', 'label', `Connecting to ${c.name}...`), cancel);
            p.connecting.replaceChildren(box);
            p.connecting.hidden = false;
        });
    }

    /** @param {Pane} p */
    function cancelConnect(p) {
        if (p.connectingId) vscode.postMessage({ type: 'cancelConnect', id: p.connectingId });
    }

    // -------------------------------------------------------------- messages

    /** @param {{pane: number, path: string, isRoot: boolean, entries: Entry[], focus?: string, clearSelection?: boolean}} m */
    function applyListing(m) {
        const p = panes[m.pane];
        const samePath = p.path === m.path;
        const prevEntries = p.entries;
        const prevIndex = p.cursor;

        p.raw = m.entries;
        p.isRoot = m.isRoot;
        p.path = m.path;
        // The header is direction: rtl (to keep the end of long paths visible); the LTR marks
        // stop trailing "\" or ":" from being moved to the front ("C:\" shown as "\:C")
        p.header.textContent = '\u200E' + m.path + '\u200E';
        p.header.title = m.path;
        if (!samePath) {
            // The tasks of the new folder follow in a "tasks" message
            p.tasks = noTasks();
            p.tasksKey = '';
        }
        sortEntries(p);

        /** @type {Map<string, number>} */
        const index = new Map(p.entries.map((e, i) => [e.name, i]));
        if (!samePath || m.clearSelection) p.selected.clear();
        else for (const n of [...p.selected]) if (!index.has(n)) p.selected.delete(n);

        let idx = -1;
        if (m.focus !== undefined) {
            const want = m.focus.toLowerCase();
            idx = index.get(m.focus) ?? p.entries.findIndex(e => e.name.toLowerCase() === want);
        }
        if (idx < 0 && samePath) {
            // Same item, or the nearest one that still exists (after delete / move)
            for (let i = prevIndex; idx < 0 && i < prevEntries.length; i++) idx = index.get(prevEntries[i].name) ?? -1;
            for (let i = prevIndex - 1; idx < 0 && i >= 0; i--) idx = index.get(prevEntries[i].name) ?? -1;
        }
        p.cursor = Math.max(0, idx);
        if (!samePath) {
            p.list.scrollTop = 0;
            p.list.scrollLeft = 0;
        }
        ensureVisible(p);
        render(p);
        postState();
    }

    window.addEventListener('message', ev => {
        const m = ev.data;
        switch (m.type) {
            case 'listing':
                applyListing(m);
                break;
            case 'setActive':
                setActive(m.pane);
                break;
            case 'showSources':
                openSources(m);
                break;
            case 'showShortcuts':
                openShortcuts(m);
                break;
            case 'tasks':
                applyTasks(m);
                break;
            case 'showTasks':
                openTasks();
                break;
            case 'connecting':
                applyConnecting(m);
                break;
            case 'setView':
                setView(panes[active], m.view);
                break;
            case 'viewState':
                (m.panes || []).forEach((/** @type {any} */ v, /** @type {number} */ i) => {
                    const p = panes[i];
                    if (!p || !v) return;
                    if (v.view === 'brief' || v.view === 'detailed') p.view = v.view;
                    if (['name', 'ext', 'size', 'mtime'].includes(v.sortKey)) p.sortKey = v.sortKey;
                    p.sortDesc = !!v.sortDesc;
                    resort(p);
                });
                break;
            case 'config':
                config = {
                    showExt: !!m.showExt,
                    dateFormat: m.dateFormat in DATE_WIDTH ? m.dateFormat : 'YYYY-MM-DD HH:mm',
                    showHidden: m.showHidden !== false,
                };
                for (const p of panes) {
                    if (!config.showExt && p.sortKey === 'ext') p.sortKey = 'name';
                    // Operations must not act on selected items that are no longer visible
                    if (!config.showHidden) for (const e of p.raw) if (e.hidden) p.selected.delete(e.name);
                    resort(p);
                }
                break;
            case 'icons': {
                icons = { folder: m.folder, file: m.file };
                const style = document.getElementById('icon-theme');
                if (style) style.textContent = m.css;
                for (const p of panes) render(p);
                break;
            }
            case 'dialog': {
                const id = m.id;
                openDialog(
                    m.spec,
                    result => vscode.postMessage({ type: 'dialogResult', id, result }),
                    (field, action, value, values) => vscode.postMessage({ type: 'dialogAction', id, field, action, value, values }),
                    id,
                );
                break;
            }
            case 'dialogReplace': {
                const d = hostDialog(m.id);
                if (d) replaceDialog(d, m.spec);
                break;
            }
            case 'dialogUpdate':
                // A field of an open dialog changed (e.g. a program or a folder was selected, a server added)
                hostDialog(m.id)?.updaters.get(m.field.id)?.(m.field);
                break;
            case 'dialogSetValue': {
                // e.g. a file chosen with "Browse..."
                const d = hostDialog(m.id);
                const input = d?.inputs.get(m.field);
                if (d && input) {
                    input.value = m.value;
                    input.classList.remove('invalid');
                    applyRules(d);
                }
                break;
            }
        }
    });

    window.addEventListener('resize', () => {
        for (const p of panes) {
            ensureVisible(p);
            render(p);
        }
        if (popup) renderPopup();
        if (tasksPopup) renderTasks(true);
    });

    // VS Code keybindings (F5 etc.) are only active while the panes have focus
    window.addEventListener('focus', () => vscode.postMessage({ type: 'focus', focused: true }));
    window.addEventListener('blur', () => {
        for (const p of panes) p.shiftMode = null;
        ctrlKeys.reset();
        updateKeyBar(null); // the keyup of a held modifier goes elsewhere
        vscode.postMessage({ type: 'focus', focused: false });
    });
    vscode.postMessage({ type: 'focus', focused: document.hasFocus() });

    for (const p of panes) renderHeader(p);
    setActive(0);
    vscode.postMessage({ type: 'ready' });
})();
