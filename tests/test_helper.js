#!/usr/bin/env node
/**
 * Tests for hotstring-helper.js (HotstringHelper) on the real engine.
 *
 *   node tests/test_helper.js
 *
 * The fake textarea runs capture listeners before the others, as a browser
 * does at the target. No DOM: the helper keeps its state without an overlay.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const ENGINE = fs.readFileSync(path.join(ROOT, 'hotstring.js'), 'utf8');
const HELPER = fs.readFileSync(path.join(ROOT, 'hotstring-helper.js'), 'utf8');
const HOTKEY = fs.readFileSync(path.join(ROOT, 'hotkey.js'), 'utf8');

class FakeEvent {
    constructor(type, init = {}) { this.type = type; this.defaultPrevented = false; Object.assign(this, init); }
    preventDefault() { this.defaultPrevented = true; }
    stopPropagation() { this.propagationStopped = true; }
    stopImmediatePropagation() { this.immediateStopped = true; }
}
class FakeTextarea {
    constructor() { this.value = ''; this.selectionStart = 0; this.selectionEnd = 0; this._l = []; }
    addEventListener(type, fn, capture) { this._l.push({ type, fn, capture: !!(capture === true || (capture && capture.capture)) }); }
    removeEventListener(type, fn) { this._l = this._l.filter((l) => !(l.type === type && l.fn === fn)); }
    dispatchEvent(e) {
        const list = this._l.filter((l) => l.type === e.type);
        for (const l of list.filter((x) => x.capture).concat(list.filter((x) => !x.capture))) {
            l.fn(e);
            if (e.immediateStopped) break;
        }
        return !e.defaultPrevented;
    }
    setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; }
    setRangeText(text, start, end) {
        this.value = this.value.slice(0, start) + text + this.value.slice(end);
        this.selectionStart = this.selectionEnd = start + text.length;
    }
}

function makeEnv(rules, helperOptions = {}, setup = null) {
    const sandbox = { console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, Promise, Event: FakeEvent };
    vm.createContext(sandbox);
    vm.runInContext(ENGINE, sandbox, { filename: 'hotstring.js' });
    vm.runInContext(HOTKEY, sandbox, { filename: 'hotkey.js' });
    vm.runInContext(HELPER, sandbox, { filename: 'hotstring-helper.js' });
    const el = new FakeTextarea();
    const hm = new sandbox.HotstringManager(el);
    for (const [def, rep, opts] of rules || []) {
        if (def instanceof RegExp) hm.addRegex(def, rep, opts || {});
        else hm.add(def, rep, opts || {});
    }
    // A host hotkey manager made before the helper (as in a host app).
    const extra = setup ? setup(sandbox, el, hm) : {};
    const helper = new sandbox.HotstringHelper(el, Object.assign({ hotstrings: hm, delay: 0, postDelay: 15 }, extra.helperOptions || {}, helperOptions));
    return Object.assign({ el, hm, helper, sandbox }, extra);
}

const CODES = { ' ': 'Space' };
function codeOf(key) {
    if (/^[a-z]$/i.test(key)) return 'Key' + key.toUpperCase();
    if (/^\d$/.test(key)) return 'Digit' + key;
    return CODES[key] || key;
}
function keydown(el, key, init = {}) {
    const e = new FakeEvent('keydown', Object.assign({ key, code: codeOf(key), ctrlKey: false, altKey: false, metaKey: false, shiftKey: false }, init));
    el.dispatchEvent(e);
    return e;
}
/** Type keys; '\b' is Backspace. */
function type(el, text) {
    for (const ch of text) {
        if (ch === '\b') {
            const kd = keydown(el, 'Backspace');
            if (kd.defaultPrevented) continue;
            const s = el.selectionStart;
            el.value = el.value.slice(0, s - 1) + el.value.slice(s);
            el.selectionStart = el.selectionEnd = s - 1;
            el.dispatchEvent(new FakeEvent('input', { inputType: 'deleteContentBackward', data: null }));
            continue;
        }
        const key = ch === '\n' ? 'Enter' : ch;
        const kd = keydown(el, key);
        if (kd.defaultPrevented) continue;
        const s = el.selectionStart;
        el.value = el.value.slice(0, s) + ch + el.value.slice(el.selectionEnd);
        el.selectionStart = el.selectionEnd = s + 1;
        el.dispatchEvent(new FakeEvent('input', ch === '\n'
            ? { inputType: 'insertLineBreak', data: null } : { inputType: 'insertText', data: ch }));
    }
}
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const caretText = (el) => el.value.slice(0, el.selectionStart) + '|' + el.value.slice(el.selectionStart);

