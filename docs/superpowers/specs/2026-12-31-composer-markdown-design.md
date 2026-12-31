# Markdown in the message box

**Status:** approved on 2026-12-31, then changed the same day: the person sent a picture of a box without markers, so they are hidden (approach C). Plan, for the first version: `docs/superpowers/plans/2026-12-31-composer-markdown.md`.

## Intent and why

A sent message already shows as formatted Markdown. The box it is written in is a plain `<textarea>`, so `**bold**` or a list looks like raw characters until it is sent. The person should see roughly what they are sending while they write it, and lists and code should be easy to type.

## What the person gets

- **Formatting as they type:** bold, italic, strikethrough, inline code, code blocks, links, quotes, lists and headings, shown without their markers: real bullets, numbers and checkboxes, a bar beside a quote. A marker shows until the formatting is complete, so `**` alone is still two stars. Every line keeps its height, so the box does not jump.
- **Keys go by what is shown:** the arrow keys, Backspace, Delete and typing act on the characters on screen. Backspace at the start of an item takes its bullet off.
- **Lists:** Shift+Enter starts the next bullet or number. On an empty item it ends the list, and an empty last item is not sent. Tab indents an item and Shift+Tab moves it back.
- **Sending:** Enter sends, everywhere, including inside a code block.
- **Shortcuts:** Cmd/Ctrl+B bold, Cmd/Ctrl+I italic, Cmd/Ctrl+E code. Pasting a URL over selected text makes a link, because Cmd/Ctrl+K is already search.
- **Queued messages:** editing one keeps its line breaks.

## Non-goals

- A formatting toolbar and a preview mode.
- The app's other text fields, such as task briefs and bot instructions.
- Syntax colors inside a code block while typing. The sent message has them.

## Anti-goals

- The text that is sent means something else than the box showed.
- Something that works in the box today stops working: the `/` and `@` menus, dictation, voice messages, pasting files and long text, dropping files, drafts kept per bot, welcome examples, input methods for Chinese, Japanese and Korean, right-to-left text, spellcheck, and the switch between one and two rows.
- The box formats something the sent message shows as plain text, or the reverse.

## Approaches

|                                      | Trade-off                                                                                                                        |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| A. Markers stay, dimmed              | The draft is a plain string, so what is sent is exactly what was typed. It looks busier. Built first.                            |
| B. A rich text editor                | Looks cleaner. The box has to turn formatted text back into Markdown on send, which can alter text such as `*.ts` or `__init__`. |
| **C. Markers hidden (chosen)**       | Looks like B and the draft is still a plain string, as in A. The keys have to know about markers the person cannot see.          |

## How it gets made

These are the builder's calls, not decisions the person made.

- **CodeMirror 6** replaces the textarea. A textarea cannot style part of its text, and drawing styled text behind a transparent one breaks as soon as bold changes the width of a word. CodeMirror keeps the document as a string and handles input methods, undo and per-line direction.
- **One owner of the text.** The editor owns the document and reports each change. The composer changes it only through commands on the editor, never by passing a value back down. A value passed back can arrive after the next keystroke and undo it.
- **Same dialect as the transcript:** CommonMark with GitHub's extensions, and raw HTML read as text.
- Colors come from the existing theme tokens through fixed class names, as code highlighting does.

## Done when

- The behavior above works in the real desktop app in the Day and Night themes, and in a right-to-left language.
- The existing desktop unit and end-to-end suites pass. Only assertions that read the box as a `<textarea>` change.
- `DESIGN.md` and `docs/DECISIONS.md` describe the new box.
