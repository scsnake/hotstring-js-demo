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

test('Enter right after the marker adds an empty item above (the text moves down)', () => {
    const t = makeEnv();
    t.set('- |text');
    assert.ok(t.press('Enter').defaultPrevented);
    assert.strictEqual(t.show(), '- |\n- text');
    t.set('- a\n  -- |b\n  -- c');
    t.press('Enter');
    assert.strictEqual(t.show(), '- a\n  -- |\n  -- b\n  -- c');
    t.set('\t* |c');
    t.press('Enter');
    assert.strictEqual(t.show(), '\t* |\n\t* c');
    // Numbered: the moved item and the items below get new numbers.
    t.set('1. a\n2. |b\n3. c\n   - sub\n4. d');
    t.press('Enter');
    assert.strictEqual(t.show(), '1. a\n2. |\n3. b\n4. c\n   - sub\n5. d');
    t.set('1) |first');
    t.press('Enter');
    assert.strictEqual(t.show(), '1) |\n2) first');
    // One native edit: one undo step.
    t.set('- |x');
    t.execCalls.length = 0;
    t.press('Enter');
    assert.deepStrictEqual(t.execCalls.map((c) => c[0]), ['insertText']);
    assert.strictEqual(t.el.setRangeTextCalls, 0);
    // capitalize: the moved text gets a capital, as in a split.
    const c = makeEnv({ capitalize: true });
    c.set('1. |with stenosis');
    c.press('Enter');
    assert.strictEqual(c.show(), '1. |\n2. With stenosis');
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
    // Current TextHotkey_Subsentence: a boundary before and after a bracket unit.
    assert.deepStrictEqual([...walk('Nodule (2.1 cm, spiculated) in RUL, likely cancer.')],
        ['Nodule ', '(2.1 cm, spiculated) ', 'in RUL, ', 'likely cancer.']);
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

// --- textHotkey.ahk / mainHotkey.ahk keys (opt-in) ----------------------------

// Test cases from the AHK word-key rules (CRLF offsets, as in the AHK edit control).
const AHK_TEXT = 'Mild disc bulge at L4-5, with (left-sided) foraminal stenosis; no cord compression.\r\n2. Liver cyst/hemangioma, 1.5 cm.';
const AHK_CASES = [
    // [name, unit, direction, start, end, anchor, focus]
    ['Ctrl+Right 3', 1, 1, 3, 3, 3, 5], ['Ctrl+Right 10', 1, 1, 10, 10, 10, 16], ['Ctrl+Left 10', 1, 0, 10, 10, 10, 5],
    ['Ctrl+Left 22', 1, 0, 22, 22, 22, 19], ['Ctrl+Right 22', 1, 1, 22, 22, 22, 23], ['Ctrl+Right 30', 1, 1, 30, 30, 30, 35],
    ['Ctrl+Left 40', 1, 0, 40, 40, 40, 36], ['Ctrl+Right 87', 1, 1, 87, 87, 87, 94], ['Ctrl+Left 118', 1, 0, 118, 118, 118, 115],
    ['Alt+Right 60', 2, 1, 60, 60, 60, 63], ['Alt+Left 60', 2, 0, 60, 60, 60, 43], ['Alt+Right 30', 2, 1, 30, 30, 30, 43],
    ['Win+Right 60', 3, 1, 60, 60, 60, 85], ['Win+Left 60', 3, 0, 60, 60, 60, 0],
    ['Shift+Ctrl+Left [10,16]', 1, 0, 10, 16, 16, 5], ['Shift+Ctrl+Right [10,16]', 1, 1, 10, 16, 10, 19],
    ['Shift+Alt+Right [0,5]', 2, 1, 0, 5, 0, 25]
];

test('unitSelection: the AHK test cases (CRLF text, and the same text with LF)', () => {
    const { E } = makeEnv();
    const lf = AHK_TEXT.replace(/\r\n/g, '\n');
    const toLf = (n) => (n > 84 ? n - 1 : n);
    for (const [name, unit, dir, a, b, anchor, focus] of AHK_CASES) {
        assert.deepStrictEqual([...E.unitSelection(AHK_TEXT, unit, dir, a, b)], [anchor, focus], name);
        assert.deepStrictEqual([...E.unitSelection(lf, unit, dir, toLf(a), toLf(b))], [toLf(anchor), toLf(focus)], name + ' (LF)');
    }
});

test('words: Ctrl+arrows move by word; with Shift the selection only grows', () => {
    const t = makeEnv({ words: true });
    t.set('Mild disc |bulge at L4-5, with');
    assert.ok(t.press('ArrowRight', 'ctrl').defaultPrevented);
    assert.strictEqual(t.show(), 'Mild disc bulge |at L4-5, with');
    t.press('ArrowLeft', 'ctrl');
    assert.strictEqual(t.show(), 'Mild disc |bulge at L4-5, with');
    t.press('ArrowLeft', 'ctrl');
    assert.strictEqual(t.show(), 'Mild |disc bulge at L4-5, with');
    t.set('Mild disc bulge at L|4-5, with');
    t.press('ArrowRight', 'ctrl');
    assert.strictEqual(t.show(), 'Mild disc bulge at L4|-5, with');
    // Shift: Right moves the end, Left the start, also for a backward selection.
    t.set('Mild disc |bulge| at L4-5');      // the word takes its space
    t.press('ArrowRight', 'ctrl+shift');
    assert.strictEqual(t.show(), 'Mild disc |bulge |at L4-5');
    t.press('ArrowRight', 'ctrl+shift');
    assert.strictEqual(t.show(), 'Mild disc |bulge at |L4-5');
    t.set('Mild disc |bulge| at L4-5');
    t.el.selectionDirection = 'backward';
    t.press('ArrowLeft', 'ctrl+shift');
    assert.strictEqual(t.show(), 'Mild |disc bulge| at L4-5');
    assert.strictEqual(t.el.selectionDirection, 'backward');
});

test('words: Ctrl+Backspace / Ctrl+Delete / Shift+Backspace delete a word; a selection is deleted alone', () => {
    const t = makeEnv({ words: true });
    t.set('Mild disc |bulge at');
    t.press('Backspace', 'ctrl');
    assert.strictEqual(t.show(), 'Mild |bulge at');
    t.press('Delete', 'ctrl');
    assert.strictEqual(t.show(), 'Mild |at');
    t.set('Mild |disc bulge');
    t.press('Backspace', 'shift');
    assert.strictEqual(t.show(), 'Mild |bulge');
    t.set('Mild di|sc bu|lge');
    t.press('Backspace', 'ctrl');
    assert.strictEqual(t.show(), 'Mild di|lge');
    assert.strictEqual(t.el.setRangeTextCalls, 0);     // native edit: one undo step
});

test('backtick: ` deletes the word before the caret, Ctrl+` types a backtick', () => {
    const t = makeEnv({ backtick: true });
    t.set('liver cyst|');
    assert.ok(t.press('`', '', 'Backquote').defaultPrevented);
    assert.strictEqual(t.show(), 'liver |');
    t.press('`', 'ctrl', 'Backquote');
    assert.strictEqual(t.show(), 'liver `|');
});

test('brackets: [ or ] that would fire a hotstring is typed (no selection)', () => {
    const t = makeEnv({ brackets: true });
    t.hm.addRegex(/\bx([a-z]+)\]/i, (m0, code) => 'fracture ' + code);
    t.hm.add('::pp', 'PP');
    t.set('see |');
    t.type('xlph');
    assert.strictEqual(t.press(']', '', 'BracketRight').defaultPrevented, false);
    assert.strictEqual(t.show(), 'see fracture lph|');
    // "]" is also an end character: a text hotstring before it fires too.
    t.set('|');
    t.type('pp');
    t.press(']', '', 'BracketRight');
    assert.strictEqual(t.show(), 'PP]|');
    // No rule would fire: the word select still works.
    t.set('ab| cd');
    assert.ok(t.press(']', '', 'BracketRight').defaultPrevented);
    assert.strictEqual(t.show(), 'ab| cd|');
    // A selection: always the word select.
    t.set('|xlph| more');
    t.type('');
    assert.ok(t.press(']', '', 'BracketRight').defaultPrevented);
    // wouldTrigger changes nothing.
    t.set('|');
    t.type('xa');
    const before = t.hm.buffer;
    assert.strictEqual(t.hm.wouldTrigger(']'), true);
    assert.strictEqual(t.hm.wouldTrigger('q'), false);
    assert.strictEqual(t.hm.buffer, before);
    assert.strictEqual(t.show(), 'xa|');
});

test('brackets: [ ] select by word and walk; Alt by subsentence; Ctrl+Alt by line; Ctrl types the bracket', () => {
    const t = makeEnv({ brackets: true });
    const text = 'Mild disc bulge at L4-5, with stenosis.\nNext line.';
    const mark = (a, b) => text.slice(0, a) + '|' + text.slice(a, b) + '|' + text.slice(b);
    t.set(mark(10, 15));
    assert.ok(t.press(']', '', 'BracketRight').defaultPrevented);
    assert.strictEqual(t.show(), mark(15, 19));
    t.press(']', '', 'BracketRight');
    assert.strictEqual(t.show(), mark(19, 21));
    t.set(mark(10, 15));
    t.press('[', '', 'BracketLeft');
    assert.strictEqual(t.show(), mark(5, 10));
    t.set(mark(30, 30).replace('||', '|'));
    t.press('[', 'alt', 'BracketLeft');
    assert.strictEqual(t.show(), mark(25, 30));
    t.press(']', 'ctrl+alt', 'BracketRight');
    assert.strictEqual(t.show(), mark(30, 40));
    t.set('see |');
    t.press('[', 'ctrl', 'BracketLeft');
    t.press(']', 'ctrl', 'BracketRight');
    assert.strictEqual(t.show(), 'see []|');
});

test('lineKeys: PageUp / PageDown to the line end; Ctrl+W deletes the lines and renumbers; Ctrl+O', () => {
    const t = makeEnv({ lineKeys: true });
    t.set('first\nsec|ond\nthird');
    assert.ok(t.press('PageUp').defaultPrevented);
    assert.strictEqual(t.show(), 'first|\nsecond\nthird');
    t.press('PageUp');                        // first line: the caret stays
    assert.strictEqual(t.show(), 'first|\nsecond\nthird');
    t.press('PageDown');
    t.press('PageDown');
    assert.strictEqual(t.show(), 'first\nsecond\nthird|');
    t.set('1. a\n2. b|b\n3. c');
    t.press('w', 'ctrl');
    assert.strictEqual(t.show(), '1. a\n|2. c');
    t.set('1. a\n2. b\n3. |c');
    t.press('y', 'ctrl');
    assert.strictEqual(t.show(), '1. a\n|2. b');
    t.set('a\n|b\nc|\nd');
    t.press('w', 'ctrl');
    assert.strictEqual(t.show(), 'a\n|d');
    t.set('1. a|b\n2. c');
    t.press('o', 'ctrl');
    assert.strictEqual(t.show(), '1. ab\n2. |\n3. c');
    t.set('pl|ain');
    t.press('o', 'ctrl');
    assert.strictEqual(t.show(), 'plain\n|');
});

test('tabs: skip brackets; indent / outdent a selection or after a marker; else a normal Tab', () => {
    const t = makeEnv({ tabs: true });
    t.set('(a|)] b');
    assert.ok(t.press('Tab').defaultPrevented);
    assert.strictEqual(t.show(), '(a)]| b');
    t.set('x ([|a)');
    t.press('Tab', 'shift');
    assert.strictEqual(t.show(), 'x |([a)');
    t.set('a|b c');                           // no bracket: a normal Tab (here the hotstring manager's)
    t.press('Tab');
    assert.strictEqual(t.show(), 'a\t|b c');
    t.set('- |');                             // after a marker: the bullet level
    t.press('Tab');
    assert.strictEqual(t.show(), '  -- |');
    t.press('Tab', 'shift');
    assert.strictEqual(t.show(), '- |');
    t.set('|- a\nb\n|c');                     // a selection: its lines (not the line after it)
    t.press('Tab');
    assert.strictEqual(t.show(), '|  -- a\n  b\n|c');
    t.press('Tab', 'shift');
    assert.strictEqual(t.show(), '|- a\nb\n|c');
    t.set('- a|b\n  c|d');                    // inside the lines: the text moves with the caret
    t.press('Tab');
    assert.strictEqual(t.show(), '  -- a|b\n    c|d');
    t.set('end|   ');                         // only spaces after the caret: normal Tab
    t.press('Tab');
    assert.strictEqual(t.show(), 'end\t|   ');
});

test('autoParen: ")" after a pause; not when a key follows; Ctrl+9 types "(" only', async () => {
    const t = makeEnv({ autoParen: true, parenDelay: 20 });
    t.set('see |');
    t.press('(');
    await sleep(40);
    assert.strictEqual(t.show(), 'see (|)');
    t.set('see |');
    t.type('(a');
    await sleep(40);
    assert.strictEqual(t.show(), 'see (a|');
    t.set('see |');
    t.press('(');
    t.press('ArrowLeft');                     // the caret moved: no ")"
    t.el.setSelectionRange(1, 1);
    await sleep(40);
    assert.strictEqual(t.el.value, 'see (');
    // A key that types nothing (an arrow) and comes back also stops the ")" (agy review).
    t.set('see |');
    t.press('(');
    t.press('ArrowLeft');
    t.press('ArrowRight');
    await sleep(40);
    assert.strictEqual(t.show(), 'see (|');
    t.set('see |');
    t.press('9', 'ctrl', 'Digit9');
    await sleep(40);
    assert.strictEqual(t.show(), 'see (|');
    t.ed.destroy();
    t.set('see |');
    t.press('(');
    await sleep(40);
    assert.strictEqual(t.show(), 'see (|');
});

test('capitalize: Enter makes the first letter of the moved text a capital', async () => {
    const t = makeEnv({ capitalize: true });
    t.set('Mild bulge, |with stenosis');
    t.press('Enter');
    await sleep(5);
    assert.strictEqual(t.show(), 'Mild bulge, \n|With stenosis');
    t.set('1. bulge, |with stenosis');
    t.press('Enter');
    assert.strictEqual(t.show(), '1. bulge, \n2. |With stenosis');
    t.set('a |1.5 cm');                         // not a lowercase letter: plain Enter
    assert.strictEqual(t.press('Enter').defaultPrevented, false);
    const off = makeEnv();
    off.set('1. bulge, |with');
    off.press('Enter');
    assert.strictEqual(off.show(), '1. bulge, \n2. |with');
});

test('mouseSelect: left held + right click to the line end; right held + left click to the line start', async () => {
    const t = makeEnv({ mouseSelect: true });
    const mouse = (type, button, buttons) => {
        const e = new t.sandbox.Event(type, { button, buttons });
        t.el.dispatchEvent(e);
        return e;
    };
    t.set('a\nMild |disc bulge\nb');
    mouse('mousedown', 0, 1);
    mouse('mousedown', 2, 3);
    mouse('mouseup', 2, 1);
    mouse('mouseup', 0, 0);
    assert.ok(mouse('contextmenu', 2, 0).defaultPrevented);
    await sleep(5);
    assert.strictEqual(t.show(), 'a\nMild |disc bulge|\nb');
    t.set('a\nMild |disc bulge\nb');
    mouse('mousedown', 2, 2);
    mouse('mousedown', 0, 3);
    mouse('mouseup', 0, 2);
    mouse('mouseup', 2, 0);
    await sleep(5);
    assert.strictEqual(t.show(), 'a\n|Mild |disc bulge\nb');
    assert.strictEqual(t.el.selectionDirection, 'backward');
    // A chord whose buttons go up outside the textarea (agy review): the next
    // single click clears it; later menus open, and no selection follows.
    t.set('a\nMild |disc bulge\nb');
    mouse('mousedown', 0, 1);
    mouse('mousedown', 2, 3);
    t.ed._menuUntil = 0;                      // the chord is long past
    mouse('mousedown', 0, 1);
    mouse('mouseup', 0, 0);
    await sleep(5);
    assert.strictEqual(t.show(), 'a\nMild |disc bulge\nb');
    assert.strictEqual(mouse('contextmenu', 2, 0).defaultPrevented, false);
});

test('the textHotkey keys are off by default', () => {
    const t = makeEnv();
    t.set('liver cyst|');
    assert.strictEqual(t.press('`', '', 'Backquote').defaultPrevented, false);
    assert.strictEqual(t.press('[', '', 'BracketLeft').defaultPrevented, false);
    assert.strictEqual(t.press('ArrowLeft', 'ctrl').defaultPrevented, false);
    assert.strictEqual(t.press('PageUp').defaultPrevented, false);
    assert.strictEqual(t.el.value, 'liver cyst`[');
    assert.strictEqual(t.press('w', 'ctrl').defaultPrevented, false);
    assert.strictEqual(t.press('9', 'ctrl', 'Digit9').defaultPrevented, false);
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