const RULES = [
    ['::fx', 'fracture'],
    ['::fxr', 'fractures of ribs'],
    ['::ofx', 'old fracture'],
    ['::pha', 'phalanx'],
    ['::brx', 'Bone ({Left}x'],              // send keys: fired through the manager
];

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('static helpers: query pattern, tiers, rule text, chord', () => {
    const { sandbox } = makeEnv([]);
    const H = sandbox.HotstringHelper;
    const rule = (replacement, trigger = 't') => ({ kind: 'text', trigger, replacement, options: {} });
    const tier = (r, q) => H.matchTier(r, H.queryPattern(q), q);
    assert.strictEqual(tier(rule('fracture'), 'fracture'), 0);
    assert.strictEqual(tier(rule('anything', 'fx'), 'fx'), 0);           // the trigger itself
    assert.strictEqual(tier(rule('fracture of rib'), 'frac'), 1);
    assert.strictEqual(tier(rule('old rib fracture'), 'rib'), 2);
    assert.strictEqual(tier(rule('old fractures'), 'fracture'), 3);
    assert.strictEqual(tier(rule('a microfracture'), 'fracture'), 4);
    assert.strictEqual(tier(rule('microfractures'), 'fracture'), 5);
    assert.strictEqual(tier(rule('nothing'), 'fracture'), -1);
    assert.strictEqual(tier(rule('fracture'), 'fr?cture'), 0);
    assert.strictEqual(tier(rule('compression fracture'), 'comp*ure'), 0);
    assert.strictEqual(tier(rule('a.b (c)'), 'a.b'), 1);                 // regex characters are literal
    assert.strictEqual(H.ruleText(rule('line{Enter}next{Left 2}{!}')), 'line\nnext!');
    assert.strictEqual(H.ruleText({ kind: 'text', replacement: '{x}', options: { rawMode: true } }), '{x}');
    assert.deepStrictEqual(Object.assign({}, H.parseChord('Alt+F')), { alt: true, ctrl: false, shift: false, meta: false, code: 'KeyF', key: '' });
    assert.strictEqual(H.parseChord(''), null);
});

test('preSearch: ;query shows rows after 3 letters; a digit picks; the query fires no rule', async () => {
    const { el, hm, helper } = makeEnv(RULES.concat([[':*:fra', 'XYZ']]));   // must not fire on the query
    type(el, 'Rib ;fr');
    await tick();
    assert.ok(helper.isOpen());
    assert.strictEqual(helper.getState().visible, false);                // fewer than 3 letters
    type(el, 'a');
    assert.strictEqual(el.value, 'Rib ;fra');                            // ":*:fra" did not fire
    assert.strictEqual(hm.isPaused, true);
    await tick();
    const st = helper.getState();
    assert.strictEqual(st.visible, true);
    // The trigger "fra" is an exact match; then shorter text first.
    assert.deepStrictEqual(Array.from(st.results, (r) => r.rule.trigger), ['fra', 'fx', 'fxr', 'ofx']);
    type(el, '3');
    assert.strictEqual(caretText(el), 'Rib fractures of ribs|');
    assert.strictEqual(helper.isOpen(), false);
    assert.strictEqual(hm.isPaused, false);
    assert.strictEqual(hm.buffer, '');                                   // query and key never reach the buffer
    type(el, ' pha ');
    assert.strictEqual(el.value, 'Rib fractures of ribs phalanx ');
});

