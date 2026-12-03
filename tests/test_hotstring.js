#!/usr/bin/env node
/**
 * Zero-dependency test harness for hotstring.js.
 *
 *   node tests/test_hotstring.js
 *
 * hotstring.js is loaded into a fresh `vm` context per test with a minimal
 * fake <textarea>, so each test gets its own HotstringManager class and
 * WeakMap. The fake models Chrome's event order (keydown -> DOM change ->
 * input; IME: compositionstart -> input(insertCompositionText)* ->
 * compositionend).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'hotstring.js'), 'utf8');

// --- Fakes -----------------------------------------------------------------

class FakeEvent {
    constructor(type, init = {}) {
        this.type = type;
        this.defaultPrevented = false;
        Object.assign(this, init);
    }
    preventDefault() { this.defaultPrevented = true; }
}

class FakeTextarea {
    constructor() {
        this.value = '';
        this.selectionStart = 0;
        this.selectionEnd = 0;
        this._listeners = {};
        this.setRangeTextCalls = 0;
    }
    addEventListener(type, fn) {
        (this._listeners[type] = this._listeners[type] || []).push(fn);
    }
    removeEventListener(type, fn) {
        this._listeners[type] = (this._listeners[type] || []).filter(f => f !== fn);
    }
    dispatchEvent(e) {
        for (const fn of (this._listeners[e.type] || []).slice()) fn(e);
        return !e.defaultPrevented;
    }
    setSelectionRange(start, end) {
        this.selectionStart = start;
        this.selectionEnd = end;
    }
    setRangeText(text, start = this.selectionStart, end = this.selectionEnd, mode = 'preserve') {
        this.setRangeTextCalls++;
        this.value = this.value.slice(0, start) + text + this.value.slice(end);
        const newEnd = start + text.length;
        if (mode === 'end') {
            this.selectionStart = this.selectionEnd = newEnd;
        } else if (mode === 'start') {
            this.selectionStart = this.selectionEnd = start;
        } else if (mode === 'select') {
            this.selectionStart = start;
            this.selectionEnd = newEnd;
        } else {
            // 'preserve': good enough for the engine, which never uses it.
            const delta = text.length - (end - start);
            if (this.selectionStart > end) this.selectionStart += delta;
            if (this.selectionEnd > end) this.selectionEnd += delta;
        }
    }
    /** Replace the selection the way a real keystroke does. */
    insertAtCaret(text) {
        const s = this.selectionStart;
        const e = this.selectionEnd;
        this.value = this.value.slice(0, s) + text + this.value.slice(e);
        this.selectionStart = this.selectionEnd = s + text.length;
    }
}

/**
 * @param {object} opts
 * @param {boolean} opts.execCommand  provide a Chrome-like document.execCommand
 * @param {object}  opts.hmOptions    passed to the HotstringManager constructor
 */
function makeEnv(opts = {}) {
    const el = new FakeTextarea();
    const execCalls = [];
    const warnings = [];
    const sandbox = {
        console: { log() {}, warn: (...a) => warnings.push(a), error: console.error },
        setTimeout, clearTimeout, Promise,
        Event: FakeEvent,
    };
    if (opts.execCommand) {
        sandbox.document = {
            activeElement: el,
            execCommand(cmd, _ui, value) {
                execCalls.push([cmd, value]);
                const target = sandbox.document.activeElement;
                if (!target) return false;
                if (cmd === 'insertText') {
                    target.insertAtCaret(String(value));
                    target.dispatchEvent(new FakeEvent('input', { inputType: 'insertText', data: String(value) }));
                    return true;
                }
                if (cmd === 'delete') {
                    if (target.selectionStart === target.selectionEnd && target.selectionStart > 0) {
                        target.selectionStart -= 1;
                    }
                    target.insertAtCaret('');
                    target.dispatchEvent(new FakeEvent('input', { inputType: 'deleteContentBackward', data: null }));
                    return true;
                }
                return false;
            }
        };
    }
    vm.createContext(sandbox);
    vm.runInContext(SRC, sandbox, { filename: 'hotstring.js' });
    const HotstringManager = sandbox.HotstringManager;
    const hm = new HotstringManager(el, opts.hmOptions || {});
    return { el, hm, HotstringManager, execCalls, warnings, sandbox };
}

