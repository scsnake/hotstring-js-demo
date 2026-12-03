#!/usr/bin/env node
/**
 * Tests for hotkey.js (HotkeyManager).
 *
 *   node tests/test_hotkey.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'hotkey.js'), 'utf8');

class FakeTarget {
    constructor() { this.listeners = []; }
    addEventListener(type, fn, capture) { this.listeners.push({ type, fn, capture }); }
    removeEventListener(type, fn) { this.listeners = this.listeners.filter((l) => !(l.type === type && l.fn === fn)); }
    dispatch(type, init) {
        const e = Object.assign({
            type, key: '', code: '', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
            repeat: false, isComposing: false, keyCode: 0, target: this,
            defaultPrevented: false, stopped: false,
            preventDefault() { this.defaultPrevented = true; },
            stopPropagation() { this.stopped = true; }
        }, init);
        for (const l of this.listeners.slice()) if (l.type === type) l.fn(e);
        return e;
    }
}

function makeEnv(options) {
    const timers = [];
    const sandbox = {
        console: { error() {}, warn() {} },
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; }
    };
    vm.createContext(sandbox);
    vm.runInContext(SOURCE, sandbox, { filename: 'hotkey.js' });
    const HotkeyManager = sandbox.HotkeyManager;
    const el = new FakeTarget();
    const hk = new HotkeyManager(el, options);
    const runTimers = () => { for (const t of timers.splice(0)) if (t.fn) t.fn(); };
    return { sandbox, HotkeyManager, el, hk, runTimers, timers };
}

// key('b', 'ctrl+alt') -> a keydown event init for the B key
function key(name, mods = '', extra = {}) {
    const m = mods.toLowerCase();
    const codes = { enter: 'Enter', tab: 'Tab', escape: 'Escape', ' ': 'Space', contextmenu: 'ContextMenu',
        ';': 'Semicolon', arrowup: 'ArrowUp', home: 'Home', backspace: 'Backspace' };
    const lower = name.toLowerCase();
    const code = /^[a-z]$/.test(lower) ? 'Key' + lower.toUpperCase()
        : /^[0-9]$/.test(lower) ? 'Digit' + lower
        : /^f\d+$/.test(lower) ? lower.toUpperCase() : (codes[lower] || '');
    return Object.assign({
        key: name, code,
        ctrlKey: m.includes('ctrl'), altKey: m.includes('alt'), shiftKey: m.includes('shift'), metaKey: m.includes('meta')
    }, extra);
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('parse: modifiers, prefixes, key names', () => {
    const { HotkeyManager } = makeEnv();
    const p = HotkeyManager.parse('~*^!+b');
    assert.deepStrictEqual([p.ctrl, p.alt, p.shift, p.meta, p.wildcard, p.passThrough, p.up], [true, true, true, false, true, true, false]);
    assert.deepStrictEqual([p.key, p.code], ['b', 'KeyB']);
    assert.strictEqual(HotkeyManager.parse('$F10').code, 'F10');
    assert.strictEqual(HotkeyManager.parse('Esc').key, 'escape');
    assert.strictEqual(HotkeyManager.parse('^+').key, '+');            // Ctrl and the plus key
    assert.strictEqual(HotkeyManager.parse('+').key, '+');
    assert.strictEqual(HotkeyManager.parse('!;').code, 'Semicolon');
    assert.strictEqual(HotkeyManager.parse('<^>!a').code, 'KeyA');     // the side is ignored
    const up = HotkeyManager.parse('^a up');
    assert.deepStrictEqual([up.up, up.ctrl, up.key], [true, true, 'a']);
    const leader = HotkeyManager.parse('~AppsKey & k');
    assert.deepStrictEqual([leader.leader.key, leader.key, leader.passThrough], ['contextmenu', 'k', true]);
    assert.throws(() => HotkeyManager.parse(''));
});

test('describe gives one canonical label', () => {
    const { HotkeyManager } = makeEnv();
    assert.strictEqual(HotkeyManager.describe('!^b'), 'Ctrl+Alt+B');
    assert.strictEqual(HotkeyManager.describe('^!B'), 'Ctrl+Alt+B');
    assert.strictEqual(HotkeyManager.describe('F2 up'), 'F2 up');
    assert.strictEqual(HotkeyManager.describe('AppsKey & k'), 'Contextmenu, K');
    assert.strictEqual(HotkeyManager.describe('+Enter'), 'Shift+Enter');
});

test('a hotkey fires on the exact chord and blocks the key', () => {
    const { el, hk } = makeEnv();
    const seen = [];
    assert.strictEqual(hk.add('^!b', (e, info) => { seen.push(info.chord); }), 'Ctrl+Alt+B');
    const hit = el.dispatch('keydown', key('b', 'ctrl+alt'));
    assert.deepStrictEqual(seen, ['Ctrl+Alt+B']);
    assert.ok(hit.defaultPrevented && hit.stopped);
    // Other modifiers, other key, key up: no fire, no block.
    for (const init of [key('b', 'ctrl'), key('b', 'ctrl+alt+shift'), key('c', 'ctrl+alt')]) {
        assert.strictEqual(el.dispatch('keydown', init).defaultPrevented, false);
    }
    el.dispatch('keyup', key('b', 'ctrl+alt'));
    assert.strictEqual(seen.length, 1);
});

test('a letter is matched by position: Alt+letter that types a symbol still fires', () => {
    const { el, hk } = makeEnv();
    let n = 0;
    hk.add('!b', () => { n++; });
    el.dispatch('keydown', { key: '∫', code: 'KeyB', altKey: true });      // macOS Option+B
    hk.add('+1', () => { n++; });
    el.dispatch('keydown', { key: '!', code: 'Digit1', shiftKey: true });
    assert.strictEqual(n, 2);
});

test('"~" lets the key through, "*" accepts extra modifiers', () => {
    const { el, hk } = makeEnv();
    let n = 0;
    hk.add('~F2', () => { n++; });
    hk.add('*F3', () => { n++; });
    assert.strictEqual(el.dispatch('keydown', key('F2')).defaultPrevented, false);
    el.dispatch('keydown', key('F3', 'ctrl+shift'));
    assert.strictEqual(n, 2);
});

test('an action that returns false does not block the key', () => {
    const { el, hk } = makeEnv();
    const fired = [];
    hk.on('trigger', (t) => fired.push(t.chord));
    hk.add('Tab', () => false);
    assert.strictEqual(el.dispatch('keydown', key('Tab')).defaultPrevented, false);
    hk.add('Enter', () => {});
    assert.strictEqual(el.dispatch('keydown', key('Enter')).defaultPrevented, true);
    assert.deepStrictEqual(fired, ['Enter']);
});

test('" up" hotkeys fire on keyup only', () => {
    const { el, hk } = makeEnv();
    let n = 0;
    hk.add('F4 up', () => { n++; });
    el.dispatch('keydown', key('F4'));
    assert.strictEqual(n, 0);
    el.dispatch('keyup', key('F4'));
    assert.strictEqual(n, 1);
});

test('"#" is Alt+Shift by default; metaAs keeps the real Meta key', () => {
    const a = makeEnv();
    let n = 0;
    assert.strictEqual(a.hk.add('#b', () => { n++; }), 'Alt+Shift+B');
    a.el.dispatch('keydown', key('b', 'alt+shift'));
    a.el.dispatch('keydown', key('b', 'meta'));
    assert.strictEqual(n, 1);
    assert.strictEqual(a.hk.add('#!b', () => {}), 'Alt+Shift+B');       // "#!" folds into the same chord

    const b = makeEnv({ metaAs: 'meta' });
    assert.strictEqual(b.hk.add('#b', () => { n++; }), 'Meta+B');
    b.el.dispatch('keydown', key('b', 'meta'));
    assert.strictEqual(n, 2);
});

test('remap moves a chord that the browser keeps', () => {
    const { el, hk } = makeEnv({ remap: { '^n': '!n', '~^t': '!t' } });
    let n = 0;
    assert.strictEqual(hk.add('~^n', () => { n++; }), 'Alt+N');
    const e = el.dispatch('keydown', key('n', 'alt'));
    assert.strictEqual(n, 1);
    assert.strictEqual(e.defaultPrevented, false);                    // "~" of the authored chord stays
    el.dispatch('keydown', key('n', 'ctrl'));
    assert.strictEqual(n, 1);
    assert.strictEqual(hk.add('^t', () => {}), 'Alt+T');
});

test('hotIf scopes hotkeys; a scoped hotkey wins over a global one', () => {
    const { el, hk } = makeEnv();
    const seen = [];
    let inEditor = false;
    hk.add('F1', () => { seen.push('global'); });
    hk.hotIf(() => inEditor);
    hk.add('F1', () => { seen.push('editor'); });
    hk.add('F5', () => { seen.push('editor-f5'); });
    hk.hotIf();
    hk.add('F6', () => { seen.push('f6'); }, { when: ({ event }) => event.shiftKey === false });
    el.dispatch('keydown', key('F1'));
    assert.strictEqual(el.dispatch('keydown', key('F5')).defaultPrevented, false);
    inEditor = true;
    el.dispatch('keydown', key('F1'));
    el.dispatch('keydown', key('F5'));
    el.dispatch('keydown', key('F6'));
    assert.deepStrictEqual(seen, ['global', 'editor', 'editor-f5', 'f6']);
    assert.strictEqual(hk.list().length, 4);
});

test('adding the same chord in the same context replaces the action', () => {
    const { el, hk } = makeEnv();
    const seen = [];
    hk.add('^k', () => { seen.push(1); });
    hk.add('^K', () => { seen.push(2); });
    el.dispatch('keydown', key('k', 'ctrl'));
    assert.deepStrictEqual(seen, [2]);
    assert.strictEqual(hk.list().length, 1);
});

test('leader chord: leader, then the key within the time limit', () => {
    const { el, hk, runTimers } = makeEnv();
    const seen = [];
    hk.add('AppsKey & k', () => { seen.push('k'); });
    hk.add('AppsKey & l', () => { seen.push('l'); });
    hk.add('k', () => { seen.push('plain-k'); });

    const lead = el.dispatch('keydown', key('ContextMenu'));
    assert.ok(lead.defaultPrevented);
    el.dispatch('keydown', key('Shift', 'shift'));                   // a modifier does not end it
    assert.ok(el.dispatch('keydown', key('k')).defaultPrevented);
    assert.deepStrictEqual(seen, ['k']);

    el.dispatch('keydown', key('k'));                                // no leader: the plain hotkey
    el.dispatch('keydown', key('ContextMenu'));
    runTimers();                                                     // time limit passed
    el.dispatch('keydown', key('l'));
    el.dispatch('keydown', key('ContextMenu'));
    el.dispatch('keydown', key('x'));                                // another key ends the leader
    el.dispatch('keydown', key('l'));
    assert.deepStrictEqual(seen, ['k', 'plain-k']);
});

test('leaders option: a chord stands for the leader key', () => {
    const { el, hk } = makeEnv({ leaders: { AppsKey: '!;' } });
    let n = 0;
    assert.strictEqual(hk.add('AppsKey & k', () => { n++; }), 'Alt+;, K');
    el.dispatch('keydown', key(';', 'alt'));
    el.dispatch('keydown', key('k'));
    el.dispatch('keydown', key('ContextMenu'));
    el.dispatch('keydown', key('k'));
    assert.strictEqual(n, 1);
});

test('IME composition and a busy hotstring manager stop hotkeys', () => {
    let busy = false;
    let resets = 0;
    const hm = { isBusy: () => busy, reset: () => { resets++; } };
    const { el, hk } = makeEnv({ hotstrings: hm });
    let n = 0;
    hk.add('Enter', () => { n++; });
    el.dispatch('keydown', key('Enter', '', { isComposing: true }));
    el.dispatch('keydown', key('Enter', '', { keyCode: 229 }));
    busy = true;
    el.dispatch('keydown', key('Enter'));
    assert.strictEqual(n, 0);
    busy = false;
    el.dispatch('keydown', key('Enter'));
    assert.deepStrictEqual([n, resets], [1, 1]);                     // the recognizer is reset after the action
});

test('remove, setEnabled, clear, destroy', () => {
    const { el, hk, HotkeyManager } = makeEnv();
    let n = 0;
    hk.add('F7', () => { n++; });
    hk.add('F8', () => { n++; });
    hk.setEnabled('F7', false);
    el.dispatch('keydown', key('F7'));
    hk.setEnabled('F7', true);
    el.dispatch('keydown', key('F7'));
    hk.setEnabled(false);
    el.dispatch('keydown', key('F8'));
    hk.setEnabled(true);
    assert.strictEqual(n, 1);
    assert.strictEqual(hk.remove('F7'), 1);
    hk.clear();
    el.dispatch('keydown', key('F8'));
    assert.strictEqual(n, 1);
    assert.strictEqual(new HotkeyManager(el), hk);                    // one manager for each target
    hk.destroy();
    assert.strictEqual(el.listeners.length, 0);
    assert.notStrictEqual(new HotkeyManager(el), hk);
});

test('a failing action does not break the manager; loading the file twice keeps the class', () => {
    const { el, hk, sandbox, HotkeyManager } = makeEnv();
    let n = 0;
    hk.add('F9', () => { throw new Error('boom'); });
    hk.add('F10', () => { n++; });
    el.dispatch('keydown', key('F9'));
    el.dispatch('keydown', key('F10'));
    assert.strictEqual(n, 1);
    vm.runInContext(SOURCE, sandbox, { filename: 'hotkey.js' });
    assert.strictEqual(sandbox.HotkeyManager, HotkeyManager);
    assert.strictEqual(new sandbox.HotkeyManager(el), hk);
});

test('context: own store, replaced not merged, in info and in hotIf', () => {
    const { el, hk } = makeEnv();
    const seen = [];
    hk.on('context', (e) => seen.push(e.context.accessionNumber));
    hk.setContext({ accessionNumber: 'A1', modality: 'CT' });
    hk.setContext({ accessionNumber: 'A2' });
    assert.strictEqual(hk.getContext().modality, undefined);
    assert.ok(Object.isFrozen(hk.getContext()));
    assert.deepStrictEqual(seen, ['A1', 'A2']);

    const got = [];
    hk.hotIf(({ context }) => Array.isArray(context.priorStudies));
    hk.add('^h', (e, info) => { got.push(info.context.priorStudies.map((p) => p.description)); });
    hk.hotIf();
    assert.strictEqual(el.dispatch('keydown', key('h', 'ctrl')).defaultPrevented, false);   // history not known
    hk.setContext({ priorStudies: [{ description: 'CT chest', report: 'S/p RUL lobectomy.' }] });
    el.dispatch('keydown', key('h', 'ctrl'));
    assert.deepStrictEqual(got, [['CT chest']]);
    hk.setContext();
    assert.deepStrictEqual({ ...hk.getContext() }, {});
});

test('context: linked to a HotstringManager, one setContext serves both', () => {
    let ctx = Object.freeze({});
    const hm = { isBusy: () => false, reset() {}, getContext: () => ctx, setContext: (c) => { ctx = Object.freeze({ ...c }); } };
    const { el, hk } = makeEnv({ hotstrings: hm });
    let got = null;
    hk.add('F2', (e, info) => { got = info.context.studyDescription; });
    hm.setContext({ studyDescription: 'Brain MRI' });                  // the host calls the hotstring manager
    el.dispatch('keydown', key('F2'));
    assert.strictEqual(got, 'Brain MRI');
    hk.setContext({ studyDescription: 'Chest CT' });                   // passed on to the hotstring manager
    assert.strictEqual(ctx.studyDescription, 'Chest CT');
});

test('context: options.getContext; a throwing or bad source gives {}', () => {
    let source = () => ({ site: 'MAIN' });
    const { hk } = makeEnv({ getContext: () => source() });
    assert.strictEqual(hk.getContext().site, 'MAIN');
    assert.throws(() => hk.setContext({}));
    source = () => { throw new Error('x'); };
    assert.deepStrictEqual({ ...hk.getContext() }, {});
    source = () => null;
    assert.deepStrictEqual({ ...hk.getContext() }, {});
});

test('CONTEXT_FIELDS is the same list as in hotstring.js', () => {
    const { sandbox, HotkeyManager } = makeEnv();
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'hotstring.js'), 'utf8'), sandbox, { filename: 'hotstring.js' });
    assert.deepStrictEqual({ ...HotkeyManager.CONTEXT_FIELDS }, { ...sandbox.HotstringManager.CONTEXT_FIELDS });
    for (const name of ['priorStudies', 'clinicalInfo']) assert.ok(name in HotkeyManager.CONTEXT_FIELDS, name);
    assert.deepStrictEqual(Object.keys(HotkeyManager.PRIOR_STUDY_FIELDS),
        ['description', 'date', 'modality', 'accessionNumber', 'bodyPart', 'report']);
});

test('false falls through to the next hotkey of the chord; remove(def, when)', () => {
    const { el, hk } = makeEnv();
    const order = [];
    const when = () => true;
    hk.add('Enter', () => { order.push('global'); });
    hk.add('Enter', () => { order.push('context'); return false; }, { when });
    assert.ok(el.dispatch('keydown', key('Enter')).defaultPrevented);
    assert.deepStrictEqual(order, ['context', 'global']);
    // A throwing action counts as "not handled".
    hk.add('Enter', () => { throw new Error('x'); }, { when });
    order.length = 0;
    el.dispatch('keydown', key('Enter'));
    assert.deepStrictEqual(order, ['global']);
    // Only the hotkey with that context goes.
    assert.strictEqual(hk.remove('Enter', when), 1);
    assert.deepStrictEqual([...hk.list().map((h) => h.chord)], ['Enter']);
    // Nobody handles it: the key reaches the page.
    hk.add('Tab', () => false);
    assert.strictEqual(el.dispatch('keydown', key('Tab')).defaultPrevented, false);
});

test('add(..., { first: true }) goes before the hotkeys added earlier', () => {
    const { el, hk } = makeEnv();
    const order = [];
    const a = () => true, b = () => true;
    hk.add('PgDn', () => { order.push('editor'); }, { when: a });
    hk.add('PgDn', () => { order.push('helper'); return false; }, { when: b, first: true });
    el.dispatch('keydown', key('PageDown'));
    assert.deepStrictEqual(order, ['helper', 'editor']);
    // Same chord and context again: replaced in place, still one entry.
    hk.add('PgDn', () => { order.push('editor2'); }, { when: a });
    assert.strictEqual(hk.list().length, 2);
    order.length = 0;
    el.dispatch('keydown', key('PageDown'));
    assert.deepStrictEqual(order, ['helper', 'editor2']);
});

let failed = 0;
for (const t of tests) {
    try { t.fn(); console.log(`ok   ${t.name}`); }
    catch (e) { failed++; console.log(`FAIL ${t.name}\n     ${String(e.message).split('\n').slice(0, 8).join('\n     ')}`); }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
