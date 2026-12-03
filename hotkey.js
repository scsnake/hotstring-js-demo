/**
 * Hotkey-JS: AutoHotkey-style hotkeys for web pages.
 * Companion of hotstring.js. Zero dependencies, plain <script>.
 *
 *   const hk = new HotkeyManager(textarea);
 *   hk.add('^!b', (event, info) => { ... });      // Ctrl+Alt+B
 *   hk.add('~F2', fn);                            // "~": the key still reaches the page
 *   hk.add('AppsKey & k', fn);                    // leader key, then K
 *
 * @version 0.4.0
 */
// A second <script> tag for this file must not throw or replace the class.
var HotkeyManager = globalThis.HotkeyManager || (globalThis.HotkeyManager = class HotkeyManager {
    /**
     * @param {EventTarget} [target=document]  element (or document) that gets the key events
     * @param {object} [options]
     * @param {string|false} [options.metaAs='alt+shift']  what AHK "#" (Win key) means here.
     *        Browsers and the OS keep most Win/Cmd chords, so "#b" is Alt+Shift+B by default.
     *        'meta' keeps the real Meta key; false also keeps it.
     * @param {object} [options.remap]    { '<AHK chord>': '<AHK chord>' } applied to add()
     * @param {object} [options.leaders]  { '<leader key>': '<AHK chord>' }: the chord that
     *        stands for a leader key, e.g. { AppsKey: '!;' }
     * @param {number} [options.leaderTimeout=800]  ms to press the second key of a leader chord
     * @param {object} [options.hotstrings]  a HotstringManager: no hotkey fires while it is busy,
     *        and its buffer is reset after a hotkey action
     * @param {boolean} [options.capture=true]  listen in the capture phase
     * @param {function():object} [options.getContext]  where the host context comes from.
     *        Default: the linked HotstringManager (options.hotstrings), so one
     *        hm.setContext() call serves hotstrings and hotkeys. Without both, the
     *        manager keeps its own context (setContext).
     */
    constructor(target, options = {}) {
        const el = target || (typeof document !== 'undefined' ? document : null);
        if (!el) throw new Error('HotkeyManager: no target');
        // Idempotent: one manager for each target.
        const existing = HotkeyManager._managers.get(el);
        if (existing) return existing;

        this.target = el;
        this.hotkeys = [];
        this.currentHotIf = null;
        this.enabled = true;
        this.metaAs = options.metaAs === undefined ? 'alt+shift' : options.metaAs;
        this.remap = HotkeyManager._normalizeMap(options.remap);
        this.leaders = HotkeyManager._normalizeMap(options.leaders);
        const timeout = Number(options.leaderTimeout);
        this.leaderTimeout = timeout > 0 ? timeout : 800;
        this.hotstrings = options.hotstrings || null;
        this.capture = options.capture !== false;
        this._pendingLeader = null;
        this._leaderTimer = null;
        this._listeners = null;
        // Host context protocol (same rules as HotstringManager#setContext).
        this._context = Object.freeze({});
        this._contextSource = typeof options.getContext === 'function' ? options.getContext
            : (this.hotstrings && typeof this.hotstrings.getContext === 'function')
                ? () => this.hotstrings.getContext() : null;
        this._contextLinked = typeof options.getContext !== 'function' && !!this._contextSource;

        this._handlers = {
            keydown: (e) => this._handleKey(e, false),
            keyup: (e) => this._handleKey(e, true),
            blur: () => this._clearLeader()
        };
        el.addEventListener('keydown', this._handlers.keydown, this.capture);
        el.addEventListener('keyup', this._handlers.keyup, this.capture);
        el.addEventListener('blur', this._handlers.blur, this.capture);
        HotkeyManager._managers.set(el, this);
    }

    // --- Public API --------------------------------------------------------

    /**
     * Register a hotkey.
     * @param {string} definition  AHK chord: modifiers ^ (Ctrl) ! (Alt) + (Shift) # (Win),
     *        prefixes * (extra modifiers allowed) ~ (do not block the key) $ (ignored),
     *        a key name, an optional " up", or "Leader & key".
     * @param {function(Event, object)} action  called with (event, info). Return false to
     *        say "not handled": the next hotkey of the same chord runs, and when no
     *        hotkey handles the key, it reaches the page as usual.
     * @param {object} [options]
     * @param {function(object):boolean} [options.when]  context predicate (overrides hotIf)
     * @param {string} [options.description]
     * @param {boolean} [options.first]  put the hotkey before the hotkeys added
     *        earlier (same rank: a hotkey with a context still comes before one without)
     * @returns {string} the canonical chord, e.g. "Ctrl+Alt+B"
     */
    add(definition, action, options = {}) {
        if (typeof action !== 'function') throw new Error('HotkeyManager.add: action must be a function');
        const parsed = this._resolve(definition);
        const entry = {
            definition: String(definition),
            chord: parsed,
            label: HotkeyManager.describe(parsed),
            action,
            when: typeof options.when === 'function' ? options.when : this.currentHotIf,
            description: options.description || '',
            enabled: true
        };
        // Same chord and same context: the new action replaces the old one.
        const same = this.hotkeys.findIndex((h) => h.label === entry.label && h.when === entry.when);
        if (same >= 0) this.hotkeys.splice(same, 1);
        if (options.first) this.hotkeys.unshift(entry);
        else if (same >= 0) this.hotkeys.splice(same, 0, entry);
        else this.hotkeys.push(entry);
        return entry.label;
    }

    /**
     * Context for the next add() calls, like AHK HotIf / #If.
     * hotIf(fn): fn({ event, target, manager }) must return true. hotIf(): no context.
     */
    hotIf(predicate) {
        this.currentHotIf = typeof predicate === 'function' ? predicate : null;
        return this;
    }

    /**
     * Host context: what the user writes about (for a RIS: the open study and
     * the prior studies with their reports). Actions read it as info.context,
     * hotIf predicates as ({ context }). Same rules as HotstringManager:
     * setContext REPLACES the whole context; setContext() clears it; the
     * field names are in HotkeyManager.CONTEXT_FIELDS.
     *
     * With options.hotstrings, the context is the hotstring manager's: this
     * call is passed to hotstrings.setContext(). With options.getContext, the
     * host owns the context and this call throws.
     */
    setContext(context) {
        if (this._contextLinked) {
            this.hotstrings.setContext(context);
            return this;
        }
        if (this._contextSource) throw new Error('HotkeyManager: the context comes from options.getContext');
        const next = (context && typeof context === 'object') ? Object.assign({}, context) : {};
        this._context = Object.freeze(next);
        this._emit('context', { context: this._context });
        return this;
    }

    /** The current context: an object, never null. */
    getContext() {
        if (this._contextSource) {
            try {
                const ctx = this._contextSource();
                return (ctx && typeof ctx === 'object') ? ctx : HotkeyManager._EMPTY_CONTEXT;
            } catch (e) {
                return HotkeyManager._EMPTY_CONTEXT;
            }
        }
        return this._context || HotkeyManager._EMPTY_CONTEXT;
    }

    /**
     * Remove the hotkeys of a chord. Returns how many.
     * @param {string} definition
     * @param {function} [when]  only the hotkey with this context predicate
     *        (the `when` option or hotIf function it was added with). Without
     *        it: all contexts.
     */
    remove(definition, when) {
        const label = HotkeyManager.describe(this._resolve(definition));
        const before = this.hotkeys.length;
        const only = typeof when === 'function';
        this.hotkeys = this.hotkeys.filter((h) => h.label !== label || (only && h.when !== when));
        return before - this.hotkeys.length;
    }

    /** Turn one chord on or off. Without a chord: the whole manager. */
    setEnabled(definition, enabled) {
        if (typeof definition === 'boolean' || definition === undefined) {
            this.enabled = definition !== false;
            return this;
        }
        const label = HotkeyManager.describe(this._resolve(definition));
        for (const h of this.hotkeys) if (h.label === label) h.enabled = enabled !== false;
        return this;
    }

    /** Remove all hotkeys. The listeners and options stay. */
    clear() {
        this.hotkeys = [];
        this.currentHotIf = null;
        this._clearLeader();
    }

    /** [{ definition, chord: "Ctrl+Alt+B", description, enabled }] */
    list() {
        return this.hotkeys.map((h) => ({
            definition: h.definition, chord: h.label, description: h.description, enabled: h.enabled
        }));
    }

    destroy() {
        if (!this._handlers) return;
        const el = this.target;
        el.removeEventListener('keydown', this._handlers.keydown, this.capture);
        el.removeEventListener('keyup', this._handlers.keyup, this.capture);
        el.removeEventListener('blur', this._handlers.blur, this.capture);
        HotkeyManager._managers.delete(el);
        this._clearLeader();
        this._handlers = null;
        this._listeners = null;
        this._context = Object.freeze({});
        this.hotkeys = [];
    }

    on(event, cb) {
        if (typeof cb !== 'function') return this;
        if (!this._listeners) this._listeners = {};
        (this._listeners[event] = this._listeners[event] || []).push(cb);
        return this;
    }

    off(event, cb) {
        if (!this._listeners || !this._listeners[event]) return this;
        this._listeners[event] = cb ? this._listeners[event].filter((fn) => fn !== cb) : [];
        return this;
    }

    // --- Chord parsing -------------------------------------------------------

    /**
     * Parse an AHK hotkey definition. No remapping.
     * @returns {{ctrl, alt, shift, meta, wildcard, passThrough, up, key, code, leader}}
     *   `key` is the lower-case key name, `code` the KeyboardEvent.code when known,
     *   `leader` the parsed first key of an "a & b" chord (or null).
     */
    static parse(definition) {
        let text = String(definition == null ? '' : definition).trim();
        if (!text) throw new Error('HotkeyManager: empty hotkey');
        const chord = {
            ctrl: false, alt: false, shift: false, meta: false,
            wildcard: false, passThrough: false, up: false, key: '', code: '', leader: null
        };

        const upMatch = text.match(/^(.*\S)\s+up$/i);
        if (upMatch) { chord.up = true; text = upMatch[1]; }

        // "a & b": the first key is a leader. Prefixes of the first part apply to the chord.
        const amp = text.match(/^(.+?)\s+&\s+(.+)$/);
        if (amp) {
            const first = HotkeyManager.parse(amp[1]);
            chord.passThrough = first.passThrough;
            chord.wildcard = first.wildcard;
            first.passThrough = false; first.wildcard = false;
            chord.leader = first;
            text = amp[2].trim();
        }

        // Prefix symbols. A single symbol alone is the key itself ("+" = the plus key).
        while (text.length > 1) {
            const ch = text[0];
            if (ch === '^') chord.ctrl = true;
            else if (ch === '!') chord.alt = true;
            else if (ch === '+') chord.shift = true;
            else if (ch === '#') chord.meta = true;
            else if (ch === '*') chord.wildcard = true;
            else if (ch === '~') chord.passThrough = true;
            else if (ch === '$') { /* keyboard hook: no meaning in a browser */ }
            else if (ch === '<' || ch === '>') { /* left / right modifier: the side is ignored */ }
            else break;
            text = text.slice(1);
        }

        const name = text.toLowerCase();
        const alias = HotkeyManager.KEY_ALIASES[name];
        chord.key = alias ? alias.key : name;
        chord.code = alias ? alias.code : HotkeyManager._codeOf(name);
        if (!chord.key) throw new Error(`HotkeyManager: no key in "${definition}"`);
        return chord;
    }

    /** "Ctrl+Alt+B", "AppsKey, K", "F2 up" for a definition or a parsed chord. */
    static describe(definition) {
        const chord = typeof definition === 'string' ? HotkeyManager.parse(definition) : definition;
        const parts = [];
        if (chord.ctrl) parts.push('Ctrl');
        if (chord.alt) parts.push('Alt');
        if (chord.shift) parts.push('Shift');
        if (chord.meta) parts.push('Meta');
        const key = chord.key.length === 1 ? chord.key.toUpperCase() : chord.key.charAt(0).toUpperCase() + chord.key.slice(1);
        parts.push(key);
        let label = parts.join('+');
        if (chord.up) label += ' up';
        if (chord.leader) label = HotkeyManager.describe(chord.leader) + ', ' + label;
        return label;
    }

    // --- Internals -------------------------------------------------------------

    static _normalizeMap(map) {
        const out = {};
        if (map && typeof map === 'object') {
            for (const key of Object.keys(map)) out[HotkeyManager._mapKey(key)] = map[key];
        }
        return out;
    }

    static _mapKey(definition) {
        try { return HotkeyManager.describe(HotkeyManager.parse(definition)); } catch (e) { return String(definition); }
    }

    static _codeOf(name) {
        if (/^[a-z]$/.test(name)) return 'Key' + name.toUpperCase();
        if (/^[0-9]$/.test(name)) return 'Digit' + name;
        if (/^f([1-9]|1[0-9]|2[0-4])$/.test(name)) return name.toUpperCase();
        if (/^numpad[0-9]$/.test(name)) return 'Numpad' + name.slice(6);
        return '';
    }

    /** parse + options.remap + options.leaders + metaAs. */
    _resolve(definition) {
        let chord = HotkeyManager.parse(definition);
        const mapped = this.remap[HotkeyManager.describe(chord)];
        if (mapped) {
            const next = HotkeyManager.parse(mapped);
            // The prefixes of the authored chord stay unless the new chord sets them.
            next.passThrough = next.passThrough || chord.passThrough;
            next.wildcard = next.wildcard || chord.wildcard;
            next.up = next.up || chord.up;
            chord = next;
        }
        if (chord.leader) {
            const leaderMapped = this.leaders[HotkeyManager.describe(chord.leader)];
            chord.leader = this._applyMeta(leaderMapped ? HotkeyManager.parse(leaderMapped) : chord.leader);
        }
        return this._applyMeta(chord);
    }

    _applyMeta(chord) {
        if (!chord.meta || !this.metaAs || this.metaAs === 'meta') return chord;
        const parts = String(this.metaAs).toLowerCase().split('+').map((p) => p.trim());
        chord.meta = false;
        for (const p of parts) {
            if (p === 'ctrl' || p === 'control') chord.ctrl = true;
            else if (p === 'alt') chord.alt = true;
            else if (p === 'shift') chord.shift = true;
            else if (p === 'meta') chord.meta = true;
        }
        return chord;
    }

    _keyMatches(chord, e) {
        if (chord.code && e.code) return e.code === chord.code;
        const key = typeof e.key === 'string' ? e.key.toLowerCase() : '';
        return key === chord.key || (chord.key === 'space' && key === ' ');
    }

    _modifiersMatch(chord, e) {
        const have = { ctrl: !!e.ctrlKey, alt: !!e.altKey, shift: !!e.shiftKey, meta: !!e.metaKey };
        // The key itself can be a modifier key ("Ctrl up"): its own flag is not compared.
        const self = { control: 'ctrl', alt: 'alt', shift: 'shift', meta: 'meta' }[chord.key];
        for (const name of ['ctrl', 'alt', 'shift', 'meta']) {
            if (name === self) continue;
            if (chord[name] && !have[name]) return false;
            if (!chord[name] && have[name] && !chord.wildcard) return false;
        }
        return true;
    }

    _matches(chord, e) {
        return this._keyMatches(chord, e) && this._modifiersMatch(chord, e);
    }

    _clearLeader() {
        this._pendingLeader = null;
        if (this._leaderTimer) { clearTimeout(this._leaderTimer); this._leaderTimer = null; }
    }

    _armLeader(label) {
        this._clearLeader();
        this._pendingLeader = label;
        this._leaderTimer = setTimeout(() => { this._pendingLeader = null; this._leaderTimer = null; }, this.leaderTimeout);
    }

    _contextOk(entry, e) {
        if (!entry.when) return true;
        try {
            return !!entry.when({ event: e, target: e.target || this.target, manager: this, context: this.getContext() });
        } catch (err) { return false; }
    }

    _handleKey(e, isUp) {
        if (!this.enabled || !this.hotkeys.length) return;
        // An IME composition owns the keys.
        if (e.isComposing || e.keyCode === 229) return;
        if (this.hotstrings && typeof this.hotstrings.isBusy === 'function' && this.hotstrings.isBusy()) return;
        // A modifier key alone never ends a leader chord.
        const isModifierKey = ['Control', 'Alt', 'Shift', 'Meta'].includes(e.key);

        const candidates = this.hotkeys.filter((h) => h.enabled && h.chord.up === isUp);

        // 1. Second key of a leader chord.
        if (!isUp && this._pendingLeader) {
            const leaderLabel = this._pendingLeader;
            if (!isModifierKey) this._clearLeader();
            const hits = this._ordered(candidates.filter((h) => h.chord.leader &&
                HotkeyManager.describe(h.chord.leader) === leaderLabel && this._matches(h.chord, e)), e);
            if (hits.length) { this._fireFirst(hits, e); return; }
            if (isModifierKey) return;
        }

        // 2. First key of a leader chord.
        if (!isUp && !e.repeat) {
            const leaderOf = candidates.find((h) => h.chord.leader && this._matches(h.chord.leader, e) && this._contextOk(h, e));
            if (leaderOf) {
                this._armLeader(HotkeyManager.describe(leaderOf.chord.leader));
                if (!leaderOf.chord.passThrough) this._block(e);
                return;
            }
        }

        // 3. Plain hotkey.
        this._fireFirst(this._ordered(candidates.filter((h) => !h.chord.leader && this._matches(h.chord, e)), e), e);
    }

    /**
     * The hotkeys whose context is true, in the order they get the key: a
     * hotkey with a context comes before one without (like AHK), then the
     * order of add().
     */
    _ordered(entries, e) {
        const ok = entries.filter((h) => this._contextOk(h, e));
        return ok.filter((h) => h.when).concat(ok.filter((h) => !h.when));
    }

    /** Give the key to each hotkey in turn until one handles it. */
    _fireFirst(entries, e) {
        for (const entry of entries) if (this._fire(entry, e)) return true;
        return false;
    }

    _block(e) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
    }

    _fire(entry, e) {
        const info = {
            definition: entry.definition, chord: entry.label, manager: this,
            target: e.target || this.target, description: entry.description,
            context: this.getContext(),
            // An action that typed through the hotstring manager (typeText)
            // sets this to false: the recognizer then keeps what it saw.
            resetHotstrings: true
        };
        let result;
        try {
            result = entry.action(e, info);
        } catch (err) {
            if (typeof console !== 'undefined' && console.error) console.error(`HotkeyManager: "${entry.definition}" failed`, err);
            return false;
        }
        // false = "not handled": the key reaches the page.
        const handled = result !== false;
        if (handled && !entry.chord.passThrough) this._block(e);
        if (handled) {
            // The action can change the text: the hotstring recognizer starts again.
            if (info.resetHotstrings !== false && this.hotstrings && typeof this.hotstrings.reset === 'function') this.hotstrings.reset();
            this._emit('trigger', Object.assign({ event: e }, info));
        }
        return handled;
    }

    _emit(event, payload) {
        const list = this._listeners && this._listeners[event];
        if (!list || !list.length) return;
        for (const cb of list.slice()) {
            try { cb(payload); } catch (err) { if (typeof console !== 'undefined' && console.warn) console.warn(err); }
        }
    }
});

