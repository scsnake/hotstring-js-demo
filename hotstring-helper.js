/**
 * hotstring-helper.js
 * Search the loaded hotstrings from the text and pick one from an overlay.
 * A port of the AHK "Hotstring Helper" (preSearch, postSearch, keywordSearch).
 * Needs hotstring.js (HotstringManager 1.12.0 or later: listRules, pause).
 * @version 0.1.0
 * @license MIT
 *
 *   const helper = new HotstringHelper(textarea, { hotstrings: hm });
 *
 * Search modes (keys can be set, '' turns a mode off):
 *   preSearch     ';' then 3 or more letters: the overlay follows the query.
 *   postSearch    a word, then "'" and a pause of 0.5 s: search that word.
 *   keywordSearch select text, then Alt+F: search the selection.
 *   '?' is one character and '*' is any run of characters in a query.
 *
 * In the overlay: 1-9 and 0 pick a row, Space picks row 1 (preSearch and
 * postSearch type a space after it), Shift+digit picks with a capital first
 * letter, PageUp/PageDown and the wheel change the page, Esc closes and
 * keeps the query (the ';' or "'" goes away), a click on a row picks it.
 * Other keys, a click in the text and focus loss close the search.
 *
 * While a search is open the manager is paused (hm.pause()), so the query
 * and the selection keys never reach the buffer and never fire a rule.
 * Create the helper after the manager: the helper reads typed text after
 * the manager has seen it (a ';' end character still fires its rule).
 *
 * With a HotkeyManager on the same target (options.hotkeys; by default the
 * manager made on the target before the helper), the keyword
 * chord and the overlay keys are hotkeys of that manager with a context
 * (`when`), so they come before the same keys without a context, and a key
 * the helper does not take goes on to them (Alt+F without a selection).
 * Without it, the helper's own capture listener takes the keys
 * (preventDefault and stopPropagation).
 */
