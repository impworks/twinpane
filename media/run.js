// "Run in folder" dialog of the webview (Ctrl+Shift+R): the Alt+digit keys of the predefined
// commands and the suggestions from the command history.
// Loaded by the webview before main.js (as window.twinPaneRun) and by the tests (require).
(function (root, factory) {
    // @ts-ignore
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.twinPaneRun = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    /**
     * @typedef {{ type: string, code: string, ctrlKey: boolean, shiftKey: boolean, altKey: boolean,
     *   metaKey: boolean }} KeyInfo
     */

    /** Digit of the key of the predefined command at `index`: 1...9, then 0. @param {number} index */
    function keyOf(index) {
        return (index + 1) % 10;
    }

    /**
     * Index (0...9) of the predefined command of an Alt+digit keydown, by the position of the
     * key (so it works with every layout); undefined for every other key. With Ctrl it is not
     * one: AltGr arrives as Ctrl+Alt and types characters on the digit keys of some layouts.
     * @param {KeyInfo} e @returns {number | undefined}
     */
    function presetIndex(e) {
        if (e.type !== 'keydown' || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return undefined;
        const m = /^Digit([0-9])$/.exec(e.code);
        return m ? (Number(m[1]) + 9) % 10 : undefined;
    }

    /**
     * The commands of the history (most recent first) that start with the typed text, case
     * ignored; the typed text itself is left out. Without text: the whole history.
     * @param {string[]} history @param {string} text @param {number} [limit]
     * @returns {string[]}
     */
    function suggest(history, text, limit) {
        const typed = text.trim();
        const prefix = text.trimStart().toLowerCase();
        const max = limit === undefined ? Infinity : limit;
        /** @type {string[]} */
        const out = [];
        for (const h of history) {
            if (out.length >= max) break;
            if (h !== typed && h.toLowerCase().startsWith(prefix)) out.push(h);
        }
        return out;
    }

    return { keyOf, presetIndex, suggest };
});