test('preSearch: Space picks row 1 and types a space; Shift+digit gives a capital', async () => {
    const { el, helper } = makeEnv(RULES);
    type(el, ';fra');
    await tick();
    type(el, ' ');
    assert.strictEqual(caretText(el), 'fracture |');
    el.value = ''; el.selectionStart = el.selectionEnd = 0;
    type(el, ';fra');
    await tick();
    const e = keydown(el, '#', { code: 'Digit3', shiftKey: true });
    assert.ok(e.defaultPrevented);
    assert.strictEqual(caretText(el), 'Old fracture|');
    assert.strictEqual(helper.isOpen(), false);
});

test('preSearch: Esc keeps the query without ";"; other keys close and keep the text', async () => {
    const { el, hm, helper } = makeEnv(RULES);
    type(el, 'x ;frac');
    await tick();
    const e = keydown(el, 'Escape');
    assert.ok(e.defaultPrevented);
    assert.strictEqual(caretText(el), 'x frac|');
    assert.strictEqual(helper.isOpen(), false);
    assert.strictEqual(hm.isPaused, false);
    // A non-word key ends the search; the text stays, the buffer is new.
    el.value = ''; el.selectionStart = el.selectionEnd = 0;
    type(el, ';fxx.');
    assert.strictEqual(helper.isOpen(), false);
    assert.strictEqual(el.value, ';fxx.');
    type(el, ' fx ');
    assert.strictEqual(el.value, ';fxx. fracture ');
    // Backspace edits the query; an empty query ends the search.
    el.value = ''; el.selectionStart = el.selectionEnd = 0;
    type(el, ';pha\b');
    assert.strictEqual(helper.getState().query, 'ph');
    type(el, '\b\b');
    assert.strictEqual(helper.isOpen(), false);
    assert.strictEqual(el.value, ';');
});

test('preSearch: a ";" end character still fires its rule, then the search starts', async () => {
    const { el, hm, helper } = makeEnv(RULES);
    hm.setEndChars(' ;.\n');
    type(el, 'pha;');
    assert.strictEqual(el.value, 'phalanx;');
    assert.ok(helper.isOpen());
    type(el, 'rib');
    await tick();
    type(el, '1');
    assert.strictEqual(caretText(el), 'phalanxfractures of ribs|');
});

test('postSearch: word + "\'" + pause opens; a key in the pause cancels; Esc drops the mark', async () => {
    const { el, helper } = makeEnv(RULES);
    type(el, "patient's");
    await tick(30);
    assert.strictEqual(helper.isOpen(), false);
    assert.strictEqual(el.value, "patient's");
    el.value = 'Old '; el.selectionStart = el.selectionEnd = 4;
    type(el, "frac'");
    await tick(30);
    assert.ok(helper.isOpen());
    assert.strictEqual(helper.getState().mode, 'post');
    assert.strictEqual(helper.getState().visible, true);
    type(el, '1');
    assert.strictEqual(caretText(el), 'Old fracture|');
    type(el, " frac'");
    await tick(30);
    keydown(el, 'Escape');
    assert.strictEqual(caretText(el), 'Old fracture frac|');
});

test('keywordSearch: Alt+F on a selection; the row replaces the selection', async () => {
    const { el, hm, helper } = makeEnv(RULES);
    el.value = 'see rib here'; el.setSelectionRange(4, 7);
    const e = keydown(el, 'ƒ', { code: 'KeyF', altKey: true });
    assert.ok(e.defaultPrevented);
    assert.strictEqual(helper.getState().mode, 'keyword');
    assert.deepStrictEqual(Array.from(helper.getState().results, (r) => r.rule.trigger), ['fxr']);
    type(el, '1');
    assert.strictEqual(caretText(el), 'see fractures of ribs| here');
    assert.strictEqual(hm.isPaused, false);
    el.setSelectionRange(0, 0);
    assert.strictEqual(keydown(el, 'ƒ', { code: 'KeyF', altKey: true }).defaultPrevented, false);   // no selection
});