function keydown(el, key, init = {}) {
    const e = new FakeEvent('keydown', { key, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...init });
    el.dispatchEvent(e);
    return e;
}

/** Type text one key at a time, like a user on a physical keyboard. */
function type(el, text) {
    for (const ch of text) {
        const key = ch === '\n' ? 'Enter' : ch === '\t' ? 'Tab' : ch;
        const kd = keydown(el, key);
        if (kd.defaultPrevented) continue;
        if (key === 'Tab') continue; // browser default: move focus, no text
        el.insertAtCaret(ch);
        el.dispatchEvent(new FakeEvent('input', ch === '\n'
            ? { inputType: 'insertLineBreak', data: null }
            : { inputType: 'insertText', data: ch }));
    }
}

/**
 * Simulate one Chrome IME composition: `steps` are the successive
 * pre-edit strings, `committed` is the final text.
 */
function compose(el, steps, committed) {
    const start = el.selectionStart;
    el.dispatchEvent(new FakeEvent('compositionstart', { data: '' }));
    let current = '';
    const all = steps.concat([committed]);
    for (const step of all) {
        keydown(el, 'Process', { isComposing: true, keyCode: 229 });
        el.value = el.value.slice(0, start) + step + el.value.slice(start + current.length);
        current = step;
        el.selectionStart = el.selectionEnd = start + current.length;
        el.dispatchEvent(new FakeEvent('input', { inputType: 'insertCompositionText', data: step, isComposing: true }));
    }
    el.dispatchEvent(new FakeEvent('compositionend', { data: committed }));
}

const recordsOf = (parsed, t) => Array.from(parsed.records).filter(r => r.type === t);

// --- Tests -----------------------------------------------------------------

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// Baseline (regression guards for the consumer contract)

test('baseline: end-char hotstring expands and keeps the end char', () => {
    const { el, hm } = makeEnv();
    hm.add('::btw', 'by the way');
    type(el, 'btw ');
    assert.strictEqual(el.value, 'by the way ');
    assert.strictEqual(el.selectionStart, 11);
});

test('baseline: smart case conformity (sp / Sp / SP)', () => {
    const { el, hm } = makeEnv();
    hm.add('::sp', 'status post');
    type(el, 'sp Sp SP ');
    assert.strictEqual(el.value, 'status post Status post STATUS POST ');
});

test('baseline: reset() then clear() is safe back-to-back and on zero rules', () => {
    const { el, hm } = makeEnv();
    hm.reset(); hm.clear(); hm.reset(); hm.clear();
    hm.add(':*:ab', 'x');
    hm.reset(); hm.clear();
    type(el, 'ab');
    assert.strictEqual(el.value, 'ab');
});

// E-1 IME composition

test('E-1: pre-edit text of an IME composition does not fire a hotstring', () => {
    const { el, hm } = makeEnv();
    hm.add(':*:btw', 'by the way');
    // Pre-edit "b", "bt", "btw" then commit CJK text.
    compose(el, ['b', 'bt', 'btw'], '不提了');
    assert.strictEqual(el.value, '不提了');
    assert.strictEqual(el.setRangeTextCalls, 0, 'engine edited the text during composition');
});

test('E-1: pre-edit strings do not pollute the recognizer buffer', () => {
    const { el, hm } = makeEnv();
    compose(el, ['n', 'ni', 'nih', 'niha', 'nihao'], '你好');
    assert.strictEqual(hm.buffer, '你好');
});

test('E-1: committed CJK text counts as a word char before a trigger', () => {
    const { el, hm } = makeEnv();
    hm.add(':*:c5', 'C5 vertebra');
    compose(el, ['you'], '右');
    type(el, 'c5');
    assert.strictEqual(el.value, '右c5');
});

test('E-1: Backspace keydown during composition leaves the buffer alone', () => {
    const { el, hm } = makeEnv();
    type(el, 'ab');
    el.dispatchEvent(new FakeEvent('compositionstart', { data: '' }));
    keydown(el, 'Backspace', { isComposing: true, keyCode: 229 });
    assert.strictEqual(hm.buffer, 'ab');
});

