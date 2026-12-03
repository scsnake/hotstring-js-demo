/**
 * Hotstring.js
 * A robust, buffer-based text expansion library for the web.
 * Supports common AHK v1/v2 hotstring options.
 * @version 1.12.0
 * @license MIT
 */
// Reload-safe: re-injecting the script must not throw "already declared".
// `var` allows redeclaration, and the `||` short-circuit keeps the existing
// class (and its WeakMap of managers) intact across re-loads.
var HotstringManager = globalThis.HotstringManager || (globalThis.HotstringManager = class HotstringManager {
    constructor(targetElement, options = {}) {
        // Idempotent: a second `new HotstringManager(sameElement)` returns the
        // existing manager instead of stacking duplicate event listeners.
        const existing = HotstringManager._managers && HotstringManager._managers.get(targetElement);
        if (existing) return existing;

        this.target = targetElement;
        this.buffer = "";
        // Recognizer ring-buffer cap. Triggers longer than this are silently
        // unmatchable, so bump if a consumer registers very long triggers.
        const requestedMax = Number(options.maxBuffer) | 0;
        this.maxBuffer = requestedMax > 0 ? requestedMax : 60;
        this.hotstrings = [];
        this.immediateIndex = new Map();
        this.endCharIndex = new Map();
        this.regexHotstrings = [];
        this.defaultOptions = "";
        this.currentHotIf = null;
        this.lastEndChar = "";
        this.lastHotkey = "";
        // Host context (see setContext). Not rule state: reset() and
        // clear() keep it.
        this._context = Object.freeze({});

        this.muteMode = false;
        this.muteBuffer = "";

        this.isLocked = false;
        this.lockBuffer = [];
        this.isReplacing = false;

        this.isSuspended = false;
        // pause(): no key goes into the buffer and no rule fires (a search
        // popup owns the typing). Not the AHK Suspend (toggleSuspend).
        this.isPaused = false;

        // True between compositionstart and compositionend (IME pre-edit).
        this.isComposing = false;
        // IME text committed while the input lock was active.
        this._lockComposed = '';

        // Tab handling:
        //   'tab-only' (default) — capture unmodified Tab; never Shift+Tab;
        //                          yield when another listener already
        //                          called preventDefault().
        //   'all'                — also capture Shift+Tab (pre-1.7 behavior).
        //   'none'               — never capture Tab.
        this.captureTab = ['tab-only', 'all', 'none'].includes(options.captureTab)
            ? options.captureTab
            : 'tab-only';

        // Reset buffer on mouse click by default
        this.resetOnMouse = true;

        // Default EndChars
        this.endChars = new Set(HotstringManager.DEFAULT_END_CHARS);

        this._bindEvents();

        if (!HotstringManager._managers) HotstringManager._managers = new WeakMap();
        if (targetElement) HotstringManager._managers.set(targetElement, this);
    }

    // --- Public API ---

    setMuteMode(enabled) {
        this.muteMode = enabled;
        if (!enabled) {
            this.muteBuffer = "";
            this._updateDebug();
        }
    }

    toggleSuspend() {
        this.isSuspended = !this.isSuspended;
        return this.isSuspended;
    }

    /**
     * Stop the recognizer: typed keys do not go into the buffer and no
     * rule fires, until resume(). Other editor code (a search popup) owns
     * the typing in that time. The buffer is cleared at both ends, so the
     * keys typed during the pause never reach the next hotstring. Unlike
     * the AHK Suspend (toggleSuspend), it has no exempt rules. reset() and
     * clear() keep the pause.
     */
    pause() {
        this.isPaused = true;
        this._resetBuffer('pause');
        return this;
    }

    resume() {
        if (this.isPaused) {
            this.isPaused = false;
            this._resetBuffer('resume');
        }
        return this;
    }

    /**
     * The rules as plain objects, in match order, for a rule list or a
     * search (Hotstring Helper). Changing an object does not change a rule.
     *   kind         'text' | 'function' | 'regex'
     *   definition   ':*:btw' as added (regex: the pattern as a string)
     *   trigger      the trigger text (regex: the pattern source)
     *   replacement  the replacement text, or null for a function
     *   options      text rules: the parsed options (fireImmediately, ...)
     *   enabled      false after setEnabled(def, false)
     *   active       the rule can fire now (enabled, not suspended, HotIf)
     *   label        options.label of add()/addRegex(), or ''
     *   example      addRegex options.example: typed text that fires it, or ''
     *   meta         options.meta of add()/addRegex(), or null
     */
    // A copy of plain data (arrays and plain objects); other values as is.
    static _cloneData(value) {
        if (Array.isArray(value)) return value.map((v) => HotstringManager._cloneData(v));
        // A plain object, also from another window (its prototype is that window's Object.prototype).
        const proto = value && typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
        if (proto === null || (proto && Object.getPrototypeOf(proto) === null)) {
            const out = {};
            for (const k of Object.keys(value)) out[k] = HotstringManager._cloneData(value[k]);
            return out;
        }
        return value;
    }

    listRules() {
        return this.hotstrings.map((hs) => {
            const regex = hs.type === 'regex';
            const rule = {
                kind: regex ? 'regex' : (typeof hs.replacement === 'function' ? 'function' : 'text'),
                definition: regex ? String(hs.trigger) : hs.originalDefinition,
                trigger: regex ? hs.trigger.source : hs.trigger,
                replacement: typeof hs.replacement === 'string' ? hs.replacement : null,
                enabled: hs.enabled !== false,
                active: this._isHotstringActive(hs),
                label: hs.label || '',
                example: hs.example || '',
                meta: hs.meta === undefined ? null : HotstringManager._cloneData(hs.meta)
            };
            if (!regex) {
                rule.options = {
                    fireImmediately: hs.fireImmediately, insideWord: hs.insideWord,
                    noBackspace: hs.noBackspace, caseSensitive: hs.caseSensitive,
                    noConformity: hs.noConformity, omitEndChar: hs.omitEndChar,
                    rawMode: hs.rawMode, execute: hs.execute, priority: hs.priority
                };
            }
            return rule;
        });
    }

    /**
     * Clears the current detection buffer programmatically.
     * Equivalent to AHK's Hotstring("Reset")
     */
    reset() {
        this._resetBuffer("Manual Reset");
    }

    /**
     * Host context protocol. The host page tells the manager about the
     * thing the user is writing about (for a RIS: the open study), and
     * dynamic replacements read it at trigger time:
     *   - a function hotstring gets it as `info.context`
     *   - a regex handler gets it as `this.context` (not in an arrow function)
     *   - any code can call `hm.getContext()`
     *
     * setContext REPLACES the whole context, so no field of the previous
     * study stays behind. Call it with no argument to clear the context.
     * Standard field names are in HotstringManager.CONTEXT_FIELDS; a host
     * puts its own data under `extra`. The context is not rule state:
     * reset() and clear() keep it.
     */
    setContext(context) {
        const next = (context && typeof context === 'object') ? Object.assign({}, context) : {};
        this._context = Object.freeze(next);
        this._emit('context', { context: this._context });
        return this;
    }

    /** The current context: a frozen object, never null. */
    getContext() {
        return this._context || HotstringManager._EMPTY_CONTEXT;
    }

    /**
     * True while the manager itself is changing the target (a replacement
     * is in progress, or typing is locked during a delayed/async send).
     * Other editor code should not edit the target while this is true.
     */
    isBusy() {
        return !!(this.isLocked || this.isReplacing);
    }

    /**
     * Edit the target text from other editor code (list continuation,
     * autocomplete, formatting). The edit:
     *   - keeps the browser's undo stack when the target has focus,
     *   - does not fire hotstrings (the new text is not typed text),
     *   - fires one `input` event for host listeners,
     *   - resets the recognizer.
     * @param {number} start
     * @param {number} end
     * @param {string} text
     * @param {number} [caret]  caret position after the edit (default: after the text)
     * @returns {boolean} false (and no edit) while isBusy() or without a target
     */
    replaceText(start, end, text, caret) {
        const input = this.target;
        if (!input || this.isBusy()) return false;
        const length = String(input.value || '').length;
        const clamp = (n) => Math.max(0, Math.min(length, Number(n) || 0));
        let from = clamp(start);
        let to = clamp(end);
        if (to < from) [from, to] = [to, from];
        const value = text == null ? '' : String(text);
        this.isReplacing = true;
        try {
            this._replaceRange(input, from, to, value);
            this._flushInputEvent(input);
        } finally {
            this.isReplacing = false;
        }
        const after = String(input.value || '').length;
        const pos = typeof caret === 'number' ? Math.max(0, Math.min(after, caret)) : from + value.length;
        if (typeof input.setSelectionRange === 'function') input.setSelectionRange(pos, pos);
        this._resetBuffer('replaceText');
        return true;
    }

    /**
     * Insert text at the caret as if the user typed it: hotstrings fire on
     * it, like on keys. Use it when other editor code takes a key (Enter in
     * a list) and still wants hotstrings to see that key. One character at a
     * time: each trigger then sees the caret where the typing is.
     *
     * Like real keys:
     *   - while typing is locked (key delay, async handler), the text waits
     *     in the lock queue and is typed after the lock; this also applies
     *     to the rest of the text when a trigger in it starts the lock,
     *   - in mute mode, characters go to the mute buffer; a line break and
     *     a tab are inserted,
     *   - host listeners get one `input` event for each character
     *     (insertText with data, or insertLineBreak).
     *
     * Call it from a key handler, not from an `input` handler: Chrome
     * refuses an edit command inside the input event of another one, and
     * the expansion would then lose the undo stack.
     * @param {string} text
     * @returns {boolean} false (and no edit) during a replacement or without a target
     */
    typeText(text) {
        const input = this.target;
        if (!input || this.isReplacing) return false;
        const chars = Array.from(text == null ? '' : String(text));
        if (input.selectionStart !== input.selectionEnd) this._resetBuffer('typeText over selection');
        for (let i = 0; i < chars.length; i++) {
            const ch = chars[i];
            if (this.isLocked) {
                // A trigger locked typing: the rest waits in the lock queue.
                for (const rest of chars.slice(i)) {
                    this.lockBuffer.push(rest === '\n' ? 'Enter' : rest === '\t' ? 'Tab' : rest);
                }
                return true;
            }
            if (this.isPaused) {
                this._typeChar(input, ch);
                continue;
            }
            if (this.muteMode && ch !== '\n' && ch !== '\t') {
                if (this.endChars.has(ch)) this._processMuteBuffer(ch);
                else { this.muteBuffer += ch; this._updateDebug(); }
                continue;
            }
            this._typeChar(input, ch);
            if (this.muteMode) continue;
            this._processInputChar(ch);
        }
        return true;
    }

    // One typed character, with the input event a real key gives.
    _typeChar(input, ch) {
        const lineBreak = ch === '\n';
        this.isReplacing = true;
        try {
            const start = input.selectionStart;
            const end = input.selectionEnd;
            if (typeof document !== 'undefined' && typeof document.execCommand === 'function' &&
                document.activeElement === input) {
                let ok = false;
                try {
                    input.setSelectionRange(start, end);
                    ok = lineBreak ? document.execCommand('insertLineBreak') : document.execCommand('insertText', false, ch);
                } catch (e) {
                    ok = false;
                }
                if (ok) return;
            }
            input.setRangeText(ch, start, end, 'end');
            const init = { bubbles: true, inputType: lineBreak ? 'insertLineBreak' : 'insertText', data: lineBreak ? null : ch };
            let ev = null;
            if (typeof InputEvent === 'function') ev = new InputEvent('input', init);
            else if (typeof Event === 'function') ev = Object.assign(new Event('input', { bubbles: true }), { inputType: init.inputType, data: init.data });
            if (ev) input.dispatchEvent(ev);
        } finally {
            this.isReplacing = false;
        }
    }

    /**
     * AHK-like runtime API.
     * Examples:
     *   hm.hotstring("EndChars", "...")      -> get/set EndChars
     *   hm.hotstring("MouseReset", false)    -> get/set mouse reset
     *   hm.hotstring("Reset")                -> reset recognizer
     *   hm.hotstring("C R")                  -> default options for later additions
     *   hm.hotstring("::btw", "by the way")  -> create/update
     *   hm.hotstring("::btw", null, "Off")   -> disable
     */
    hotstring(string, replacement, onOffToggle) {
        if (typeof string !== 'string') throw new Error("Hotstring API requires a string command or definition.");

        const command = string.trim();
        const lower = command.toLowerCase();

        if (lower === 'reset') {
            this.reset();
            return true;
        }

        if (lower === 'endchars') {
            const oldValue = this.endCharsString;
            if (replacement !== undefined) this.setEndChars(String(replacement));
            return oldValue;
        }

        if (lower === 'mousereset') {
            const oldValue = this.resetOnMouse;
            if (replacement !== undefined) this.resetOnMouse = !!replacement;
            return oldValue;
        }

        if (lower === 'maxbuffer') {
            const oldValue = this.maxBuffer;
            if (replacement !== undefined) {
                const next = Number(replacement) | 0;
                if (next > 0) {
                    this.maxBuffer = next;
                    if (this.buffer.length > next) this.buffer = this.buffer.slice(-next);
                }
            }
            return oldValue;
        }

        if (!command.startsWith(':')) {
            return this.setDefaultOptions(command);
        }

        let hs = this._findHotstring(command);
        if (!hs && (replacement === undefined || replacement === null)) return null;

        if (!hs) {
            this.add(command, replacement);
            hs = this._findHotstring(command);
        } else if (replacement !== undefined && replacement !== null) {
            hs.replacement = replacement;
            hs.execute = typeof replacement === 'function' || hs.execute;
        }

        if (onOffToggle !== undefined) {
            this._applyOnOffToggle(hs, onOffToggle);
        }

        return hs;
    }

    Hotstring(...args) {
        return this.hotstring(...args);
    }

    setDefaultOptions(optionsStr = "") {
        const oldValue = this.defaultOptions;
        this.defaultOptions = (optionsStr || '').replace(/\s+/g, '').toUpperCase();
        return oldValue;
    }

    setHotIf(predicate = null) {
        const oldValue = this.currentHotIf;
        this.currentHotIf = typeof predicate === 'function' ? predicate : null;
        return oldValue;
    }

    /**
     * Programmatically trigger a hotstring by its definition string.
     * Matches the original definition provided in add().
     * @param {string} definition - E.g. ":*:btw"
     */
    trigger(definition) {
        const hs = this._findHotstring(definition);
        if (!hs) {
            console.warn(`Hotstring definition not found: ${definition}`);
            return;
        }
        // Execute with 0 backspace (simulated trigger), empty end char, default case
        this._triggerAction(hs, "", 0, 0, "");
    }

    /**
     * Search hotstrings by content (replacement text).
     * @param {string|RegExp} query - Text to find in the replacement.
     * @returns {string[]} Array of matching trigger definitions (e.g. [":*:btw"])
     */
    search(query) {
        const results = [];
        const isRegex = query instanceof RegExp;
        const lowerQuery = !isRegex && typeof query === 'string' ? query.toLowerCase() : "";

        for (const hs of this.hotstrings) {
            let match = false;

            // Determine content to search (Replacement text or Function string)
            let content = "";
            if (typeof hs.replacement === 'string') {
                content = hs.replacement;
            } else if (typeof hs.replacement === 'function') {
                content = hs.replacement.toString();
            }

            if (isRegex) {
                if (query.test(content)) match = true;
            } else {
                if (content.toLowerCase().includes(lowerQuery)) match = true;
            }

            if (match) {
                if (hs.originalDefinition) {
                    results.push(hs.originalDefinition);
                } else if (hs.type === 'regex') {
                    results.push(hs.trigger.toString());
                }
            }
        }
        return results;
    }

    /**
     * Read-only getter for current EndChars
     */
    get endCharsString() {
        return Array.from(this.endChars).join('');
    }

    /**
     * Sets #Hotstring NoMouse behavior
     */
    setNoMouse(enabled) {
        this.resetOnMouse = !enabled;
    }

    /**
     * Dynamically sets the EndChars list.
     * Equivalent to AHK's #Hotstring EndChars
     * @param {string} charsStr - String containing all end characters
     */
    setEndChars(charsStr) {
        this.endChars = new Set(charsStr.split(''));
    }

    add(definition, replacement, options = {}) {
        this._addHotstring(definition, replacement, true, options);
    }

    _addHotstring(definition, replacement, shouldSort = true, options = {}) {
        const effectiveDefinition = this._applyDefaultOptions(definition);
        const parsed = this._parseDefinition(effectiveDefinition);
        if (!parsed) throw new Error(`Invalid definition syntax: ${definition}`);
        if (typeof replacement === 'function') parsed.execute = true;
        // Store original definition for programmatic access
        this.hotstrings.push({
            type: 'text',
            originalDefinition: definition,
            effectiveDefinition,
            enabled: options.enabled !== false,
            condition: typeof options.condition === 'function' ? options.condition : this.currentHotIf,
            label: typeof options.label === 'string' ? options.label : '',
            meta: options.meta,
            ...parsed,
            replacement
        });
        if (shouldSort) this._sortHotstrings(); // Respect Pn priority and length
    }

    remove(definition) {
        const before = this.hotstrings.length;
        this.hotstrings = this.hotstrings.filter(h => h.originalDefinition !== definition);
        const removed = this.hotstrings.length !== before;
        if (removed) this._sortHotstrings();
        return removed;
    }

    setEnabled(definition, enabled) {
        const hs = this._findHotstring(definition);
        if (!hs) return false;
        hs.enabled = enabled;
        return true;
    }

    toggle(definition) {
        const hs = this._findHotstring(definition);
        if (!hs) return null;
        hs.enabled = !hs.enabled;
        return hs.enabled;
    }

    addRegex(regexPattern, action, options = {}) {
        let source = regexPattern.source;
        if (!source.endsWith('$')) source += '$';
        const finalRegex = new RegExp(source, regexPattern.flags);

        this.hotstrings.push({
            type: 'regex',
            trigger: finalRegex,
            replacement: action,
            label: typeof options.label === 'string' ? options.label : '',
            example: typeof options.example === 'string' ? options.example : '',
            meta: options.meta,
            enabled: options.enabled !== false,
            condition: typeof options.condition === 'function' ? options.condition : this.currentHotIf,
            priority: options.priority || 0,
            options: {
                async: options.async || false,
                blockInput: options.blockInput !== false,
                timeout: options.timeout || 3000
            }
        });
        this._sortHotstrings();
    }

    // --- Import / Conversion Logic with AHK Escape Support ---

    /**
     * Helper to convert AHK escape sequences to JS characters.
     * Preserves literal backslashes (\).
     */
    _parseAHKEscapes(str) {
        if (!str) return "";
        // Replace common AHK escapes. Literal backslashes are preserved.
        return str.replace(/`./g, (match) => {
            const char = match[1];
            switch (char) {
                case 'n': return '\n';
                case 'r': return '\r';
                case 't': return '\t';
                case 's': return ' ';
                case 'b': return '\b';
                case ';': return ';';
                case ',': return ',';
                case '%': return '%';
                case '`': return '`';
                case '"': return '"';
                case "'": return "'";
                default: return char; // For unknown, return the char literally
            }
        });
    }

    _stripAHKComment(line) {
        let escaped = false;
        for (let i = 0; i < line.length; i++) {
            const char = line[i];
            if (escaped) {
                escaped = false;
                continue;
            }
            if (char === '`') {
                escaped = true;
                continue;
            }
            if (char === ';' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
                return line.slice(0, i).replace(/[ \t]+$/, '');
            }
        }
        return line;
    }

    _composeDefinition(optionsStr, trigger) {
        return `:${optionsStr || ''}:${trigger}`;
    }

    // Parses the `(` line of an AHK continuation section. Recognized options:
    //   Join<sep>   — set inter-line separator (default "\n"); `<sep>` may be
    //                 empty (`Join` alone → concatenate with no delimiter).
    //   LTrim       — strip leading whitespace from each continuation line.
    //   LTrim0      — explicitly disable LTrim (default).
    //   RTrim0      — disable the default trailing-whitespace trim.
    // Unknown tokens are ignored.
    _parseContinuationOptions(openLine) {
        const result = { joinSep: '\n', lTrim: false, rTrim0: false };
        const body = openLine.replace(/^\(\s*/, '').replace(/\s*$/, '');
        if (!body) return result;
        const tokens = body.split(/\s+/);
        for (const tok of tokens) {
            if (!tok) continue;
            if (/^join/i.test(tok)) {
                const sep = tok.slice(4);
                result.joinSep = this._parseAHKEscapes(sep);
            } else if (/^ltrim0$/i.test(tok)) {
                result.lTrim = false;
            } else if (/^ltrim$/i.test(tok)) {
                result.lTrim = true;
            } else if (/^rtrim0$/i.test(tok)) {
                result.rTrim0 = true;
            } else if (/^rtrim$/i.test(tok)) {
                result.rTrim0 = false;
            }
        }
        return result;
    }

    parseAHK(input, options = {}) {
        const version = options.version || 'v1';
        const records = [];
        const errors = [];
        const defaults = { options: '' };
        const lines = typeof input === 'string' ? input.split(/\r?\n/) : [];

        const addError = (lineNumber, msg, text) => errors.push({ line: lineNumber, msg, item: text });
        const normalizeOptions = (opts) => (opts || '').replace(/\s+/g, '').toUpperCase();

        const HEADER_RE = /^:(.*?):(.*?)::(.*)$/;
        const BODY_REASON = `${version.toUpperCase()} hotstring script/function bodies are not converted to JS callbacks`;
        // Next line that is not blank, a `;` comment, or inside `/* */`.
        const nextSignificant = (from) => {
            let inComment = false;
            for (let k = from; k < lines.length; k++) {
                const t = lines[k].trim();
                if (inComment) {
                    if (t.startsWith('*/') || t.endsWith('*/')) inComment = false;
                    continue;
                }
                if (t.startsWith('/*')) {
                    if (!(t.length > 3 && t.endsWith('*/'))) inComment = true;
                    continue;
                }
                if (t && !t.startsWith(';')) return k;
            }
            return -1;
        };
        // Stacked labels (`:*:a::` directly above `:*:b::text`) wait here
        // until the label that carries the replacement or body is parsed.
        let pending = [];
        let inBlockComment = false;

        for (let i = 0; i < lines.length; i++) {
            const rawLine = lines[i];
            const trimmed = rawLine.trim();
            const lineNumber = i + 1;

            if (inBlockComment) {
                if (trimmed.startsWith('*/') || trimmed.endsWith('*/')) inBlockComment = false;
                continue;
            }
            if (trimmed.startsWith('/*')) {
                if (!(trimmed.length > 3 && trimmed.endsWith('*/'))) inBlockComment = true;
                continue;
            }

            if (!trimmed || trimmed.startsWith(';')) continue;

            const directive = trimmed.match(/^#Hotstring(?:(?:\s*,\s*|\s+)(.+))?$/i);
            if (directive) {
                const body = (directive[1] || '').trim();
                const endChars = body.match(/^EndChars\s+(.+)$/i);
                if (/^NoMouse$/i.test(body)) {
                    records.push({ type: 'directive', name: 'NoMouse', value: true, line: lineNumber, version });
                } else if (/^Reset$/i.test(body)) {
                    defaults.options = '';
                    records.push({ type: 'directive', name: 'Reset', value: null, line: lineNumber, version });
                } else if (endChars) {
                    records.push({ type: 'directive', name: 'EndChars', value: this._parseAHKEscapes(endChars[1]), line: lineNumber, version });
                } else if (body) {
                    defaults.options += normalizeOptions(body);
                    records.push({ type: 'directive', name: 'Options', value: defaults.options, line: lineNumber, version });
                } else {
                    addError(lineNumber, 'Unsupported #Hotstring directive', rawLine);
                }
                continue;
            }

            const line = this._stripAHKComment(rawLine);
            const match = line.match(HEADER_RE);
            if (!match) continue;

            const localOptions = normalizeOptions(match[1]);
            const optionsStr = defaults.options + localOptions;
            const trigger = this._parseAHKEscapes(match[2]);
            let replacement = match[3];

            // This label plus any stacked labels directly above it.
            const labels = pending.concat([{ line: lineNumber, options: optionsStr, trigger, item: rawLine }]);
            pending = [];
            const markUnsupported = () => {
                for (const label of labels) {
                    records.push({ type: 'unsupported', reason: BODY_REASON, line: label.line, item: label.item });
                }
            };

            if (!replacement || replacement.trim() === '') {
                const k = nextSignificant(i + 1);
                const nextTrimmed = k >= 0 ? lines[k].trim() : '';
                if (nextTrimmed.startsWith('(')) {
                    const sectionOpts = this._parseContinuationOptions(nextTrimmed);
                    const blockContent = [];
                    let foundEnd = false;
                    let j = k + 1;

                    while (j < lines.length) {
                        if (lines[j].trim().startsWith(')')) {
                            foundEnd = true;
                            i = j;
                            break;
                        }
                        blockContent.push(lines[j]);
                        j++;
                    }

                    if (!foundEnd) {
                        addError(lineNumber, 'Unclosed multiline continuation section', rawLine);
                        continue;
                    }

                    let processed = blockContent;
                    if (sectionOpts.lTrim) {
                        processed = processed.map(l => l.replace(/^[ \t]+/, ''));
                    }
                    if (!sectionOpts.rTrim0) {
                        processed = processed.map(l => l.replace(/[ \t]+$/, ''));
                    }
                    replacement = processed.join(sectionOpts.joinSep);
                } else if (nextTrimmed.startsWith('{')) {
                    markUnsupported();

                    let depth = 0;
                    for (let j = k; j < lines.length; j++) {
                        const t = lines[j].trim();
                        if (t.startsWith('{')) depth++;
                        if (t.startsWith('}')) {
                            depth--;
                            if (depth <= 0) {
                                i = j;
                                break;
                            }
                        }
                    }
                    continue;
                } else if (k >= 0 && HEADER_RE.test(this._stripAHKComment(lines[k]))) {
                    // Stacked label: it shares what the next label carries.
                    pending = labels;
                    continue;
                } else if (k >= 0) {
                    // Braceless v1 body (`::qq::` / `Send hi` / `return`).
                    // Never register it as an empty replacement: that would
                    // silently erase what the user typed.
                    markUnsupported();
                    let j = k;
                    for (; j < lines.length; j++) {
                        const t = lines[j].trim();
                        if (/^return\b/i.test(t)) break;
                        // Next hotstring or directive: the body had no
                        // `return`; hand that line back to the main loop.
                        if (t.startsWith('#') || HEADER_RE.test(this._stripAHKComment(lines[j]))) {
                            j--;
                            break;
                        }
                    }
                    i = Math.min(j, lines.length - 1);
                    continue;
                }
            }

            replacement = this._parseAHKEscapes(this._stripAHKComment(replacement));
            for (const label of labels) {
                records.push({
                    type: 'hotstring',
                    line: label.line,
                    version,
                    options: label.options,
                    trigger: label.trigger,
                    replacement,
                    definition: this._composeDefinition(label.options, label.trigger)
                });
            }
        }

        return { version, records, errors };
    }

    convert(input, options = {}) {
        const managerName = options.managerName || 'hm';
        const parsed = this.parseAHK(input, options);
        const lines = [];

        for (const record of parsed.records) {
            if (record.type === 'hotstring') {
                lines.push(`${managerName}.add(${JSON.stringify(record.definition)}, ${JSON.stringify(record.replacement)});`);
            } else if (record.type === 'directive' && record.name === 'EndChars') {
                lines.push(`${managerName}.setEndChars(${JSON.stringify(record.value)});`);
            } else if (record.type === 'directive' && record.name === 'NoMouse') {
                lines.push(`${managerName}.setNoMouse(true);`);
            } else if (record.type === 'directive' && record.name === 'Reset') {
                lines.push(`${managerName}.setDefaultOptions("");`);
            } else if (record.type === 'unsupported') {
                lines.push(`// Unsupported line ${record.line}: ${record.reason}`);
            }
        }

        return { code: lines.join('\n'), records: parsed.records, errors: parsed.errors };
    }

    import(input, options = {}) {
        const result = { added: 0, directives: 0, unsupported: [], errors: [] };
        const parsed = this.parseAHK(input, options);
        result.errors.push(...parsed.errors);

        const handleError = (msg, item, line = null) => {
            if (options.stopOnError) throw new Error(msg);
            result.errors.push({ msg, item, line });
        };

        for (const record of parsed.records) {
            if (record.type === 'directive') {
                if (record.name === 'EndChars') {
                    this.setEndChars(record.value);
                    result.directives++;
                } else if (record.name === 'NoMouse') {
                    this.setNoMouse(true);
                    result.directives++;
                } else if (record.name === 'Reset') {
                    this.setDefaultOptions('');
                    result.directives++;
                } else if (record.name === 'Options') {
                    result.directives++;
                }
                continue;
            }

            if (record.type === 'unsupported') {
                result.unsupported.push(record);
                continue;
            }

            if (record.type === 'hotstring') {
                try {
                    this._addHotstring(record.definition, record.replacement, false, {});
                    result.added++;
                } catch (e) {
                    handleError(`Line ${record.line}: ${e.message}`, record.item || record.definition, record.line);
                }
            }
        }

        if (result.added > 0) this._sortHotstrings();

        return result;
    }

    /**
     * Removes all rules. Directive state (EndChars, default options, HotIf,
     * mouse reset) is kept unless `resetDirectives` is true.
     */
    clear(options = {}) {
        this.hotstrings = [];
        this._rebuildIndexes();
        if (options && options.resetDirectives) {
            this.endChars = new Set(HotstringManager.DEFAULT_END_CHARS);
            this.defaultOptions = "";
            this.currentHotIf = null;
            this.resetOnMouse = true;
        }
    }

    destroy() {
        if (!this._handlers) return;
        const target = this.target;
        if (target) {
            target.removeEventListener('keydown', this._handlers.keydown);
            target.removeEventListener('input', this._handlers.input);
            target.removeEventListener('blur', this._handlers.blur);
            target.removeEventListener('mousedown', this._handlers.mousedown);
            target.removeEventListener('compositionstart', this._handlers.compositionstart);
            target.removeEventListener('compositionend', this._handlers.compositionend);
            if (HotstringManager._managers) HotstringManager._managers.delete(target);
        }
        this._handlers = null;
        this._listeners = null;
        this._context = Object.freeze({});
        this.hotstrings = [];
        this.immediateIndex = new Map();
        this.endCharIndex = new Map();
        this.regexHotstrings = [];
        this.buffer = "";
        this.muteBuffer = "";
        this.lockBuffer = [];
        this.target = null;
    }

    // --- Internal Logic ---

    _bindEvents() {
        this._handlers = {
            keydown: (e) => this._handleKeydown(e),
            input: (e) => this._handleInput(e),
            blur: () => {
                this.isComposing = false;
                this._resetBuffer("Focus Lost");
            },
            mousedown: () => {
                if (this.resetOnMouse) {
                    this._resetBuffer("Mouse Click");
                }
            },
            compositionstart: () => { this.isComposing = true; },
            compositionend: (e) => this._handleCompositionEnd(e)
        };

        this.target.addEventListener('keydown', this._handlers.keydown);
        this.target.addEventListener('input', this._handlers.input);

        // Focus change always resets buffer
        this.target.addEventListener('blur', this._handlers.blur);

        // Mouse click (mousedown to catch caret move before click)
        this.target.addEventListener('mousedown', this._handlers.mousedown);

        // IME (Chinese / Japanese / Korean): pre-edit text is not typed text.
        this.target.addEventListener('compositionstart', this._handlers.compositionstart);
        this.target.addEventListener('compositionend', this._handlers.compositionend);
    }

    // The committed IME text enters the recognizer as one unit. Chrome fires
    // the last `input` event before `compositionend`, so this is the only
    // place that sees the final text.
    _handleCompositionEnd(e) {
        this.isComposing = false;
        const committed = e && typeof e.data === 'string' ? e.data : '';
        if (this.isLocked) {
            // Keys are blocked during a lock, but an IME commit cannot be
            // blocked: the text is already in the DOM. Record it so the
            // code that holds the lock can work around it.
            if (committed) this._lockComposed += committed;
            return;
        }
        if (this.muteMode || this.isReplacing || this.isPaused) return;
        if (!committed) return;
        this.buffer += committed;
        if (this.buffer.length > this.maxBuffer) this.buffer = this.buffer.slice(-this.maxBuffer);
        this._updateDebug();
        const chars = Array.from(committed);
        this._checkTriggers(chars[chars.length - 1]);
    }

    _handleKeydown(e) {
        // IME pre-edit keys (Backspace, Tab, Enter, arrows) belong to the
        // IME candidate window, not to the text. keyCode 229 covers the
        // first key of a composition, before compositionstart fires.
        // This also applies during a lock: preventDefault() cannot stop a
        // composition, so those commits are reconciled in compositionend.
        if (this.isComposing || e.isComposing || e.keyCode === 229) return;
        if (this.isPaused && !this.isLocked) return;

        if (this.isLocked) {
            // Another listener already handled this key (a hotkey action
            // that started the lock through typeText): it is not typing.
            if (e.defaultPrevented) return;
            e.preventDefault();
            if (e.key.length === 1 || e.key === 'Enter' || e.key === 'Backspace' || e.key === 'Tab') {
                this.lockBuffer.push(e.key);
            }
            return;
        }

        // 1. Modifiers: Reset Buffer (Ctrl+A, Ctrl+C etc)
        // Note: Shift is not included as it's used for typing capital letters
        if (e.ctrlKey || e.altKey || e.metaKey) {
            this._resetBuffer(`Modifier: ${e.key}`);
            return;
        }

        // 2. Navigation Keys: Reset Buffer (move caret breaks context)
        const navKeys = [
            "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown",
            "PageUp", "PageDown", "Home", "End", "Escape"
        ];

        if (navKeys.includes(e.key)) {
            this._resetBuffer(`Nav: ${e.key}`);
        }

        if (this.muteMode) {
            this._handleMuteKeydown(e);
            return;
        }

        // --- Custom Tab Handling ---
        // If Tab is pressed: prevent focus change, insert \t, and process as input
        if (e.key === 'Tab') {
            const mode = this.captureTab;
            if (mode === 'none' || e.defaultPrevented || (e.shiftKey && mode !== 'all')) {
                // Focus moves, or another listener (autocomplete, list
                // indent) handles this Tab. Typed context is no longer valid.
                this._resetBuffer("Tab not captured");
                return;
            }
            e.preventDefault();

            // Insert literal Tab
            const start = this.target.selectionStart;
            const end = this.target.selectionEnd;
            this._replaceRange(this.target, start, end, '\t');
            this._flushInputEvent(this.target);

            // Process input for hotstring triggers
            this._processInputChar('\t');
            return;
        }

        if (e.key === 'Backspace') {
            // Selection-delete removes a range we can't reconstruct from the
            // typed buffer — drop the buffer rather than desync.
            const start = this.target.selectionStart;
            const end = this.target.selectionEnd;
            if (typeof start === 'number' && typeof end === 'number' && start !== end) {
                this._resetBuffer("Backspace over selection");
            } else {
                this.buffer = this.buffer.slice(0, -1);
                this._updateDebug();
            }
        }
    }

    _handleInput(e) {
        if (this.isLocked || this.muteMode || this.isReplacing || this.isPaused) return;

        // IME pre-edit updates carry the whole pre-edit string each time.
        // The committed text is handled in _handleCompositionEnd.
        if (this.isComposing || e.isComposing ||
            e.inputType === 'insertCompositionText' ||
            e.inputType === 'insertFromComposition' ||
            e.inputType === 'deleteCompositionText') {
            return;
        }

        // Reset on any paste/undo/redo, or on deletions other than the single
        // back-char that _handleKeydown already accounts for.
        const resetTypes = ['insertFromPaste', 'insertFromDrop', 'historyUndo', 'historyRedo'];
        if (resetTypes.includes(e.inputType)) {
            this._resetBuffer(`Action: ${e.inputType}`);
            return;
        }
        if (typeof e.inputType === 'string' &&
            e.inputType.startsWith('delete') &&
            e.inputType !== 'deleteContentBackward') {
            this._resetBuffer(`Action: ${e.inputType}`);
            return;
        }

        let char = e.data;

        // Handle Enter Key (data is null, inputType is line break)
        if (!char && (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph')) {
            char = '\n';
        }

        this._processInputChar(char);
    }

    // Shared Logic for Input/Keydown buffer updates
    _processInputChar(char) {
        if (char) {
            this.buffer += char;
            if (this.buffer.length > this.maxBuffer) this.buffer = this.buffer.slice(-this.maxBuffer);
            this._updateDebug();
            this._checkTriggers(char);
        }
    }

    _checkTriggers(lastChar) {
        const textCandidates = this._getTextCandidates(lastChar);
        for (const hs of textCandidates) {
            if (!this._isHotstringActive(hs)) continue;

            this._checkStandardMatch(hs, lastChar);
            if (this.lastMatchOccurred) {
                 this.lastMatchOccurred = false;
                 return;
            }
        }

        // Regex/dynamic hotstrings are intentionally lower priority than indexed text hotstrings.
        for (const hs of this.regexHotstrings) {
            if (!this._isHotstringActive(hs)) continue;

            const match = this.buffer.match(hs.trigger);
            if (match) {
                this._executeRegexMatch(hs, match);
                return;
            }
        }
    }

    _getTextCandidates(lastChar) {
        const candidates = [];

        if (lastChar) {
            candidates.push(...(this.immediateIndex.get(this._indexKey(lastChar)) || []));
        }

        if (lastChar && this.endChars.has(lastChar) && this.buffer.length > lastChar.length) {
            const triggerLastChar = this.buffer[this.buffer.length - lastChar.length - 1];
            candidates.push(...(this.endCharIndex.get(this._indexKey(triggerLastChar)) || []));
        }

        if (candidates.length <= 1) return candidates;
        return candidates.slice().sort((a, b) => this._compareHotstringPriority(a, b));
    }

    _checkStandardMatch(hs, lastChar) {
        const m = this._standardMatch(hs, lastChar);
        if (m) {
            this.lastMatchOccurred = true;
            this._triggerAction(hs, m.endCharTyped, m.triggerLen, m.endCharLen, m.matchedTriggerText);
        }
    }

    /** The match of text hotstring `hs` at the end of the buffer, or null (no side effects). */
    _standardMatch(hs, lastChar) {
        let isMatch = false;
        let triggerLen = hs.trigger.length;
        let endCharLen = 0;
        let endCharTyped = "";
        let matchedTriggerText = "";

        if (hs.fireImmediately) {
            const tail = this.buffer.slice(-triggerLen);
            if (this._compare(tail, hs.trigger, hs.caseSensitive)) {
                if (hs.insideWord || this._isStartOfWord(triggerLen)) {
                    isMatch = true;
                    matchedTriggerText = tail;
                }
            }
        }
        else if (lastChar && this.endChars.has(lastChar)) {
            endCharLen = lastChar.length;
            endCharTyped = lastChar;
            const potentialTrigger = this.buffer.slice(-(triggerLen + endCharLen), -endCharLen);
            if (this._compare(potentialTrigger, hs.trigger, hs.caseSensitive)) {
                if (hs.insideWord || this._isStartOfWord(triggerLen + endCharLen)) {
                    isMatch = true;
                    matchedTriggerText = potentialTrigger;
                }
            }
        }

        return isMatch ? { endCharTyped, triggerLen, endCharLen, matchedTriggerText } : null;
    }

    /**
     * True when typing `char` at the caret now would fire a hotstring (a text
     * rule or a regex rule). Nothing changes. Other editor code uses it to
     * let a key it owns through to a hotstring (editor-actions "]").
     */
    wouldTrigger(char) {
        if (typeof char !== 'string' || char === '' || this.muteMode || this.isPaused || this.isBusy()) return false;
        const saved = this.buffer;
        this.buffer = (saved + char).slice(-this.maxBuffer);
        try {
            for (const hs of this._getTextCandidates(char)) {
                if (this._isHotstringActive(hs) && this._standardMatch(hs, char)) return true;
            }
            for (const hs of this.regexHotstrings) {
                if (this._isHotstringActive(hs) && this.buffer.match(hs.trigger)) return true;
            }
            return false;
        } finally {
            this.buffer = saved;
        }
    }

    _isHotstringActive(hs) {
        if (!hs || hs.enabled === false) return false;
        if (this.isSuspended && !hs.suspendExempt) return false;
        if (typeof hs.condition === 'function') {
            try {
                return !!hs.condition({
                    manager: this,
                    target: this.target,
                    hotstring: hs,
                    buffer: this.buffer
                });
            } catch (e) {
                console.warn(e);
                return false;
            }
        }
        return true;
    }

    async _triggerAction(hs, endCharTyped, triggerLen, endCharLen, matchedTriggerText) {
        // Reset buffer during the trigger so re-entrant input events don't
        // re-match the just-consumed trigger text. Buffer is re-seeded at the
        // end based on the Z option (AHK semantics).
        this._resetBuffer();
        this.lastEndChar = endCharTyped || "";
        this.lastHotkey = hs.originalDefinition || hs.effectiveDefinition || "";

        // 1. Calculate Backspaces
        const typedLen = triggerLen + endCharLen;
        let bsCount = typedLen;
        // B0 keeps the typed trigger. The end char is already in the text;
        // B0 + O removes only that end char (AHK suppresses it).
        if (hs.noBackspace) bsCount = (hs.omitEndChar && !hs.fireImmediately) ? endCharLen : 0;
        const replaceInfo = {
            type: 'text',
            hotstring: hs,
            definition: this.lastHotkey,
            trigger: hs.trigger,
            matchedText: matchedTriggerText,
            endChar: this.lastEndChar
        };

        // 2. Prepare Replacement
        let textToInsert = hs.replacement;

        // Execute Mode
        if (hs.execute) {
            if (typeof hs.replacement === 'function') {
                this._performBackspace(bsCount);
                const produced = hs.replacement(this.lastHotkey, {
                    endChar: this.lastEndChar,
                    matchedText: matchedTriggerText,
                    manager: this,
                    target: this.target,
                    hotstring: hs,
                    context: this.getContext()
                });
                if (typeof produced === 'string') {
                    // A function that returns a string is a computed
                    // replacement (e.g. today's date): send it like text.
                    let out = produced;
                    if (!hs.caseSensitive && !hs.noConformity && matchedTriggerText) {
                        out = this._applyCaseConformity(matchedTriggerText, out);
                    }
                    if (!hs.fireImmediately && !hs.omitEndChar && !hs.noBackspace) {
                        out += endCharTyped;
                    }
                    const seed = this._performReplacementInstant(0, out, hs.rawMode, typedLen - bsCount);
                    this._seedBufferAfterTrigger(hs, seed);
                    this._emit('replace', { ...replaceInfo, text: out });
                    return;
                }
                // Function output isn't a known text form; clear by default.
                this._seedBufferAfterTrigger(hs, "");
                this._emit('replace', { ...replaceInfo, text: null });
                return;
            }
        }

        // Case Conformity (C1 turns this OFF. Default is ON if C0)
        if (!hs.caseSensitive && !hs.noConformity && matchedTriggerText) {
            textToInsert = this._applyCaseConformity(matchedTriggerText, textToInsert);
        }

        // End char: re-typed after the replacement (AHK order), unless O is
        // set. With B0 it was never erased, so it must not be typed again.
        if (!hs.fireImmediately && !hs.omitEndChar && !hs.noBackspace) {
            textToInsert += endCharTyped;
        }

        // 3. Send Mode Logic
        const useDelay = (hs.sendMode === 'SE' || hs.sendMode === 'SP') && hs.keyDelay > -1;
        const effectiveDelay = hs.keyDelay > -1 ? hs.keyDelay : 20;

        // Typed chars that stay in front of the replacement (B0 only). They
        // remain part of the recognizer context.
        const keepCount = typedLen - bsCount;
        if (useDelay) {
             this._performBackspace(bsCount);
             // The seed goes in before `unlock` and the replay: code that
             // edits on `unlock` (a list marker) resets the recognizer, and
             // a later seed would bring back text that is no longer typed.
             await this._typeText(textToInsert, effectiveDelay, hs.rawMode, keepCount,
                 (s) => this._seedBufferAfterTrigger(hs, s));
        } else {
             const seed = this._performReplacementInstant(bsCount, textToInsert, hs.rawMode, keepCount);
             this._seedBufferAfterTrigger(hs, seed);
        }
        this._emit('replace', { ...replaceInfo, text: textToInsert });
    }

    // AHK default keeps the recognizer state seeded with the replacement so
    // subsequent typing can match hotstrings that span the boundary. The Z
    // option clears it instead, preventing chained triggers.
    _seedBufferAfterTrigger(hs, insertedText) {
        if (hs.resetRecognizer) {
            this._resetBuffer();
            return;
        }
        const seed = typeof insertedText === 'string' ? insertedText : '';
        if (!seed) {
            this._updateDebug();
            return;
        }
        this.buffer = (seed + this.buffer).slice(-this.maxBuffer);
        this._updateDebug();
    }

    /**
     * Replace [start, end) with `text` and leave the caret after it.
     *
     * Uses document.execCommand('insertText') when the target has focus,
     * because that is the only way to keep the browser's native undo stack
     * (Ctrl+Z); setRangeText clears it in Chromium. Falls back to
     * setRangeText for unfocused targets and non-browser hosts.
     * @returns {boolean} true when the native (undo-safe) path was used
     */
    _replaceRange(input, start, end, text) {
        if (start === end && !text) {
            input.selectionStart = input.selectionEnd = start;
            return true;
        }
        const wasReplacing = this.isReplacing;
        this.isReplacing = true; // the native path fires its own input event
        try {
            if (typeof document !== 'undefined' &&
                typeof document.execCommand === 'function' &&
                document.activeElement === input) {
                let ok = false;
                try {
                    input.setSelectionRange(start, end);
                    ok = text
                        ? document.execCommand('insertText', false, text)
                        : document.execCommand('delete');
                } catch (e) {
                    ok = false;
                }
                if (ok) return true;
            }
            input.setRangeText(text, start, end, 'end');
            this._needsInputEvent = true;
            return false;
        } finally {
            this.isReplacing = wasReplacing;
        }
    }

    // setRangeText does not fire `input`; tell host listeners once.
    _flushInputEvent(input) {
        if (!this._needsInputEvent) return;
        this._needsInputEvent = false;
        if (typeof Event === 'function') {
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }
    }

    // Text between `from` and the caret: what the recognizer should hold
    // after a replacement ({Left N} etc. already applied).
    _textBeforeCaret(input, from) {
        const caret = input.selectionStart;
        const begin = Math.max(0, from);
        return caret > begin ? (input.value || '').slice(begin, caret) : '';
    }

    _performReplacementInstant(backspaceCount, text, rawMode, keepCount = 0) {
        this.isReplacing = true; // LOCK
        try {
            const input = this.target;
            const startPos = input.selectionStart;
            if (startPos < backspaceCount) return '';
            const textValue = text == null ? "" : String(text);
            const insertStart = startPos - backspaceCount;

            const ops = rawMode
                ? [{ type: 'text', value: textValue }]
                : this._compileSendSequence(textValue);

            // Trigger removal + first text run go in as one edit, so the
            // common expansion is a single Ctrl+Z step.
            if (ops.length && ops[0].type === 'text') {
                this._replaceRange(input, insertStart, startPos, ops.shift().value);
            } else {
                this._replaceRange(input, insertStart, startPos, '');
            }
            for (const op of ops) this._applySendOp(input, op);

            this._flushInputEvent(input);
            return this._textBeforeCaret(input, insertStart - keepCount);
        } finally {
            this.isReplacing = false; // UNLOCK
        }
    }

    // `beforeReplay(seed)` runs when the text is in, before the lock ends.
    async _typeText(text, delay, rawMode, keepCount = 0, beforeReplay = null) {
        this._enableLock();
        const input = this.target;
        const textValue = text == null ? "" : String(text);
        const ops = rawMode
            ? [{ type: 'text', value: textValue }]
            : this._compileSendSequence(textValue);
        const insertStart = input.selectionStart;
        let seed = '';

        try {
            for (const op of ops) {
                if (op.type === 'text') {
                    for (const char of op.value) {
                        await this._waitForComposition();
                        const start = input.selectionStart;
                        this._replaceRange(input, start, start, char);
                        await new Promise(r => setTimeout(r, delay));
                    }
                } else {
                    await this._waitForComposition();
                    this._applySendOp(input, op);
                    await new Promise(r => setTimeout(r, delay));
                }
            }
            seed = this._textBeforeCaret(input, insertStart - keepCount);
        } finally {
            if (beforeReplay) {
                try { beforeReplay(seed); } catch (e) { console.warn(e); }
            }
            this._disableLockAndReplay();
            this._flushInputEvent(input);
        }
        return seed;
    }

    // Never edit the target while an IME composition is open: the pre-edit
    // text is in the DOM and an edit would corrupt it.
    async _waitForComposition() {
        while (this.isComposing && this.target) {
            await new Promise(r => setTimeout(r, 20));
        }
    }

    _performBackspace(count) {
        if (count <= 0) return;
        const input = this.target;
        const start = input.selectionStart;
        this._replaceRange(input, Math.max(0, start - count), start, '');
    }

    _applyCaseConformity(typed, replacement) {
        if (typeof replacement !== 'string' || !typed) return replacement;
        // AHK requires ≥2 cased letters before applying ALL-CAPS conformity;
        // single-letter triggers fall through to first-cap only.
        const casedLetters = typed.replace(/[^\p{L}]/gu, '');
        const allUpper = casedLetters.length >= 2 &&
            casedLetters === casedLetters.toUpperCase() &&
            casedLetters !== casedLetters.toLowerCase();
        if (allUpper) {
            return replacement.toUpperCase();
        }
        const first = typed[0];
        const firstIsUpper = first === first.toUpperCase() && first !== first.toLowerCase();
        const restIsLower = typed.substring(1) === typed.substring(1).toLowerCase();
        if (firstIsUpper && restIsLower) {
            return replacement.charAt(0).toUpperCase() + replacement.slice(1);
        }
        return replacement;
    }

    // Back-compat shim. Pure-text expansion only; cursor/erase tokens are
    // lost. New code paths use _compileSendSequence + _applySendOp.
    _parseSendString(str) {
        return this._compileSendSequence(str)
            .filter(op => op.type === 'text')
            .map(op => op.value)
            .join('');
    }

    _compileSendSequence(str) {
        const ops = [];
        let buf = '';
        const flushText = () => {
            if (buf) { ops.push({ type: 'text', value: buf }); buf = ''; }
        };
        let i = 0;
        while (i < str.length) {
            if (str[i] === '{') {
                // AHK brace escapes: {{} → literal "{", {}} → literal "}".
                // Detect these before the generic } search so the literal
                // brace inside the escape isn't taken as the closer.
                let end, inner;
                if (str.substr(i, 3) === '{{}') {
                    inner = '{'; end = i + 2;
                } else if (str.substr(i, 3) === '{}}') {
                    inner = '}'; end = i + 2;
                } else {
                    end = str.indexOf('}', i + 1);
                    if (end < 0) {
                        buf += str.slice(i);
                        break;
                    }
                    inner = str.slice(i + 1, end);
                }
                const op = this._matchSendToken(inner);
                if (op === null) {
                    // Unknown token — pass through literally.
                    buf += str.slice(i, end + 1);
                } else if (op.type === 'text') {
                    buf += op.value;
                } else {
                    flushText();
                    ops.push(op);
                }
                i = end + 1;
            } else {
                buf += str[i];
                i++;
            }
        }
        flushText();
        return ops;
    }

    _matchSendToken(inner) {
        if (inner === '{') return { type: 'text', value: '{' };
        if (inner === '}') return { type: 'text', value: '}' };
        const trimmed = inner.trim();
        if (!trimmed) return null;
        const lower = trimmed.toLowerCase();
        const charKeys = { enter: '\n', tab: '\t', space: ' ' };
        const repeatable = lower.match(/^(enter|tab|space)(?:\s+(\d+))?$/);
        if (repeatable) {
            const count = repeatable[2] ? parseInt(repeatable[2], 10) : 1;
            return { type: 'text', value: charKeys[repeatable[1]].repeat(count) };
        }
        const erase = lower.match(/^(backspace|bs|delete|del)(?:\s+(\d+))?$/);
        if (erase) {
            const isForward = erase[1] === 'delete' || erase[1] === 'del';
            const count = erase[2] ? parseInt(erase[2], 10) : 1;
            return { type: 'erase', direction: isForward ? 1 : -1, count };
        }
        const move = lower.match(/^(left|right)(?:\s+(\d+))?$/);
        if (move) {
            const sign = move[1] === 'left' ? -1 : 1;
            const count = move[2] ? parseInt(move[2], 10) : 1;
            return { type: 'cursor', dx: sign * count };
        }
        return null;
    }

    _applySendOp(input, op) {
        if (op.type === 'text') {
            const pos = input.selectionStart;
            this._replaceRange(input, pos, pos, op.value);
        } else if (op.type === 'cursor') {
            const len = (input.value || '').length;
            const next = Math.max(0, Math.min(len, input.selectionStart + op.dx));
            input.selectionStart = next;
            input.selectionEnd = next;
        } else if (op.type === 'erase') {
            const pos = input.selectionStart;
            if (op.direction < 0) {
                const start = Math.max(0, pos - op.count);
                this._replaceRange(input, start, pos, '');
            } else {
                const len = (input.value || '').length;
                const end = Math.min(len, pos + op.count);
                this._replaceRange(input, pos, end, '');
            }
        }
    }

    _expandRegexBackrefs(template, match) {
        return template.replace(/\$([&$]|[0-9]{1,2})/g, (whole, key) => {
            if (key === '$') return '$';
            if (key === '&') return match[0];
            const idx = parseInt(key, 10);
            if (!Number.isFinite(idx)) return whole;
            return match[idx] !== undefined ? match[idx] : '';
        });
    }

    async _executeRegexMatch(hs, match) {
        const keptBuffer = this.buffer;
        this._resetBuffer();

        if (typeof hs.replacement === 'string') {
            const backspaceCount = match[0].length;
            const expanded = this._expandRegexBackrefs(hs.replacement, match);
            this._performReplacementInstant(backspaceCount, expanded, false);
            this._emit('replace', { type: 'regex', hotstring: hs, definition: hs.trigger.toString(), trigger: hs.trigger, matchedText: match[0], endChar: '', text: expanded });
            return;
        }

        if (typeof hs.replacement === 'function') {
            const func = hs.replacement;
            const backspaceCount = match[0].length;
            let result;
            let waited = false;

            const shouldReplayLockedInput = hs.options && hs.options.blockInput;
            if (shouldReplayLockedInput) this._enableLock();
            const anchor = this.target.selectionStart;
            const valueBefore = this.target.value;
            try {
                result = func.apply({ context: this.getContext(), manager: this, target: this.target, hotstring: hs }, match);
                if (result && typeof result.then === 'function') {
                    waited = true;
                    const timeout = hs.options && hs.options.timeout;
                    if (timeout > 0) {
                        result = await Promise.race([
                            result,
                            new Promise((_, reject) => setTimeout(() => reject(new Error('Regex hotstring timed out')), timeout))
                        ]);
                    } else {
                        result = await result;
                    }
                }
            } catch (e) {
                console.warn(e);
                result = undefined;
            } finally {
                // Only wait when an IME composition is open: a plain sync
                // handler must replace its trigger in the same task.
                if (this.isComposing) await this._waitForComposition();
                if (shouldReplayLockedInput) {
                    this.isLocked = false;
                    this._updateDebugStatus("Ready");
                }
            }
            if (!this.target) return; // destroyed while waiting

            // Text that an IME committed during the lock sits between the
            // trigger and the caret. Replace the trigger at its own
            // position and keep that text after the result.
            const composed = shouldReplayLockedInput ? this._lockComposed : '';
            this._lockComposed = '';
            if (composed) {
                if (this.target.selectionStart !== anchor + composed.length) {
                    // The caret is not where the commit left it: the
                    // trigger position is unknown. Drop the result.
                    console.warn('Regex hotstring result dropped: text changed during lock');
                    result = undefined;
                } else {
                    this.target.setSelectionRange(anchor, anchor);
                }
            } else if (waited && result !== undefined && result !== null &&
                (this.target.value !== valueBefore || this.target.selectionStart !== anchor ||
                 this.target.selectionEnd !== anchor)) {
                // The text or the caret changed during the wait (other code
                // replaced the report, or a dialog did not give the caret
                // back): the trigger position is unknown. Drop the result.
                console.warn('Regex hotstring result dropped: text changed during the wait');
                result = undefined;
            }

            if (result !== undefined && result !== null) {
                this._performReplacementInstant(backspaceCount, result, false);
                if (composed) {
                    const caret = this.target.selectionStart + composed.length;
                    this.target.setSelectionRange(caret, caret);
                    this.buffer += composed;
                }
                this._emit('replace', { type: 'regex', hotstring: hs, definition: hs.trigger.toString(), trigger: hs.trigger, matchedText: match[0], endChar: '', text: String(result) });
            } else if (!composed && this.buffer === '' && this.target.value === valueBefore &&
                this.target.selectionStart === anchor && this.target.selectionEnd === anchor) {
                // No replacement and no edit: as if no rule matched. The text
                // stays in the buffer, so a later rule can still use it
                // ("=8/2=": a rule that matches "8/" and gives nothing).
                this.buffer = keptBuffer;
                this._updateDebug();
            }

            if (shouldReplayLockedInput) this._replayLocked();
        }
    }

    _enableLock() {
        this.isLocked = true;
        this.lockBuffer = [];
        this._lockComposed = '';
        this._updateDebugStatus("LOCKED (Typing...)");
    }

    _disableLockAndReplay() {
        this.isLocked = false;
        this._updateDebugStatus("Replaying...");
        this._replayLocked();
        this._updateDebugStatus("Ready");
    }

    // The end of a lock. `unlock` fires first, while nothing is busy, so
    // other editor code can finish its own edit (a list marker) before the
    // keys typed during the lock go in. Then each queued key is typed with
    // the input event a real key gives. Replayed keys fire no hotstring.
    _replayLocked() {
        const replayText = this._keysToText(this.lockBuffer || []);
        this.lockBuffer = [];
        this._emit('unlock', { queued: replayText });
        if (!replayText || !this.target) return;
        for (const ch of Array.from(replayText)) this._typeChar(this.target, ch);
        this.buffer += replayText;
        if (this.buffer.length > this.maxBuffer) this.buffer = this.buffer.slice(-this.maxBuffer);
        this._updateDebug();
    }

    _keysToText(keys) {
        return keys.reduce((acc, key) => {
            if (key === 'Enter') return acc + '\n';
            if (key === 'Tab') return acc + '\t';
            if (key === 'Backspace') return acc;
            return acc + key;
        }, "");
    }

    _findHotstring(definition) {
        return this.hotstrings.find(h =>
            h.originalDefinition === definition ||
            h.effectiveDefinition === definition
        );
    }

    _applyOnOffToggle(hs, value) {
        if (!hs) return false;
        if (value === true || value === 1) {
            hs.enabled = true;
        } else if (value === false || value === 0) {
            hs.enabled = false;
        } else if (value === -1 || String(value).toLowerCase() === 'toggle') {
            hs.enabled = !hs.enabled;
        } else if (String(value).toLowerCase() === 'on') {
            hs.enabled = true;
        } else if (String(value).toLowerCase() === 'off') {
            hs.enabled = false;
        }
        return hs.enabled;
    }

    _applyDefaultOptions(definition) {
        if (!this.defaultOptions || !definition.startsWith(':')) return definition;
        const match = definition.match(/^:(.*?):(.+)$/is);
        if (!match) return definition;
        return `:${this.defaultOptions}${match[1]}:${match[2]}`;
    }

    _handleMuteKeydown(e) {
         if(e.key.length === 1 && !e.ctrlKey) {
             e.preventDefault();
             const char = e.key;
             if(this.endChars.has(char)) this._processMuteBuffer(char);
             else { this.muteBuffer += char; this._updateDebug(); }
         }
         else if(e.key === 'Backspace') {
             e.preventDefault();
             this.muteBuffer = this.muteBuffer.slice(0,-1);
             this._updateDebug();
         }
    }

    _processMuteBuffer(endChar) {
        const typed = this.muteBuffer;
        const hs = this.hotstrings.find(item => {
            if (item.type !== 'text' || item.fireImmediately) return false;
            if (!this._isHotstringActive(item)) return false;
            return this._compare(typed, item.trigger, item.caseSensitive);
        });

        if (hs) {
            this.lastEndChar = endChar || "";
            this.lastHotkey = hs.originalDefinition || hs.effectiveDefinition || "";
            let replacement = hs.replacement == null ? "" : String(hs.replacement);
            if (!hs.caseSensitive && !hs.noConformity) {
                replacement = this._applyCaseConformity(typed, replacement);
            }
            if (hs.noBackspace) replacement = typed + replacement;
            if (!hs.omitEndChar) replacement += endChar;
            this._insertText(hs.rawMode ? replacement : this._parseSendString(replacement));
        } else {
            this._insertText(typed + endChar);
        }
        this.muteBuffer = "";
        this._updateDebug();
    }

    _insertText(text) {
        const start = this.target.selectionStart;
        this._replaceRange(this.target, start, start, text);
        this._flushInputEvent(this.target);
    }

    _parseDefinition(def) {
        const match = def.match(/^:(.*?):(.+)$/is);
        if (!match) return null;

        const optsStr = match[1].toUpperCase();
        const opts = {
            fireImmediately: false,
            insideWord: false,
            noBackspace: false,
            caseSensitive: false,
            noConformity: false,
            omitEndChar: false,
            rawMode: false,
            execute: false,
            resetRecognizer: false,
            suspendExempt: false,
            priority: 0,
            keyDelay: -1,
            sendMode: 'SI'
        };

        for (const token of this._parseOptionTokens(optsStr)) {
            switch (token.name) {
                case '*': opts.fireImmediately = token.enabled; break;
                case '?': opts.insideWord = token.enabled; break;
                case 'B': opts.noBackspace = !token.enabled; break;
                case 'C':
                    // C and C0 both leave C1 off: C0 restores smart case
                    // conformity even when a default option set C1.
                    opts.caseSensitive = token.enabled;
                    opts.noConformity = false;
                    break;
                case 'C1':
                    opts.noConformity = token.enabled;
                    if (token.enabled) opts.caseSensitive = false;
                    break;
                case 'O': opts.omitEndChar = token.enabled; break;
                case 'R':
                case 'T':
                    opts.rawMode = token.enabled;
                    break;
                case 'X': opts.execute = token.enabled; break;
                case 'Z': opts.resetRecognizer = token.enabled; break;
                case 'S': opts.suspendExempt = token.enabled; break;
                case 'SI':
                case 'SP':
                case 'SE':
                    opts.sendMode = token.name;
                    break;
                case 'K':
                    opts.keyDelay = token.value;
                    break;
                case 'P':
                    opts.priority = token.value;
                    break;
            }
        }

        return {
            trigger: match[2],
            ...opts
        };
    }

    _parseOptionTokens(optsStr) {
        const compact = (optsStr || '').replace(/\s+/g, '').toUpperCase();
        const tokens = [];
        let i = 0;

        while (i < compact.length) {
            const rest = compact.slice(i);
            let match;

            if (rest.startsWith('SI') || rest.startsWith('SP') || rest.startsWith('SE')) {
                tokens.push({ name: rest.slice(0, 2), enabled: true });
                i += 2;
            } else if ((match = rest.match(/^([KP])\(?(-?\d+)\)?/))) {
                tokens.push({ name: match[1], value: parseInt(match[2], 10), enabled: true });
                i += match[0].length;
            } else if (rest.startsWith('C1')) {
                tokens.push({ name: 'C1', enabled: true });
                i += 2;
            } else if (rest.startsWith('*0') || rest.startsWith('?0') || rest.startsWith('B0') ||
                       rest.startsWith('C0') || rest.startsWith('O0') || rest.startsWith('R0') ||
                       rest.startsWith('T0') || rest.startsWith('X0') || rest.startsWith('Z0') ||
                       rest.startsWith('S0')) {
                const name = rest[0];
                tokens.push({ name, enabled: false });
                i += 2;
            } else if ('*?BCORTXZS'.includes(rest[0])) {
                tokens.push({ name: rest[0], enabled: true });
                i += 1;
            } else {
                i += 1;
            }
        }

        return tokens;
    }

    _sortHotstrings() {
        this.hotstrings.sort((a, b) => this._compareHotstringPriority(a, b));
        this._rebuildIndexes();
    }

    _compareHotstringPriority(a, b) {
        if (a.priority !== b.priority) return b.priority - a.priority;
        const lenA = a.type === 'regex' ? 0 : a.trigger.length;
        const lenB = b.type === 'regex' ? 0 : b.trigger.length;
        return lenB - lenA;
    }

    _rebuildIndexes() {
        this.immediateIndex = new Map();
        this.endCharIndex = new Map();
        this.regexHotstrings = [];

        for (const hs of this.hotstrings) {
            if (hs.type === 'regex') {
                this.regexHotstrings.push(hs);
                continue;
            }

            if (!hs.trigger) continue;
            const key = this._indexKey(hs.trigger[hs.trigger.length - 1]);
            const index = hs.fireImmediately ? this.immediateIndex : this.endCharIndex;
            if (!index.has(key)) index.set(key, []);
            index.get(key).push(hs);
        }
    }

    _indexKey(char) {
        return char ? char.toLowerCase() : '';
    }

    _compare(a, b, cs) {
        if (!a || !b) return false;
        return cs ? a === b : a.toLowerCase() === b.toLowerCase();
    }

    _isStartOfWord(len) {
        if (this.buffer.length <= len) return true;
        const charBefore = this.buffer[this.buffer.length - len - 1];
        // Unicode-aware to match AHK v2 (which uses IsCharAlphaNumeric).
        // CJK / accented chars count as word chars, so a trigger preceded
        // by them does NOT fire unless the `?` (insideWord) option is set.
        return !/[\p{L}\p{N}_]/u.test(charBefore);
    }

    _resetBuffer(reason = null) {
        this.buffer = "";
        this._updateDebug(reason);
    }

    on(event, cb) {
        if (typeof cb !== 'function') return this;
        if (!this._listeners) this._listeners = {};
        if (!this._listeners[event]) this._listeners[event] = [];
        this._listeners[event].push(cb);
        return this;
    }

    off(event, cb) {
        if (!this._listeners || !this._listeners[event]) return this;
        if (!cb) this._listeners[event] = [];
        else this._listeners[event] = this._listeners[event].filter(fn => fn !== cb);
        return this;
    }

    _emit(event, payload) {
        const list = this._listeners && this._listeners[event];
        if (list && list.length) {
            for (const cb of list.slice()) {
                try { cb(payload); } catch (e) { console.warn(e); }
            }
        }
    }

    _updateDebug(resetReason = null) {
        const payload = {
            buffer: this.muteMode ? this.muteBuffer : this.buffer,
            isMute: this.muteMode,
            isLocked: this.isLocked,
            resetReason: resetReason
        };
        this._emit('buffer', payload);
        // Back-compat: global hook keeps working for single-manager pages.
        if (typeof window !== 'undefined' && typeof window.onHotstringUpdate === 'function') {
            window.onHotstringUpdate(payload);
        }
    }

    _updateDebugStatus(status) {
        this._emit('status', status);
        if (typeof window !== 'undefined' && typeof window.onHotstringStatus === 'function') {
            window.onHotstringStatus(status);
        }
    }
});

if (!HotstringManager.DEFAULT_END_CHARS) {
    HotstringManager.DEFAULT_END_CHARS = Object.freeze([" ", "\t", "\n", ".", ",", "!", "?", "-", "(", ")", "[", "]", "{", "}", ":", ";", "'", "\"", "/", "\\"]);

// Standard field names of the host context (see setContext). All fields are
// optional. A consumer must accept a context that has none of them.
HotstringManager.CONTEXT_FIELDS = Object.freeze({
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
HotstringManager._EMPTY_CONTEXT = Object.freeze({});
}