test('rules that run code: the trigger is typed, so the manager fires the rule', async () => {
    const { el, hm } = makeEnv(RULES.concat([
        ['::dt', () => 'DATE', { label: 'today date' }],
        [/(\d+)p$/, (all, n) => 'page ' + n, { label: 'page number', example: '12p' }],
    ]));
    type(el, ';Bone');
    await tick();
    type(el, '1');
    const direct = makeEnv(RULES);                                       // as if "brx " was typed
    type(direct.el, 'brx ');
    assert.strictEqual(caretText(el), caretText(direct.el));
    assert.ok(el.value.startsWith('Bone '));
    el.value = ''; el.selectionStart = el.selectionEnd = 0; hm.reset();
    type(el, ';today');
    await tick();
    type(el, '1');
    assert.strictEqual(caretText(el), 'DATE |');
    el.value = ''; el.selectionStart = el.selectionEnd = 0; hm.reset();
    type(el, ';page');
    await tick();
    type(el, '1');
    await tick();
    assert.strictEqual(caretText(el), 'page 12|');
});

test('sources: active first, a trigger once, code from another source is preview only', async () => {
    const { el, hm, helper } = makeEnv(RULES);
    const other = [
        { kind: 'text', definition: '::fx', trigger: 'fx', replacement: 'other fracture', options: {} },
        { kind: 'text', definition: '::ofrac', trigger: 'ofrac', replacement: 'other fracture text', options: {} },
        { kind: 'function', definition: '::zz', trigger: 'zz', replacement: null, label: 'fracture code', options: {} },
    ];
    helper.setSources(() => [
        { name: 'CT', rules: other, active: false },
        { name: 'XR', rules: hm.listRules(), active: true },
    ]);
    type(el, ';fracture');
    await tick();
    const st = helper.getState();
    assert.deepStrictEqual(Array.from(st.results, (r) => r.source.name + ':' + r.rule.trigger),
        ['XR:fx', 'XR:fxr', 'XR:ofx', 'CT:zz', 'CT:ofrac']);
    type(el, '4');                                                       // code from CT: preview only
    assert.ok(helper.isOpen());
    assert.ok(/Preview only/.test(helper.getState().message));
    type(el, '5');                                                       // plain text from CT: inserted
    assert.strictEqual(caretText(el), 'other fracture text|');
});

test('pages: PageDown and a digit on page 2; destroy() resumes the manager', async () => {
    const rules = [];
    for (let i = 0; i < 12; i++) rules.push(['::r' + i, 'rib item ' + i]);
    const { el, hm, helper } = makeEnv(rules);
    type(el, ';rib');
    await tick();
    assert.strictEqual(helper.getState().pages, 2);
    assert.ok(keydown(el, 'PageDown').defaultPrevented);
    assert.strictEqual(helper.getState().page, 2);
    type(el, '2');
    assert.strictEqual(el.value, 'rib item 11');
    type(el, ' ;rib');
    assert.strictEqual(hm.isPaused, true);
    helper.destroy();
    assert.strictEqual(hm.isPaused, false);
});

