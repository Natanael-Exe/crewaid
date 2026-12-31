# DESIGN.md

How the Crewaid desktop app (`apps/desktop`) should look and feel. Follow it for every visual and
interaction decision in the renderer. It describes Crewaid's own theme, which overrides HeroUI v3's
default theme: where HeroUI's defaults and this file disagree, this file wins.

The source of truth is the CSS. This file explains it; it does not replace it.

| File | What it owns |
|---|---|
| `apps/desktop/src/renderer/styles/themes/crewaid.css` | Every token: Day (`crewaid`) and Night (`crewaid-dark`), the type scale, Tailwind mappings |
| `apps/desktop/src/renderer/styles/glass.css` | The glass material on HeroUI's component classes, high-contrast and forced-colors fallbacks |
| `apps/desktop/src/renderer/styles/room.css` | Shell layout, wallpapers, bubbles, per-component geometry |
| `apps/desktop/src/renderer/styles/components.css` | The few component styles utilities don't express (shimmer, sheet, list view) |
| `apps/desktop/src/renderer/styles/botAccent.ts` | Per-bot accent colors and their readable ink |
| `apps/desktop/src/renderer/components/ui/` | Crewaid's own composed components (ListView, Sheet, Segment, Kanban, KPI, charts…) |

If you change a token or a rule in those files, update this file in the same change.

## The idea

The app is a **room**: a painted sky wallpaper (dawn by Day, twilight by Night) with frosted-glass
panels floating over it. Bots are the crew who live there. Each bot brings its own color, but the
room itself stays neutral. The look is calm and editorial: tone and frost separate things, not
outlines and drop shadows.

## Themes

- Two themes, chosen by `data-theme` on `<html>` (`styles/themePreference.ts`): **Day** `crewaid`
  and **Night** `crewaid-dark`. HeroUI's own `light`/`dark` themes are never used.
- All colors are `oklch`. Never hardcode a color in a component; use a semantic token or its
  Tailwind utility (`bg-surface`, `text-foreground`, `text-muted`, `border-separator`,
  `bg-glass`, `text-room-foreground`, `bg-message-bot`, `text-needs-you`, `bg-chart-1`…).
- Never write a mode-specific color. A token already has its Day and Night values; if a new one is
  needed, add it to both blocks in `crewaid.css` and map it in an `@theme inline` block.
- The wallpaper is dimmed by `--wallpaper-veil` and `--wallpaper-filter` so paper reads cleanly
  over the sky. Text that sits directly on the wallpaper uses `--room-foreground` and
  `--room-muted` (a violet-tinted ink), not `--foreground`.

## Color roles

| Role | Tokens | Day | Night |
|---|---|---|---|
| Canvas | `--background` | cool near-white | deep indigo |
| Ink | `--foreground`, `--muted`, `--foreground-faint` | near-black, slate, faint slate | lavender white, muted lavender |
| Room ink | `--room-foreground`, `--room-muted` | violet-black | lavender white |
| App accent | `--app-accent` → `--accent` | exactly `#000000` | lavender white |
| Soft accent | `--accent-soft`, `--accent-soft-foreground` | 8% accent on white | 24% accent on indigo |
| Status | `--success`, `--warning`, `--danger` | saturated mid-tones | lighter, softer tones |
| Needs you | `--needs-you` | magenta | pink |
| Charts | `--chart-1` … `--chart-6` | blue, green, amber, red, violet, teal | lighter versions of the same hues |

- The app's own accent is **ink, not a hue**: black by Day, lavender-white by Night. Color comes
  from bots, never from the chrome.
- `--needs-you` is reserved for "a bot is waiting on the person" (approvals, questions). Don't use
  it for decoration or for ordinary errors (`--danger`).
- Charts use the `--chart-*` series in order, through `components/ui/charts` (`CHART_COLORS`).

## Per-bot accent

- A bot's stored hex color becomes `--bot-accent*` tokens on `<html>` (`useBotAccent`). Only
  elements inside `.crewaid-bot-context` remap `--accent`, `--accent-soft`, `--focus` and `--link`
  to the bot's color. Everything else (settings, Work navigation, portaled menus and creation
  dialogs) stays on the neutral app accent.
- The bot's color is kept exact. Readable ink is computed for it (WCAG 4.5:1 against its own soft
  fill, in both themes), so never put text in a raw bot color yourself; use
  `--accent-soft-foreground` or `--accent-control-foreground`.
- Messages from another bot (`data-from-bot`) get only a whisper of that bot's color
  (`--peer-accent` at about 4.5%), never a colored border.

