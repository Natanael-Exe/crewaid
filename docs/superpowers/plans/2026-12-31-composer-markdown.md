# Markdown in the Message Box Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The message box formats Markdown as it is typed, with the markers dimmed, and sends exactly what was typed.

**Architecture:** CodeMirror 6 replaces the composer's `<textarea>`. The editor owns the text and reports each change; `Composer` changes it only through a small handle. Formatting comes from the Markdown syntax tree and is drawn with fixed `crewaid-md-*` classes styled by the theme tokens.

**Tech Stack:** React 19, CodeMirror 6, `@lezer/markdown`, Tailwind v4, Vitest with happy-dom, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-31-composer-markdown-design.md`

## Global Constraints

- The sent text is the typed text. Nothing is escaped, auto-closed or rewritten, except the marker and numbers that Shift+Enter, Tab and Shift+Tab change in a list.
- Enter always sends. Shift+Enter makes a new line. Tab with nothing to indent still leaves the box.
- Headings keep the body text size. One line stays 36px tall and the box stops growing at 160px.
- Exact version pins, no `any`, no `as never`. No new strings to translate.
- Comments say why the code has its shape. They never cite tickets or who asked.
- Colors come from theme tokens. Follow `DESIGN.md`.

## Review Focus

1. **Enter while choosing a Chinese, Japanese or Korean candidate** confirms the candidate and does not send (Task 3).
2. **A file dropped on the box** is attached once, and its contents are not typed into the draft (Task 3).
3. **Typing `<b>`** stays `<b>`. The library's default closes the tag (Task 1).
4. **Undo right after sending** does not bring the sent message back (Task 3).
5. **Bold over several list items** formats each item instead of wrapping markers around the bullets (Task 2).

## Files

| File                                                                     | Responsibility                                                            |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `apps/desktop/src/renderer/components/composer/editor/markdown.ts` (new) | Dialect, classes for formatted text, per-line direction and block classes |
| `.../composer/editor/format.ts` (new)                                    | Bold, italic, code, and the Shift+Enter command                           |
| `.../composer/editor/listIndent.ts` (new)                                | Tab and Shift+Tab in a list, with renumbering                             |
| `.../composer/editor/ComposerEditor.tsx` (new)                           | React wrapper and handle                                                  |
| `.../composer/Composer.tsx`, `composerLayout.ts`                         | Use the handle; measure the editor instead of a textarea                  |
| `.../composer/QueuedMessageRow.tsx`                                      | Multi-line edit field                                                     |
| `apps/desktop/src/renderer/styles/app.css`                               | `crewaid-md-*` and editor geometry                                        |

---

### Task 1: The Markdown dialect and its formatting

**Files:** Create `editor/markdown.ts`; test `apps/desktop/test/composerMarkdown.test.ts`; `package.json` and lockfile gain `@codemirror/{state,view,commands,language,lang-markdown}`, `@lezer/{markdown,highlight}`.

**Produces:** `composerMarkdown(): Extension`; `formattedRanges(state: EditorState): { text: string; classes: string }[]` (what the tests and nothing else read).

- [ ] **Step 1: Failing tests.** `formattedRanges` over an `EditorState` returns:
  - `**budget**` → `**` mark, `budget` strong, `**` mark. The same shape for `*a*`, `~~a~~`, `` `a` ``.
  - `# Plan` → `Plan` heading. `[a](https://b.c)` → `a` link, URL dimmed. `> q` → quote.
  - `*.ts and __init__` in prose and `**x**` inside a fence → no emphasis classes.
  - `<div>**x**</div>` on its own line → nothing formatted, as in the transcript.
  - `Groceries\n-` and `Groceries\n- ` → `Groceries` is not a heading. `Title\n---` → `Title` is.