test('hotkeys mode: the helper keys come before host hotkeys; untaken keys go on to them', async () => {
    const calls = [];
    const { el, hm, helper, hk } = makeEnv(RULES, {}, (sandbox, el, hm) => {
        const hk = new sandbox.HotkeyManager(el, { hotstrings: hm });
        hk.add('!f', () => { calls.push('jump f'); });           // host: Alt+F = jump to an "f" line
        hk.add('PgDn', () => { calls.push('page key'); }, { when: () => true });   // host: PageDown with a context (editor lineKeys)
        hk.add('Esc', () => { calls.push('host esc'); });
        return { hk };          // no hotkeys option: the helper finds hk on the target
    });
    // Alt+F without a selection: the host hotkey runs
    el.value = 'see rib here'; el.setSelectionRange(2, 2);
    assert.ok(keydown(el, 'ƒ', { code: 'KeyF', altKey: true }).defaultPrevented);
    assert.deepStrictEqual(calls, ['jump f']);
    assert.strictEqual(helper.isOpen(), false);
    // Alt+F with a selection: only the helper
    el.setSelectionRange(4, 7);
    const e = keydown(el, 'ƒ', { code: 'KeyF', altKey: true });
    assert.ok(e.defaultPrevented);
    assert.deepStrictEqual(calls, ['jump f']);
    assert.strictEqual(helper.getState().mode, 'keyword');
    // PageDown while the overlay is open: the helper; Esc: the helper
    keydown(el, 'PageDown');
    assert.deepStrictEqual(calls, ['jump f']);
    keydown(el, 'Escape');
    assert.deepStrictEqual(calls, ['jump f']);
    assert.strictEqual(helper.isOpen(), false);
    assert.strictEqual(hm.isPaused, false);
    // Closed: PageDown and Esc go to the host again
    keydown(el, 'PageDown');
    keydown(el, 'Escape');
    assert.deepStrictEqual(calls, ['jump f', 'page key', 'host esc']);
    // preSearch picks through the hotkey manager: digit, Shift+digit
    el.value = ''; el.setSelectionRange(0, 0);
    type(el, ';fra');
    await tick();
    type(el, '1');
    assert.strictEqual(caretText(el), 'fracture|');
    type(el, ' ;fra');
    await tick();
    assert.ok(keydown(el, '@', { code: 'Digit2', shiftKey: true }).defaultPrevented);
    assert.strictEqual(caretText(el), 'fracture Fractures of ribs|');
    // A digit before the overlay shows ends the search and is typed
    type(el, ' ;fr1');
    assert.strictEqual(helper.isOpen(), false);
    assert.ok(el.value.endsWith(';fr1'));
    // destroy() removes the helper hotkeys
    helper.destroy();
    el.value = 'see rib'; el.setSelectionRange(4, 7);
    keydown(el, 'ƒ', { code: 'KeyF', altKey: true });
    assert.deepStrictEqual(calls, ['jump f', 'page key', 'host esc', 'jump f']);
    assert.ok(hk.list().every((h) => h.description !== 'Hotstring Helper'));
});

test('own listener: a key it takes is blocked (preventDefault and stopPropagation)', async () => {
    const { el } = makeEnv(RULES);
    type(el, ';fra');
    await tick();
    let stopped = false;
    const e = new FakeEvent('keydown', { key: 'PageDown', code: 'PageDown', ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, stopPropagation() { stopped = true; } });
    el.dispatchEvent(e);
    assert.ok(e.defaultPrevented && stopped);
    const esc = new FakeEvent('keydown', { key: 'Escape', code: 'Escape', ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, stopPropagation() {} });
    el.dispatchEvent(esc);
    assert.ok(esc.defaultPrevented);
    // Ctrl+; does not start a search
    el.value = ''; el.setSelectionRange(0, 0);
    keydown(el, ';', { code: 'Semicolon', ctrlKey: true });
    el.value = ';'; el.setSelectionRange(1, 1);
    el.dispatchEvent(new FakeEvent('input', { inputType: 'insertText', data: ';' }));
    type(el, 'fra');
    assert.strictEqual(el.value, ';fra');
});

test('review fixes: own pause kept, Space with no row, trimmed keyword range, IME input', async () => {
    const { el, hm, helper } = makeEnv(RULES);
    // A pause of other code stays after the search
    hm.pause();
    type(el, ';fra');
    await tick();
    assert.strictEqual(helper.isOpen(), true);
    keydown(el, 'Escape');
    assert.strictEqual(helper.isOpen(), false);
    assert.strictEqual(hm.isPaused, true);
    hm.resume();
    // Space with no row: the search ends and the space is typed
    el.value = ''; el.setSelectionRange(0, 0);
    type(el, ';zzzq');
    await tick();
    type(el, ' ');
    assert.strictEqual(helper.isOpen(), false);
    assert.strictEqual(el.value, ';zzzq ');
    assert.strictEqual(hm.isPaused, false);
    // Keyword search on " fra " keeps the spaces around it
    el.value = 'see fra here'; el.setSelectionRange(3, 8);
    keydown(el, 'ƒ', { code: 'KeyF', altKey: true });
    assert.strictEqual(helper.getState().query, 'fra');
    keydown(el, '1');
    assert.strictEqual(el.value, 'see fracture here');
    // IME pre-edit text does not start a search
    el.value = "air'"; el.setSelectionRange(4, 4);
    el.dispatchEvent(new FakeEvent('input', { inputType: 'insertCompositionText', data: "'", isComposing: true }));
    await tick(30);
    assert.strictEqual(helper.isOpen(), false);
    assert.strictEqual(hm.isPaused, false);
});