var HotstringHelper = globalThis.HotstringHelper || (globalThis.HotstringHelper = class HotstringHelper {
    constructor(target, options = {}) {
        if (!target) throw new Error('HotstringHelper needs a target element.');
        const hm = options.hotstrings;
        if (!hm || typeof hm.listRules !== 'function' || typeof hm.pause !== 'function') {
            throw new Error('HotstringHelper needs options.hotstrings: a HotstringManager 1.12.0 or later.');
        }
        this.target = target;
        this.hm = hm;
        this.options = Object.assign({
            preSearch: ';',
            postSearch: "'",
            keywordSearch: 'Alt+F',
            minChars: 3,
            delay: 300,
            postDelay: 500,
            pageSize: 10,
            maxLines: 5,
            sources: null,
            endChar: null,
            container: null,
            className: 'hs-helper',
            title: 'Hotstring Helper'
        }, options);
        this.enabled = true;
        this.keyword = HotstringHelper.parseChord(this.options.keywordSearch);
        this._search = null;          // the open search, or null
        this._pendingPre = false;     // the preSearch key went down
        this._postTimer = null;
        this._searchTimer = null;
        this._el = null;              // overlay element
        // The HotkeyManager on the target (found by default; false: none).
        this.hotkeys = options.hotkeys === undefined
            ? ((typeof HotkeyManager !== 'undefined' && HotkeyManager._managers && HotkeyManager._managers.get(target)) || null)
            : (options.hotkeys || null);
        this._hotkeyEntries = [];

        this._handlers = {
            keydown: (e) => this._onKeydown(e),
            input: (e) => this._onInput(e),
            mousedown: () => this.close(),
            blur: () => this.close()
        };
        target.addEventListener('keydown', this._handlers.keydown, true);
        target.addEventListener('input', this._handlers.input);
        target.addEventListener('mousedown', this._handlers.mousedown);
        target.addEventListener('blur', this._handlers.blur);
        if (this.hotkeys) this._addHotkeys();
    }

    // The keyword chord and the overlay keys as hotkeys with a context.
    _addHotkeys() {
        const hk = this.hotkeys;
        if (typeof hk.add !== 'function') throw new Error('HotstringHelper: options.hotkeys must be a HotkeyManager.');
        const add = (chord, action, when) => {
            // first: before the page's hotkeys with a context (editor keys)
            hk.add(chord, action, { when, first: true, description: 'Hotstring Helper' });
            this._hotkeyEntries.push([chord, when]);
        };
        // A key the helper takes is blocked for every later listener too
        // (HotkeyManager itself stops only the propagation).
        const k = this.keyword;
        // A real Meta chord is a hotkey only when "#" means Meta for this manager.
        const metaOk = !hk.metaAs || hk.metaAs === 'meta';
        if (k && (!k.meta || metaOk)) {
            const name = k.code ? k.code.replace(/^(Key|Digit)/, '').toLowerCase() : k.key;
            const chord = (k.ctrl ? '^' : '') + (k.alt ? '!' : '') + (k.shift ? '+' : '') + (k.meta ? '#' : '') + name;
            // Not taken (no selection): an open search ends, the key goes on.
            this._keywordWhen = () => this.enabled;
            add(chord, (e) => {
                if (e.defaultPrevented) return this._yield();
                if (this._startKeyword()) {
                    HotstringHelper._block(e);
                    return undefined;
                }
                this._end();
                return false;
            }, this._keywordWhen);
        }
        this._openWhen = () => this.enabled && !!this._search;
        const take = (e) => {
            if (e.defaultPrevented) return this._yield();
            if (!this._overlayKey(e)) return false;
            HotstringHelper._block(e);
            return undefined;
        };
        for (const d of '1234567890') {
            add(d, take, this._openWhen);
            add('+' + d, take, this._openWhen);
        }
        for (const key of ['Space', 'Esc', 'PgUp', 'PgDn']) add(key, take, this._openWhen);
    }

    // An earlier listener took the key: the helper does not act on it, and an
    // open search ends (the manager is not left paused). For hotkey actions.
    _yield() {
        if (this._search) this._end();
        return false;
    }

    // A key that the hotkey manager gives to the helper (hotkeys mode): a
    // live, enabled manager on the target has a helper hotkey for this exact
    // key. Else (manager destroyed or cleared, a key such as Numpad1 that no
    // helper hotkey matches) the own listener takes the key.
    _hotkeyOwned(e) {
        const hk = this.hotkeys;
        if (!hk || hk.enabled === false || hk._handlers === null || typeof hk._matches !== 'function') return false;
        if (typeof HotkeyManager !== 'undefined' && HotkeyManager._managers &&
            HotkeyManager._managers.get(this.target) !== hk) return false;
        const mine = (w) => !!w && (w === this._keywordWhen || w === this._openWhen);
        return Array.isArray(hk.hotkeys) && hk.hotkeys.some((h) => mine(h.when) && h.enabled !== false &&
            h.chord && !h.chord.leader && !h.chord.up && hk._matches(h.chord, e));
    }

    // --- Public API ---

    /** Turn the helper on or off. Off closes an open search. */
    setEnabled(enabled) {
        this.enabled = !!enabled;
        if (!this.enabled) this.close();
    }

    /**
     * Rule sources: [{ name, rules, active }]. rules: objects in the
     * hm.listRules() form. active: rules of the current profile (they are
     * fired through the manager; they come first). A function is called at
     * each search. Default: the manager's own rules, one active source.
     */
    setSources(sources) {
        this.options.sources = sources;
    }

    /** True while a search is open (the overlay can still be empty). */
    isOpen() {
        return !!this._search;
    }

    /** The open search: { mode, query, results, page, pages, visible }, or null. */
    getState() {
        const s = this._search;
        if (!s) return null;
        return {
            mode: s.mode, query: s.query, results: s.results.slice(), page: s.page,
            pages: this._pageCount(), visible: s.visible, message: s.message
        };
    }

    /** Close the search without a change to the text. */
    close() {
        this._end();
    }

    /**
     * Search the sources. Returns [{ rule, source, tier }] in display order:
     * active sources first, then source order, then tier (exact, start,
     * whole word, word start, word end, inside), then shorter text, then
     * rule order. A trigger shows once (the first source wins).
     */
    search(query) {
        const re = HotstringHelper.queryPattern(query);
        if (!re) return [];
        const sources = this._sources();
        const seen = new Set();
        const found = [];
        sources.forEach((source, sourceIndex) => {
            (source.rules || []).forEach((rule, ruleIndex) => {
                if (!rule || rule.enabled === false) return;
                const tier = HotstringHelper.matchTier(rule, re, query);
                if (tier < 0) return;
                const size = HotstringHelper.ruleText(rule).length;
                found.push({ rule, source, tier, order: [source.active ? 0 : 1, sourceIndex, tier, size, ruleIndex] });
            });
        });
        found.sort((a, b) => {
            for (let i = 0; i < a.order.length; i++) if (a.order[i] !== b.order[i]) return a.order[i] - b.order[i];
            return 0;
        });
        const out = [];
        for (const item of found) {
            const key = String(item.rule.definition || item.rule.trigger).toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({ rule: item.rule, source: item.source, tier: item.tier });
        }
        return out;
    }

    destroy() {
        this._end();
        if (this.hotkeys && typeof this.hotkeys.remove === 'function') {
            for (const [chord, when] of this._hotkeyEntries) this.hotkeys.remove(chord, when);
        }
        this._hotkeyEntries = [];
        this._keywordWhen = null;
        this._openWhen = null;
        const t = this.target;
        if (t && this._handlers) {
            t.removeEventListener('keydown', this._handlers.keydown, true);
            t.removeEventListener('input', this._handlers.input);
            t.removeEventListener('mousedown', this._handlers.mousedown);
            t.removeEventListener('blur', this._handlers.blur);
        }
        this._handlers = null;
        this.target = null;
    }

    // --- Static helpers ---

    /** 'Alt+F' -> { alt, ctrl, shift, meta, code, key }; '' -> null. */
    static parseChord(text) {
        if (!text || typeof text !== 'string') return null;
        const parts = text.split('+').map((p) => p.trim()).filter(Boolean);
        if (!parts.length) return null;
        const chord = { alt: false, ctrl: false, shift: false, meta: false, code: '', key: '' };
        for (const part of parts.slice(0, -1)) {
            const p = part.toLowerCase();
            if (p === 'alt' || p === 'option') chord.alt = true;
            else if (p === 'ctrl' || p === 'control') chord.ctrl = true;
            else if (p === 'shift') chord.shift = true;
            else if (p === 'meta' || p === 'cmd' || p === 'win') chord.meta = true;
        }
        const key = parts[parts.length - 1];
        if (/^[a-z]$/i.test(key)) chord.code = 'Key' + key.toUpperCase();
        else if (/^\d$/.test(key)) chord.code = 'Digit' + key;
        else chord.key = key.toLowerCase();
        return chord;
    }

    /** A query as a RegExp source part: '?' one character, '*' any run. */
    static queryPattern(query) {
        const q = String(query == null ? '' : query).trim();
        if (!q) return null;
        const body = q.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\?/g, '[^\\n]').replace(/\*/g, '[^\\n]*');
        return body;
    }

    /** The text that a rule types, for search and display ('' for code). */
    static ruleText(rule) {
        if (!rule) return '';
        if (typeof rule.replacement === 'string') {
            if (rule.options && rule.options.rawMode) return rule.replacement;
            return rule.replacement
                .replace(/\{Enter\}/gi, '\n')
                .replace(/\{Tab\}/gi, '\t')
                .replace(/\{Space\}/gi, ' ')
                .replace(/\{([{}!#+^])\}/g, '$1')
                .replace(/\{[^{}]*\}/g, '');
        }
        return rule.label || '';
    }

    /** -1 (no match) or 0..5 (exact, start, whole word, word start, word end, inside). */
    static matchTier(rule, pattern, query) {
        const text = HotstringHelper.ruleText(rule);
        const trimmed = text.trim();
        const trigger = String(rule.kind === 'regex' ? (rule.example || '') : (rule.trigger || ''));
        const test = (src, s) => new RegExp(src, 'i').test(s);
        if ((trimmed && test('^' + pattern + '$', trimmed)) || (trigger && test('^' + pattern + '$', trigger))) return 0;
        if (!text) return -1;
        if (test('^' + pattern, trimmed)) return 1;
        if (test('\\b' + pattern + '\\b', text)) return 2;
        if (test('\\b' + pattern + '\\B', text)) return 3;
        if (test('\\B' + pattern + '\\b', text)) return 4;
        if (test(pattern, text)) return 5;
        return -1;
    }

    // --- Events ---

    _onKeydown(e) {
        if (!this.enabled || !this.target) return;
        if (e.isComposing || e.keyCode === 229) return;
        if (this._postTimer) {
            // postSearch waits for no key after the "'".
            clearTimeout(this._postTimer);
            this._postTimer = null;
        }
        if (this._hotkeyOwned(e)) return;          // the hotkey manager gives it to us
        // An earlier listener (a host hotkey) took the key: one owner only.
        // An open search ends, so the manager is not left paused.
        if (e.defaultPrevented) {
            if (this._search) this._end();
            return;
        }
        const s = this._search;
        if (!s) {
            if (this.keyword && this._chordMatch(e, this.keyword)) {
                if (this._startKeyword()) HotstringHelper._block(e);
                return;
            }
            this._pendingPre = !!this.options.preSearch && e.key === this.options.preSearch &&
                !e.ctrlKey && !e.altKey && !e.metaKey;
            return;
        }
        if (this._overlayKey(e)) {
            HotstringHelper._block(e);
            return;
        }
        if (!this._search) return;
        if (s.mode === 'pre' && (e.key === 'Backspace' || e.key === 'Shift')) return;
        if (s.mode === 'pre' && e.key && e.key.length === 1 && /[\w*?]/.test(e.key) &&
            !e.ctrlKey && !e.altKey && !e.metaKey) {
            return;          // a query character: the input event updates the query
        }
        this._end();
    }

    // stopImmediatePropagation: also the later listeners on the same element
    // (a HotkeyManager made after the helper, page code on the textarea).
    static _block(e) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    }

    // The keys of an open search: digits, Shift+digits, Space, Esc,
    // PageUp/PageDown. Returns true when the helper took the key (the caller
    // blocks it). A key that closes the search returns false: it goes on.
    _overlayKey(e) {
        const s = this._search;
        if (!s || e.ctrlKey || e.altKey || e.metaKey) return false;
        const digit = /^Digit(\d)$/.exec(e.code || '') || (/^\d$/.test(e.key) ? [null, e.key] : null);
        if (digit) {
            if (!s.visible) {
                this._end();
                return false;
            }
            const n = Number(digit[1]);
            this._choose(n === 0 ? 9 : n - 1, { capital: !!e.shiftKey });
            return true;
        }
        switch (e.key) {
            case ' ':
                if (s.query.length >= this.options.minChars) {
                    this._runSearch();
                    if (s.results.length) {
                        this._choose(0, { space: s.mode !== 'keyword' });
                        return true;
                    }
                }
                this._end();
                return false;
            case 'Escape':
                if (s.visible || s.mode !== 'pre') {
                    this._cancel();
                    return true;
                }
                this._end();
                return false;
            case 'PageDown':
            case 'PageUp':
                if (s.visible) {
                    this._turnPage(e.key === 'PageDown' ? 1 : -1);
                    return true;
                }
                this._end();
                return false;
            case 'Backspace':
                if (s.mode !== 'pre') this._end();
                return false;
            default:
                return false;
        }
    }

    _onInput(e) {
        if (!this.enabled || !this.target) return;
        // IME pre-edit text is not typed yet.
        if (e && (e.isComposing || e.inputType === 'insertCompositionText')) return;
        const t = this.target;
        const s = this._search;
        if (s) {
            if (s.mode !== 'pre') return;
            const caret = t.selectionStart;
            const value = String(t.value);
            if (t.selectionStart !== t.selectionEnd || caret <= s.start ||
                value[s.start] !== this.options.preSearch) {
                this._end();
                return;
            }
            const query = value.slice(s.start + 1, caret);
            if (!query || !/^[\w*?]+$/.test(query)) {
                this._end();
                return;
            }
            s.query = query;
            s.end = caret;
            this._schedule();
            return;
        }
        // The manager's own edit (an expansion) sends input events too.
        if (this.hm.isBusy()) return;
        const data = e && typeof e.data === 'string' ? e.data : '';
        if (this._pendingPre && data === this.options.preSearch) {
            this._pendingPre = false;
            this._startPre();
            return;
        }
        if (this.options.postSearch && data === this.options.postSearch) {
            this._postTimer = setTimeout(() => {
                this._postTimer = null;
                this._startPost();
            }, this.options.postDelay);
        }
    }

    _chordMatch(e, chord) {
        if (!!e.altKey !== chord.alt || !!e.ctrlKey !== chord.ctrl ||
            !!e.shiftKey !== chord.shift || !!e.metaKey !== chord.meta) return false;
        if (chord.code) return e.code === chord.code;
        return String(e.key || '').toLowerCase() === chord.key;
    }

    // --- Search life ---

    _startPre() {
        const t = this.target;
        if (this.hm.isBusy() || t.selectionStart !== t.selectionEnd) return;
        const start = t.selectionStart - 1;
        if (start < 0 || String(t.value)[start] !== this.options.preSearch) return;
        this._open({ mode: 'pre', start, end: start + 1, query: '' });
    }

    _startPost() {
        const t = this.target;
        if (!t || this._search || this.hm.isBusy() || t.selectionStart !== t.selectionEnd) return;
        const caret = t.selectionStart;
        const before = String(t.value).slice(0, caret);
        const mark = this.options.postSearch;
        if (!before.endsWith(mark)) return;
        const m = /[\w*?]+$/.exec(before.slice(0, -mark.length));
        if (!m) return;
        this._open({ mode: 'post', start: m.index, end: caret, query: m[0] });
        this._runSearch();
    }

    _startKeyword() {
        const t = this.target;
        if (this.hm.isBusy()) return false;
        const selected = String(t.value).slice(t.selectionStart, t.selectionEnd);
        const query = selected.trim();
        if (!query || !/\w/.test(query)) return false;
        // Replace the selected text without the spaces around it.
        const start = t.selectionStart + (selected.length - selected.replace(/^\s+/, '').length);
        const end = start + query.length;
        this._open({ mode: 'keyword', start, end, query });
        this._runSearch();
        return true;
    }

    _open(s) {
        this._end();
        this._search = Object.assign({ results: [], page: 1, visible: false, message: '' }, s);
        this._search.text = String(this.target.value).slice(s.start, s.end);
        // Resume at the end only a pause that the helper made.
        this._ownsPause = !this.hm.isPaused;
        if (this._ownsPause) this.hm.pause();
    }

    _end() {
        if (this._searchTimer) {
            clearTimeout(this._searchTimer);
            this._searchTimer = null;
        }
        if (this._postTimer) {
            clearTimeout(this._postTimer);
            this._postTimer = null;
        }
        this._pendingPre = false;
        const had = !!this._search;
        this._search = null;
        this._hide();
        if (had && this._ownsPause) this.hm.resume();
        this._ownsPause = false;
    }

    _schedule() {
        const s = this._search;
        if (this._searchTimer) clearTimeout(this._searchTimer);
        this._searchTimer = null;
        if (s.query.length < this.options.minChars) {
            s.results = [];
            s.visible = false;
            this._hide();
            return;
        }
        this._searchTimer = setTimeout(() => {
            this._searchTimer = null;
            if (this._search === s) this._runSearch();
        }, this.options.delay);
    }

    _runSearch() {
        const s = this._search;
        if (!s) return;
        if (this._searchTimer) {
            clearTimeout(this._searchTimer);
            this._searchTimer = null;
        }
        s.results = this.search(s.query);
        s.page = 1;
        s.message = '';
        s.visible = true;
        this._render();
    }

    _pageCount() {
        const s = this._search;
        return s ? Math.max(1, Math.ceil(s.results.length / this.options.pageSize)) : 0;
    }

    _turnPage(step) {
        const s = this._search;
        const next = s.page + step;
        if (next < 1 || next > this._pageCount()) return;
        s.page = next;
        s.message = '';
        this._render();
    }

    // The range of the search text, if the text is still as it was.
    _range() {
        const s = this._search;
        const t = this.target;
        const value = String(t.value);
        const end = s.mode === 'pre' ? t.selectionStart : s.end;
        const text = value.slice(s.start, end);
        if (s.mode === 'pre') {
            if (text !== this.options.preSearch + s.query) return null;
        } else if (text !== s.text) {
            return null;
        }
        return { start: s.start, end };
    }

    // Esc: remove the search key and keep the query.
    _cancel() {
        const s = this._search;
        const range = this._range();
        const t = this.target;
        this._end();
        if (!range) return;
        if (s.mode === 'pre') {
            this.hm.replaceText(range.start, range.start + 1, '', t.selectionStart - 1);
        } else if (s.mode === 'post') {
            const mark = this.options.postSearch.length;
            this.hm.replaceText(range.end - mark, range.end, '', range.end - mark);
        }
    }

    _endChar() {
        if (typeof this.options.endChar === 'string' && this.options.endChar) return this.options.endChar;
        const chars = this.hm.endChars;
        if (!chars || chars.has(' ')) return ' ';
        const first = chars.values().next();
        return first.done ? ' ' : first.value;
    }

    // Pick row `index` of the current page.
    _choose(index, { capital = false, space = false } = {}) {
        const s = this._search;
        if (!s || !s.visible) return;
        const item = s.results[(s.page - 1) * this.options.pageSize + index];
        if (!item) {
            this._end();
            return;
        }
        const range = this._range();
        if (!range) {
            this._end();
            return;
        }
        const plan = this._applyPlan(item);
        if (!plan) {
            s.message = 'Preview only: ' + HotstringHelper._ruleName(item.rule);
            this._render();
            return;
        }
        this._end();
        const hm = this.hm;
        if (plan.text !== undefined) {
            let text = plan.text;
            if (capital) text = HotstringHelper._capitalize(text);
            if (space) text += ' ';
            hm.replaceText(range.start, range.end, text);
            return;
        }
        hm.replaceText(range.start, range.end, '', range.start);
        let typed = plan.type;
        if (capital && !(item.rule.options && item.rule.options.caseSensitive)) typed = HotstringHelper._capitalize(typed);
        if (plan.endChar) typed += plan.endChar;
        hm.typeText(typed);
        if (space && !(plan.endChar === ' ' && !(item.rule.options && item.rule.options.omitEndChar))) hm.typeText(' ');
    }

    // How a row goes into the text: { text } (insert), { type, endChar }
    // (type it, the manager fires the rule), or null (preview only).
    _applyPlan(item) {
        const rule = item.rule;
        const options = rule.options || {};
        const plain = rule.kind === 'text' && typeof rule.replacement === 'string' &&
            (options.rawMode || !/[{}]/.test(rule.replacement));
        if (plain) return { text: HotstringHelper.ruleText(rule) };
        if (!item.source.active) return null;
        if (rule.kind === 'regex') return rule.example ? { type: rule.example, endChar: '' } : null;
        if (options.noBackspace) return null;      // AHK: B0 rules are not simulated
        return { type: String(rule.trigger), endChar: options.fireImmediately ? '' : this._endChar() };
    }

    _sources() {
        let list = this.options.sources;
        if (typeof list === 'function') list = list();
        if (!Array.isArray(list)) {
            list = [{ name: '', rules: this.hm.listRules(), active: true }];
        }
        return list.filter((src) => src && Array.isArray(src.rules));
    }

    static _capitalize(text) {
        return text.replace(/^(\s*)(\S)/, (m, sp, ch) => sp + ch.toUpperCase());
    }

    static _ruleName(rule) {
        return rule.kind === 'regex' ? (rule.label || rule.trigger) : String(rule.trigger);
    }

    // At most maxLines lines; later lines indented; a cut ends with " ......".
    static _cutText(text, maxLines) {
        const lines = String(text).split('\n');
        const kept = lines.slice(0, maxLines).map((line, i) => (i ? '    ' + line : line)).join('\n');
        return lines.length > maxLines ? kept + ' ......' : kept;
    }

    // --- Overlay (only with a DOM) ---

    _render() {
        const s = this._search;
        const t = this.target;
        if (!s || !t || typeof document === 'undefined' || !t.ownerDocument || !t.ownerDocument.createElement) return;
        const doc = t.ownerDocument;
        if (!this._el) {
            const el = doc.createElement('div');
            el.className = this.options.className;
            el.setAttribute('role', 'listbox');
            Object.assign(el.style, {
                position: 'fixed', zIndex: '2147483000', maxWidth: 'min(70ch, 90vw)',
                maxHeight: '80vh', overflow: 'hidden', padding: '6px 10px', fontSize: '13px',
                background: 'Canvas', color: 'CanvasText', border: '1px solid GrayText',
                borderRadius: '4px', boxShadow: '0 4px 16px rgba(0,0,0,.25)', opacity: '0.97'
            });
            // Keep the focus in the text: a click on a row picks it.
            el.addEventListener('mousedown', (e) => {
                e.preventDefault();
                const row = e.target && e.target.closest ? e.target.closest('[data-row]') : null;
                if (row) this._choose(Number(row.getAttribute('data-row')));
            });
            el.addEventListener('wheel', (e) => {
                e.preventDefault();
                this._turnPage(e.deltaY > 0 ? 1 : -1);
            }, { passive: false });
            (this.options.container || doc.body).appendChild(el);
            this._el = el;
        }
        const el = this._el;
        el.textContent = '';
        const add = (cls, text, attrs) => {
            const div = doc.createElement('div');
            div.className = this.options.className + '-' + cls;
            div.textContent = text;
            div.style.whiteSpace = 'pre-wrap';
            if (attrs) for (const k of Object.keys(attrs)) div.setAttribute(k, attrs[k]);
            el.appendChild(div);
            return div;
        };
        add('title', '[' + this.options.title + '] ' + s.query).style.opacity = '0.7';
        const size = this.options.pageSize;
        const first = (s.page - 1) * size;
        const rows = s.results.slice(first, first + size);
        let lastSource = null;
        rows.forEach((item, i) => {
            if (item.source !== lastSource && item.source.name) {
                add('source', '---   ' + item.source.name + '   ---').style.marginTop = '6px';
            }
            lastSource = item.source;
            const key = i === 9 ? 0 : i + 1;
            const text = HotstringHelper._cutText(HotstringHelper.ruleText(item.rule), this.options.maxLines);
            const row = add('row', '[' + key + '] ' + HotstringHelper._ruleName(item.rule) + ': ' + text,
                { 'data-row': String(i), role: 'option' });
            row.style.marginTop = '4px';
            row.style.cursor = 'pointer';
            if (!item.source.active) row.style.opacity = '0.75';
        });
        add('footer', s.message || (s.results.length ? 'Page ' + s.page + '/' + this._pageCount() : 'No match.'))
            .style.marginTop = '6px';
        this._place();
    }

    _hide() {
        if (this._el && this._el.parentNode) this._el.parentNode.removeChild(this._el);
        this._el = null;
    }

    _place() {
        const el = this._el;
        const t = this.target;
        const s = this._search;
        if (!el || !s) return;
        const win = t.ownerDocument.defaultView;
        const point = HotstringHelper.caretPoint(t, s.start);
        const box = el.getBoundingClientRect();
        let x = point.left;
        let y = point.top + point.height + 4;
        if (y + box.height > win.innerHeight && point.top - box.height - 4 >= 0) y = point.top - box.height - 4;
        x = Math.max(0, Math.min(x, win.innerWidth - box.width));
        y = Math.max(0, Math.min(y, win.innerHeight - box.height));
        el.style.left = x + 'px';
        el.style.top = y + 'px';
    }

    /** Screen position of character `pos` in a textarea or input: { left, top, height }. */
    static caretPoint(t, pos) {
        const doc = t.ownerDocument;
        const win = doc.defaultView;
        const cs = win.getComputedStyle(t);
        const div = doc.createElement('div');
        const copy = ['boxSizing', 'width', 'height', 'overflowX', 'overflowY', 'borderTopWidth',
            'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderStyle', 'paddingTop',
            'paddingRight', 'paddingBottom', 'paddingLeft', 'fontStyle', 'fontVariant', 'fontWeight',
            'fontStretch', 'fontSize', 'lineHeight', 'fontFamily', 'textAlign', 'textTransform',
            'textIndent', 'letterSpacing', 'wordSpacing', 'tabSize'];
        for (const p of copy) div.style[p] = cs[p];
        Object.assign(div.style, {
            position: 'absolute', visibility: 'hidden', top: '0', left: '-9999px',
            whiteSpace: t.tagName === 'INPUT' ? 'pre' : 'pre-wrap', overflowWrap: 'break-word'
        });
        div.textContent = String(t.value).slice(0, pos);
        const span = doc.createElement('span');
        span.textContent = String(t.value).slice(pos) || '.';
        div.appendChild(span);
        doc.body.appendChild(div);
        const rect = t.getBoundingClientRect();
        const lineHeight = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 13) * 1.2;
        const point = {
            left: rect.left + span.offsetLeft + (parseFloat(cs.borderLeftWidth) || 0) - t.scrollLeft,
            top: rect.top + span.offsetTop + (parseFloat(cs.borderTopWidth) || 0) - t.scrollTop,
            height: lineHeight
        };
        doc.body.removeChild(div);
        return point;
    }
});
