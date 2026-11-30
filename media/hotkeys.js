// Ctrl+digit keys of the webview. VS Code keybindings cannot tell the left and the right Ctrl
// key apart, so the webview tracks which one is held:
// - Left Ctrl+1 / Left Ctrl+2: brief / detailed view
// - Right Ctrl+N: open folder shortcut N
// - Left Ctrl+Shift+N: add the current folder to folder shortcut N
// Loaded by the webview before main.js (as window.twinPaneHotkeys) and by the tests (require).
(function (root, factory) {
    // @ts-ignore
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.twinPaneHotkeys = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    /**
     * @typedef {{ type: string, code: string, ctrlKey: boolean, shiftKey: boolean, altKey: boolean,
     *   metaKey: boolean }} KeyInfo
     * @typedef {{ kind: 'view', view: 'brief' | 'detailed' } | { kind: 'open', slot: number }
     *   | { kind: 'add', slot: number } | { kind: 'none' }} Hotkey
     */

    /** Digit of a main keyboard digit key (by position, so it works with every layout). @param {string} code */
    function slotOf(code) {
        const m = /^Digit([0-9])$/.exec(code);
        return m ? Number(m[1]) : undefined;
    }

    /** Remembers which Ctrl keys are held; fed with every keydown and keyup. */
    function createCtrlTracker() {
        const state = { left: false, right: false };
        return {
            state,
            /** @param {KeyInfo} e */
            update(e) {
                if (e.code === 'ControlLeft') state.left = e.type === 'keydown';
                else if (e.code === 'ControlRight') state.right = e.type === 'keydown';
                else if (e.type === 'keydown' && !e.ctrlKey) {
                    // A keyup was missed (released while another window had the focus)
                    state.left = false;
                    state.right = false;
                }
            },
            reset() {
                state.left = false;
                state.right = false;
            },
            /**
             * The Ctrl key in use. Only the right one held counts as right; if neither was seen
             * (pressed before the webview got the focus), it is taken as the left one.
             * @returns {'left' | 'right'}
             */
            side() {
                return state.right && !state.left ? 'right' : 'left';
            },
        };
    }

    /**
     * What a keydown means; undefined if it is not a Ctrl+digit key. "none": a Ctrl+digit key
     * without a function, which is still swallowed.
     * @param {KeyInfo} e @param {'left' | 'right'} side @returns {Hotkey | undefined}
     */
    function classify(e, side) {
        if (e.type !== 'keydown' || !e.ctrlKey || e.altKey || e.metaKey) return undefined;
        const slot = slotOf(e.code);
        if (slot === undefined) return undefined;
        if (e.shiftKey) return side === 'left' ? { kind: 'add', slot } : { kind: 'none' };
        if (side === 'right') return { kind: 'open', slot };
        if (slot === 1) return { kind: 'view', view: 'brief' };
        if (slot === 2) return { kind: 'view', view: 'detailed' };
        return { kind: 'none' };
    }

    return { slotOf, createCtrlTracker, classify };
});