test('E-1: IME commit during an async regex lock keeps both texts intact', async () => {
    const { el, hm } = makeEnv();
    hm.addRegex(/ab/, async () => { await new Promise(r => setTimeout(r, 20)); return 'X'; }, { async: true });
    type(el, 'ab');
    assert.strictEqual(hm.isBusy(), true);
    compose(el, ['n', 'ni'], '你');
    await new Promise(r => setTimeout(r, 80));
    assert.strictEqual(el.value, 'X你');
    assert.strictEqual(el.selectionStart, 2);
    assert.strictEqual(hm.isBusy(), false);
});

test('E-1: delayed send waits for an open composition', async () => {
    const { el, hm } = makeEnv();
    hm.add(':O*SEK5:zz', 'abc');
    type(el, 'zz');
    el.dispatchEvent(new FakeEvent('compositionstart', { data: '' }));
    await new Promise(r => setTimeout(r, 60));
    const during = el.value;
    el.dispatchEvent(new FakeEvent('compositionend', { data: '' }));
    await new Promise(r => setTimeout(r, 120));
    assert.ok(during.length < 3, `typed during composition: ${JSON.stringify(during)}`);
    assert.strictEqual(el.value, 'abc');
});

test('regex rule with a sync handler replaces in the same task', () => {
    const { el, hm } = makeEnv();
    hm.addRegex(/\b([ctls])(\d)(\d)(\W)/i, (m0, sg, a, b, end) => `${sg.toUpperCase()}${a}-${b}${end}`);
    type(el, 'at c56 ');
    assert.strictEqual(el.value, 'at C5-6 ');
    assert.strictEqual(hm.isBusy(), false);
});

test('async regex result is dropped when the text or the caret changed during the wait', async () => {
    const warn = console.warn; console.warn = () => {};
    try {
        let answer;
        const { hm, el } = makeEnv();
        hm.addRegex(/\bzz /, () => new Promise((r) => { answer = r; }), { async: true, blockInput: true });
        type(el, 'a zz ');
        el.value = 'other report';                       // other code replaces the text
        el.setSelectionRange(12, 12);
        answer('');                                      // '' would erase 3 chars
        await new Promise((r) => setTimeout(r, 10));
        assert.strictEqual(el.value, 'other report');
        const c = makeEnv();
        c.hm.addRegex(/\bzz /, () => new Promise((r) => { answer = r; }), { async: true, blockInput: true });
        type(c.el, 'a zz ');
        c.el.setSelectionRange(0, 0);                    // the caret did not come back
        answer('X');
        await new Promise((r) => setTimeout(r, 10));
        assert.strictEqual(c.el.value, 'a zz ');
        const ok = makeEnv();                            // unchanged: the result goes in
        ok.hm.addRegex(/\bzz /, () => new Promise((r) => { answer = r; }), { async: true, blockInput: true });
        type(ok.el, 'a zz ');
        answer('X');
        await new Promise((r) => setTimeout(r, 10));
        assert.strictEqual(ok.el.value, 'a X');
    } finally { console.warn = warn; }
});