test('hotkeys mode: the keyword chord with no selection ends an open search; a Ctrl chord works', async () => {
    const calls = [];
    const { el, hm, helper } = makeEnv(RULES, { keywordSearch: 'Ctrl+K' }, (sandbox, el, hm) => {
        const hk = new sandbox.HotkeyManager(el, { hotstrings: hm });
        hk.add('^k', () => { calls.push('host'); });
        return { hk };
    });
    el.value = 'see fra'; el.setSelectionRange(4, 7);
    keydown(el, 'k', { code: 'KeyK', ctrlKey: true });
    assert.strictEqual(helper.getState().mode, 'keyword');
    assert.deepStrictEqual(calls, []);
    el.setSelectionRange(7, 7);
    keydown(el, 'k', { code: 'KeyK', ctrlKey: true });
    assert.strictEqual(helper.isOpen(), false);
    assert.strictEqual(hm.isPaused, false);
    assert.deepStrictEqual(calls, ['host']);
});

test('a HotkeyManager made after the helper never gets the keys the helper takes', async () => {
    const calls = [];
    const { el, sandbox, hm, helper } = makeEnv(RULES);
    const hk = new sandbox.HotkeyManager(el, { hotstrings: hm });
    hk.add('!f', () => { calls.push('jump f'); });
    hk.add('PgDn', () => { calls.push('page key'); });
    el.value = 'see fra'; el.setSelectionRange(4, 7);
    keydown(el, 'ƒ', { code: 'KeyF', altKey: true });
    assert.strictEqual(helper.getState().mode, 'keyword');
    keydown(el, 'PageDown');
    assert.deepStrictEqual(calls, []);
    keydown(el, 'Escape');
    el.setSelectionRange(7, 7);
    keydown(el, 'ƒ', { code: 'KeyF', altKey: true });
    keydown(el, 'PageDown');
    assert.deepStrictEqual(calls, ['jump f', 'page key']);
});

test('hotkeys mode: a Meta keyword chord stays on the own listener', async () => {
    const { el, helper } = makeEnv(RULES, { keywordSearch: 'Meta+K' }, (sandbox, el, hm) => {
        const hk = new sandbox.HotkeyManager(el, { hotstrings: hm });
        hk.add('!f', () => {});
        return { hk };
    });
    el.value = 'see fra'; el.setSelectionRange(4, 7);
    const e = keydown(el, 'k', { code: 'KeyK', metaKey: true });
    assert.strictEqual(helper.getState().mode, 'keyword');
    assert.ok(e.defaultPrevented);
    el.setSelectionRange(7, 7);
    keydown(el, 'k', { code: 'KeyK', metaKey: true });
    assert.strictEqual(helper.isOpen(), false);
});

test('hotkeys mode: a routed key the helper takes never reaches a later listener', async () => {
    const seen = [];
    const { el } = makeEnv(RULES, {}, (sandbox, el, hm) => {
        const hk = new sandbox.HotkeyManager(el, { hotstrings: hm });
        hk.add('!f', () => {});
        return { hk };
    });
    el.addEventListener('keydown', (e) => seen.push(e.key), true);     // page code added later
    el.value = 'see fra'; el.setSelectionRange(4, 7);
    keydown(el, 'ƒ', { code: 'KeyF', altKey: true });
    keydown(el, 'PageDown');
    keydown(el, 'Escape');
    assert.deepStrictEqual(seen, []);
    el.setSelectionRange(4, 7);
    keydown(el, 'ƒ', { code: 'KeyF', altKey: true });
    keydown(el, '1');
    assert.strictEqual(el.value, 'see fracture');
    assert.deepStrictEqual(seen, []);
    keydown(el, 'x');
    assert.deepStrictEqual(seen, ['x']);
});