## Glass

Four levels of translucency, all over the wallpaper:

| Level | Tokens | Use |
|---|---|---|
| Glass | `--glass` + `--glass-filter` | Side panels: crew dock, right rail, profile, Work panes |
| Strong glass | `--glass-strong` | Dialogs and cards that need to read as nearly solid |
| Surface | `--surface`, `--surface-secondary`, `--surface-tertiary` | Content cards, list views, fields' bright backing |
| Overlay | `--overlay` + `--overlay-shadow` | Popovers, menus, selects, tooltips |

- **Glass is for the floating layer only**: shell panels, overlays, the top bar and the composer.
  Content *inside* a panel (cards, chips, fields, buttons, bubbles) is plain tinted fill. Never
  add a `backdrop-filter` inside something that is already blurred; it shows nothing and costs a
  GPU pass per element.
- **Side panels are structure, not floating**: frost and shape only, a transparent 1px border and
  no shadow. Lift (`--glass-shadow`, `--overlay-shadow`, the specular rim) is reserved for what
  really floats: popovers, dialogs, the welcome and gate cards.
- Large surfaces use `corner-shape: squircle` where Chromium supports it.
- Every glass surface has a solid fallback under `prefers-contrast: more` and
  `forced-colors: active` in `glass.css`. A new glass class must be added to those lists.

## Typography

- **The UI face** (`--font-sans`, weights 400/500/600) is SF Pro on macOS and the bundled Inter on
  Windows and Linux, from one stack in `themes/crewaid.css`: `-apple-system` first, then Inter. It
  is set in `@theme`, because Tailwind's default `--font-sans` outranks the theme selector's
  tokens. Body text is 15px with a 1.45 line height.
- **Fraunces** (`--font-display-room`) is kept for editorial moments only: Templates, document
  titles, and the room's wordmark. Operational headings (the transcript header, pane titles) use
  the UI face, and so does everything a person sees before the room opens — the launch and plan gates,
  the connecting state, the welcome, and the first-bot screens — set at `text-title` with -0.02em
  tracking. Using Fraunces sparingly is what keeps it meaningful.
- Use the type scale utilities, never arbitrary pixel sizes:

  | Utility | Size | Utility | Size |
  |---|---|---|---|
  | `text-micro` | 11px | `text-headline` | 17px |
  | `text-caption` | 12px | `text-heading` | 20px |
  | `text-footnote` | 13px | `text-title` | 28px |
  | `text-callout` | 14px | `text-display` | 40px |
  | `text-body` | 15px | | |

- 11px is the floor; nothing in the app is smaller.
- The scale sets sizes only. Line height stays with the element, because the virtualized roster and
  the composer measure fixed row heights.
- Form labels are 12px (`text-caption`), not HeroUI's 14px.
- Text written by people or bots uses `unicode-bidi: plaintext` so each paragraph reads in its
  own direction; code always reads left to right.

## Shape

The radius scale is **concentric**: an inner corner equals the outer corner minus the padding.

| Element | Radius |
|---|---|
| Room panels | 24px (`--radius-panel`) |
| List views | 22px |
| Message bubbles | 20px (`--radius-message`) |
| Menus, selects, popovers | 18px, items 14px inside a 4px inset |
| Cards | 14px (`--radius-card`, `--radius`) |
| Fields | 12px (`--radius-field`); HeroUI fields 10px (`--field-radius`) |
| Pills, top-bar and floating room controls | full (`--radius-pill`, `--radius-control`) |

- HeroUI derives popover radii from `--radius` (×2, ×3). Crewaid's 14px base would turn that into
  28–32px pills that out-round the panels they open over, so menus are pinned at 18px. Keep it
  that way.
- Everything in the top bar is 36px tall (`--control-height-topbar`).

## Elevation and separation

- Separate by **tone, not outline**. Bot bubbles are paper (`--message-bot`). The person's bubbles
  are a translucent cool silver (`--message-user`). Neither has a border.
- Lists are one flat card with hairline `--separator` rows (`ListView`), never a stack of cards
  each with its own shadow.
- Use `--surface-shadow` for content cards that need a little lift and `--overlay-shadow` for what
  floats. Don't invent shadows.
- Fields on a translucent band get their own bright surface; a dark tint over the wallpaper turns
  muddy.

## Motion

- Tokens: `--motion-fast` 120ms, `--motion-enter` 220ms, `--motion-send` 280ms, `--motion-exit`
  160ms, eased with `--motion-ease` (`cubic-bezier(0.2, 0.8, 0.2, 1)`).