test('regex rule that gives no replacement keeps the buffer for a later rule', () => {
    const { hm, el } = makeEnv();
    let noop = 0;
    hm.addRegex(/\b\//, () => { noop++; return undefined; });                // like XR lineTubes on "8/"
    hm.addRegex(/=([0-9+\-*/]+)=/, (m0, expr) => 'R:' + expr);
    type(el, '=8/2=');
    assert.strictEqual(noop, 1);
    assert.strictEqual(el.value, 'R:8/2');
    // A handler that edits the text itself still clears the buffer.
    const env = makeEnv();
    env.hm.addRegex(/\bq\//, function () { this.target.value = 'done'; this.target.setSelectionRange(4, 4); return undefined; });
    env.hm.addRegex(/done(\d)/, () => 'WRONG');
    type(env.el, 'q/');
    type(env.el, '1');
    assert.strictEqual(env.el.value, 'done1');
    // A handler that only moves the selection end: the buffer does not come back.
    const sel = makeEnv();
    sel.hm.addRegex(/\bs\//, function () { this.target.setSelectionRange(2, 5); return undefined; });
    sel.el.value = 'xyz';
    sel.el.setSelectionRange(0, 0);
    type(sel.el, 's/');
    assert.strictEqual(sel.hm.buffer, '');
    // The restored buffer is published to "buffer" listeners.
    const pub = makeEnv();
    const seen = [];
    pub.hm.addRegex(/\b\//, () => undefined);
    pub.hm.on('buffer', (e) => seen.push(e.buffer));
    type(pub.el, 'a8/');
    assert.strictEqual(seen[seen.length - 1], 'a8/');
});

test('host context: setContext replaces, reset() and clear() keep it', () => {
    const { el, hm } = makeEnv();
    assert.deepStrictEqual({ ...hm.getContext() }, {});
    const seen = [];
    hm.on('context', (e) => seen.push(e.context.modality));
    hm.setContext({ modality: 'CT', studyDescription: 'Brain CT', accessionNumber: '1' });
    hm.setContext({ modality: 'MR', studyDescription: 'Brain MRI' });
    assert.strictEqual(hm.getContext().accessionNumber, undefined);   // replaced, not merged
    assert.ok(Object.isFrozen(hm.getContext()));
    hm.reset(); hm.clear();
    assert.strictEqual(hm.getContext().modality, 'MR');
    assert.deepStrictEqual(seen, ['CT', 'MR']);
    hm.setContext();
    assert.deepStrictEqual({ ...hm.getContext() }, {});
    void el;
});

test('host context: function hotstring reads info.context at trigger time', () => {
    const { el, hm } = makeEnv();
    hm.add('::exam', (name, info) => `${info.context.modality || '?'} of ${info.context.studyDescription || '?'}`);
    type(el, 'exam ');
    hm.setContext({ modality: 'MR', studyDescription: 'brain' });
    type(el, 'exam ');
    assert.strictEqual(el.value, '? of ? MR of brain ');
});

test('host context: regex handler reads this.context', () => {
    const { el, hm } = makeEnv();
    hm.addRegex(/\bmod(\W)/, function (m0, end) { return (this.context.modality || 'none') + end; });
    hm.setContext({ modality: 'CT' });
    type(el, 'mod ');
    assert.strictEqual(el.value, 'CT ');
});

// E-2 buffer seed

test('E-2: buffer is seeded with real text before the caret, not Send tokens', () => {
    const { el, hm } = makeEnv();
    hm.add(':O*:lex0', 'right:{Enter}  -- x{Left 1}');
    type(el, 'lex0');
    assert.strictEqual(el.value, 'right:\n  -- x');
    assert.strictEqual(el.selectionStart, 12);
    assert.ok(!hm.buffer.includes('{'), `buffer has raw tokens: ${JSON.stringify(hm.buffer)}`);
    assert.strictEqual(hm.buffer, 'right:\n  -- ');
});

test('E-2: chained trigger across a replacement with tokens still works', () => {
    const { el, hm } = makeEnv();
    hm.add(':*:aa', 'foo{Space}b');
    hm.add(':*?:bc', 'X');
    type(el, 'aac');
    assert.strictEqual(el.value, 'foo X');
});

test('E-2: delayed send mode (SE + K) seeds the buffer the same way', async () => {
    const { el, hm } = makeEnv();
    hm.add(':O*SEK1:lex0', 'ab{Enter}c{Left 1}');
    type(el, 'lex0');
    await new Promise(r => setTimeout(r, 60));
    assert.strictEqual(el.value, 'ab\nc');
    assert.strictEqual(el.selectionStart, 3);
    assert.strictEqual(hm.buffer, 'ab\n');
    assert.strictEqual(hm.isBusy(), false);
});

// E-3 end char with B0

test('E-3: B0 hotstring does not type the end char a second time', () => {
    const { el, hm } = makeEnv();
    hm.add(':B0:<em>', '</em>{Left 5}');
    type(el, '<em> ');
    assert.strictEqual(el.value, '<em> </em>');
    assert.strictEqual(el.selectionStart, 5);
});

test('E-3: B0 without tokens keeps one end char, before the replacement', () => {
    const { el, hm } = makeEnv();
    hm.add(':B0:abc', 'def');
    type(el, 'abc ');
    assert.strictEqual(el.value, 'abc def');
});

// E-4 Tab

test('E-4: Shift+Tab is not trapped', () => {
    const { el } = makeEnv();
    type(el, 'ab');
    const e = keydown(el, 'Tab', { shiftKey: true });
    assert.strictEqual(e.defaultPrevented, false);
    assert.strictEqual(el.value, 'ab');
});

test('E-4: plain Tab is still captured by default and works as an end char', () => {
    const { el, hm } = makeEnv();
    hm.add('::btw', 'by the way');
    type(el, 'btw\t');
    assert.strictEqual(el.value, 'by the way\t');
});

test('E-4: Tab already claimed by another listener is left alone', () => {
    const { el } = makeEnv();
    type(el, 'ab');
    const e = new FakeEvent('keydown', { key: 'Tab', defaultPrevented: true });
    e.defaultPrevented = true;
    el.dispatchEvent(e);
    assert.strictEqual(el.value, 'ab');
});

test('E-4: captureTab "none" never traps Tab', () => {
    const { el } = makeEnv({ hmOptions: { captureTab: 'none' } });
    type(el, 'ab');
    const e = keydown(el, 'Tab');
    assert.strictEqual(e.defaultPrevented, false);
    assert.strictEqual(el.value, 'ab');
});

test('E-4: captureTab "all" keeps the old Shift+Tab behavior', () => {
    const { el } = makeEnv({ hmOptions: { captureTab: 'all' } });
    type(el, 'ab');
    const e = keydown(el, 'Tab', { shiftKey: true });
    assert.strictEqual(e.defaultPrevented, true);
    assert.strictEqual(el.value, 'ab\t');
});

// E-5 parser: stacked labels and v1 bodies

test('E-5: stacked labels share the replacement of the last label', () => {
    const { hm } = makeEnv();
    const hs = recordsOf(hm.parseAHK(':*:a::\n:*:b::hello'), 'hotstring');
    assert.strictEqual(hs.length, 2);
    assert.deepStrictEqual(hs.map(r => r.trigger), ['a', 'b']);
    assert.deepStrictEqual(hs.map(r => r.replacement), ['hello', 'hello']);
});

test('E-5: braceless v1 body becomes unsupported, never an empty replacement', () => {
    const { hm } = makeEnv();
    const parsed = hm.parseAHK('::qq::\nSend hi\nreturn\n::ok::fine');
    const hs = recordsOf(parsed, 'hotstring');
    assert.deepStrictEqual(hs.map(r => r.trigger), ['ok']);
    assert.strictEqual(recordsOf(parsed, 'unsupported').length, 1);
});

test('E-5: stacked labels over a v1 body are all unsupported', () => {
    const { hm } = makeEnv();
    const parsed = hm.parseAHK(':o*:hsm1::\n:o*:hsm2::\nnum := SubStr(A_ThisHotkey, 0, 1)\nreturn');
    assert.strictEqual(recordsOf(parsed, 'hotstring').length, 0);
    assert.strictEqual(recordsOf(parsed, 'unsupported').length, 2);
});

test('E-5: import() of a v1 body adds no text-deleting rule', () => {
    const { el, hm } = makeEnv();
    const result = hm.import('::qq::\nSend hi\nreturn');
    assert.strictEqual(result.added, 0);
    type(el, 'qq ');
    assert.strictEqual(el.value, 'qq ');
});

test('E-5: block comment between stacked labels does not break them', () => {
    const { hm } = makeEnv();
    const parsed = hm.parseAHK(':*:a::\n/*\n::old::x\n*/\n:*:b::hello\n::s::\n/* note */\n(\nline\n)');
    const hs = recordsOf(parsed, 'hotstring');
    assert.deepStrictEqual(hs.map(r => r.trigger), ['a', 'b', 's']);
    assert.deepStrictEqual(hs.map(r => r.replacement), ['hello', 'hello', 'line']);
    assert.strictEqual(recordsOf(parsed, 'unsupported').length, 0);
});

// E-6 block comments

test('E-6: hotstrings inside /* ... */ are not imported', () => {
    const { hm } = makeEnv();
    const hs = recordsOf(hm.parseAHK('/*\n::a::b\n*/\n::c::d'), 'hotstring');
    assert.deepStrictEqual(hs.map(r => r.trigger), ['c']);
});

// E-7 #Hotstring with a comma

test('E-7: "#Hotstring, C" sets default options', () => {
    const { hm } = makeEnv();
    const parsed = hm.parseAHK('#Hotstring, C\n::a::b');
    const hs = recordsOf(parsed, 'hotstring');
    assert.strictEqual(hs.length, 1);
    assert.ok(hs[0].options.includes('C'), `options: ${hs[0].options}`);
});

// E-8 C0

test('E-8: local C0 restores case conformity over a default C1', () => {
    const { el, hm } = makeEnv();
    hm.setDefaultOptions('C1');
    hm.add(':C0:btw', 'by the way');
    type(el, 'Btw ');
    assert.strictEqual(el.value, 'By the way ');
});

// E-9 native undo

test('E-9: focused target uses execCommand insertText, one undo step', () => {
    const { el, hm, execCalls } = makeEnv({ execCommand: true });
    hm.add('::btw', 'by the way');
    type(el, 'btw ');
    assert.strictEqual(el.value, 'by the way ');
    assert.strictEqual(el.setRangeTextCalls, 0, 'setRangeText clears native undo history');
    assert.deepStrictEqual(execCalls, [['insertText', 'by the way ']]);
});

test('E-9: unfocused target falls back to setRangeText', () => {
    const { el, hm, sandbox } = makeEnv({ execCommand: true });
    sandbox.document.activeElement = null;
    hm.add('::btw', 'by the way');
    type(el, 'btw ');
    assert.strictEqual(el.value, 'by the way ');
});

test('E-9: native path keeps cursor tokens and the buffer correct', () => {
    const { el, hm } = makeEnv({ execCommand: true });
    hm.add(':O*:lex0', 'right:{Enter}  -- x{Left 1}');
    type(el, 'lex0');
    assert.strictEqual(el.value, 'right:\n  -- x');
    assert.strictEqual(el.selectionStart, 12);
    assert.strictEqual(hm.buffer, 'right:\n  -- ');
});

test('E-9: Tab insertion on the native path adds one tab only', () => {
    const { el, hm } = makeEnv({ execCommand: true });
    hm.add('::btw', 'by the way');
    type(el, 'btw\t');
    assert.strictEqual(el.value, 'by the way\t');
});

// Function hotstrings that return text (v1.8)

test('function hotstring: a returned string is inserted, end char kept', () => {
    const { el, hm } = makeEnv();
    const events = [];
    hm.on('replace', (p) => events.push(p.text));
    hm.add('::now', () => 'today{Left 2}');
    type(el, 'now ');
    assert.strictEqual(el.value, 'tod ay');
    assert.deepStrictEqual(events, ['today{Left 2} ']);
});

test('function hotstring: returned text gets smart case like a string rule', () => {
    const { el, hm } = makeEnv();
    hm.add('::ab', () => 'some text');
    hm.add(':C1:cd', () => 'other');
    type(el, 'ab Ab AB CD ');
    assert.strictEqual(el.value, 'some text Some text SOME TEXT other ');
});

test('function hotstring: O omits the end char, T keeps braces literal', () => {
    const { el, hm } = makeEnv();
    hm.add(':OT:lit', () => 'a{Left 1}');
    type(el, 'lit ');
    assert.strictEqual(el.value, 'a{Left 1}');
});

test('function hotstring: no return value still inserts nothing', () => {
    const { el, hm } = makeEnv();
    let called = 0;
    hm.add('::side', () => { called++; });
    type(el, 'side ');
    assert.strictEqual(called, 1);
    assert.strictEqual(el.value, '');
});

// E-10 clear() and directive state

test('E-10: clear() keeps directive state by default (back-compat)', () => {
    const { hm } = makeEnv();
    hm.setEndChars(' ');
    hm.setDefaultOptions('C');
    hm.clear();
    assert.strictEqual(hm.endCharsString, ' ');
    assert.strictEqual(hm.defaultOptions, 'C');
});

test('E-10: clear({ resetDirectives: true }) restores directive defaults', () => {
    const { hm } = makeEnv();
    const defaultEndChars = hm.endCharsString;
    hm.setEndChars(' ');
    hm.setDefaultOptions('C');
    hm.setNoMouse(true);
    hm.setHotIf(() => false);
    hm.clear({ resetDirectives: true });
    assert.strictEqual(hm.endCharsString, defaultEndChars);
    assert.strictEqual(hm.defaultOptions, '');
    assert.strictEqual(hm.resetOnMouse, true);
    assert.strictEqual(hm.currentHotIf, null);
});

// E-12 (reduced scope): isBusy() and the 'replace' event

test('E-12: isBusy() is false when idle and true inside a replacement', () => {
    const { el, hm } = makeEnv();
    assert.strictEqual(typeof hm.isBusy, 'function');
    assert.strictEqual(hm.isBusy(), false);
    let busyDuringInput = null;
    el.addEventListener('input', () => { if (hm.isReplacing) busyDuringInput = hm.isBusy(); });
    hm.add('::btw', 'by the way');
    type(el, 'btw ');
    assert.strictEqual(busyDuringInput, true);
    assert.strictEqual(hm.isBusy(), false);
});

test("E-12: on('replace') fires once per expansion with the definition", () => {
    const { el, hm } = makeEnv();
    const events = [];
    hm.on('replace', (p) => events.push(p));
    hm.add('::btw', 'by the way');
    type(el, 'btw ');
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].definition, '::btw');
    assert.strictEqual(events[0].endChar, ' ');
});

test('E-13: pause() stops the recognizer; resume() clears the buffer', () => {
    const { el, hm } = makeEnv();
    hm.add('::btw', 'by the way');
    hm.add(':*:qq', 'QUICK');
    type(el, 'bt');
    hm.pause();
    assert.strictEqual(hm.buffer, '');
    type(el, 'w qq ');                                   // no rule fires, no buffer
    assert.strictEqual(el.value, 'btw qq ');
    assert.strictEqual(hm.buffer, '');
    assert.strictEqual(hm.wouldTrigger(' '), false);
    hm.typeText('qq');                                   // typeText types, fires nothing
    assert.strictEqual(el.value, 'btw qq qq');
    hm.reset(); hm.clear();
    assert.strictEqual(hm.isPaused, true);               // reset()/clear() keep the pause
    hm.add('::btw', 'by the way');
    type(el, ' btw');
    hm.resume();
    assert.strictEqual(hm.buffer, '');                   // keys typed in the pause never count
    type(el, ' ');
    assert.strictEqual(el.value, 'btw qq qq btw ');
    type(el, 'btw ');
    assert.ok(el.value.endsWith('by the way '));
});

test('E-14: listRules() lists rules as plain objects with label, example and meta', () => {
    const { hm } = makeEnv();
    hm.add(':*C:Abc', 'alpha', { label: 'A rule', meta: { category: 'xr' } });
    hm.add('::fn', () => 'x');
    hm.addRegex(/(\d+)p$/, (m) => m[1], { label: 'pages', example: '12p' });
    hm.setEnabled('::fn', false);
    const rules = hm.listRules();
    const abc = rules.find((r) => r.definition === ':*C:Abc');
    assert.strictEqual(abc.kind, 'text');
    assert.strictEqual(abc.trigger, 'Abc');
    assert.strictEqual(abc.replacement, 'alpha');
    assert.strictEqual(abc.options.fireImmediately, true);
    assert.strictEqual(abc.options.caseSensitive, true);
    assert.strictEqual(abc.label, 'A rule');
    assert.strictEqual(JSON.stringify(abc.meta), '{"category":"xr"}');
    assert.strictEqual(abc.active, true);
    const fn = rules.find((r) => r.definition === '::fn');
    assert.strictEqual(fn.kind, 'function');
    assert.strictEqual(fn.replacement, null);
    assert.strictEqual(fn.enabled, false);
    assert.strictEqual(fn.active, false);
    const rx = rules.find((r) => r.kind === 'regex');
    assert.strictEqual(rx.trigger, '(\\d+)p$');
    assert.strictEqual(rx.example, '12p');
    assert.strictEqual(rx.label, 'pages');
    assert.strictEqual(rx.meta, null);
    abc.replacement = 'changed';
    abc.meta.category = 'ct';
    const again = hm.listRules().find((r) => r.definition === ':*C:Abc');
    assert.strictEqual(again.replacement, 'alpha');
    assert.strictEqual(JSON.stringify(again.meta), '{"category":"xr"}');
});

// --- Runner ----------------------------------------------------------------

(async () => {
    let failed = 0;
    for (const t of tests) {
        try {
            await t.fn();
            console.log(`ok   ${t.name}`);
        } catch (e) {
            failed++;
            const msg = String(e && e.message || e).split('\n').slice(0, 6).join('\n     ');
            console.log(`FAIL ${t.name}\n     ${msg}`);
        }
    }
    console.log(`\n${tests.length - failed}/${tests.length} passed`);
    process.exit(failed ? 1 : 0);
})();