if (!HotkeyManager._managers) HotkeyManager._managers = new WeakMap();
if (!HotkeyManager._EMPTY_CONTEXT) HotkeyManager._EMPTY_CONTEXT = Object.freeze({});

// Standard field names of the host context. Same list as
// HotstringManager.CONTEXT_FIELDS (tests/test_hotkey.js checks this). All
// fields are optional; a consumer must work when a field is absent.
if (!HotkeyManager.CONTEXT_FIELDS) {
    HotkeyManager.CONTEXT_FIELDS = Object.freeze({
    studyDescription: 'Exam name as the RIS shows it, e.g. "MRI of brain"',
    modality: 'DICOM modality code in upper case: CT, MR, CR, DX, MG, US, NM, PT, RF, XA, BMD',
    bodyPart: 'Body part examined, free text',
    accessionNumber: 'Accession number, string',
    studyDate: 'Study date, "YYYY-MM-DD"',
    patientSex: '"M", "F" or "O"',
    patientAge: 'Age in years, number',
    site: 'Site / hospital code, e.g. "MAIN"',
    clinicalInfo: 'Clinical information of the open study (indication, history), plain text',
    priorStudies: 'Prior studies of the patient, newest first: [{ description, date, modality, ' +
        'accessionNumber, bodyPart, report }]. Absent = not known; [] = the patient has none',
    extra: 'Object with host-specific data'
    });
}

