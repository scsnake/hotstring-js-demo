/**
 * editor-actions.js — generic list editing and caret movement for a
 * <textarea>, on top of HotkeyManager (hotkey.js). No dependencies, no build.
 *
 *   const hm = new HotstringManager(textarea);
 *   const hk = new HotkeyManager(textarea, { hotstrings: hm });
 *   const ed = new EditorActions(textarea, { hotkeys: hk });
 *
 * Keys (each one only on a list line; on other lines the key works as usual):
 *   Enter      continue the list: "2. text|" -> "2. text\n3. |". The items
 *              below are renumbered. On a line with only a marker ("3. |"),
 *              Enter removes the marker and leaves the list.
 *   Backspace  on a line with only a marker: remove the line and renumber.
 *              A selection over line breaks: delete it and renumber.
 *   Tab        on a line with only a bullet: one level deeper
 *              ("- " -> "  -- "). Shift+Tab: one level back.
 *
 *   Home       to the start of the line text (after the indent and the
 *              marker); again: to the line start. Shift+Home selects.
 *   Alt+Left / Alt+Right  to the previous / next subsentence boundary
 *              (after , . ; : ? ! or a line break). With Shift: select.
 *   Alt+Backspace / Alt+Delete  delete to that boundary.
 *   Alt+Up / Alt+Down  move the lines of the selection up / down.
 *   Alt+1..9, Alt+0  to the end of list line 1..9, 10.
 *
 * Shift+Enter always gives a plain line break.
 *
 * Port of the AHK AutoNum.ahk script (Enter, Backspace, smart Home) and
 * textHotkey.ahk (subsentences, line move, line jump). The marker-only
 * cases and the bullet levels follow a host editor plan.
 *
 * Hotstrings: Enter on a list line goes in as typed text first
 * (HotstringManager#typeText), so a hotstring that ends with Enter still
 * expands ("1. btw" + Enter -> "1. by the way\n2. "). The marker and the
 * renumbering go in through
 * HotstringManager#replaceText: they keep the undo stack and fire no
 * hotstring.
 *
 * @version 0.2.0
 */
