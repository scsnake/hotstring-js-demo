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
 * Keys of textHotkey.ahk and mainHotkey.ahk, off by default (one option each):
 *   words      Ctrl+Left / Ctrl+Right (+Shift) by word, Ctrl+Backspace /
 *              Ctrl+Delete and Shift+Backspace delete a word. A word ends at
 *              a line break . ; : , ( ) - / > space or tab, with its spaces.
 *   backtick   ` deletes the word before the caret; Ctrl+` types a `.
 *   brackets   [ / ] select the word before the selection start / after the
 *              selection end; Alt+[ / Alt+] by subsentence, Ctrl+Alt+[ /
 *              Ctrl+Alt+] by line. Ctrl+[ / Ctrl+] type a bracket. With no
 *              selection, [ or ] that would fire a hotstring is typed
 *              (HotstringManager#wouldTrigger), e.g. the XR "xlph]".
 *   lineKeys   PageUp / PageDown: to the end of the line above / below.
 *              Ctrl+W, Ctrl+Y: delete the lines of the selection. Ctrl+O: a
 *              new line below (a list continues).
 *   tabs       Tab / Shift+Tab: skip over ) ] } / ( [ { at the caret;
 *              with a selection, or right after a list marker, indent /
 *              outdent the lines by one level.
 *   autoParen  "(" with no key in the next 300 ms gets a ")" after the
 *              caret. Ctrl+9 types "(" only.
 *   capitalize Enter that moves text to a new line makes its first letter
 *              a capital ("a, |the" -> "a, \nThe").
 *   mouseSelect  left button held + right click: select from the caret to
 *              the line end; right button held + left click: to the line start.
 * With Shift, a selection only grows: Right moves its end, Left its start.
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
 * @version 0.3.2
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
     * @param {boolean} [options.words=false]    word keys (Ctrl+arrows, Ctrl+Backspace/Delete, Shift+Backspace)
     * @param {boolean} [options.backtick=false] ` deletes a word, Ctrl+` types `
     * @param {boolean} [options.brackets=false] [ ] select by word, Alt by subsentence, Ctrl+Alt by line
     * @param {boolean} [options.lineKeys=false] PageUp/PageDown, Ctrl+W/Ctrl+Y, Ctrl+O
     * @param {boolean} [options.tabs=false]     Tab skips brackets and indents lines (replaces `indent`)
     * @param {boolean} [options.autoParen=false] "(" closes itself after a pause; Ctrl+9 types "("
     * @param {number}  [options.parenDelay=300] ms without a key before the ")" goes in
     * @param {boolean} [options.capitalize=false] Enter capitalizes the moved text
     * @param {boolean} [options.mouseSelect=false] left+right button chords select to the line end / start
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
            jump: options.jump !== false,
            words: options.words === true,
            backtick: options.backtick === true,
            brackets: options.brackets === true,
            lineKeys: options.lineKeys === true,
            tabs: options.tabs === true,
            autoParen: options.autoParen === true,
            capitalize: options.capitalize === true,
            mouseSelect: options.mouseSelect === true
        };
        const delay = Number(options.parenDelay);
        this.parenDelay = delay >= 0 ? delay : 300;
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
        this._listeners = [];
        const o = this.options;
        if (o.lists || o.capitalize) this._bind('Enter', (e, info) => this._enter(info), 'Continue the list');
        if (o.renumber) this._bind('Backspace', () => this._backspace(), 'Remove an empty item and renumber');
        if (o.tabs) {
            this._bind('Tab', () => this._tab(1), 'Skip a closing bracket, or indent the lines');
            this._bind('+Tab', () => this._tab(-1), 'Skip an opening bracket, or outdent the lines');
        } else if (o.indent) {
            this._bind('Tab', () => this._indent(1), 'Indent an empty bullet');
            this._bind('+Tab', () => this._indent(-1), 'Outdent an empty bullet');
        }
        if (this.options.home) {
            this._bind('Home', () => this._home(false), 'Line text start, then line start');
            this._bind('+Home', () => this._home(true), 'Select to the line text start');
        }
        if (this.options.subsentence) {
            this._bind('!Left', () => this._unitMove(2, 0, false), 'Previous subsentence');
            this._bind('!Right', () => this._unitMove(2, 1, false), 'Next subsentence');
            this._bind('!+Left', () => this._unitMove(2, 0, true), 'Select to the previous subsentence');
            this._bind('!+Right', () => this._unitMove(2, 1, true), 'Select to the next subsentence');
            this._bind('!Backspace', () => this._unitDelete(2, 0), 'Delete to the previous subsentence');
            this._bind('!Delete', () => this._unitDelete(2, 1), 'Delete to the next subsentence');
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
        if (o.words) {
            this._bind('^Left', () => this._unitMove(1, 0, false), 'Previous word');
            this._bind('^Right', () => this._unitMove(1, 1, false), 'Next word');
            this._bind('^+Left', () => this._unitMove(1, 0, true), 'Select to the previous word');
            this._bind('^+Right', () => this._unitMove(1, 1, true), 'Select to the next word');
            this._bind('^Backspace', () => this._unitDelete(1, 0), 'Delete the word before the caret');
            this._bind('^Delete', () => this._unitDelete(1, 1), 'Delete the word after the caret');
            this._bind('+Backspace', () => this._unitDelete(1, 1), 'Delete the word after the caret');
        }
        if (o.backtick) {
            this._bind('`', () => this._unitDelete(1, 0), 'Delete the word before the caret');
            this._bind('^`', () => this._insertLiteral('`'), 'Type a backtick');
        }
        if (o.brackets) {
            this._bind('[', () => this._bracketKey('[', 0), 'Select the word before the selection');
            this._bind(']', () => this._bracketKey(']', 1), 'Select the word after the selection');
            this._bind('![', () => this._unitSelect(2, 0), 'Select the subsentence before the selection');
            this._bind('!]', () => this._unitSelect(2, 1), 'Select the subsentence after the selection');
            this._bind('^![', () => this._unitSelect(3, 0), 'Select the line before the selection');
            this._bind('^!]', () => this._unitSelect(3, 1), 'Select the line after the selection');
            this._bind('^[', () => this._insertLiteral('['), 'Type [');
            this._bind('^]', () => this._insertLiteral(']'), 'Type ]');
        }
        if (o.lineKeys) {
            this._bind('PgUp', () => this._lineEnd(-1), 'End of the line above');
            this._bind('PgDn', () => this._lineEnd(1), 'End of the line below');
            this._bind('^w', () => this._deleteLines(), 'Delete the lines');
            this._bind('^y', () => this._deleteLines(), 'Delete the lines');
            this._bind('^o', () => this._openLineBelow(), 'New line below');
        }
        if (o.autoParen) {
            this._bind('^9', () => this._insertLiteral('('), 'Type ( without a closing bracket');
            this._listen('input', (e) => this._parenInput(e));
            // A key, a click or a focus change before the pause ends: no ")".
            const cancel = (e) => {
                if (e && e.type === 'keydown' && ['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return;
                if (this._parenTimer) { clearTimeout(this._parenTimer); this._parenTimer = null; }
            };
            this._listen('keydown', cancel);
            this._listen('mousedown', cancel);
            this._listen('blur', cancel);
        }
        if (o.mouseSelect) {
            this._listen('mousedown', (e) => this._mouseDown(e));
            this._listen('mouseup', (e) => this._mouseUp(e));
            this._listen('contextmenu', (e) => this._contextMenu(e));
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
        for (const [type, fn] of this._listeners) this.target.removeEventListener(type, fn);
        if (this._parenTimer) clearTimeout(this._parenTimer);
        this._parenTimer = null;
        EditorActions._instances.delete(this.target);
        this._bound = [];
        this._listeners = [];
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

    /** [ / ]: type the bracket when it ends a hotstring, else select a word. */
    _bracketKey(ch, dir) {
        const el = this.target;
        const hm = this.hotstrings;
        if (el && el.selectionStart === el.selectionEnd && hm && typeof hm.wouldTrigger === 'function' &&
            hm.wouldTrigger(ch)) return false;
        return this._unitSelect(1, dir);
    }

    _enter(info) {
        if (this.options.lists && this._listEnter(info)) return true;
        if (this.options.capitalize) return this._capitalEnter(info);
        return false;
    }

    /** Enter off a list: a lowercase letter that moves to the new line becomes a capital. */
    _capitalEnter(info) {
        const el = this.target;
        const s = el.selectionStart;
        if (s !== el.selectionEnd || !/[a-z]/.test(String(el.value).charAt(s))) return false;
        this._typeLineBreak(info, () => {
            const c = el.selectionStart;
            const value = String(el.value);
            if (c !== el.selectionEnd || value[c - 1] !== '\n' || !/[a-z]/.test(value.charAt(c))) return;
            this._edit(c, c + 1, value.charAt(c).toUpperCase(), c);
        });
        return true;
    }

    /**
     * Type a line break (hotstrings see it), then run `then` when the
     * hotstring manager is idle. A lock: `then` runs when the lock ends,
     * before the keys typed during it.
     */
    _typeLineBreak(info, then) {
        const el = this.target;
        const hm = this.hotstrings;
        if (hm && typeof hm.typeText === 'function' && hm.typeText('\n')) {
            // The recognizer keeps what the line break left (a chained
            // hotstring, as with a real Enter).
            if (info) info.resetHotstrings = false;
        } else {
            EditorActions._typeText(el, '\n');
        }
        if (hm && hm.isLocked && typeof hm.on === 'function') {
            const onUnlock = () => {
                hm.off('unlock', onUnlock);
                then();
            };
            hm.on('unlock', onUnlock);
        } else {
            this._whenIdle(then);
        }
    }

    _listEnter(info) {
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

        if (s - line.start === p.prefixLength) {
            // Caret right after the marker: a new empty item above. The text
            // moves down with a marker; the caret stays on the empty item.
            // "- |text" -> "- |", then "- text" (numbered: renumber).
            const marker = p.indent + (p.number !== null ? (p.number + 1) + p.punct : p.bullet) + p.gap;
            let rest = value.slice(s);
            if (this.options.capitalize && /^[a-z]/.test(rest)) rest = rest[0].toUpperCase() + rest.slice(1);
            this._commit(value, value.slice(0, s) + '\n' + marker + rest, s, p.number !== null);
            return true;
        }

        // The line break goes in as typed text, so a hotstring that ends
        // with Enter expands. The marker goes in when the manager is idle
        // (it resets the recognizer).
        this._typeLineBreak(info, () => this._continueList());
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
        // capitalize: the first letter of the moved text, in the same edit.
        let rest = value.slice(c);
        if (this.options.capitalize && /^[a-z]/.test(rest)) rest = rest[0].toUpperCase() + rest.slice(1);
        const next = value.slice(0, c) + marker + rest;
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
     * dot of Dr. Mr. Mrs. Ms. Prof. Text in balanced ( ) or [ ] is one unit,
     * with a boundary before it and one after it (and its separators and spaces).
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
                // The closing bracket ends a unit, as a separator does.
                i = pairs.get(i);
            } else {
                if (!separators.includes(ch)) { i++; continue; }
                if ((ch === '.' || ch === ':') && i > 0 && /^\d[.:]\d$/.test(s.slice(i - 1, i + 2))) { i++; continue; }
                if (ch === '.' && /(?:^|[^a-z])(?:dr|mr|mrs|ms|prof)\.$/i.test(s.slice(0, i + 1))) { i++; continue; }
            }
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

    /**
     * The selection that a unit key gives: [anchor, focus]. Port of
     * Edit_Select2 and chop (textHotkey.ahk), with the same offsets.
     *
     * unit 1 = word: a word ends at a line break . ; : , ( ) - / > space or
     * tab, and takes the spaces and tabs after it. unit 2 = subsentence
     * (EditorActions.subsentence). unit 3 = line: it takes the rest of the
     * line and the line breaks after it.
     * direction 1 = right: anchor = the selection start, focus = the end of
     * the unit after the selection end. direction 0 = left: anchor = the
     * selection end, focus = the start of the unit before the selection start.
     * @returns {number[]} [anchor, focus]
     */
    static unitSelection(text, unit, direction, start, end) {
        const t = String(text);
        const len = t.length;
        const clamp = (n) => Math.max(0, Math.min(len, Number(n) || 0));
        let s0 = clamp(start);
        let e0 = clamp(end === undefined ? start : end);
        if (s0 > e0) { const x = s0; s0 = e0; e0 = x; }
        const dir = direction ? 1 : 0;
        if (unit === 2) return [dir ? s0 : e0, EditorActions.subsentence(t, dir ? e0 : s0, dir)];
        const sub = EditorActions._ahkSubStr;
        const R = EditorActions._wordRegex;
        // chop(): move s and e over the separators; then the unit takes its tail.
        const chop = (s, e, u) => {
            let inside = false;
            if (s !== e) {
                const m = R.both.exec(sub(t, s + 1, e - s));
                if (m[2].length === 0) { if (dir === 0) e = s; else s = e; } else { s += m[1].length; inside = true; }
            }
            if (!inside) {
                if (dir === 0) { const m = R.tail.exec(sub(t, 1, s)); s -= m[2].length; e = s; } else { const m = R.head.exec(sub(t, s + 1)); s += m[1].length; e = s; }
            }
            if (u === 1) e += /^[ \t]*/.exec(sub(t, e + 1))[0].length;
            else if (u === 3) e += /^[^\r\n]*[\r\n]*/.exec(sub(t, e + 1))[0].length;
            return [s, e];
        };
        const delims = unit === 3 ? '\n\r' : EditorActions.WORD_SEPARATORS;
        const [s, e] = chop(s0, e0, 0);
        // The fields between separators, as AHK "loop, parse" gives them.
        const fields = [];
        for (let k = 0, from = 0; k <= len; k++) {
            if (k === len || delims.includes(t[k])) { fields.push(k - from); from = k + 1; }
        }
        const position = [0, 0];
        let i = 1;
        let l = 0;
        let first = null;
        let last = null;
        for (const size of fields) {
            l += size;
            if (size !== 0) {
                if (dir === 0) {
                    if (l >= s && first === null) first = position[i] === s ? position[i - 1] : position[i];
                    if (l > e) { last = l; break; }
                } else {
                    if (l > s && first === null) first = position[i];
                    if (l >= e) { last = l; break; }
                }
            }
            position[++i] = dir ? l++ : ++l;
        }
        if (first === null) first = s - 1;
        if (last === null) last = len;
        [first, last] = chop(first, last, unit);
        let ret;
        if (dir === 0) {
            if (first === s0 && s0 !== 0) ret = s0 === e0 ? [e0, s] : [e0, EditorActions.unitSelection(t, unit, 0, s0, s0)[1]];
            else ret = [e0, first > e0 ? s - 1 : first];
            // A unit in brackets takes its opening bracket.
            const piece = sub(t, ret[1], ret[0] - ret[1] + 1);
            if (/\)\s*$/.test(piece) && /^\(/.test(piece)) ret[1] -= 1;
        } else {
            if (last === e0 && e0 !== len) ret = s0 === e0 ? [s0, e === e0 ? e + 1 : e] : [s0, EditorActions.unitSelection(t, unit, 1, e0, e0)[1]];
            else ret = [s0, last < s0 ? len : last];
            if (/^\s*\(/.test(sub(t, ret[0], ret[1] - ret[0] + 1))) {
                const m = /^\s*\)/.exec(sub(t, ret[1] + 1));
                if (m) ret[1] += m[0].length;
            }
        }
        ret[1] = clamp(ret[1]);
        return ret;
    }

    /** AHK v1 SubStr(str, pos, length): 1-based; pos < 1 counts from the end; length < 0 omits from the end. */
    static _ahkSubStr(str, pos, length) {
        const n = str.length;
        let start = pos < 1 ? n + pos - 1 : pos - 1;
        if (start < 0) start = 0;
        if (start >= n) return '';
        if (length === undefined) return str.slice(start);
        if (length < 0) { const end = n + length; return end > start ? str.slice(start, end) : ''; }
        return str.substr(start, length);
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

    /**
     * Move by a unit (1 word, 2 subsentence, 3 line). Without Shift the
     * caret goes to the unit boundary after the selection end (right) or
     * before its start (left). With Shift the selection only grows.
     */
    _unitMove(unit, direction, extend) {
        const el = this.target;
        const [anchor, focus] = EditorActions.unitSelection(String(el.value), unit, direction, el.selectionStart, el.selectionEnd);
        if (extend) this._select(anchor, focus);
        else el.setSelectionRange(focus, focus);
        return true;
    }

    /** Delete to the unit boundary. A selection: delete only the selection. */
    _unitDelete(unit, direction) {
        const el = this.target;
        const s = el.selectionStart;
        const e = el.selectionEnd;
        if (s !== e) {
            this._edit(s, e, '', s);
            return true;
        }
        const [a, b] = EditorActions.unitSelection(String(el.value), unit, direction, s, s);
        const from = Math.min(a, b);
        const to = Math.max(a, b);
        if (from !== to) this._edit(from, to, '', from);
        return true;
    }

    /** [ / ]: select the unit before the selection start / after the selection end. */
    _unitSelect(unit, direction) {
        const el = this.target;
        const at = direction ? el.selectionEnd : el.selectionStart;
        const [anchor, focus] = EditorActions.unitSelection(String(el.value), unit, direction, at, at);
        if (direction) this._select(anchor, focus);
        else this._select(focus, anchor);
        return true;
    }

    /** Type one character that a key of this class owns ("[", "`", "("): no hotstring, no auto-close. */
    _insertLiteral(ch) {
        const el = this.target;
        const s = el.selectionStart;
        this._literal = true;
        try { this._edit(s, el.selectionEnd, ch, s + ch.length); } finally { this._literal = false; }
        return true;
    }

    /** PageUp / PageDown: the caret goes to the end of the line above / below. */
    _lineEnd(step) {
        const el = this.target;
        const value = String(el.value);
        const s = el.selectionStart;
        const lines = value.split('\n');
        const idx = EditorActions._lineIndex(value, s);
        const target = idx + (step < 0 ? -1 : 1);
        if (target < 0 || target >= lines.length) return true;
        let pos = 0;
        for (let i = 0; i < target; i++) pos += lines[i].length + 1;
        pos += lines[target].length;
        if (pos !== s || el.selectionEnd !== s) el.setSelectionRange(pos, pos);
        return true;
    }

    /** The line indexes of the selection: { first, last }. A selection that ends at a line start does not take that line. */
    _selectedLines(value) {
        const el = this.target;
        const s = el.selectionStart;
        const e = el.selectionEnd;
        const first = EditorActions._lineIndex(value, s);
        let last = EditorActions._lineIndex(value, e);
        if (e > s && last > first && value[e - 1] === '\n') last--;
        return { first, last };
    }

    /** Ctrl+W / Ctrl+Y: delete the lines of the selection with their line break, and renumber. */
    _deleteLines() {
        const el = this.target;
        const value = String(el.value);
        const lines = value.split('\n');
        const { first, last } = this._selectedLines(value);
        let next;
        let caret;
        if (last < lines.length - 1) {
            next = lines.slice(0, first).concat(lines.slice(last + 1));
            caret = lines.slice(0, first).join('\n').length + (first > 0 ? 1 : 0);
        } else if (first > 0) {
            // The last lines: the line break before them goes too; the caret
            // goes to the start of the line above.
            next = lines.slice(0, first);
            caret = next.slice(0, first - 1).join('\n').length + (first > 1 ? 1 : 0);
        } else {
            next = [''];
            caret = 0;
        }
        const text = next.join('\n');
        if (text === value) return true;
        this._commit(value, text, caret, true);
        return true;
    }

    /** Ctrl+O: a new line below the caret line. A list item gets the next marker. */
    _openLineBelow() {
        const el = this.target;
        const value = String(el.value);
        const line = EditorActions._lineAt(value, this._ends().focus);
        const p = this.options.lists ? EditorActions.parseLine(line.text, this.pattern) : null;
        let insert = '\n';
        if (p && !p.empty) insert += p.indent + (p.number !== null ? (p.number + 1) + p.punct : p.bullet) + p.gap;
        const next = value.slice(0, line.end) + insert + value.slice(line.end);
        this._commit(value, next, line.end + insert.length, !!(p && !p.empty && p.number !== null));
        return true;
    }

    /**
     * Tab / Shift+Tab (textHotkey.ahk). No selection and the caret not right
     * after a list marker: skip over ) ] } (Tab) or ( [ { (Shift+Tab); with
     * none there the key works as usual. A selection, or the caret right
     * after a marker: indent / outdent the lines.
     */
    _tab(step) {
        const el = this.target;
        const value = String(el.value);
        const s = el.selectionStart;
        const e = el.selectionEnd;
        // AHK also gives a normal Tab when only spaces follow the caret; here
        // an empty bullet at the text end still changes its level (8.2).
        const line = EditorActions._lineAt(value, s);
        const p = EditorActions.parseLine(line.text, this.pattern);
        const afterMarker = !!p && s - line.start === p.prefixLength;
        if (s === e && !afterMarker) {
            let to = s;
            if (step > 0) while (to < value.length && ')]}'.includes(value[to])) to++;
            else while (to > 0 && '([{'.includes(value[to - 1])) to--;
            if (to === s) return false;
            el.setSelectionRange(to, to);
            return true;
        }
        this._indentLines(step);
        return true;
    }

    /**
     * Indent (step 1) or outdent (step -1) the lines of the selection. A
     * bullet in options.bulletLevels goes one level on ("- " <-> "  -- ");
     * another line gets or loses two spaces.
     */
    _indentLines(step) {
        const el = this.target;
        const value = String(el.value);
        const lines = value.split('\n');
        const { first, last } = this._selectedLines(value);
        const key = (t) => t.replace(/[ \t]+$/, '');
        const changes = [];   // per line: [old prefix length, new prefix length]
        for (let i = first; i <= last; i++) {
            const text = lines[i];
            const p = EditorActions.parseLine(text, this.pattern);
            const level = p && p.number === null ? this.bulletLevels.findIndex((b) => key(b) === p.indent + p.bullet) : -1;
            const to = level + step;
            if (level >= 0 && to >= 0 && to < this.bulletLevels.length) {
                const prefix = this.bulletLevels[to];
                lines[i] = prefix + p.content;
                changes[i] = [p.prefixLength, prefix.length];
            } else if (step > 0) {
                lines[i] = '  ' + text;
                changes[i] = [0, 2];
            } else if (text.startsWith('  ')) {
                lines[i] = text.slice(2);
                changes[i] = [2, 0];
            }
        }
        const out = lines.join('\n');
        if (out === value) return;
        const map = (pos) => {
            const idx = EditorActions._lineIndex(value, pos);
            let start = 0;
            for (let i = 0; i < idx; i++) start += lines[i].length + 1;
            const col = pos - EditorActions._lineAt(value, pos).start;
            const c = changes[idx];
            if (!c) return start + col;
            const [was, now] = c;
            // A line start stays at the line start: the whole line stays selected.
            if (col === 0) return start;
            return start + (col >= was ? col - was + now : (step > 0 ? col + now - was : Math.min(col, now)));
        };
        this._commitRange(value, out, map(el.selectionStart), map(el.selectionEnd), el.selectionDirection);
    }

    /** autoParen: a typed "(" gets a ")" after the caret when no other input comes within parenDelay ms. */
    _parenInput(e) {
        if (this._parenTimer) { clearTimeout(this._parenTimer); this._parenTimer = null; }
        if (!this.enabled || this._literal || !e || e.inputType !== 'insertText' || e.data !== '(') return;
        const el = this.target;
        const pos = el.selectionStart;
        if (pos !== el.selectionEnd || String(el.value)[pos - 1] !== '(') return;
        this._parenTimer = setTimeout(() => {
            this._parenTimer = null;
            const t = this.target;
            if (!t || !this.enabled || this._busy()) return;
            if (t.selectionStart !== pos || t.selectionEnd !== pos || String(t.value)[pos - 1] !== '(') return;
            this._literal = true;
            try { this._edit(pos, pos, ')', pos); } finally { this._literal = false; }
        }, this.parenDelay);
    }

    /** mouseSelect: a right click with the left button held, or a left click with the right button held. */
    _mouseDown(e) {
        if (!this.enabled) return;
        const held = e.buttons | 0;
        // A press of one button only: no chord. This also clears a chord
        // whose buttons went up outside the textarea.
        this._mouseChord = null;
        if (e.button === 2 && (held & 1)) this._mouseChord = 'end';
        else if (e.button === 0 && (held & 2)) this._mouseChord = 'start';
        else return;
        this._menuUntil = Date.now() + 1000;
    }

    _mouseUp(e) {
        if (!this._mouseChord || ((e.buttons | 0) & 3)) return;
        const kind = this._mouseChord;
        this._mouseChord = null;
        // Windows opens the context menu after the right button goes up.
        this._menuUntil = Date.now() + 500;
        setTimeout(() => {
            const el = this.target;
            if (!el || !this.enabled) return;
            const s = el.selectionStart;
            const line = EditorActions._lineAt(String(el.value), s);
            this._select(s, kind === 'end' ? line.end : line.start);
            if (this.hotstrings && typeof this.hotstrings.reset === 'function') this.hotstrings.reset();
        }, 0);
    }

    _contextMenu(e) {
        // Only just after a chord: a chord that ended outside the textarea
        // does not keep the menu off.
        if (Date.now() < (this._menuUntil || 0)) e.preventDefault();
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

    _listen(type, fn) {
        this.target.addEventListener(type, fn);
        this._listeners.push([type, fn]);
    }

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
/** The characters that end a word (textHotkey.ahk Edit_Select2). */
EditorActions.WORD_SEPARATORS = '\n\r.;:,()-/> \t';
(function () {
    const set = '[' + EditorActions.WORD_SEPARATORS.replace(/[\\\]\[^-]/g, '\\$&')
        .replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t') + ']';
    EditorActions._wordRegex = {
        both: new RegExp('^(' + set + '*)([\\s\\S]*?)(' + set + '*)$'),
        tail: new RegExp('^([\\s\\S]*?)(' + set + '*)$'),
        head: new RegExp('^(' + set + '*)([\\s\\S]*?)$')
    };
})();
EditorActions._defaultPattern = EditorActions.linePattern();

root.EditorActions = EditorActions;
})(typeof globalThis !== 'undefined' ? globalThis : this);