- [ ] **Step 2:** Run `pnpm --filter @crewaid/desktop exec vitest run test/composerMarkdown.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** `markdown({ base: commonmarkLanguage, extensions: [GFM, setext], addKeymap: false, completeHTMLTags: false, htmlTagLanguage: <plain-text language> })`. The plain-text HTML language is what stops tag auto-closing. `setext` replaces the `SetextHeading` leaf parser with one that needs two or more characters, because a single `-` is a list being started. Formatting uses `tagHighlighter`; a `ViewPlugin` adds line decorations: `dir="auto"` on non-empty prose lines, `dir="ltr"` and `crewaid-md-code-line` on code block lines, `crewaid-md-quote-line` on quotes, with `EditorView.perLineTextDirection` on.
- [ ] **Step 4:** Tests pass. Commit.

### Task 2: Editing commands

**Files:** Create `editor/format.ts`, `editor/listIndent.ts`; test `apps/desktop/test/composerEditing.test.ts`.

**Consumes:** `composerMarkdown()`. **Produces:** CodeMirror `StateCommand`s `toggleBold`, `toggleItalic`, `toggleCode`, `newLine`, `indentItem`, `outdentItem`.

- [ ] **Step 1: Failing tests**, written as text with `|` for the caret and `[` `]` for a selection:

| Command | Before                                    | After                                |
| ------- | ----------------------------------------- | ------------------------------------ |
| bold    | `a [b] c`                                 | `a **[b]** c`, and again → `a [b] c` |
| bold    | `a [b ]c`                                 | `a **[b]** c`                        |
| bold    | `a \|`                                    | `a **\|**`, and again → `a \|`       |
| bold    | two whole bullets selected, `- a` / `- b` | `- **a**` / `- **b**`                |
| code    | `[a\`b]`                                  | ``` ``a`b`` ```                      |
| any     | inside a fence                            | unchanged                            |
| newLine | `- a\|` / `1. a\|` / `- [x] a\|`          | next line `- ` / `2. ` / `- [ ] `    |
| newLine | `- a` / `- \|`                            | `- a` / empty line                   |
| newLine | `plain\|`, `**b**\|`                      | an ordinary line break               |
| indent  | `- a` / `- b\|`                           | `- a` / `  - b\|`                    |
| indent  | `1. a` / `2. b\|` / `3. c`                | `1. a` / `   1. b\|` / `2. c`        |
| outdent | the previous row                          | back to `1.`, `2.`, `3.`             |
| indent  | first item, or plain text                 | returns `false`                      |

- [ ] **Step 2:** Run it. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** Toggles work line by line: clip the selection to each line, skip list, quote and heading markers and outer spaces, then remove the enclosing node's marks if every piece has one, otherwise wrap. `newLine` is `insertNewlineContinueMarkupCommand({ nonTightLists: false })`, then `insertNewlineKeepIndent`. Indent moves the selected siblings by the previous sibling's content offset, because two spaces do not nest under `1.`. After either move, renumber the block's ordered lists line by line: the outermost list keeps its first number, and a nested list starts at 1, because no other number can start a list inside an item.
- [ ] **Step 4:** Tests pass. Commit.

### Task 3: The editor component

**Files:** Create `editor/ComposerEditor.tsx`; test `apps/desktop/test/composerEditor.test.tsx` (happy-dom); styles in `app.css`.

**Consumes:** Tasks 1 and 2. **Produces:**

```ts
export interface ComposerEditorHandle {
  readonly text: string;
  readonly caret: number;
  focus(): void;
  /** One undoable edit, such as a mention. */
  edit(next: { readonly draft: string; readonly caret: number }): void;
  /** A new text with a new undo history, such as a sent or seeded draft. */
  reset(text: string): void;
  /** Content height if the box were `width` wide, and the height of one line. */
  measureAt(width: number): { readonly height: number; readonly oneLine: number };
}
// props: ref, initialText, label, placeholder, hidden, controls?, activeDescendant?,
//        onChange(text, caret), onCaret(caret), onKeyDown(event): boolean, onPaste(event): boolean
```

- [ ] **Step 1: Failing tests:**
  - It mounts with `initialText`, `role="textbox"`, the label and `spellcheck="true"`.
  - Two edits before React renders again both survive.
  - `reset('')` then undo leaves the box empty. `edit()` then undo restores the text.
  - A `keydown` Enter during composition does not reach `onKeyDown`.
  - `onKeyDown` returning `true` stops the editor's own handling of Enter.
  - A `drop` carrying a file leaves the text unchanged and still bubbles to a parent listener.
  - Pasting `https://x.y` over selected `docs` gives `[docs](https://x.y)`; `onPaste` returning `true` wins over it.
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3: Implement.** Create the view in a layout effect from the last known text, so React's development double mount keeps the draft. Callbacks go through refs. Keymap order: `onKeyDown`, the formatting and list commands, `historyKeymap`, `standardKeymap`; not `defaultKeymap`, whose Cmd+I and Cmd+Enter do other things. The placeholder is a React `<span dir="auto" aria-hidden>`, shown while the text is empty.
- [ ] **Step 4:** Tests pass. Commit.

### Task 4: Use it in the composer, and keep line breaks in queued edits

**Files:** Modify `Composer.tsx`, `composerLayout.ts`, `QueuedMessageRow.tsx`, `ComposerPaletteShell.tsx` (comment), `app.css`, `scripts/composer-probe.mjs`, `scripts/renderer-smoke.mjs`; tests `composerQueue.test.tsx`, new `composerInteractive.test.tsx`, `queuedAnswerInteractive.test.tsx` if it edits a row.

**Consumes:** `ComposerEditorHandle`.

- [ ] **Step 1: Failing tests** in `composerInteractive.test.tsx`, driving the real `Composer`: Enter sends the exact Markdown typed and empties the box; Shift+Enter in a list adds a bullet and sends nothing; typing `/re` opens the palette and Enter inserts the alias; `@` does the same for a bot; a seed fills the box; `initialDraft` is restored; pasting more than 3,000 characters calls `onFiles`. For a queued row: editing `- a\n- b` keeps the line break, Enter saves, Shift+Enter does not.
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3: Implement.** Replace `taRef`, `useAutoGrow` and `pendingCaret` with the handle. `useComposerLayout(draft, editorRef)` calls `measureAt`. The queued row's `Input` becomes a HeroUI `TextArea` with `useAutoGrow` and `shouldSubmitOnEnter`. Delete the `textarea[data-composer-slot='text']` rule.
- [ ] **Step 4:** `pnpm --filter @crewaid/desktop test`, `typecheck` and `lint` pass. Commit.

### Task 5: Prove it in the real app, and document it

**Files:** Create `e2e/composer-markdown.spec.ts`; modify the specs that read the box with `toHaveValue` or `textarea` (`question-card`, `voice-capture`, `i18n-layout`, `agentic-ux-acceptance`, `d232-welcome-conversation`, `chat-clear-delete`); `DESIGN.md`; `docs/DECISIONS.md` (D-267).

- [ ] **Step 1:** Write the new spec with real key presses: type `**budget**` and check the computed font weight; type a two-item list with Shift+Enter; press Tab; bold with Ctrl+B; check the box is 36px on one line, unchanged after formatting, and at most 160px; type a long line and check it stacks and unstacks without flicker; send and compare the posted text byte for byte. Save screenshots in Day and Night.
- [ ] **Step 2:** `pnpm --filter @crewaid/desktop build`, then run the new spec and every existing desktop spec. Expected: PASS. Look at the screenshots.
- [ ] **Step 3:** Update `DESIGN.md` and add D-267. Commit.
- [ ] **Step 4:** Run the repository gate: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `node scripts/check-pins.mjs`, `node tools/guard-probes/run-probes.mjs`.
