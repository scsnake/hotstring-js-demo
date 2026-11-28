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

## Live Demo

Try the engine in a browser: <https://scsnake.github.io/hotstring-js-demo/>

Run the tests with Node.js (no dependencies):

```bash
node tests/test_hotstring.js
```

## Installation

Simply include the script in your project. It has no dependencies.

```html
<script src="hotstring.js"></script>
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
| `extra` | Object with host-specific data. |

The same list is in `HotstringManager.CONTEXT_FIELDS`.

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
