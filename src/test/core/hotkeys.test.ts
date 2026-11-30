// Ctrl+digit keys of the webview (media/hotkeys.js): left / right Ctrl tracking and the
// meaning of each combination.
import * as assert from 'assert';
import * as path from 'path';

/* eslint-disable @typescript-eslint/no-explicit-any */

// out/test/core -> media
const hotkeys = require(path.join(__dirname, '..', '..', '..', 'media', 'hotkeys.js'));

interface Key {
    type?: string;
    code: string;
    ctrlKey?: boolean;
    shiftKey?: boolean;
    altKey?: boolean;
    metaKey?: boolean;
}

const ev = (k: Key) => ({ type: 'keydown', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...k });
const down = (code: string, mods: Partial<Key> = {}) => ev({ code, ...mods });
const up = (code: string, mods: Partial<Key> = {}) => ev({ type: 'keyup', code, ...mods });

describe('hotkeys (webview Ctrl+digit keys)', () => {
    describe('slotOf', () => {
        it('maps the main keyboard digits by position', () => {
            assert.strictEqual(hotkeys.slotOf('Digit1'), 1);
            assert.strictEqual(hotkeys.slotOf('Digit9'), 9);
            assert.strictEqual(hotkeys.slotOf('Digit0'), 0);
        });
        it('ignores other keys, including the numpad', () => {
            assert.strictEqual(hotkeys.slotOf('Numpad1'), undefined);
            assert.strictEqual(hotkeys.slotOf('KeyA'), undefined);
            assert.strictEqual(hotkeys.slotOf('Digit10'), undefined);
        });
    });

    describe('Ctrl tracker', () => {
        it('takes Ctrl as the left one if none was seen', () => {
            const t = hotkeys.createCtrlTracker();
            assert.strictEqual(t.side(), 'left');
        });

        it('knows which Ctrl key is held', () => {
            const t = hotkeys.createCtrlTracker();
            t.update(down('ControlRight', { ctrlKey: true }));
            assert.strictEqual(t.side(), 'right');
            t.update(up('ControlRight'));
            assert.strictEqual(t.side(), 'left');
            t.update(down('ControlLeft', { ctrlKey: true }));
            assert.strictEqual(t.side(), 'left');
        });

        it('both held counts as left; releasing the left one leaves the right one', () => {
            const t = hotkeys.createCtrlTracker();
            t.update(down('ControlRight', { ctrlKey: true }));
            t.update(down('ControlLeft', { ctrlKey: true }));
            assert.strictEqual(t.side(), 'left');
            t.update(up('ControlLeft', { ctrlKey: true }));
            assert.strictEqual(t.side(), 'right');
        });

        it('keys pressed while Ctrl is held keep the state; a key without Ctrl clears it', () => {
            const t = hotkeys.createCtrlTracker();
            t.update(down('ControlRight', { ctrlKey: true }));
            t.update(down('Digit1', { ctrlKey: true }));
            t.update(up('Digit1', { ctrlKey: true }));
            assert.strictEqual(t.side(), 'right');
            // The keyup of Ctrl went to another window
            t.update(down('KeyA'));
            assert.strictEqual(t.side(), 'left');
            assert.deepStrictEqual({ ...t.state }, { left: false, right: false });
        });

        it('reset forgets the held keys (focus lost)', () => {
            const t = hotkeys.createCtrlTracker();
            t.update(down('ControlRight', { ctrlKey: true }));
            t.reset();
            assert.strictEqual(t.side(), 'left');
        });
    });

    describe('classify', () => {
        const c = (k: Partial<Key> & { code: string }, side: 'left' | 'right') => hotkeys.classify(ev({ ctrlKey: true, ...k }), side);

        it('Left Ctrl+1 / Left Ctrl+2 switch the view', () => {
            assert.deepStrictEqual(c({ code: 'Digit1' }, 'left'), { kind: 'view', view: 'brief' });
            assert.deepStrictEqual(c({ code: 'Digit2' }, 'left'), { kind: 'view', view: 'detailed' });
        });

        it('Right Ctrl+N opens folder shortcut N, also 1 and 2', () => {
            for (let n = 0; n <= 9; n++) {
                assert.deepStrictEqual(c({ code: `Digit${n}` }, 'right'), { kind: 'open', slot: n });
            }
        });

        it('Left Ctrl+Shift+N adds to folder shortcut N', () => {
            for (let n = 0; n <= 9; n++) {
                assert.deepStrictEqual(c({ code: `Digit${n}`, shiftKey: true }, 'left'), { kind: 'add', slot: n });
            }
        });

        it('other Ctrl+digit combinations are swallowed without a function', () => {
            assert.deepStrictEqual(c({ code: 'Digit3' }, 'left'), { kind: 'none' });
            assert.deepStrictEqual(c({ code: 'Digit0' }, 'left'), { kind: 'none' });
            assert.deepStrictEqual(c({ code: 'Digit1', shiftKey: true }, 'right'), { kind: 'none' });
        });

        it('is not a hotkey without Ctrl, with Alt (AltGr) or Meta, for other keys or keyup', () => {
            assert.strictEqual(c({ code: 'Digit1', ctrlKey: false }, 'left'), undefined);
            assert.strictEqual(c({ code: 'Digit1', altKey: true }, 'right'), undefined);
            assert.strictEqual(c({ code: 'Digit1', metaKey: true }, 'left'), undefined);
            assert.strictEqual(c({ code: 'KeyA' }, 'left'), undefined);
            assert.strictEqual(c({ code: 'Numpad1' }, 'right'), undefined);
            assert.strictEqual(c({ code: 'Digit1', type: 'keyup' }, 'right'), undefined);
        });

        it('works with the tracker over a key sequence', () => {
            const t = hotkeys.createCtrlTracker();
            const seq = [down('ControlRight', { ctrlKey: true }), down('Digit2', { ctrlKey: true })];
            seq.forEach(e => t.update(e));
            assert.deepStrictEqual(hotkeys.classify(seq[1], t.side()), { kind: 'open', slot: 2 });
            t.update(up('ControlRight'));
            const more = [down('ControlLeft', { ctrlKey: true }), down('Digit2', { ctrlKey: true })];
            more.forEach(e => t.update(e));
            assert.deepStrictEqual(hotkeys.classify(more[1], t.side()), { kind: 'view', view: 'detailed' });
        });
    });
});