// Prior study item fields (context.priorStudies[i]). All optional strings.
if (!HotkeyManager.PRIOR_STUDY_FIELDS) {
    HotkeyManager.PRIOR_STUDY_FIELDS = Object.freeze({
        description: 'Exam name as the RIS shows it',
        date: 'Study date, "YYYY-MM-DD" (a time after it is allowed)',
        modality: 'DICOM modality code in upper case',
        accessionNumber: 'Accession number. A consumer drops an item with the accession of the open study',
        bodyPart: 'Body part examined, free text',
        report: 'Final report text, plain text with "\\n" line breaks; "" when there is none'
    });
}

// AHK key name (lower case) -> KeyboardEvent.key (lower case) and .code.
// A key with a code is matched by position, so Alt+letter and Shift+digit work
// on each keyboard layout.
if (!HotkeyManager.KEY_ALIASES) {
    HotkeyManager.KEY_ALIASES = Object.freeze({
        enter: { key: 'enter', code: '' }, return: { key: 'enter', code: '' },
        esc: { key: 'escape', code: 'Escape' }, escape: { key: 'escape', code: 'Escape' },
        tab: { key: 'tab', code: 'Tab' }, space: { key: 'space', code: 'Space' },
        bs: { key: 'backspace', code: 'Backspace' }, backspace: { key: 'backspace', code: 'Backspace' },
        del: { key: 'delete', code: 'Delete' }, delete: { key: 'delete', code: 'Delete' },
        ins: { key: 'insert', code: 'Insert' }, insert: { key: 'insert', code: 'Insert' },
        home: { key: 'home', code: 'Home' }, end: { key: 'end', code: 'End' },
        pgup: { key: 'pageup', code: 'PageUp' }, pgdn: { key: 'pagedown', code: 'PageDown' },
        pageup: { key: 'pageup', code: 'PageUp' }, pagedown: { key: 'pagedown', code: 'PageDown' },
        up: { key: 'arrowup', code: 'ArrowUp' }, down: { key: 'arrowdown', code: 'ArrowDown' },
        left: { key: 'arrowleft', code: 'ArrowLeft' }, right: { key: 'arrowright', code: 'ArrowRight' },
        appskey: { key: 'contextmenu', code: 'ContextMenu' },
        capslock: { key: 'capslock', code: 'CapsLock' },
        printscreen: { key: 'printscreen', code: 'PrintScreen' }, pause: { key: 'pause', code: 'Pause' },
        numpadenter: { key: 'enter', code: 'NumpadEnter' },
        numpadadd: { key: '+', code: 'NumpadAdd' }, numpadsub: { key: '-', code: 'NumpadSubtract' },
        numpadmult: { key: '*', code: 'NumpadMultiply' }, numpaddiv: { key: '/', code: 'NumpadDivide' },
        numpaddot: { key: '.', code: 'NumpadDecimal' },
        ctrl: { key: 'control', code: '' }, control: { key: 'control', code: '' },
        alt: { key: 'alt', code: '' }, shift: { key: 'shift', code: '' },
        lwin: { key: 'meta', code: 'MetaLeft' }, rwin: { key: 'meta', code: 'MetaRight' },
        ';': { key: ';', code: 'Semicolon' }, '=': { key: '=', code: 'Equal' }, ',': { key: ',', code: 'Comma' },
        '-': { key: '-', code: 'Minus' }, '.': { key: '.', code: 'Period' }, '/': { key: '/', code: 'Slash' },
        '`': { key: '`', code: 'Backquote' }, '[': { key: '[', code: 'BracketLeft' },
        '\\': { key: '\\', code: 'Backslash' }, ']': { key: ']', code: 'BracketRight' },
        "'": { key: "'", code: 'Quote' }
    });
}