(function (root) {
'use strict';

if (root.EditorActions) return;

const DEFAULT_BULLET = '[-*•]{1,3}';

class EditorActions {
    /**
     * @param {HTMLTextAreaElement|HTMLInputElement} target
     * @param {object} [options]
     * @param {HotkeyManager} [options.hotkeys]  the manager that owns the keys.
     *        Default: new HotkeyManager(target, { hotstrings: options.hotstrings }).
     * @param {HotstringManager} [options.hotstrings]  default: options.hotkeys.hotstrings
     * @param {boolean} [options.lists=true]     Enter continues lists
     * @param {boolean} [options.renumber=true]  renumber after Enter and Backspace
     * @param {boolean} [options.indent=true]    Tab / Shift+Tab on an empty bullet
     * @param {boolean} [options.home=true]      smart Home / Shift+Home
     * @param {boolean} [options.subsentence=true]  Alt+Left/Right (+Shift), Alt+Backspace/Delete
     * @param {boolean} [options.moveLines=true] Alt+Up / Alt+Down
     * @param {boolean} [options.jump=true]      Alt+1..9, Alt+0
     * @param {string[]} [options.bulletLevels=['- ', '  -- ']]  bullet text of each
     *        level, indent included. Tab goes one step forward in this list.
     * @param {string} [options.bulletPattern]  regex source of a bullet marker.
     *        Default '[-*•]{1,3}'. A marker must have a space or tab after it.
     * @param {number} [options.maxWait=3000]  ms to wait for a busy hotstring
     *        manager before the list marker goes in
     */
    constructor(target, options = {}) {
        if (!target) throw new Error('EditorActions: no target');
        const existing = EditorActions._instances.get(target);
        if (existing) return existing;

        const HK = typeof root.HotkeyManager === 'function' ? root.HotkeyManager : null;
        const hotkeys = options.hotkeys || (HK ? new HK(target, { hotstrings: options.hotstrings }) : null);
        if (!hotkeys || typeof hotkeys.add !== 'function') {
            throw new Error('EditorActions: needs a HotkeyManager (options.hotkeys, or load hotkey.js first)');
        }
        this.target = target;
        this.hotkeys = hotkeys;
        this.hotstrings = options.hotstrings || hotkeys.hotstrings || null;
        this.enabled = true;
        this.options = {
            lists: options.lists !== false,
            renumber: options.renumber !== false,
            indent: options.indent !== false,
            home: options.home !== false,
            subsentence: options.subsentence !== false,
            moveLines: options.moveLines !== false,
            jump: options.jump !== false
        };
        this.bulletLevels = Array.isArray(options.bulletLevels) && options.bulletLevels.length
            ? options.bulletLevels.map(String) : ['- ', '  -- '];
        this.pattern = EditorActions.linePattern(options.bulletPattern);
        const wait = Number(options.maxWait);
        this.maxWait = wait >= 0 ? wait : 3000;

        // One predicate for all keys of this instance: remove() uses it to
        // take away only these hotkeys.
        // The hotkey manager checks isBusy() only when it is linked to the
        // hotstring manager; this check covers a manager that is not.
        this._when = ({ target: t }) => this.enabled && t === this.target && !this._busy();
        this._bound = [];
        if (this.options.lists) this._bind('Enter', (e, info) => this._enter(info), 'Continue the list');
        if (this.options.renumber) this._bind('Backspace', () => this._backspace(), 'Remove an empty item and renumber');
        if (this.options.indent) {
            this._bind('Tab', () => this._indent(1), 'Indent an empty bullet');
            this._bind('+Tab', () => this._indent(-1), 'Outdent an empty bullet');
        }
        if (this.options.home) {
            this._bind('Home', () => this._home(false), 'Line text start, then line start');
            this._bind('+Home', () => this._home(true), 'Select to the line text start');
        }
        if (this.options.subsentence) {
            this._bind('!Left', () => this._subsentenceMove(0, false), 'Previous subsentence');
            this._bind('!Right', () => this._subsentenceMove(1, false), 'Next subsentence');
            this._bind('!+Left', () => this._subsentenceMove(0, true), 'Select to the previous subsentence');
            this._bind('!+Right', () => this._subsentenceMove(1, true), 'Select to the next subsentence');
            this._bind('!Backspace', () => this._subsentenceDelete(0), 'Delete to the previous subsentence');
            this._bind('!Delete', () => this._subsentenceDelete(1), 'Delete to the next subsentence');
        }
        if (this.options.moveLines) {
            this._bind('!Up', () => this._moveLines(-1), 'Move the lines up');
            this._bind('!Down', () => this._moveLines(1), 'Move the lines down');
        }
        if (this.options.jump) {
            for (let n = 1; n <= 10; n++) {
                this._bind('!' + (n % 10), () => this._jump(n), 'Go to list line ' + n);
            }
        }
        EditorActions._instances.set(target, this);
    }

    _busy() {
        const hm = this.hotstrings;
        return !!(hm && typeof hm.isBusy === 'function' && hm.isBusy());
    }

    /** Turn all editor actions on or off. */
    setEnabled(enabled) {
        this.enabled = enabled !== false;
        return this;
    }

    /** Remove the hotkeys of this instance. Other hotkeys of the manager stay. */
    destroy() {
        if (!this.target) return;
        for (const def of this._bound) this.hotkeys.remove(def, this._when);
        EditorActions._instances.delete(this.target);
        this._bound = [];
        this.target = null;
    }

    // --- Pure helpers (static, for tests and for host code) ---------------

    /** The regex of a list line. Named groups: indent, number, punct, bullet, gap, content. */
    static linePattern(bulletPattern) {
        const bullet = typeof bulletPattern === 'string' && bulletPattern ? bulletPattern : DEFAULT_BULLET;
        return new RegExp('^(?<indent>[ \\t]*)(?:(?<number>\\d{1,3})(?<punct>[.)])|(?<bullet>' + bullet +
            '))(?<gap>[ \\t]+)(?<content>.*)$');
    }

    /**
     * Parse one line. Returns null for a line that is not a list item.
     * "2.5 cm" and "-5 mm" are not list items: a marker needs a space after it.
     * @returns {{indent, number, punct, bullet, gap, content, prefixLength, empty}|null}
     */
    static parseLine(line, pattern) {
        const m = (pattern || EditorActions._defaultPattern).exec(String(line));
        if (!m) return null;
        const g = m.groups;
        const content = g.content || '';
        return {
            indent: g.indent,
            number: g.number !== undefined ? Number(g.number) : null,
            punct: g.punct || '',
            bullet: g.bullet || '',
            gap: g.gap,
            content,
            prefixLength: String(line).length - content.length,
            empty: content.trim() === ''
        };
    }

    /**
     * Renumber the numbered list that holds line `lineIndex` (0-based) of
     * `text`. Returns the new text; the line count does not change.
     *
     * The list is the run of lines around the nearest numbered item: numbered
     * items with the same indent, and lines with a deeper indent between
     * them (sub-bullets, nested lists). A blank line or a line with a smaller
     * or equal indent that is not an item ends it. The first item keeps its
     * number (or gets `start`); each next item gets the number after it.
     */
    static renumber(text, lineIndex, pattern, start) {
        const lines = String(text).split('\n');
        const list = EditorActions._findList(lines, lineIndex, pattern);
        if (!list) return lines.join('\n');
        let n = typeof start === 'number' ? start - 1 : null;
        for (let i = list.first; i <= list.last; i++) {
            const p = EditorActions.parseLine(lines[i], pattern);
            if (!p || p.number === null || p.indent.length !== list.depth) continue;
            if (n === null) { n = p.number; continue; }
            n += 1;
            if (p.number !== n) lines[i] = p.indent + n + p.punct + p.gap + p.content;
        }
        return lines.join('\n');
    }

    /** The list that holds line `lineIndex`: { first, last, depth, start } or null. */
    static _findList(lines, lineIndex, pattern) {
        if (!lines.length) return null;
        const parse = (i) => EditorActions.parseLine(lines[i], pattern);
        const numbered = (i) => { const p = parse(i); return p && p.number !== null ? p : null; };
        const blank = (i) => lines[i].trim() === '';
        const at = Math.max(0, Math.min(lines.length - 1, lineIndex | 0));

        // The nearest item whose list holds line `at`: a line between them
        // must have a deeper indent than the item, or the list ends there.
        const leadingOf = (i) => lines[i].length - lines[i].replace(/^[ \t]+/, '').length;
        const search = (from, step, crossed) => {
            let min = crossed;
            for (let i = from; i >= 0 && i < lines.length && !blank(i); i += step) {
                const p = numbered(i);
                const indent = p ? p.indent.length : leadingOf(i);
                if (p && indent < min) return i;
                min = Math.min(min, indent);
                if (min === 0) break;
            }
            return -1;
        };
        let anchor = search(at, -1, Infinity);
        if (anchor < 0 && !blank(at)) anchor = search(at + 1, 1, leadingOf(at));
        if (anchor < 0) return null;

        const depth = numbered(anchor).indent.length;
        const inList = (i) => {
            if (blank(i)) return false;
            const p = numbered(i);
            if (p && p.indent.length === depth) return true;
            return leadingOf(i) > depth;
        };
        let first = anchor;
        while (first > 0 && inList(first - 1)) first--;
        let last = anchor;
        while (last < lines.length - 1 && inList(last + 1)) last++;
        let start = null;
        for (let i = first; i <= last && start === null; i++) {
            const p = numbered(i);
            if (p && p.indent.length === depth) start = p.number;
        }
        return { first, last, depth, start };
    }

    // --- Key actions (return false = not handled: the key works as usual) --

    _enter(info) {
        const el = this.target;
        const s = el.selectionStart;
        if (s !== el.selectionEnd) return false;
        const value = String(el.value);
        const line = EditorActions._lineAt(value, s);
        const p = EditorActions.parseLine(line.text, this.pattern);
        if (!p) return false;
        // Caret in the indent or in the marker: a plain line break.
        if (s - line.start < p.prefixLength) return false;

        if (p.empty) {
            // Only a marker: leave the list.
            this._edit(line.start, line.end, '', line.start);
            return true;
        }

        // The line break goes in as typed text, so a hotstring that ends
        // with Enter expands. The marker goes in when the manager is idle.
        const hm = this.hotstrings;
        if (hm && typeof hm.typeText === 'function' && hm.typeText('\n')) {
            // The recognizer keeps what the line break left (a chained
            // hotstring, as with a real Enter). The marker resets it.
            if (info) info.resetHotstrings = false;
        } else {
            EditorActions._typeText(el, '\n');
        }
        if (hm && hm.isLocked && typeof hm.on === 'function') {
            // The line break started a locked replacement: the marker goes
            // in when the lock ends, before the keys typed during it.
            const onUnlock = () => {
                hm.off('unlock', onUnlock);
                this._continueList();
            };
            hm.on('unlock', onUnlock);
        } else {
            this._whenIdle(() => this._continueList());
        }
        return true;
    }

    _continueList() {
        const el = this.target;
        if (!el) return;
        const c = el.selectionStart;
        if (c !== el.selectionEnd) return;
        const value = String(el.value);
        // A hotstring moved the caret away from the new line: no marker.
        if (c === 0 || value[c - 1] !== '\n') return;
        const prev = EditorActions._lineAt(value, c - 1);
        const p = EditorActions.parseLine(prev.text, this.pattern);
        if (!p || p.empty) return;

        const marker = p.indent + (p.number !== null ? (p.number + 1) + p.punct : p.bullet) + p.gap;
        const next = value.slice(0, c) + marker + value.slice(c);
        this._commit(value, next, c + marker.length, p.number !== null);
    }

    _backspace() {
        const el = this.target;
        const s = el.selectionStart;
        const e = el.selectionEnd;
        const value = String(el.value);

        if (s !== e) {
            // A selection over line breaks: delete it, then renumber.
            if (!value.slice(s, e).includes('\n')) return false;
            const next = value.slice(0, s) + value.slice(e);
            const renumbered = this._renumberAround(next, EditorActions._lineIndex(next, s));
            if (renumbered === next) return false;
            this._commit(value, next, s, true);
            return true;
        }

        const line = EditorActions._lineAt(value, s);
        const p = EditorActions.parseLine(line.text, this.pattern);
        if (!p || !p.empty || s !== line.end) return false;
        // A line with only a marker, caret at its end: remove the line.
        if (line.start === 0) {
            this._commit(value, value.slice(line.end), 0, true);
        } else {
            this._commit(value, value.slice(0, line.start - 1) + value.slice(line.end), line.start - 1, true);
        }
        return true;
    }

    _indent(step) {
        const el = this.target;
        const s = el.selectionStart;
        if (s !== el.selectionEnd) return false;
        const value = String(el.value);
        const line = EditorActions._lineAt(value, s);
        const p = EditorActions.parseLine(line.text, this.pattern);
        if (!p || !p.empty || p.number !== null || s !== line.end) return false;
        const key = (t) => t.replace(/[ \t]+$/, '');
        const level = this.bulletLevels.findIndex((b) => key(b) === p.indent + p.bullet);
        const target = level + step;
        if (level < 0 || target < 0 || target >= this.bulletLevels.length) return false;
        const text = this.bulletLevels[target];
        this._edit(line.start, line.end, text, line.start + text.length);
        return true;
    }

    // --- Navigation (textHotkey.ahk, AutoNum.ahk smart Home) ----------

    /**
     * The next subsentence boundary from `caret` (direction 1 = forward,
     * 0 = back). Port of TextHotkey_Subsentence (textHotkey.ahk).
     *
     * A boundary follows , . ; : ? ! (also the full-width forms) or a line
     * break, together with the separators, spaces and tabs right after it.
     * Not a boundary: a dot or colon between digits (2.5 cm, 10:30), and the
     * dot of Dr. Mr. Mrs. Ms. Prof. Text in balanced ( ) or [ ] is one unit.
     */
    static subsentence(text, caret, direction) {
        const s = String(text);
        const length = s.length;
        const at = Math.max(0, Math.min(length, Number(caret) || 0));
        const separators = ',.;:?!，。；：？！\r\n';
        const pairs = new Map();
        const stack = [];
        for (let i = 0; i < length; i++) {
            const ch = s[i];
            if (ch === '(' || ch === '[') stack.push({ pos: i, ch });
            else if (stack.length && ((ch === ')' && stack[stack.length - 1].ch === '(') ||
                (ch === ']' && stack[stack.length - 1].ch === '['))) pairs.set(stack.pop().pos, i);
        }
        const boundaries = [0];
        let i = 0;
        while (i < length) {
            const ch = s[i];
            if (pairs.has(i)) {
                // The spaces before the bracket stay with the unit before it.
                if (boundaries[boundaries.length - 1] !== i) boundaries.push(i);
                i = pairs.get(i);
                continue;
            }
            if (!separators.includes(ch)) { i++; continue; }
            if ((ch === '.' || ch === ':') && i > 0 && /^\d[.:]\d$/.test(s.slice(i - 1, i + 2))) { i++; continue; }
            if (ch === '.' && /(?:^|[^a-z])(?:dr|mr|mrs|ms|prof)\.$/i.test(s.slice(0, i + 1))) { i++; continue; }
            while (i + 1 < length && (separators + ' \t').includes(s[i + 1])) i++;
            boundaries.push(i + 1);
            i++;
        }
        if (boundaries[boundaries.length - 1] !== length) boundaries.push(length);
        let target = direction ? length : 0;
        for (const b of boundaries) {
            if (direction && b > at) { target = b; break; }
            if (!direction && b < at) target = b;
        }
        return target;
    }

    /** Where Home goes from `pos`: the line text start, or the line start when already there. */
    static homeTarget(value, pos, pattern) {
        const line = EditorActions._lineAt(value, pos);
        const p = EditorActions.parseLine(line.text, pattern);
        const skip = p ? p.prefixLength : line.text.length - line.text.replace(/^[ \t]+/, '').length;
        const textStart = line.start + skip;
        return pos === textStart ? line.start : textStart;
    }

    /** The two ends of the selection: { anchor, focus } (focus = the end that moves). */
    _ends() {
        const el = this.target;
        const backward = el.selectionDirection === 'backward';
        return backward
            ? { anchor: el.selectionEnd, focus: el.selectionStart }
            : { anchor: el.selectionStart, focus: el.selectionEnd };
    }

    _select(anchor, focus) {
        const el = this.target;
        if (focus < anchor) el.setSelectionRange(focus, anchor, 'backward');
        else el.setSelectionRange(anchor, focus, 'forward');
    }

    _home(extend) {
        const el = this.target;
        const value = String(el.value);
        const { anchor, focus } = this._ends();
        const to = EditorActions.homeTarget(value, focus, this.pattern);
        if (extend) this._select(anchor, to);
        else el.setSelectionRange(to, to);
        return true;
    }

    _subsentenceMove(direction, extend) {
        const el = this.target;
        const value = String(el.value);
        const s = el.selectionStart;
        const e = el.selectionEnd;
        if (extend) {
            const { anchor, focus } = this._ends();
            this._select(anchor, EditorActions.subsentence(value, focus, direction));
            return true;
        }
        // A selection collapses to the boundary after its end (forward) or before its start (back).
        const to = EditorActions.subsentence(value, direction ? e : s, direction);
        el.setSelectionRange(to, to);
        return true;
    }

    _subsentenceDelete(direction) {
        const el = this.target;
        const value = String(el.value);
        const s = el.selectionStart;
        const e = el.selectionEnd;
        let from = s;
        let to = e;
        if (s === e) {
            if (direction) to = EditorActions.subsentence(value, s, 1);
            else from = EditorActions.subsentence(value, s, 0);
        }
        if (from === to) return true;
        this._edit(from, to, '', from);
        return true;
    }

    /** Alt+Up / Alt+Down: move the lines of the selection one line up or down. */
    _moveLines(step) {
        const el = this.target;
        const value = String(el.value);
        const s = el.selectionStart;
        const e = el.selectionEnd;
        const lines = value.split('\n');
        const first = EditorActions._lineIndex(value, s);
        // A selection that ends at a line start does not take that line.
        let last = EditorActions._lineIndex(value, e);
        if (e > s && last > first && value[e - 1] === '\n') last--;
        if ((step < 0 && first === 0) || (step > 0 && last === lines.length - 1)) return true;

        const block = lines.slice(first, last + 1);
        const other = step < 0 ? lines[first - 1] : lines[last + 1];
        const next = step < 0
            ? lines.slice(0, first - 1).concat(block, [other], lines.slice(last + 1))
            : lines.slice(0, first).concat([other], block, lines.slice(last + 2));
        const shift = (other.length + 1) * (step < 0 ? -1 : 1);
        let text = next.join('\n');
        let a = s + shift;
        let b = e + shift;
        const numbered = (l) => { const p = EditorActions.parseLine(l, this.pattern); return !!(p && p.number !== null); };
        if (this.options.renumber && (block.some(numbered) || numbered(other))) {
            // New line index -> old line index.
            const lo = step < 0 ? first - 1 : first;
            const hi = step < 0 ? last : last + 1;
            const oldIndex = (i) => {
                if (i < lo || i > hi) return i;
                if (step < 0) return i === hi ? first - 1 : i + 1;
                return i === lo ? last + 1 : i - 1;
            };
            // Renumber each list at the changed lines and next to them. A
            // list gets the start number that the list of its first item had
            // before the move.
            const done = new Set();
            for (let i = Math.max(0, lo - 1); i <= Math.min(next.length - 1, hi + 1); i++) {
                const now = text.split('\n');
                const list = EditorActions._findList(now, i, this.pattern);
                if (!list || done.has(list.first)) continue;
                done.add(list.first);
                let head = list.first;
                while (!numbered(now[head]) || EditorActions.parseLine(now[head], this.pattern).indent.length !== list.depth) head++;
                const before = EditorActions._findList(lines, oldIndex(head), this.pattern);
                const start = before && before.start !== null ? before.start : list.start;
                const renumbered = EditorActions.renumber(text, i, this.pattern, start);
                a = EditorActions._mapCaret(text, renumbered, a, this.pattern);
                b = EditorActions._mapCaret(text, renumbered, b, this.pattern);
                text = renumbered;
            }
        }
        this._commitRange(value, text, a, b, el.selectionDirection);
        return true;
    }

    /** Alt+1..9, Alt+0: the caret goes to the end of list line 1..9, 10. */
    _jump(n) {
        const el = this.target;
        const value = String(el.value);
        let count = 0;
        let pos = 0;
        for (const line of value.split('\n')) {
            if (EditorActions.parseLine(line, this.pattern) && ++count === n) {
                el.setSelectionRange(pos + line.length, pos + line.length);
                return true;
            }
            pos += line.length + 1;
        }
        return true;
    }

    // --- Edits ---------------------------------------------------------

    _bind(definition, action, description) {
        this.hotkeys.add(definition, action, { when: this._when, description });
        this._bound.push(definition);
    }

    _renumberAround(text, lineIndex) {
        let out = EditorActions.renumber(text, lineIndex, this.pattern);
        out = EditorActions.renumber(out, lineIndex + 1, this.pattern);
        return out;
    }

    /**
     * Apply `next` (the new value, before renumbering) with the caret at
     * `caret`, renumbering the list at the caret when `renumber` is true.
     * Only the changed span is replaced: one undo step.
     */
    _commit(value, next, caret, renumber) {
        let out = next;
        let pos = caret;
        if (renumber && this.options.renumber) {
            const idx = EditorActions._lineIndex(next, caret);
            out = this._renumberAround(next, idx);
            pos = EditorActions._mapCaret(next, out, caret, this.pattern);
        }
        let start = 0;
        const max = Math.min(value.length, out.length);
        while (start < max && value[start] === out[start]) start++;
        let tail = 0;
        while (tail < max - start && value[value.length - 1 - tail] === out[out.length - 1 - tail]) tail++;
        this._edit(start, value.length - tail, out.slice(start, out.length - tail), pos);
    }

    /** Like _commit, but keeps a selection [a, b] and its direction (no renumbering here). */
    _commitRange(value, out, a, b, direction) {
        let start = 0;
        const max = Math.min(value.length, out.length);
        while (start < max && value[start] === out[start]) start++;
        let tail = 0;
        while (tail < max - start && value[value.length - 1 - tail] === out[out.length - 1 - tail]) tail++;
        if (this._edit(start, value.length - tail, out.slice(start, out.length - tail), a)) {
            this.target.setSelectionRange(Math.min(a, b), Math.max(a, b), direction || 'none');
        }
    }

    _edit(start, end, text, caret) {
        const hm = this.hotstrings;
        if (hm && typeof hm.replaceText === 'function') {
            if (hm.replaceText(start, end, text, caret)) return true;
            return false;
        }
        EditorActions._nativeReplace(this.target, start, end, text, false);
        this.target.setSelectionRange(caret, caret);
        return true;
    }

    _whenIdle(fn) {
        const hm = this.hotstrings;
        const busy = () => !!(hm && typeof hm.isBusy === 'function' && hm.isBusy());
        if (!busy()) { fn(); return; }
        const started = Date.now();
        const tick = () => {
            if (!this.target) return;
            if (!busy()) fn();
            else if (Date.now() - started < this.maxWait) setTimeout(tick, 15);
        };
        setTimeout(tick, 15);
    }

    static _lineAt(value, pos) {
        const start = value.lastIndexOf('\n', pos - 1) + 1;
        let end = value.indexOf('\n', pos);
        if (end < 0) end = value.length;
        return { start, end, text: value.slice(start, end) };
    }

    static _lineIndex(value, pos) {
        let n = 0;
        for (let i = value.indexOf('\n'); i >= 0 && i < pos; i = value.indexOf('\n', i + 1)) n++;
        return n;
    }

    /** Move a caret from `before` to `after` (same lines, renumbered markers). */
    static _mapCaret(before, after, caret, pattern) {
        const idx = EditorActions._lineIndex(before, caret);
        const a = before.split('\n');
        const b = after.split('\n');
        let startB = 0;
        for (let i = 0; i < idx; i++) startB += b[i].length + 1;
        const col = caret - EditorActions._lineAt(before, caret).start;
        const pa = EditorActions.parseLine(a[idx], pattern);
        const pb = EditorActions.parseLine(b[idx], pattern);
        if (pa && pb && col >= pa.prefixLength) return startB + pb.prefixLength + (col - pa.prefixLength);
        return startB + Math.min(col, b[idx].length);
    }

    /** Insert text as if typed: listeners (the hotstring manager) see it. */
    static _typeText(el, text) {
        EditorActions._nativeReplace(el, el.selectionStart, el.selectionEnd, text, true);
    }

    /**
     * Replace [start, end) with the browser's own edit command when the
     * target has focus (keeps Ctrl+Z), else setRangeText plus an input event.
     */
    static _nativeReplace(el, start, end, text, typed) {
        const doc = typeof document !== 'undefined' ? document : null;
        if (doc && typeof doc.execCommand === 'function' && doc.activeElement === el) {
            el.setSelectionRange(start, end);
            // A typed line break uses insertLineBreak: Chrome's insertText
            // with "\n" fires an input event with data null, and the
            // hotstring manager would not see the end char.
            const cmd = !text ? 'delete' : (typed && text === '\n') ? 'insertLineBreak' : 'insertText';
            let ok = false;
            try { ok = doc.execCommand(cmd, false, cmd === 'insertText' ? text : null); } catch (e) { ok = false; }
            if (ok) return;
        }
        el.setRangeText(text, start, end, 'end');
        const init = { bubbles: true, inputType: typed && text === '\n' ? 'insertLineBreak' : 'insertText', data: typed && text !== '\n' ? text : null };
        let ev = null;
        if (typeof InputEvent === 'function') ev = new InputEvent('input', init);
        else if (typeof Event === 'function') ev = Object.assign(new Event('input', { bubbles: true }), { inputType: init.inputType, data: init.data });
        if (ev && typeof el.dispatchEvent === 'function') el.dispatchEvent(ev);
    }
}

EditorActions._instances = new WeakMap();
EditorActions._defaultPattern = EditorActions.linePattern();

root.EditorActions = EditorActions;
})(typeof globalThis !== 'undefined' ? globalThis : this);