- Hover states change instantly (`transition: none`); an eased hover fill reads as lag.
- Idle desktop mascots stay still so the room can stop repainting. The welcome waves once, and
  working mascots show motion for thinking or acting.
- A working bot shows a shimmer across muted text (`.crewaid-shimmer`, `TextShimmer`), not a
  spinner. In the transcript that text sits in a typing bubble (`.crewaid-typing-bubble`) on the
  bot-message surface, beside the bot's mascot, where the reply will appear. While the bot writes
  step lines, the typing bubble shows the latest single step line (`line-clamp-1`) beside the
  elapsed time (`· 1h 12m`), falling back to phase words before the first text arrives. The header
  working pill (`.crewaid-working-pill`) appears only while the typing bubble is scrolled out of
  view. When the run finishes with a reply, the typing bubble unmounts and the reply settles in
  once via `crewaid-message-in`.
- New transcript rows enter once, never on history load: a reply settles in from its bottom-left
  corner (`crewaid-message-in`, fade + 8px rise); a sent message rises out of the composer from its
  bottom-right corner (`crewaid-send-in`, `--motion-send`).
- When a new reply is taller than the view, following stops at its first line so it is read from
  the top; the jump button offers the rest.
- While the app starts, the character waves twice and rests, over and over (`CrewaidCharacter`), and
  "Connecting…" fades in only after 3s. With reduced motion it stands still and the words show from
  the start. The screen fades out over the finished shell (`--motion-enter`).
- Respect both `prefers-reduced-motion` and the app's own `data-reduce-motion="true"`: turn the
  animation off and leave a readable still frame.

## Components

- Build with HeroUI v3 components (compound parts, `onPress`) and Crewaid's composed components
  in `components/ui/` before writing new markup. `ListView`, `Sheet`, `Segment`, `ItemCard`,
  `EmptyState`, `Kanban`, `KPI`, `Timeline`, `Stepper` and the charts already carry the look.
- Restyle HeroUI through tokens or its BEM classes inside `@layer components` (as `glass.css`
  does), never with one-off overrides on a single instance.
