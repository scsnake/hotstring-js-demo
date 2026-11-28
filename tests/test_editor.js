#!/usr/bin/env node
/**
 * Tests for editor-actions.js (EditorActions) with the real HotstringManager
 * and HotkeyManager.
 *
 *   node tests/test_editor.js
 *
 * The fake <textarea> runs capture listeners first (as Chrome does at the
 * target), then does the default action of a key that nobody blocked.
 * document.execCommand is faked like Chrome: it edits at the selection and
 * fires an `input` event.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const SOURCES = ['hotstring.js', 'hotkey.js', 'editor-actions.js'].map((f) => [f, read(f)]);

class FakeEvent {
    constructor(type, init = {}) {
        this.type = type;
        this.defaultPrevented = false;
        Object.assign(this, init);
    }
    preventDefault() { this.defaultPrevented = true; }
    stopPropagation() { this.stopped = true; }
}

class FakeTextarea {
    constructor() {
        this.value = '';
        this.selectionStart = 0;
        this.selectionEnd = 0;
        this.listeners = [];
        this.setRangeTextCalls = 0;
        this.inputEvents = 0;
    }
    addEventListener(type, fn, capture) { this.listeners.push({ type, fn, capture: !!(capture && (capture === true || capture.capture)) }); }
    removeEventListener(type, fn) { this.listeners = this.listeners.filter((l) => !(l.type === type && l.fn === fn)); }
    dispatchEvent(e) {
        if (!e.target) e.target = this;
        if (e.type === 'input') this.inputEvents++;
        const all = this.listeners.filter((l) => l.type === e.type);
        for (const l of all.filter((x) => x.capture).concat(all.filter((x) => !x.capture))) l.fn(e);
        return !e.defaultPrevented;
    }
    setSelectionRange(s, e, dir) { this.selectionStart = s; this.selectionEnd = e; this.selectionDirection = dir || 'none'; }
    setRangeText(text, start, end) {
        this.setRangeTextCalls++;
        this.value = this.value.slice(0, start) + text + this.value.slice(end);
        this.selectionStart = this.selectionEnd = start + text.length;
    }
    insertAtCaret(text) {
        const s = this.selectionStart;
        this.value = this.value.slice(0, s) + text + this.value.slice(this.selectionEnd);
        this.selectionStart = this.selectionEnd = s + text.length;
    }
}

function makeEnv(editorOptions = {}) {
    const el = new FakeTextarea();
    const execCalls = [];
    const sandbox = {
        console: { log() {}, warn() {}, error: console.error },
        setTimeout, clearTimeout, Promise, Date,
        Event: FakeEvent, InputEvent: FakeEvent,
        document: {
            activeElement: el,
            _depth: 0,
            // Like Chrome: an edit command inside the input event of another one fails.
            execCommand(cmd, _ui, value) {
                if (sandbox.document._depth > 0) { execCalls.push(['nested-refused', cmd]); return false; }
                sandbox.document._depth++;
                try { return sandbox.document._exec(cmd, value); } finally { sandbox.document._depth--; }
            },
            _exec(cmd, value) {
                execCalls.push([cmd, value]);
                const t = sandbox.document.activeElement;
                if (cmd === 'insertText') {
                    // Like Chrome: text with a line break gives data null.
                    const text = String(value);
                    t.insertAtCaret(text);
                    t.dispatchEvent(new FakeEvent('input', { inputType: 'insertText', data: text.includes('\n') ? null : text }));
                    return true;
                }
                if (cmd === 'insertLineBreak') {
                    t.insertAtCaret('\n');
                    t.dispatchEvent(new FakeEvent('input', { inputType: 'insertLineBreak', data: null }));
                    return true;
                }
                if (cmd === 'delete') {
                    if (t.selectionStart === t.selectionEnd && t.selectionStart > 0) t.selectionStart -= 1;
                    t.insertAtCaret('');
                    t.dispatchEvent(new FakeEvent('input', { inputType: 'deleteContentBackward', data: null }));
                    return true;
                }
                return false;
            }
        }
    };
    vm.createContext(sandbox);
    for (const [name, src] of SOURCES) vm.runInContext(src, sandbox, { filename: name });
    const hm = new sandbox.HotstringManager(el);
    const hk = new sandbox.HotkeyManager(el, { hotstrings: hm });
    const ed = new sandbox.EditorActions(el, Object.assign({ hotkeys: hk }, editorOptions));

    const KEY_CODES = { Enter: 13, Backspace: 8, Tab: 9 };
    // Press one key: keydown, then the browser default when no listener blocked it.
    function press(key, mods = '', code) {
        const e = new FakeEvent('keydown', {
            key, code: code || (key.length === 1 ? '' : key), keyCode: KEY_CODES[key] || 0, repeat: false, isComposing: false,
            ctrlKey: mods.includes('ctrl'), altKey: mods.includes('alt'), shiftKey: mods.includes('shift'), metaKey: false
        });
        el.dispatchEvent(e);
        if (e.defaultPrevented) return e;
        if (key === 'Enter') {
            el.insertAtCaret('\n');
            el.dispatchEvent(new FakeEvent('input', { inputType: 'insertLineBreak', data: null }));
        } else if (key === 'Backspace') {
            if (el.selectionStart === el.selectionEnd && el.selectionStart > 0) el.selectionStart -= 1;
            el.insertAtCaret('');
            el.dispatchEvent(new FakeEvent('input', { inputType: 'deleteContentBackward', data: null }));
        } else if (key.length === 1) {
            el.insertAtCaret(key);
            el.dispatchEvent(new FakeEvent('input', { inputType: 'insertText', data: key }));
        }
        return e;
    }
    const type = (text) => { for (const ch of text) press(ch); };
    // "text with | as the caret" (two | = a selection)
    const set = (marked) => {
        const a = marked.indexOf('|');
        const b = marked.indexOf('|', a + 1);
        el.value = marked.replace(/\|/g, '');
        el.selectionStart = a;
        el.selectionEnd = b >= 0 ? b - 1 : a;
        el.selectionDirection = 'none';
        hm.reset();
    };
    const show = () => {
        const v = el.value;
        const s = el.selectionStart;
        const e = el.selectionEnd;
        return s === e ? v.slice(0, s) + '|' + v.slice(s) : v.slice(0, s) + '|' + v.slice(s, e) + '|' + v.slice(e);
    };
    return { sandbox, el, hm, hk, ed, press, type, set, show, execCalls, E: sandbox.EditorActions };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Pure helpers ------------------------------------------------------

test('parseLine: numbers and bullets need a space after the marker', () => {
    const { E } = makeEnv();
    const p = E.parseLine('  2. text');
    assert.deepStrictEqual([p.indent, p.number, p.punct, p.gap, p.content, p.prefixLength, p.empty], ['  ', 2, '.', ' ', 'text', 5, false]);
    assert.strictEqual(E.parseLine('  -- sub').bullet, '--');
    assert.strictEqual(E.parseLine('3) x').punct, ')');
    assert.strictEqual(E.parseLine('1. ').empty, true);
    for (const line of ['2.5 cm nodule', '-5 mm', '---', 'text', '1.', '12345. x']) assert.strictEqual(E.parseLine(line), null, line);
});

test('renumber: same indent, sub-lines kept, ends at a blank line or a header', () => {
    const { E } = makeEnv();
    const text = 'IMPRESSION:\n1. a\n3. b\n  -- sub\n  1. nested\n7. c\n\n5. other list';
    assert.strictEqual(E.renumber(text, 2), 'IMPRESSION:\n1. a\n2. b\n  -- sub\n  1. nested\n3. c\n\n5. other list');
    // The first item keeps its number.
    assert.strictEqual(E.renumber('4. a\n4. b', 1), '4. a\n5. b');
    // A header between two lists ends the first list.
    assert.strictEqual(E.renumber('1. a\nFINDINGS:\n1. b', 0), '1. a\nFINDINGS:\n1. b');
    // A measurement is not an item.
    assert.strictEqual(E.renumber('1. a\n2.5 cm\n2. b', 0), '1. a\n2.5 cm\n2. b');
    assert.strictEqual(E.renumber('no list', 0), 'no list');
    // A line after a header is not in the list above it (Codex review).
    assert.strictEqual(E.renumber('1. a\n3. b\nHEADER:\ntext', 3), '1. a\n3. b\nHEADER:\ntext');
    assert.strictEqual(E.renumber('1. a\n3. b\nHEADER:\n5. c\n9. d', 2), '1. a\n3. b\nHEADER:\n5. c\n9. d');
    // A sub-line finds its item; a nested item does not end the outer list.
    assert.strictEqual(E.renumber('1. a\n  1. x\n  -- y\n5. b', 2), '1. a\n  1. x\n  -- y\n2. b');
});

test('Backspace over a selection after a header does not renumber the list above', () => {
    const t = makeEnv();
    t.set('1. a\n3. b\nHEADER:\nx|y\nz|w');
    t.press('Backspace');
    assert.strictEqual(t.show(), '1. a\n3. b\nHEADER:\nx|w');
});

// --- Enter ---------------------------------------------------------------

test('Enter continues a numbered list and renumbers the items below', () => {
    const t = makeEnv();
    t.set('1. first|');
    assert.ok(t.press('Enter').defaultPrevented);
    assert.strictEqual(t.show(), '1. first\n2. |');
    t.set('1. a\n2. b|\n3. c\n4. d');
    t.press('Enter');
    assert.strictEqual(t.show(), '1. a\n2. b\n3. |\n4. c\n5. d');
    // Split an item in the middle.
    t.set('1. a\n2. fo|o\n3. c');
    t.press('Enter');
    assert.strictEqual(t.show(), '1. a\n2. fo\n3. |o\n4. c');
    // Native edits only (undo stack kept).
    assert.strictEqual(t.el.setRangeTextCalls, 0);
});

test('Enter continues bullets at their level', () => {
    const t = makeEnv();
    t.set('- a|');
    t.press('Enter');
    assert.strictEqual(t.show(), '- a\n- |');
    t.set('- a\n  -- b|');
    t.press('Enter');
    assert.strictEqual(t.show(), '- a\n  -- b\n  -- |');
    t.set('\t* c|');
    t.press('Enter');
    assert.strictEqual(t.show(), '\t* c\n\t* |');
});

test('Enter on a line with only a marker leaves the list', () => {
    const t = makeEnv();
    t.set('1. a\n2. |');
    t.press('Enter');
    assert.strictEqual(t.show(), '1. a\n|');
    t.set('- a\n  -- |\nmore');
    t.press('Enter');
    assert.strictEqual(t.show(), '- a\n|\nmore');
});

test('Enter is plain off a list, in the marker, and with Shift', () => {
    const t = makeEnv();
    t.set('plain text|');
    assert.strictEqual(t.press('Enter').defaultPrevented, false);
    assert.strictEqual(t.show(), 'plain text\n|');
    t.set('2.5 cm|');
    t.press('Enter');
    assert.strictEqual(t.show(), '2.5 cm\n|');
    t.set('1|. a');
    t.press('Enter');
    assert.strictEqual(t.show(), '1\n|. a');
    t.set('1. a|');
    t.press('Enter', 'shift');
    assert.strictEqual(t.show(), '1. a\n|');
    t.set('1. |a|');      // a selection: native
    t.press('Enter');
    assert.strictEqual(t.show(), '1. \n|');
});

test('Enter: a hotstring that ends with Enter still expands', () => {
    const t = makeEnv();
    t.hm.add('::btw', 'by the way');
    t.set('1. |');
    t.type('btw');
    t.press('Enter');
    assert.strictEqual(t.show(), '1. by the way\n2. |');
    // The expansion used the undo-safe path, not a refused nested command.
    assert.strictEqual(t.el.setRangeTextCalls, 0);
    assert.ok(!t.execCalls.some((c) => c[0] === 'nested-refused'), JSON.stringify(t.execCalls));
});

test('HotstringManager#typeText: hotstrings fire; false while busy', () => {
    const t = makeEnv();
    t.hm.add('::btw', 'by the way');
    t.hm.add(':*:zz', 'SLEEP');
    t.set('|');
    assert.strictEqual(t.hm.typeText('btw '), true);
    assert.strictEqual(t.show(), 'by the way |');
    t.hm.typeText('a zz');
    assert.strictEqual(t.show(), 'by the way a SLEEP|');
    t.hm.isReplacing = true;
    assert.strictEqual(t.hm.typeText('x'), false);
    t.hm.isReplacing = false;
    assert.strictEqual(t.el.setRangeTextCalls, 0);
});

test('Enter: the inserted marker fires no hotstring', () => {
    const t = makeEnv();
    t.hm.add(':*:2. ', 'TWO');
    t.set('1. a|');
    t.press('Enter');
    assert.strictEqual(t.show(), '1. a\n2. |');
    // Typing after the marker works as usual.
    t.type('btw ');
    assert.strictEqual(t.show(), '1. a\n2. btw |');
});

test('Enter: the marker waits while the hotstring manager is busy', async () => {
    const t = makeEnv();
    let busy = false;
    const realBusy = t.hm.isBusy.bind(t.hm);
    t.hm.isBusy = () => busy || realBusy();
    t.set('1. a|');
    t.press('Enter');
    // The editor action ran while idle; make the wait path run on purpose.
    t.set('1. a\n|');
    busy = true;
    t.ed._whenIdle(() => t.ed._continueList());
    await sleep(30);
    assert.strictEqual(t.show(), '1. a\n|');
    busy = false;
    await sleep(40);
    assert.strictEqual(t.show(), '1. a\n2. |');
});

test('Enter: no marker when a hotstring left the caret off the new line', () => {
    const t = makeEnv();
    t.hm.add(':O:tpl', 'line one{Left 3}');
    t.set('1. |');
    t.type('tpl');
    t.press('Enter');
    assert.strictEqual(t.show(), '1. line |one');   // O: the Enter is dropped, no new line, no marker
});

// --- Backspace -------------------------------------------------------------

test('Backspace on an empty item removes the line and renumbers', () => {
    const t = makeEnv();
    t.set('1. a\n2. |\n3. b\n4. c');
    assert.ok(t.press('Backspace').defaultPrevented);
    assert.strictEqual(t.show(), '1. a|\n2. b\n3. c');
    t.set('- a\n- |');
    t.press('Backspace');
    assert.strictEqual(t.show(), '- a|');
    // First line: only the marker goes.
    t.set('- |\nnext');
    t.press('Backspace');
    assert.strictEqual(t.show(), '|\nnext');
    assert.strictEqual(t.el.setRangeTextCalls, 0);
});

test('Backspace over a selection with line breaks renumbers', () => {
    const t = makeEnv();
    t.set('1. a|\n2. b\n3. c|\n4. d');
    t.press('Backspace');
    assert.strictEqual(t.show(), '1. a|\n2. d');
    // Inside one line, or nothing to renumber: native.
    t.set('1. |ab|c');
    assert.strictEqual(t.press('Backspace').defaultPrevented, false);
    assert.strictEqual(t.show(), '1. |c');
    t.set('x|\ny|\nz');
    assert.strictEqual(t.press('Backspace').defaultPrevented, false);
});

test('Backspace is native in item text and in the marker', () => {
    const t = makeEnv();
    t.set('1. ab|');
    assert.strictEqual(t.press('Backspace').defaultPrevented, false);
    assert.strictEqual(t.show(), '1. a|');
    t.set('1.| ');
    t.press('Backspace');
    assert.strictEqual(t.show(), '1| ');
});

// --- Tab -------------------------------------------------------------------

test('Tab / Shift+Tab change the level of an empty bullet', () => {
    const t = makeEnv();
    t.set('- a\n- |');
    assert.ok(t.press('Tab').defaultPrevented);
    assert.strictEqual(t.show(), '- a\n  -- |');
    t.press('Tab', 'shift');
    assert.strictEqual(t.show(), '- a\n- |');
});

test('Tab goes to the hotstring manager on other lines', () => {
    const t = makeEnv();
    t.set('  -- |');           // last level
    t.press('Tab');
    assert.strictEqual(t.show(), '  -- \t|');
    t.set('- a|');             // bullet with text
    t.press('Tab');
    assert.strictEqual(t.show(), '- a\t|');
    t.set('1. |');             // numbered
    t.press('Tab');
    assert.strictEqual(t.show(), '1. \t|');
    t.set('- |');              // Shift+Tab on the first level: not handled
    t.press('Tab', 'shift');
    assert.strictEqual(t.show(), '- |');
});

test('custom bullet levels', () => {
    const t = makeEnv({ bulletLevels: ['* ', '    * ', '        * '] });
    t.set('* |');
    t.press('Tab');
    t.press('Tab');
    assert.strictEqual(t.show(), '        * |');
});

// --- Navigation ------------------------------------------------------------

test('subsentence boundaries: separators, numbers, titles, brackets, full-width', () => {
    const { E } = makeEnv();
    const walk = (text) => {
        const out = [];
        for (let at = 0; at < text.length;) { const next = E.subsentence(text, at, 1); out.push(text.slice(at, next)); at = next; }
        return out;
    };
    assert.deepStrictEqual([...walk('Liver is normal, spleen 12.5 cm. Kidneys: ok')],
        ['Liver is normal, ', 'spleen 12.5 cm. ', 'Kidneys: ', 'ok']);
    assert.deepStrictEqual([...walk('Seen by Dr. Lin at 10:30; stable.')], ['Seen by Dr. Lin at 10:30; ', 'stable.']);
    assert.deepStrictEqual([...walk('Nodule (2.1 cm, spiculated) in RUL, likely cancer.')],
        ['Nodule ', '(2.1 cm, spiculated) in RUL, ', 'likely cancer.']);
    assert.deepStrictEqual([...walk('肝臟正常，脾臟腫大。腎臟正常')], ['肝臟正常，', '脾臟腫大。', '腎臟正常']);
    assert.deepStrictEqual([...walk('a.\n\nb')], ['a.\n\n', 'b']);
    // Back: the boundary before the caret.
    assert.strictEqual(E.subsentence('one, two, three', 15, 0), 10);
    assert.strictEqual(E.subsentence('one, two, three', 10, 0), 5);
    assert.strictEqual(E.subsentence('one, two', 0, 0), 0);
    assert.strictEqual(E.subsentence('one, two', 8, 1), 8);
});

test('Alt+Left / Alt+Right move by subsentence; with Shift they select', () => {
    const t = makeEnv();
    t.set('|one, two, three');
    assert.ok(t.press('ArrowRight', 'alt').defaultPrevented);
    assert.strictEqual(t.show(), 'one, |two, three');
    t.press('ArrowRight', 'alt');
    assert.strictEqual(t.show(), 'one, two, |three');
    t.press('ArrowLeft', 'alt');
    assert.strictEqual(t.show(), 'one, |two, three');
    t.press('ArrowRight', 'alt+shift');
    assert.strictEqual(t.show(), 'one, |two, |three');
    t.press('ArrowRight', 'alt+shift');
    assert.strictEqual(t.show(), 'one, |two, three|');
    // Shift back from the anchor: the selection turns around.
    t.set('one, two, |three');
    t.press('ArrowLeft', 'alt+shift');
    t.press('ArrowLeft', 'alt+shift');
    assert.strictEqual(t.show(), '|one, two, |three');
    assert.strictEqual(t.el.selectionDirection, 'backward');
    // A selection collapses to the boundary after its end.
    t.set('|one|, two, three');
    t.press('ArrowRight', 'alt');
    assert.strictEqual(t.show(), 'one, |two, three');
});

test('Alt+Backspace / Alt+Delete delete to the subsentence boundary', () => {
    const t = makeEnv();
    t.set('one, two, three|');
    t.press('Backspace', 'alt');
    assert.strictEqual(t.show(), 'one, two, |');
    t.set('one, |two, three');
    t.press('Delete', 'alt');
    assert.strictEqual(t.show(), 'one, |three');
    t.set('o|ne, tw|o');           // a selection: delete only the selection
    t.press('Backspace', 'alt');
    assert.strictEqual(t.show(), 'o|o');
    assert.strictEqual(t.el.setRangeTextCalls, 0);
});

test('Home: to the line text, then to the line start; Shift+Home selects', () => {
    const t = makeEnv();
    t.set('x\n  2. text|');
    assert.ok(t.press('Home').defaultPrevented);
    assert.strictEqual(t.show(), 'x\n  2. |text');
    t.press('Home');
    assert.strictEqual(t.show(), 'x\n|  2. text');
    t.press('Home');
    assert.strictEqual(t.show(), 'x\n  2. |text');
    t.set('    indented te|xt');
    t.press('Home');
    assert.strictEqual(t.show(), '    |indented text');
    t.set('- bullet te|xt');
    t.press('Home', 'shift');
    assert.strictEqual(t.show(), '- |bullet te|xt');
    assert.strictEqual(t.el.selectionDirection, 'backward');
    t.set('plain|');
    t.press('Home');
    assert.strictEqual(t.show(), '|plain');
});

test('Alt+Up / Alt+Down move lines and renumber a moved item', () => {
    const t = makeEnv();
    t.set('a\nb|\nc');
    t.press('ArrowUp', 'alt');
    assert.strictEqual(t.show(), 'b|\na\nc');
    t.press('ArrowUp', 'alt');                  // first line: nothing
    assert.strictEqual(t.show(), 'b|\na\nc');
    t.press('ArrowDown', 'alt');
    t.press('ArrowDown', 'alt');
    assert.strictEqual(t.show(), 'a\nc\nb|');
    // Two lines, the selection stays on them; a selection end at a line start does not take that line.
    t.set('x\n|a\nb\n|c');
    t.press('ArrowDown', 'alt');
    assert.strictEqual(t.show(), 'x\nc\n|a\nb|');   // b is now the last line: no line break after it
    // Items get new numbers; the caret stays in the moved text.
    t.set('1. a\n2. b\n3. c|');
    t.press('ArrowUp', 'alt');
    assert.strictEqual(t.show(), '1. a\n2. c|\n3. b');
    t.press('ArrowUp', 'alt');
    assert.strictEqual(t.show(), '1. c|\n2. a\n3. b');
    assert.strictEqual(t.el.setRangeTextCalls, 0);
    // Across a header (Codex review): each list keeps its own start number.
    t.set('1. a\nHEADER|\n4. b');
    t.press('ArrowDown', 'alt');
    assert.strictEqual(t.show(), '1. a\n2. b\nHEADER|');
    t.set('1. a\nHEADER\n5. b|');
    t.press('ArrowUp', 'alt');
    assert.strictEqual(t.show(), '1. a\n2. b|\nHEADER');
    t.set('HEADER\n1. a|\n2. b');
    t.press('ArrowUp', 'alt');
    assert.strictEqual(t.show(), '1. a|\nHEADER\n1. b');
    // A backward selection stays backward.
    t.set('a\n|b|\nc');
    t.el.selectionDirection = 'backward';
    t.press('ArrowDown', 'alt');
    assert.strictEqual(t.show(), 'a\nc\n|b|');
    assert.strictEqual(t.el.selectionDirection, 'backward');
    t.press('ArrowLeft', 'alt+shift');
    assert.strictEqual(t.show(), 'a\n|c\nb|');      // the focus (start) moved, the anchor stayed
    // A list that starts at 5 keeps 5.
    t.set('5. a\n6. b|');
    t.press('ArrowUp', 'alt');
    assert.strictEqual(t.show(), '5. b|\n6. a');
});

test('Alt+1..9, Alt+0: to the end of list line n', () => {
    const t = makeEnv();
    const text = 'FINDINGS:\n1. a\n  -- sub\n2. b\nIMPRESSION:\n- c';
    t.set(text + '|');
    assert.ok(t.press('\u00a1', 'alt', 'Digit1').defaultPrevented);   // macOS: Option+1 types ¡
    assert.strictEqual(t.show(), 'FINDINGS:\n1. a|\n  -- sub\n2. b\nIMPRESSION:\n- c');
    t.press('3', 'alt', 'Digit3');
    assert.strictEqual(t.show(), 'FINDINGS:\n1. a\n  -- sub\n2. b|\nIMPRESSION:\n- c');
    t.press('4', 'alt', 'Digit4');
    assert.ok(t.show().endsWith('- c|'));
    const before = t.show();
    assert.ok(t.press('9', 'alt', 'Digit9').defaultPrevented);           // no line 9: no move
    assert.strictEqual(t.show(), before);
    t.set('|' + Array.from({ length: 12 }, (_, i) => `${i + 1}. x`).join('\n'));
    t.press('0', 'alt', 'Digit0');
    assert.strictEqual(t.el.value.slice(0, t.el.selectionStart).split('\n').length, 10);
});

test('options turn key groups off', () => {
    const t = makeEnv({ home: false, subsentence: false, moveLines: false, jump: false });
    t.set('  2. text|');
    assert.strictEqual(t.press('Home').defaultPrevented, false);
    assert.strictEqual(t.press('ArrowLeft', 'alt').defaultPrevented, false);
    assert.strictEqual(t.press('ArrowUp', 'alt').defaultPrevented, false);
    assert.strictEqual(t.press('1', 'alt', 'Digit1').defaultPrevented, false);
    assert.strictEqual(t.press('Enter').defaultPrevented, true);       // lists still on
});

// --- Coordination ------------------------------------------------------------

test('a host Enter hotkey still runs when the editor does not handle the key', () => {
    const t = makeEnv();
    let hostRuns = 0;
    t.hk.add('Enter', () => { hostRuns++; });
    t.set('1. a|');
    t.press('Enter');                       // editor (has a context) goes first
    assert.strictEqual(hostRuns, 0);
    assert.strictEqual(t.show(), '1. a\n2. |');
    t.set('plain|');
    t.press('Enter');                       // editor says "not handled": next hotkey
    assert.strictEqual(hostRuns, 1);
});

test('setEnabled(false) and destroy() give the keys back', () => {
    const t = makeEnv();
    let hostRuns = 0;
    t.hk.add('Enter', () => { hostRuns++; return false; });
    t.ed.setEnabled(false);
    t.set('1. a|');
    t.press('Enter');
    assert.strictEqual(t.show(), '1. a\n|');
    t.ed.setEnabled(true);
    t.ed.destroy();
    t.set('1. a|');
    t.press('Enter');
    assert.strictEqual(t.show(), '1. a\n|');
    assert.strictEqual(hostRuns, 2);
    assert.deepStrictEqual([...t.hk.list().map((h) => h.chord)], ['Enter']);
    // A new instance after destroy() works.
    new t.sandbox.EditorActions(t.el, { hotkeys: t.hk });
    t.set('1. a|');
    t.press('Enter');
    assert.strictEqual(t.show(), '1. a\n2. |');
});

test('no editor key while the hotstring manager is busy, also when the managers are not linked', () => {
    const t = makeEnv();
    const hk2 = t.hk;            // linked: a busy manager blocks all hotkeys
    t.ed.destroy();
    hk2.hotstrings = null;       // now unlinked: only the editor check is left
    const ed = new t.sandbox.EditorActions(t.el, { hotkeys: hk2, hotstrings: t.hm });
    assert.strictEqual(ed.hotstrings, t.hm);
    t.set('1. a|');
    t.hm.isReplacing = true;
    assert.strictEqual(t.el.dispatchEvent(new FakeEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13 })), true);
    assert.strictEqual(t.el.value, '1. a');
    t.hm.isReplacing = false;
    t.press('Enter');
    assert.strictEqual(t.show(), '1. a\n2. |');
});

// --- typeText (Codex review round 3) -----------------------------------------

test('locked list Enter: the marker goes in before the keys typed during the lock', async () => {
    const t = makeEnv();
    t.hm.add(':SEK20:zz', 'R');
    t.set('1. |');
    t.type('zz');
    t.press('Enter');
    t.press('x');                 // typed while the replacement runs
    await sleep(250);
    assert.strictEqual(t.show(), '1. R\n2. x|');
});

test('locked list Enter: no stale seed after the marker (Codex review)', async () => {
    const t = makeEnv();
    t.hm.add(':SEK5:zz', 'R');
    t.hm.addRegex(/\nx$/, () => 'BAD');
    t.set('1. |');
    t.type('zz');
    t.press('Enter');
    await sleep(150);
    t.type('x');
    assert.strictEqual(t.show(), '1. R\n2. x|');
});

test('replayed keys give one typed input event each', async () => {
    const t = makeEnv();
    const seen = [];
    t.hm.add(':O*SEK5:zz', 'ABC');
    t.set('|');
    t.hm.typeText('zz');
    t.el.addEventListener('input', (e) => seen.push([e.inputType, e.data === undefined ? 'undefined' : e.data]));
    const unlocks = [];
    t.hm.on('unlock', (u) => unlocks.push(u.queued));
    t.hm.typeText('x\n');         // queued: the manager is locked
    await sleep(150);
    assert.strictEqual(t.el.value, 'ABCx\n');
    assert.deepStrictEqual([...unlocks], ['x\n']);
    assert.deepStrictEqual(seen.slice(-2), [['insertText', 'x'], ['insertLineBreak', null]]);
});

test('typeText: a trigger that locks typing gets the rest of the text in its queue', async () => {
    const t = makeEnv();
    t.hm.add(':O*SEK5:zz', 'ABC');
    t.set('|');
    assert.strictEqual(t.hm.typeText('zzx'), true);
    await sleep(150);
    assert.strictEqual(t.show(), 'ABCx|');
});

test('list Enter that starts a locked replacement: one line break, then the marker', async () => {
    const t = makeEnv();
    t.hm.add(':SEK5:zz', 'R');
    t.set('1. |');
    t.type('zz');
    t.press('Enter');
    await sleep(150);
    assert.strictEqual(t.show(), '1. R\n2. |');
    // With O the line break is dropped: no new line, no marker.
    const u = makeEnv();
    u.hm.add(':OSEK5:zz', 'R');
    u.set('1. |');
    u.type('zz');
    u.press('Enter');
    await sleep(150);
    assert.strictEqual(u.show(), '1. R|');
});

test('typeText in mute mode uses the mute buffer', () => {
    const t = makeEnv();
    t.hm.add('::btw', 'EXP');
    t.set('|');
    t.hm.setMuteMode(true);
    t.hm.typeText('btw ');
    assert.ok(!t.el.value.includes('btw'), JSON.stringify(t.el.value));
    assert.ok(t.el.value.includes('EXP'), JSON.stringify(t.el.value));
});

test('list Enter keeps the recognizer for a chained hotstring', () => {
    const t = makeEnv();
    t.hm.add(':O:ab', 'xy');
    t.hm.add(':*:xyz', 'CHAIN');
    t.set('1. |');
    t.type('ab');
    t.press('Enter');
    assert.strictEqual(t.show(), '1. xy|');
    t.type('z');
    assert.strictEqual(t.show(), '1. CHAIN|');
});

test('typeText: host listeners get typed input events, with and without focus', () => {
    for (const focused of [true, false]) {
        const t = makeEnv();
        const seen = [];
        t.el.addEventListener('input', (e) => seen.push([e.inputType, e.data === undefined ? 'undefined' : e.data]));
        if (!focused) t.sandbox.document.activeElement = null;
        t.set('|');
        t.hm.typeText('a\n');
        assert.deepStrictEqual(seen, [['insertText', 'a'], ['insertLineBreak', null]], 'focused=' + focused);
        assert.strictEqual(t.el.value, 'a\n');
    }
});

test('one instance for each target; IME keys are left alone', () => {
    const t = makeEnv();
    assert.strictEqual(new t.sandbox.EditorActions(t.el, { hotkeys: t.hk }), t.ed);
    t.set('1. a|');
    const e = new FakeEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 229, isComposing: true });
    t.el.dispatchEvent(e);
    assert.strictEqual(e.defaultPrevented, false);
});

test('HotstringManager#replaceText: no hotstring, recognizer reset, false while busy', () => {
    const t = makeEnv();
    t.hm.add(':*:zz', 'SLEEP');
    t.set('|');
    t.type('z');
    assert.strictEqual(t.hm.replaceText(1, 1, 'z', 2), true);
    assert.strictEqual(t.show(), 'zz|');            // no expansion
    t.type('z');
    assert.strictEqual(t.show(), 'zzz|');           // the buffer was reset: "z" alone
    const inputs = t.el.inputEvents;
    t.hm.replaceText(0, 3, 'abc', 1);
    assert.strictEqual(t.show(), 'a|bc');
    assert.ok(t.el.inputEvents > inputs);
    t.hm.isReplacing = true;
    assert.strictEqual(t.hm.replaceText(0, 0, 'x'), false);
    t.hm.isReplacing = false;
    assert.strictEqual(t.el.value, 'abc');
});

(async () => {
    let failed = 0;
    for (const { name, fn } of tests) {
        try {
            await fn();
            console.log('ok   ' + name);
        } catch (err) {
            failed++;
            console.log('FAIL ' + name + '\n     ' + (err && err.stack || err).toString().split('\n').slice(0, 4).join('\n     '));
        }
    }
    console.log(`\n${tests.length - failed}/${tests.length} passed`);
    process.exit(failed ? 1 : 0);
})();
