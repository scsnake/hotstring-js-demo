<div align="center">
  # Hotstring.js

  [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
  [![JS](https://img.shields.io/badge/JavaScript-ES6+-F7DF1E?logo=javascript&logoColor=black)](javascript:void(0))

  **A zero-dependency JavaScript library bringing robust, AutoHotkey-style text expansion to the web.**

  ---
</div>

A powerful engine for `textarea` and `input` elements. Supports AHK v1/v2 syntax, regex triggers, and advanced input management.

> [!NOTE]
> **AI Acknowledgment:** This library was developed with the assistance of Google's Gemini Pro models. The architecture, logic implementation, and debugging were iteratively refined through AI-User collaboration.

## Table of Contents
- [Features](#features)
- [Live Demo](#live-demo)
- [Installation](#installation)
- [Usage](#usage)
  - [1. Adding Hotstrings](#1-adding-hotstrings)
  - [2. Bulk Import](#2-bulk-import)
  - [3. Programmatic Control](#3-programmatic-control)
- [Hotkeys (`hotkey.js`)](#hotkeys-hotkeyjs)
- [List Editing and Caret Keys (`editor-actions.js`)](#list-editing-and-caret-keys-editor-actionsjs)
- [Hotstring Helper: Search the Rules (`hotstring-helper.js`)](#hotstring-helper-search-the-rules-hotstring-helperjs)
- [Escape Sequences](#escape-sequences)
- [Options Reference](#options-reference)
- [IME Input](#ime-input-chinese--japanese--korean)
- [Undo (Ctrl+Z)](#undo-ctrlz)
- [Buffer Behavior](#buffer-behavior)
- [References](#references)
- [License](#license)

## Features

- **Robust Buffer Engine**: Internal memory buffer tracks keystrokes independently of the DOM.
- **AHK Syntax Support**: Parses common AHK v1/v2 hotstring syntax (`:*:trigger::replacement`) and multiline continuation sections.
- **Smart Case Conformity**: Automatically adjusts replacement case using AHK rules: typing `Btw ` produces `By the way`; typing `BTW ` (≥2 cased letters all-caps) produces `BY THE WAY`. Single-letter triggers only apply first-cap.
- **Advanced Options**: Supports common options including `*`, `?`, `B0`, `O`, `C`, `C1`, `K(n)`, `SE`, `SI`, `S`, `R`, and `X`.
- **Regex Triggers**: Trigger actions based on RegExp patterns (e.g., calculation hotstrings).
- **Input Locking**: Prevents race conditions during async operations or delayed typing.
- **Dynamic Runtime API**: Create, update, enable, disable, toggle, and configure hotstrings at runtime.
- **Context Predicates**: Web-friendly `HotIf`-style conditions for page/application state.
- **Mute Mode**: Privacy feature that hides user typing until a word is completed.
- **Hotkeys** (`hotkey.js`, optional): AHK-style chords (`^!b`), `hotIf` contexts and leader chords, linked to the hotstring manager.
- **List Editing and Caret Keys** (`editor-actions.js`, optional): Enter continues numbered and bulleted lists, renumbering, smart Home, subsentence movement, line move and line jump, and opt-in word, bracket, line and Tab keys.
- **Hotstring Helper** (`hotstring-helper.js`, optional): search the loaded rules while you type (`;query`), pick one from an overlay at the caret.

## Live Demo

Try the engine in a browser: <https://scsnake.github.io/hotstring-js-demo/>

Run the tests with Node.js (no dependencies):

```bash
node tests/test_hotstring.js   # engine
node tests/test_hotkey.js      # hotkeys
node tests/test_editor.js      # list editing and caret keys
```

## Installation

Simply include the script in your project. It has no dependencies.

```html
<script src="hotstring.js"></script>
```

The hotkey, list editing and helper files are optional. Load them after `hotstring.js`:

```html
<script src="hotkey.js"></script>
<script src="editor-actions.js"></script>
<script src="hotstring-helper.js"></script>
```

## Usage

### Initialization

Attach the manager to any text input or textarea.

```javascript
const inputElement = document.getElementById('myTextarea');
const hm = new HotstringManager(inputElement);

// Optional second arg: configure recognizer cap (default 60).
const hm2 = new HotstringManager(inputElement, { maxBuffer: 120 });
```

### 1. Adding Hotstrings

#### Standard AHK Style
```javascript
// hm.add(definition, replacement)
hm.add(":*:btw", "By the way");       // Immediate fire
hm.add("::em", "email@example.com");  // Requires EndChar (Space/Enter)
hm.add(":SE K40:slow", "Typed...");   // Simulate typing delay (SendEvent mode)
```

#### Function Hotstrings
```javascript
hm.add(":X:stamp", (thisHotkey, ctx) => {
    console.log(thisHotkey, ctx.endChar, ctx.matchedText);
});
```
A function that returns a string is a computed replacement. The engine sends the string like normal replacement text (case conformity, end char, `O`, `T` and send tokens apply). A function that returns nothing inserts nothing.
```javascript
hm.add("::today", () => new Date().toISOString().slice(0, 10));
```

#### Regex with Function
```javascript
hm.addRegex(/(\d+)x(\d+)/, (match, n1, n2) => {
    return parseInt(n1) * parseInt(n2);
});
// Typing "10x10" -> "100"
```

#### Regex with String Replacement
String replacements support `$1`/`$2`/`$&` backrefs.
```javascript
hm.addRegex(/(\d+)kb/i, "$1 KB");
// Typing "64kb " -> "64 KB "
```

#### Async Data Fetching
```javascript
hm.addRegex(/fetch/, async (match) => {
    const data = await fetch('/api/data');
    return data.text();
}, {
    async: true,
    blockInput: true // Buffers user input while fetching
});
```

### 2. Bulk Import

Import raw AutoHotkey script content directly.

```javascript
const ahkScript = `
:*:omg::Oh my god
::sig::
(
Best Regards,
John Doe
)
`;
hm.import(ahkScript);
```

Continuation sections (`(`…`)`) accept AHK options on the `(` line:

| Option | Effect |
| :--- | :--- |
| `Join<sep>` | Inter-line separator (default `\n`); separator may be empty or use AHK escapes (e.g. `` `s `` for space). |
| `LTrim` / `LTrim0` | Strip leading whitespace from each line (default off). |
| `RTrim` / `RTrim0` | Strip trailing whitespace (default on; `RTrim0` disables). |

`#Hotstring Reset` clears the accumulated default options for subsequent definitions in the script. The AHK v1 comma form (`#Hotstring, C`) is accepted.

Import rules for script structure:

- Block comments (`/*` … `*/`) are skipped.
- Stacked labels (`:*:a::` directly above `:*:b::text`) all get the replacement of the last label.
- Script bodies (`{ ... }` blocks and braceless AHK v1 bodies that end with `return`) are reported in `result.unsupported`. They are never imported as an empty replacement.

Inspect or convert AHK definitions before importing.

```javascript
const parsed = hm.parseAHK(ahkScript, { version: "v1" });
const generated = hm.convert(ahkScript, { managerName: "hm" });
console.log(generated.code);
```

### 3. Programmatic Control

#### AHK-style Runtime API
Use `hm.hotstring()` or the `hm.Hotstring()` alias for dynamic control.
```javascript
hm.hotstring("C R");                       // Default options for later additions
hm.hotstring("::sig", "Best regards");     // Create or update
hm.hotstring("::sig", null, "Off");        // Disable
hm.hotstring("::sig", null, "Toggle");     // Toggle
hm.hotstring("EndChars", ".?!\n\t ");      // Set EndChars, returns previous value
hm.hotstring("MouseReset", false);         // Equivalent to #Hotstring NoMouse
hm.hotstring("MaxBuffer", 120);            // Resize the recognizer ring buffer
hm.hotstring("Reset");                     // Reset recognizer
```

#### Per-instance Events
Subscribe to buffer/status changes without colliding with other managers on the page.
```javascript
hm.on("buffer", ({ buffer, isMute, isLocked, resetReason }) => { /* render */ });
hm.on("status", status => { /* "Ready" / "LOCKED" / "Replaying..." */ });
hm.off("buffer");
```
The legacy `window.onHotstringUpdate` / `window.onHotstringStatus` globals still fire as a fallback for single-manager pages.

`replace` fires once after each expansion:
```javascript
hm.on("replace", ({ type, definition, trigger, matchedText, endChar, text }) => {
    // type: "text" or "regex". text: the inserted send-string, or null for function hotstrings.
});
```

#### Coordinating with Other Editor Code
`hm.isBusy()` returns `true` while the manager itself edits the target (a replacement in progress, or locked typing during a delayed or async send). Other code that edits the same element should wait until it returns `false`, and call `hm.reset()` after its own programmatic edits.
```javascript
if (!hm.isBusy()) { /* safe to edit the textarea */ hm.reset(); }
```

`hm.replaceText(start, end, text, caret?)` does such an edit for you. It replaces `[start, end)` with `text` and puts the caret at `caret` (default: after the text). The edit keeps the browser's undo stack when the element has focus, fires no hotstring, sends one `input` event, and resets the buffer. It returns `false` and does nothing while `hm.isBusy()` is true.
```javascript
hm.replaceText(0, 0, "IMPRESSION:\n");   // no hotstring fires on the new text
```

`hm.typeText(text)` is the other case: it inserts `text` at the caret as if the user typed it, one character at a time, so hotstrings fire on it. Use it when your code takes a key but hotstrings must still see that key (for example Enter in a list). Call it from a `keydown` handler, not from an `input` handler: Chrome refuses an edit command inside the `input` event of another one, and the expansion then loses the undo stack. While typing is locked (a key-delay send or a blocking async handler), the text waits in the lock queue, like real keys. It returns `false` during a replacement.

`hm.wouldTrigger(char)` returns `true` when typing `char` at the caret now would fire a hotstring (a text rule or a regex rule). It changes nothing. Use it when your code owns a key but must let it through when it ends a hotstring. `editor-actions.js` uses it for `[` and `]`.

`hm.pause()` stops the recognizer until `hm.resume()`: typed keys do not go into the buffer and no rule fires. `hm.typeText` types without the recognizer in that time. Both calls clear the buffer, so the keys typed during the pause never reach the next hotstring. Use it while your code owns the typing (a search popup). It is not the AHK Suspend (`toggleSuspend`, option `S`): no rule is exempt. `reset()` and `clear()` keep the pause; `hm.isPaused` tells the state.

`hm.listRules()` returns the rules as plain objects, in match order: `kind` (`text`, `function` or `regex`), `definition`, `trigger` (a regex rule: the pattern source), `replacement` (`null` for a function), `options` (text rules: `fireImmediately`, `insideWord`, `noBackspace`, `caseSensitive`, `noConformity`, `omitEndChar`, `rawMode`, `execute`, `priority`), `enabled`, `active` (it can fire now), `label`, `example` and `meta`. `label` and `meta` come from the options of `add()` and `addRegex()`; `example` (typed text that fires a regex rule) from the options of `addRegex()`. A change to a returned object does not change the rule.
```javascript
hm.addRegex(/(\d+)x(\d+)/, (m, a, b) => a * b, { label: "multiply two numbers", example: "6x7" });
hm.listRules().find((r) => r.kind === "regex").label;   // "multiply two numbers"
```

`unlock` fires when a lock ends, before the keys typed during the lock go in. Code that must edit before those keys (the list marker of `editor-actions.js`) listens to it:
```javascript
hm.on("unlock", ({ queued }) => { /* queued: the text that goes in next */ });
```

#### Tab Key
The `captureTab` constructor option (also settable as `hm.captureTab`) controls the Tab key:

| Value | Behavior |
| :--- | :--- |
| `"tab-only"` (default) | Unmodified `Tab` inserts `\t` and acts as an end char. `Shift+Tab` is never captured. A `Tab` that another listener already claimed with `preventDefault()` is left alone. |
| `"all"` | Also captures `Shift+Tab` (behavior before v1.7). |
| `"none"` | Never captures `Tab`; focus moves as usual. |

```javascript
const hm = new HotstringManager(input, { captureTab: "none" });
```

#### Remove All Rules
```javascript
hm.clear();                           // remove rules; keep EndChars, default options, HotIf, mouse reset
hm.clear({ resetDirectives: true });  // also restore those to their defaults
```

#### Context-sensitive Hotstrings
Use a predicate when adding a hotstring, or set a default predicate for later additions.
```javascript
hm.add("::todo", "- [ ] ", {
    condition: ({ target }) => target.dataset.mode === "markdown"
});

hm.setHotIf(({ target }) => target.dataset.mode === "email");
hm.add("::sig", "Best regards,\nChris");
hm.setHotIf(null);
```

#### Trigger Manually
Simulate a hotstring trigger by its definition label.
```javascript
hm.trigger(":*:btw");
```

#### Search Hotstrings
Find hotstrings containing specific text in their replacement content.
```javascript
const matches = hm.search("Regards"); 
// Returns ["::sig"]
```

#### Enable, Disable, or Remove
Manage dynamically registered hotstrings.
```javascript
hm.setEnabled("::sig", false);
hm.toggle("::sig");
hm.remove("::sig");
hm.destroy(); // Removes listeners, clears rules/buffers, nulls the target.
```

> [!NOTE]
> **Idempotent loading.** Re-injecting `hotstring.js` (e.g. a second `<script>` tag) is safe and preserves the existing class identity — no `SyntaxError: already declared`.
> **Idempotent constructor.** Calling `new HotstringManager(sameElement)` twice returns the original instance instead of stacking event listeners. Call `destroy()` first if you actually need a fresh manager on the same element.

#### Last Trigger State
Read the latest hotstring name and ending character.
```javascript
console.log(hm.lastHotkey);
console.log(hm.lastEndChar);
```

#### Reset Buffer
Manually clear the detection buffer (equivalent to `Hotstring("Reset")`).
```javascript
hm.reset();
```

#### Dynamic EndChars
Change the list of characters that trigger standard hotstrings.
```javascript
hm.setEndChars("-()[]{}':;\"/\\,.?!\n\t");
```

#### Host Context (text that depends on the open study)
The host page tells the manager what the user writes about. A dynamic replacement reads this context each time it fires.

```javascript
// Host: call this each time the open study changes.
hm.setContext({ studyDescription: "MRI of brain", modality: "MR", site: "MAIN" });

// Function hotstring: the context is in info.context.
hm.add("::exam", (name, info) => `${info.context.modality} of the brain shows:`);

// Regex handler: the context is in this.context (not in an arrow function).
hm.addRegex(/\bmod(\W)/, function (m0, end) { return this.context.modality + end; });

hm.getContext();   // frozen object, never null
hm.on("context", (e) => console.log(e.context));
```

Rules of the protocol:

1. `setContext(obj)` replaces the whole context. No field of the previous study stays.
2. `setContext()` with no argument clears the context.
3. `reset()` and `clear()` keep the context. `destroy()` clears it.
4. All fields are optional. A replacement must work when a field is absent.
5. Use the standard field names. Put host-specific data in `extra`.

| Field | Value |
| :--- | :--- |
| `studyDescription` | Exam name as the RIS shows it. |
| `modality` | DICOM modality code in upper case: `CT`, `MR`, `CR`, `DX`, `MG`, `US`, `NM`, `PT`, `RF`, `XA`, `BMD`. |
| `bodyPart` | Body part, free text. |
| `accessionNumber` | String. |
| `studyDate` | `"YYYY-MM-DD"`. |
| `patientSex` | `"M"`, `"F"` or `"O"`. |
| `patientAge` | Age in years, number. |
| `site` | Site code, for example `"MAIN"`. |
| `clinicalInfo` | Clinical information of the open study (indication, history), plain text. |
| `priorStudies` | Prior studies of the patient, newest first. See the next table. |
| `extra` | Object with host-specific data. |

The same list is in `HotstringManager.CONTEXT_FIELDS` and `HotkeyManager.CONTEXT_FIELDS`.

##### Prior studies

`priorStudies` gives the prior studies of the patient and their reports (for a RIS: the history table of the report page). Each item is an object with these fields. All are optional strings.

| Field | Value |
| :--- | :--- |
| `description` | Exam name as the RIS shows it. |
| `date` | `"YYYY-MM-DD"`. A time after the date is allowed. |
| `modality` | DICOM modality code, as in `modality` above. |
| `accessionNumber` | Accession number. |
| `bodyPart` | Body part, free text. |
| `report` | Final report, plain text with `\n` line breaks. `""` when the study has no report. |

Rules:

1. Sort the list newest first.
2. **Absent** `priorStudies` means "not known" (for example, the history is still loading). **`[]`** means "the patient has no prior study". A consumer must treat the two cases differently: it does nothing when the history is not known.
3. Leave the open study out of the list. A consumer also ignores an item whose `accessionNumber` equals the context `accessionNumber`.
4. When the reports arrive later than the list, call `setContext` again with the whole context.

```javascript
hm.setContext({
  studyDescription: "CT of chest", modality: "CT", accessionNumber: "A100",
  clinicalInfo: "Lung cancer s/p surgery",
  priorStudies: [
    { description: "CT of chest", date: "2025-11-20", modality: "CT", accessionNumber: "A090",
      report: "Status post RUL lobectomy.\nNo recurrence." }
  ]
});
```

## Hotkeys (`hotkey.js`)

`hotkey.js` is a companion file for AutoHotkey-style hotkeys. It has no dependency and does not need `hotstring.js`.

```html
<script src="hotkey.js"></script>
```

```javascript
const hk = new HotkeyManager(textarea, { hotstrings: hm });

hk.add("^!b", (event, info) => { /* Ctrl+Alt+B */ });
hk.add("~F2", fn);                 // "~": the key also reaches the page
hk.add("*F3", fn);                 // "*": extra modifiers are allowed
hk.add("F4 up", fn);               // on key release
hk.add("AppsKey & k", fn);         // leader key, then K within 800 ms
hk.add("Tab", () => false);        // return false: "not handled", the key works as usual

hk.hotIf(({ target }) => target === textarea);   // context for the next add() calls
hk.add("F1", fn);
hk.hotIf();                                      // no context

hk.remove("^!b"); hk.setEnabled("F1", false); hk.clear(); hk.destroy();
hk.list();                         // [{ definition, chord: "Ctrl+Alt+B", description, enabled }]
hk.on("trigger", (t) => console.log(t.chord));
```

Hotkey actions read the [host context](#host-context-text-that-depends-on-the-open-study) in `info.context`, and `hotIf` predicates in `({ context })`:

```javascript
const hk = new HotkeyManager(textarea, { hotstrings: hm });   // linked: hm.setContext() serves both

hk.add("^h", (event, info) => {
  const priors = info.context.priorStudies;
  if (!Array.isArray(priors)) return false;       // history not known: the key works as usual
  const reports = priors.map((p) => p.report).filter(Boolean);
  // ... read the old reports, insert a summary at the caret
});
```

| Context source | How |
| :--- | :--- |
| Linked (`hotstrings` option) | The context of the hotstring manager. `hk.setContext()` passes the call on to it. |
| `getContext` option | A function of the host. `hk.setContext()` throws. |
| Neither | The manager keeps its own context: `hk.setContext()` / `hk.getContext()`, with the same rules as the hotstring manager. |

| Chord part | Meaning |
| :--- | :--- |
| `^` `!` `+` `#` | Ctrl, Alt, Shift, Win |
| `*` | The hotkey also fires with extra modifiers. |
| `~` | The key is not blocked. |
| `$`, `<`, `>` | Accepted and ignored. |
| `key up` | Fires on key release. |
| `a & b` | Leader chord: press `a`, then `b` within `leaderTimeout`. AutoHotkey needs `a` held down; here the two keys are pressed in sequence. |

Rules:

1. A hotkey fires only on the exact modifiers, unless it has `*`.
2. A fired hotkey blocks the key (`preventDefault` and `stopPropagation`), unless it has `~` or the action returns `false`.
3. With two hotkeys on one chord, the one with a context that is true goes first. An action that returns `false` gives the key to the next hotkey of the chord. When no action handles the key, the key works as usual.
4. No hotkey fires during an IME composition.
5. Letters, digits and function keys are matched by key position (`event.code`). `!b` therefore fires on macOS, where Option+B types a symbol.

| Constructor option | Default | Effect |
| :--- | :--- | :--- |
| `metaAs` | `"alt+shift"` | The meaning of `#`. Browsers and the OS keep most Win/Cmd chords, so `#b` becomes Alt+Shift+B. `"meta"` keeps the real key. |
| `remap` | `{}` | `{ "^n": "!n" }` moves a chord that the browser keeps (Ctrl+N, Ctrl+T, Ctrl+W). |
| `leaders` | `{}` | `{ AppsKey: "!;" }` uses Alt+; as the leader in place of the Menu key. |
| `leaderTimeout` | `800` | Milliseconds for the second key of a leader chord. |
| `hotstrings` | none | A `HotstringManager`. No hotkey fires while it is busy, and its buffer is reset after each hotkey action. |
| `capture` | `true` | Listen in the capture phase, before other listeners on the element. |

`HotkeyManager.parse(chord)` returns the parsed chord. `HotkeyManager.describe(chord)` returns a label such as `"Ctrl+Alt+B"` for menus and tooltips.

After an action handles a key, the linked hotstring manager resets its buffer. An action that typed through `hm.typeText` sets `info.resetHotstrings = false` to keep what the recognizer saw (for example a chained hotstring).

`hk.remove(chord)` removes all hotkeys of a chord. `hk.remove(chord, when)` removes only the hotkey that was added with that `when` function.

## List Editing and Caret Keys (`editor-actions.js`)

`editor-actions.js` adds list editing and caret keys to a textarea. It needs `hotkey.js`, and it works together with `hotstring.js`.

```html
<script src="hotstring.js"></script>
<script src="hotkey.js"></script>
<script src="editor-actions.js"></script>
<script>
  const hm = new HotstringManager(textarea);
  const hk = new HotkeyManager(textarea, { hotstrings: hm });
  const ed = new EditorActions(textarea, { hotkeys: hk });
</script>
```

| Key | Line | Result |
| :--- | :--- | :--- |
| Enter | `2. text\|` | `2. text`, then `3. \|`. The items below get new numbers. |
| Enter | `- text\|` or `  -- text\|` | A new bullet with the same marker and indent. |
| Enter | `2. fo\|o` | Splits the item: `2. fo`, then `3. \|o`. |
| Enter | `3. \|` (only a marker) | Removes the marker. The list ends. |
| Backspace | `3. \|` (only a marker) | Removes the line. The caret goes to the end of the line above. The items below get new numbers. |
| Backspace | A selection over line breaks | Deletes the selection, then renumbers the list. |
| Tab | `- \|` (only a bullet) | `  -- \|` (next level) |
| Shift+Tab | `  -- \|` (only a bullet) | `- \|` (level before) |

`|` is the caret. On every other line, and with Shift+Enter, the key works as usual. Tab then goes to the hotstring manager.

Caret keys:

| Key | Result |
| :--- | :--- |
| Home | To the start of the line text, after the indent and the list marker. Again: to the line start. |
| Shift+Home | Selects to the same place. |
| Alt+Left / Alt+Right | To the previous / next subsentence boundary. |
| Alt+Shift+Left / Alt+Shift+Right | Selects to that boundary. |
| Alt+Backspace / Alt+Delete | Deletes to that boundary. With a selection: deletes the selection. |
| Alt+Up / Alt+Down | Moves the lines of the selection one line up / down. Moved items get new numbers; the list keeps its start number. |
| Alt+1 … Alt+9, Alt+0 | To the end of list line 1 … 9, 10. All list lines count (numbers and bullets, at any indent). |

A subsentence ends after `,` `.` `;` `:` `?` `!` (also `，` `。` `；` `：` `？` `！`) or a line break, with the spaces after it. These are not boundaries:

- a dot or a colon between digits: `12.5 cm`, `10:30`
- the dot of `Dr.` `Mr.` `Mrs.` `Ms.` `Prof.`
- separators in balanced `( )` or `[ ]`: the brackets are one unit.

Notes:

- These keys replace the native ones in the textarea. On macOS, Option+Left/Right then stop moving by word.
- Home works on the text line, not on the screen line of a wrapped line.
- Alt+Numpad keys are not bound, because Windows uses them for Alt codes.

A list line starts with an optional indent and a marker with a space or tab after it:

- Numbers: `1.` or `1)`.
- Bullets: `-`, `--`, `*` or `•` (1 to 3 characters).

`2.5 cm` and `-5 mm` are not list lines, because no space follows the marker.

Renumbering changes only the items with the same indent as the edited list. Lines with a deeper indent between the items (sub-bullets, nested lists) stay. A blank line, or a line that is not an item and has the same or a smaller indent (for example `IMPRESSION:`), ends the list. The first item keeps its number.

Hotstrings and undo:

- A hotstring that ends with Enter still expands on a list line: `1. btw` + Enter gives `1. by the way`, then `2. ` (the line break goes in through `hm.typeText`).
- The marker and the new numbers fire no hotstring (they go in through `hm.replaceText`).
- Ctrl+Z first removes the marker, then the expansion, then the line break.

| Option | Default | Effect |
| :--- | :--- | :--- |
| `hotkeys` | a new `HotkeyManager` | The manager that owns the keys. Use the one that the page already has, so each key has one owner. |
| `hotstrings` | `hotkeys.hotstrings` | The `HotstringManager` of the element. |
| `lists` | `true` | Enter continues lists. |
| `renumber` | `true` | Backspace and Enter renumber. |
| `indent` | `true` | Tab and Shift+Tab on an empty bullet. |
| `home` | `true` | Home and Shift+Home. |
| `subsentence` | `true` | Alt+Left/Right (with or without Shift), Alt+Backspace, Alt+Delete. |
| `moveLines` | `true` | Alt+Up and Alt+Down. |
| `jump` | `true` | Alt+1 … Alt+0. |
| `bulletLevels` | `["- ", "  -- "]` | The bullet text of each level, indent included. |
| `words` | `false` | Word keys (see below). |
| `backtick` | `false` | `` ` `` deletes a word, Ctrl+`` ` `` types a backtick. |
| `brackets` | `false` | `[` and `]` select (see below). |
| `lineKeys` | `false` | PageUp, PageDown, Ctrl+W, Ctrl+Y, Ctrl+O. |
| `tabs` | `false` | Tab and Shift+Tab skip brackets and indent lines. It replaces `indent`. |
| `autoParen` | `false` | `(` closes itself after a pause. Ctrl+9 types `(` only. |
| `parenDelay` | `300` | ms without input before the `)` goes in. |
| `capitalize` | `false` | Enter makes the first letter of the moved text a capital. |
| `mouseSelect` | `false` | Mouse button chords select to the line end or start. |
| `bulletPattern` | `"[-*•]{1,3}"` | Regex source of a bullet marker. |

### Keys of textHotkey.ahk and mainHotkey.ahk

These keys replace keys that type a character or that the browser uses, so each group is off by default. Turn a group on with its option.

| Option | Key | Result |
| :--- | :--- | :--- |
| `words` | Ctrl+Left / Ctrl+Right | To the previous / next word boundary. |
| `words` | Ctrl+Shift+Left / Ctrl+Shift+Right | Selects by word. |
| `words` | Ctrl+Backspace / Ctrl+Delete | Deletes the word before / after the caret. With a selection: deletes the selection. |
| `words` | Shift+Backspace | Deletes the word after the caret. |
| `backtick` | `` ` `` | Deletes the word before the caret. |
| `backtick` | Ctrl+`` ` `` | Types `` ` ``. |
| `brackets` | `[` / `]` | Selects the word before the selection start / after the selection end. Press `]` again to select the next word. With no selection, a `[` or `]` that would fire a hotstring is typed instead (`hm.wouldTrigger`), for example a rule `:*:x]::...`. |
| `brackets` | Alt+`[` / Alt+`]` | The same by subsentence. |
| `brackets` | Ctrl+Alt+`[` / Ctrl+Alt+`]` | The same by line. |
| `brackets` | Ctrl+`[` / Ctrl+`]` | Types `[` / `]`. |
| `lineKeys` | PageUp / PageDown | To the end of the line above / below. |
| `lineKeys` | Ctrl+W, Ctrl+Y | Deletes the lines of the selection (or the caret line) with their line break. Numbered items get new numbers. |
| `lineKeys` | Ctrl+O | A new line below the caret line. On a list item, the new line gets the next marker. |
| `tabs` | Tab / Shift+Tab | No selection: skips over `)` `]` `}` after the caret / `(` `[` `{` before it. With nothing to skip, the key works as usual. |
| `tabs` | Tab / Shift+Tab | With a selection, or with the caret right after a list marker: indents / outdents the lines. A bullet in `bulletLevels` goes one level on (`- ` and `  -- `). Another line gets or loses two spaces. |
| `autoParen` | `(` | When no input comes in the next 300 ms, a `)` goes in after the caret. |
| `autoParen` | Ctrl+9 | Types `(` with no `)`. |
| `capitalize` | Enter | When a lowercase letter moves to the new line, it becomes a capital: `bulge, \|with` gives `bulge,`, then `\|With`. Also on a list line. |
| `mouseSelect` | Left button held + right click | Selects from the caret to the line end. |
| `mouseSelect` | Right button held + left click | Selects from the click to the line start. |

A word ends at a line break, `.` `;` `:` `,` `(` `)` `-` `/` `>`, a space or a tab. A word also takes the spaces and tabs after it. A line takes its line break.

With Shift, the selection only grows: Right moves its end, Left moves its start. This is the same for the Alt+Shift subsentence keys.

Notes:

- macOS uses Ctrl+Left/Right for its Spaces, so the page does not get these keys.
- Chrome on Windows keeps Ctrl+W (close the tab) and may keep Ctrl+9 (go to the last tab). Use Ctrl+Y and the `(` pause there.
- PageUp and PageDown use text lines, not the screen lines of a wrapped line.
- Windows opens the context menu when the right button goes up, so `mouseSelect` can stop it. macOS opens it when the right button goes down, so the menu can open when the right button goes first.

`EditorActions.unitSelection(text, unit, direction, start, end)` gives the `[anchor, focus]` of a unit key (unit 1 word, 2 subsentence, 3 line; direction 1 right, 0 left). It is a port of `Edit_Select2` in textHotkey.ahk and has the same offsets.

`ed.setEnabled(false)` turns all editor keys off. `ed.destroy()` removes the editor hotkeys; other hotkeys of the manager stay.

Other code can use the same keys. Add the hotkey with a `when` function and return `false` when it does not handle the key. For example, an autocomplete popup can take Tab only while the popup is open:

```javascript
hk.add("Tab", () => acceptSuggestion(), { when: () => popup.isOpen });
```

The editor keys also have a `when` function, and hotkeys of the same rank go in the order of `add()`. Code made after the editor adds `first: true` to come before them: `hk.add("PgDn", nextPage, { when: () => popup.isOpen, first: true })`.

`EditorActions.parseLine(line)`, `EditorActions.renumber(text, lineIndex, pattern?, start?)`, `EditorActions.subsentence(text, caret, direction)`, `EditorActions.unitSelection(text, unit, direction, start, end)` and `EditorActions.homeTarget(text, caret)` are also available as plain functions.

## Hotstring Helper: Search the Rules (`hotstring-helper.js`)

`hotstring-helper.js` (global `HotstringHelper`) finds a rule by its text while you type, shows the candidates in an overlay at the caret, and puts the chosen one in. It is a port of the AutoHotkey "Hotstring Helper". It needs `hotstring.js` 1.12.0 or later.

```html
<script src="hotstring.js"></script>
<script src="hotstring-helper.js"></script>
<script>
  const hm = new HotstringManager(textarea);
  hm.add("::btw", "by the way");
  const helper = new HotstringHelper(textarea, { hotstrings: hm });   // after the manager
</script>
```

Three ways to search (the `?` in a query is one character, `*` is any run):

| Mode | Option (default) | Start |
| :--- | :--- | :--- |
| preSearch | `preSearch` (`;`) | Type `;` and 3 or more letters (`minChars`). The overlay follows the query, 300 ms (`delay`) after the last key. |
| postSearch | `postSearch` (`'`) | Type a word, then `'`, then no key for 0.5 s (`postDelay`). So `patient's` does not start a search. |
| keywordSearch | `keywordSearch` (`Alt+F`) | Select text, then press the chord. |

An empty string turns a mode off. In the overlay:

| Key | Effect |
| :--- | :--- |
| `1` ... `9`, `0` | Pick row 1 ... 10 of the page. |
| Shift + digit | Pick the row with a capital first letter. |
| Space | Pick row 1. preSearch and postSearch also type a space. |
| PageUp / PageDown, wheel | Change the page (10 rows, `pageSize`). |
| Esc | Close. The query stays; the `;` or `'` goes away. |
| A click on a row | Pick it. |
| Other keys, a click in the text, focus loss | Close. The text stays as typed. |

What a pick does:

- The query and the search key are replaced in one undo step.
- A rule with plain text: the text goes in (`hm.replaceText`).
- A rule that runs code or has send keys (`{Left}`), and a regex rule with an `example`: the helper types the trigger (and an end character) or the example, so the manager fires the rule as if you typed it.
- While a search is open the manager is paused (`hm.pause()`). The query and the selection keys never reach the buffer, so they cannot fire the next hotstring.

Order of the rows: the active sources first, then each source in order. Inside a source: the text (or the trigger) is the query, the text starts with it, a whole word, the start of a word, the end of a word, inside a word. Then shorter text first. A trigger shows once.

Sources: by default the rules of the manager (`hm.listRules()`). `helper.setSources(list)` sets other lists, for example the rules of other profiles: `[{ name, rules, active }]`, `rules` in the `listRules()` form, or a function that returns such a list at each search. A rule from a source that is not `active` goes in only when it is plain text; else the overlay shows "Preview only".

Keys and other editor code: the helper takes a key with `preventDefault()`, `stopPropagation()` and `stopImmediatePropagation()`. That stops the listeners added after the helper, also on the same element. A listener added before the helper still runs first. So when a `HotkeyManager` is on the text (made before the helper, or given as `hotkeys`), the keyword chord and the overlay keys (digits, Shift+digits, Space, Esc, PgUp, PgDn) become hotkeys of that manager, with a `when` context and `first: true`. They then come before the page's hotkeys and the editor keys, and a key the helper does not take goes on to them. Example: Alt+F with no selection runs the page's own `!f` hotkey; PgDn runs the editor's PgDn while no search is open. A Meta chord goes through the manager only when its `metaAs` is `'meta'` or `false`. When the manager is destroyed or cleared, the helper's own listener takes the keys again. `hotkeys: false` turns this off. `destroy()` removes these hotkeys.

Other options: `maxLines` (5 lines of a long text), `endChar` (default: a space when it is an end character), `container`, `className` (`hs-helper`; the rows are `hs-helper-row`), `title`. Methods: `setEnabled(on)`, `setSources(list)`, `isOpen()`, `getState()`, `search(query)`, `close()`, `destroy()`.

Difference from AHK: the AHK ranking test `Trim(n) ~= "i)" query "\w*"` has no anchor, so every text that contains the query was in its second pass and the later passes added nothing. The helper uses the tiers above.

## Escape Sequences

> [!IMPORTANT]
> The escape character depends on how you define the hotstring.

### JavaScript Methods (`hm.add`):
Use standard JavaScript escape sequences (Backslash `\`).
```javascript
hm.add("::multiline", "Line 1\nLine 2"); // \n = Newline
hm.add("::path", "C:\\Windows");         // \\ = Literal Backslash
```

### Send-string Tokens (replacement text):
The replacement string supports a subset of AHK `Send` tokens (unless the `R`/`T` raw option is on):

| Token | Meaning |
| :--- | :--- |
| `{Enter}` / `{Enter N}` | Newline, optionally repeated |
| `{Tab}` / `{Tab N}` | Tab, optionally repeated |
| `{Space}` / `{Space N}` | Space, optionally repeated |
| `{Backspace}` / `{BS}` / `{BS N}` | Delete N chars left of caret |
| `{Delete}` / `{Del}` / `{Del N}` | Forward-delete N chars |
| `{Left N}` / `{Right N}` | Move caret N positions |
| `{{}` | Literal `{` |
| `{}}` | Literal `}` |

Unknown tokens like `{F1}` pass through as literal text.

```javascript
hm.add(":*?:<em>", "<em></em>{Left 5}"); // tag pair with caret between tags
```

### AHK Import (`hm.import`):
Use AutoHotkey escape sequences (Backtick `` ` ``).
```javascript
const script = `
::multiline::Line 1\`nLine 2  ; \`n = Newline (Note: \` is escaped in JS string template)
::path::C:\Windows            ; Literal Backslash preserved
`;
hm.import(script);
```

## Options Reference

Supported options between the first pair of colons (e.g., `:*:trigger`).

| Option | Name | Description |
| :--- | :--- | :--- |
| `*` | Immediate | Fire without an ending character. |
| `?` | Inside Word | Trigger even inside other words. |
| `B0` | No Backspace | Do not erase the trigger text. The typed end char stays in front of the replacement and is not typed again. `B0` + `O` removes the end char. |
| `O` | Omit End Char | Do not type the triggering space/enter. |
| `C` | Case Sensitive | Exact match required. |
| `C1` | No Conformity | Do not adapt replacement case to input case. |
| `Kn` | Key Delay | Delay in `ms` between keystrokes (requires `SE`). |
| `SE` | SendEvent | Use delayed typing mode. |
| `SI` | SendInput | Use instant replacement mode (Default). |
| `SP` | SendPlay | Browser alias for delayed typing behavior. |
| `X` | Execute | Run a function instead of sending text. |
| `Z` | Reset Recognizer | Clear the recognizer buffer after firing, preventing chained matches. Without `Z`, the buffer is seeded with the replacement so subsequent typing can trigger another hotstring that spans the boundary (AHK default). |
| `S` | Suspend Exempt | Continue working while the manager is suspended. |
| `R` | Raw | Send text literally (no special key parsing). |
| `T` | Text | Browser text/raw-like mode for literal replacement. |

## AutoHotkey Compatibility

Hotstring.js models AHK hotstring behavior inside focused web controls. It does not install an OS-level keyboard hook and cannot send trusted keystrokes to other applications.

Implemented browser equivalents include common auto-replace hotstrings, dynamic creation/update through `hotstring()`, `EndChars`, `MouseReset`, recognizer reset, default options, function callbacks, suspend exemptions, context predicates, multiline imports, and runtime enable/disable/toggle.

Word boundaries are Unicode-aware (AHK v2 parity): CJK and accented letters count as word chars, so a hotstring without the `?` option will *not* fire when typed directly after one of them. Add `?` to allow inside-word triggering.

Still intentionally limited compared with official AutoHotkey:

- No global desktop input hook.
- No direct `#HotIf WinActive(...)`; use JavaScript predicates instead.
- No AHK thread model, `#MaxThreadsPerHotkey`, `InputLevel`, or `SendLevel`.
- Script-body hotstrings are reported as unsupported by `import()` instead of converted to JavaScript.
- Send syntax is partial and focused on text insertion into DOM controls.

## IME Input (Chinese / Japanese / Korean)

Pre-edit text of an IME composition is ignored: it cannot fire a hotstring and it does not enter the recognizer buffer. When the composition ends, the committed text enters the buffer as one unit. Committed CJK text therefore counts as word characters for the word-boundary rule, and a trigger made of CJK text can fire.

## Undo (Ctrl+Z)

When the target has focus, replacements go through `document.execCommand('insertText')`, so the browser's native undo stack stays intact. A plain text expansion is one undo step. Replacements with cursor or erase tokens can take more than one step. Unfocused targets fall back to `setRangeText`, which clears undo history in Chromium.

## Buffer Behavior

After a replacement, the buffer holds the real text between the start of the replacement and the caret (send tokens such as `{Enter}` and `{Left N}` already applied), unless `Z` is set.

The internal memory buffer is robust but will reset (clear history) automatically on specific actions to prevent "ghost" triggers:

- **Focus Loss**: User clicks away from the input element.
- **Mouse Click**: User clicks inside the text area (unless `#Hotstring NoMouse` is emulated via `hm.setNoMouse(true)`).
- **Navigation Keys**: `ArrowLeft`, `ArrowRight`, `Up`, `Down`, `Home`, `End`, `PageUp`, `PageDown`.
- **Escape Key**: Pressing `Esc`.
- **Modifiers**: Pressing `Ctrl`, `Alt`, or `Meta` (e.g., `Ctrl+A`).
- **Editing Actions**: `Undo`, `Redo`, `Paste`, drag-insert, or any deletion other than a single-character backspace (word delete, forward delete, cut, drag-out, etc.).
- **Backspace over Selection**: Pressing Backspace while a range is selected.

## References

- [AutoHotkey v2 Hotstrings Documentation](https://www.autohotkey.com/docs/v2/Hotstrings.htm)

## License

[MIT](LICENSE)