- **Starting up is one screen.** `LaunchScreen` is one flat blue (`--launch-background`: by day
  between the wallpaper's sky and its hills, by night its deep blue) with the
  app icon's character standing on it: no wallpaper, no card, and never the boxed icon. It covers
  every check from opening the app to the first readable conversation. A startup step never draws
  its own loading state: it calls `useLaunchHold` while it works and renders `LaunchBackdrop`. The
  screen waits at most 4s for the shell and never returns for a later load or a switch of bot.
- **A connection that fails says whose side it is on** (`ConnectionProblem`). "You’re offline" is only
  for a computer with no network. Anything else is "We’re having trouble connecting", which offers
  reopening the app and the support address. It is the launch screen with words on it, and the
  character keeps its place. The hosted app never says "orchestrator" here, since the
  person has none; a self-hosted app does, and offers to change its address. The app retries by
  itself while the message holds still, and `Try again` asks at once.
- **Losing the connection during work never covers the room.** `ConnectionNotice` is one pill in the
  layout under the top bar, so it pushes the room down and hides nothing. It is the only place that
  says so, and it keeps the same two sides: "You’re offline" at once for a computer with no network,
  "Reconnecting to Crewaid…" for anything else, and only after 2s, since a blip is not news. After
  30s that becomes "We’re having trouble connecting", the one state with a `Try again`. It leaves by
  itself when the connection is back, with no "you’re back" message.
- **A message that was not sent stays where it was typed.** It waits in the queue above the composer
  with its words, its files and a red `Not sent` badge (`QueuedMessageRow`). It goes out on
  `Try again`, on send now, or once edited, not because the connection came back: the person may no
  longer mean it. What is typed next waits behind it, in order.
- Icons come from `@tabler/icons-react`.
- Full-window focus views use `Sheet`: the room stays visible behind it as a frosted, tinted blur,
  so the person keeps their place.
- Focus rings use `--focus` (2px). It follows the bot's accent inside bot context.
- Scrollbars are thin with a thumb at 3:1 contrast over glass.
- Finished request work folds behind one quiet disclosure row (`WorkReceipt`, using
  `ChatToolGroup`) above the reply: `Worked for 2h 4m`, with `· N failed` when any tool call failed.
  Opening it renders step lines in quiet muted `text-caption` prose (never bubbles, never offering
  Copy or message actions) interleaved with tool rows and an inline "Show all" fetch for truncated
  tool outputs. With "Show thinking and actions" on, receipts start open and live work lists its
  steps in place; with it off, the typing bubble is the sole live row until the run finishes.
- A run may open with one line before its work ("On it, reading the repo now"). It is an ordinary bot
  bubble that stays in the thread, above the typing bubble while the run works and above the receipt
  once it is done.
- A message's files (`AttachmentGroup`): one keeps its full card, two sit side by side as equal
  tiles, and three or more fold into a stack with `See all N` that opens in place into a grid. The
  stack is the one exception to "never a stack of cards": its back edges are flat, told apart by
  tone, with no shadow. The person's files sit above their words, a bot's below its reply.
- A question from a bot (`QuestionCard`) sits in a box tinted with `--needs-you`. One question with one
  answer shows its options as buttons, and a click sends the answer. Any other form uses radios or
  checkboxes and one `Send`. `Other…` and `Skip` are always there. Once the person has replied, the
  card shrinks to a muted "Answered" list, or "Closed" when a new topic left it behind. The
  transcript, the handoff card and the right rail all use this component.
- When opening a conversation with unread replies, a subtle `New messages` separator
  (`UnreadDivider`, `bg-accent-soft` / `text-accent-soft-foreground`) sits above the first unread
  reply and opens the viewport there before falling back to the remembered scroll offset or bottom.
- The jump-to-latest control (`JumpToLatestButton`) floats at the end edge of the transcript pane
  (`end-4 bottom-4`, logical RTL-safe) so it never covers centered message text, expanding into a
  compact pill (`{count} new`) when replies arrive while scrolled up.

## Message box

- The message box draws Markdown while it is typed (`components/composer/editor`) and leaves out the
  markers. The text is still the Markdown that is sent. A marker shows, in the text's own color, until
  the formatting is complete; the fence of a code block shows, in `--foreground-faint`, while the caret
  is on it.
- Every line keeps its 22px, whatever is on it. Headings are 18px, 16px and then the body size,
  semibold. One line is 36px, and past 160px the box scrolls.
- Bullets, numbers and checkboxes hang in a 20px step per level, the transcript's, so wrapped lines
  start under the words. A quote is muted, slanted and has a 3px bar. A link shows its words, in
  `--accent`, and its address on hover.
- Its classes are `crewaid-md-*` in `app.css`. A code block is one tinted surface with an 8px
  radius, in the same monospace face as the transcript, without syntax colors.
- Enter sends everywhere. Shift+Enter starts the next list item, Tab and Shift+Tab nest and unnest
  it, and Tab outside a list leaves the box. Backspace at the start of an item takes its bullet off.
- Shortcuts are Cmd/Ctrl+B, I and E. Cmd/Ctrl+K stays search; pasting an address over selected words
  makes the link.

## Code

- Code reads left to right in a monospace face, in both Markdown fences (Streamdown) and tool
  cards (`components/code/CodeView`). Both use one dependency-free highlighter
  (`components/markdown/highlight.ts`) that emits only `hljs-*` classes, never HTML.
- Token colors are semantic tokens, set in `app.css`: keywords, titles and TOML sections in
  `--accent-soft-foreground`, strings `--danger`, numbers and literals `--warning`, comments
  `--crewaid-muted-foreground` (not `--muted`, which Markdown repurposes as a fill).
- A diff uses the status colors: added lines `--success`, removed lines `--danger`, each row tinted
  with 12% of its color; hunk and file headers are muted.
- Line numbers and `+`/`-` markers are generated content (`::before` from data attributes) in
  `--foreground-faint`, so selecting code and copying it picks up only the code.

## Copy and i18n

- Every user-facing string lives in `apps/desktop/src/renderer/i18n/messages/en/`. Never hardcode
  text in a component.
- Layouts must survive longer translations and right-to-left languages. Use logical properties
  (`padding-inline`, `text-align: start`). The macOS window buttons stay on the left whatever the
  language.

## Do

- Use semantic tokens and their Tailwind utilities for every color, radius and shadow.
- Keep the app chrome neutral and let the selected bot bring the color.
- Put one primary action in each context, in the accent control color.
- Check every new screen in Day and Night, over the wallpaper, and with increased contrast.

## Don't

- Don't use HeroUI's default palette, its `light`/`dark` themes, or its default radius scale.
- Don't hardcode `#hex`, `rgb()` or `oklch()` values in components.
- Don't nest glass in glass, or add a shadow or rim to the side panels.
- Don't use Fraunces for operational UI, or text smaller than 11px.
- Don't separate content with borders where a change of tone will do.
- Don't use `--needs-you` or the bot's raw color for anything but their purpose.