test('hotkeys mode: a real Meta chord goes before a host #k when # means Meta', async () => {
    const calls = [];
    const { el, helper } = makeEnv(RULES, { keywordSearch: 'Meta+K' }, (sandbox, el, hm) => {
        const hk = new sandbox.HotkeyManager(el, { hotstrings: hm, metaAs: 'meta' });
        hk.add('#k', () => { calls.push('host'); });
        return { hk };
    });
    el.value = 'see fra'; el.setSelectionRange(4, 7);
    keydown(el, 'k', { code: 'KeyK', metaKey: true });
    assert.strictEqual(helper.getState().mode, 'keyword');
    assert.deepStrictEqual(calls, []);
    el.setSelectionRange(7, 7);
    keydown(el, 'k', { code: 'KeyK', metaKey: true });
    assert.strictEqual(helper.isOpen(), false);
    assert.deepStrictEqual(calls, ['host']);
});

test('hotkeys mode: the own listener takes the keys again after hk.destroy() or hk.clear()', async () => {
    for (const how of ['destroy', 'clear']) {
        const { el, hm, helper, hk } = makeEnv(RULES, {}, (sandbox, el, hm) => {
            const hk = new sandbox.HotkeyManager(el, { hotstrings: hm });
            return { hk };
        });
        type(el, ';fra');
        await tick();
        assert.strictEqual(helper.isOpen(), true, how);
        hk[how]();
        assert.ok(keydown(el, 'Escape').defaultPrevented, how);
        assert.strictEqual(helper.isOpen(), false, how);
        assert.strictEqual(hm.isPaused, false, how);
        type(el, ' ;fra');
        await tick();
        keydown(el, '1');
        assert.ok(el.value.endsWith(' fracture'), how + ': ' + el.value);
    }
});

test('hotkeys mode: a key with no matching helper hotkey (Numpad1, a removed chord) goes to the own listener', async () => {
    const { el, hm, helper, hk } = makeEnv(RULES, {}, (sandbox, el, hm) => ({ hk: new sandbox.HotkeyManager(el, { hotstrings: hm }) }));
    type(el, ';fra');
    await tick();
    assert.ok(keydown(el, '1', { code: 'Numpad1' }).defaultPrevented);
    assert.strictEqual(el.value, 'fracture');
    assert.strictEqual(hm.isPaused, false);
    // One helper chord removed: that key falls back, the others still go through hk
    assert.strictEqual(hk.remove('Esc', hk.hotkeys.find((h) => h.definition === 'Esc').when), 1);
    type(el, ' ;fra');
    await tick();
    assert.ok(keydown(el, 'Escape').defaultPrevented);
    assert.strictEqual(helper.isOpen(), false);
    assert.strictEqual(hm.isPaused, false);
});

test('hotkeys mode: a key a host hotkey already took is not taken again by the helper', async () => {
    const calls = [];
    const { el, hm, helper } = makeEnv(RULES, {}, (sandbox, el, hm) => {
        const hk = new sandbox.HotkeyManager(el, { hotstrings: hm });
        hk.add('Numpad1', () => { calls.push('host numpad1'); });
        return { hk };
    });
    type(el, ';fra');
    await tick();
    keydown(el, '1', { code: 'Numpad1' });
    assert.deepStrictEqual(calls, ['host numpad1']);
    assert.strictEqual(el.value, ';fra');
    assert.strictEqual(helper.isOpen(), false);
    assert.strictEqual(hm.isPaused, false);
});

test('hotkeys mode: a key that a listener before the manager blocked is not taken by a routed hotkey', async () => {
    const { el, hm, helper } = makeEnv(RULES, {}, (sandbox, el, hm) => {
        el.addEventListener('keydown', (e) => { if (e.key === 'PageDown') e.preventDefault(); }, true);
        return { hk: new sandbox.HotkeyManager(el, { hotstrings: hm }) };
    });
    type(el, ';fra');
    await tick();
    const page = helper.getState().page;
    keydown(el, 'PageDown');
    assert.strictEqual(helper.isOpen(), false);
    assert.strictEqual(hm.isPaused, false);
    assert.strictEqual(page, 1);
});

(async () => {
    let failed = 0;
    for (const t of tests) {
        try { await t.fn(); console.log(`ok   ${t.name}`); }
        catch (e) { failed++; console.log(`FAIL ${t.name}\n     ${String(e && e.message || e).split('\n').slice(0, 8).join('\n     ')}`); }
    }
    console.log(`\n${tests.length - failed}/${tests.length} passed`);
    process.exit(failed ? 1 : 0);
})();
