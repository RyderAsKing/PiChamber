# Composer

The message box: the prompt language, the editor that draws it, and everything
between typing and sending.

`ChatInput.tsx` (one directory up) only puts these modules together. Logic
belongs in the module that owns it. `ChatContainer` keeps the box from
shrinking at the bottom of the chat column.

`../ModelControls.tsx` draws the model and thinking controls: dropdowns, or sheets on phones. `../controls/useComposerModel.ts` owns the selection and keeps it in step with the open chat. The lists come from `components/model-picker`, shared with the settings: `useModelGroups` searches and groups the models, `modelFacts.ts` words what is known about one.

## Layers

| Directory | Owns |
|---|---|
| `language/` | What the text *means*: `@` references, `/` and `#` tokens, markdown, which menu a caret asks for (`triggers.ts`), and the names to highlight (`useComposerLanguage`) |
| `editor/` | The CodeMirror view that draws the language and owns the caret |
| `state/` | `useComposerBox` (text, picked mentions, saved draft), `useComposerMenu` (the open menu and what a choice inserts), `handleComposerKey` (keys, in order of who gets them), `useMessageHistory`, `useDraftTarget` (folder, branch, and worktree of a new session), `useDraftBranchCheckout`, `useComposerRequests` (text other parts of the app put in the box), `useExtensionEditor` (extensions that read or write it), `useBoxDictation`, and the phone corrections |
| `submit/` | `useComposerSubmit` decides where a message goes: to Pi, into the running turn, into the follow-ups, to a new worktree, or to PiChamber's own commands |
| `attachments/` | Files: paths, drops, pastes, and whether the model can read them. `sync/input-store.ts` prepares and uploads them |
| `ui/` | Presentation only |
| `text.ts` | How inserted text meets the text already there |
| `lib/dictation/` | Microphone capture, streaming, reconnect, and the dictation states |

## The prompt language

`language/` is the single source of truth for composer syntax. Everything that
needs to know what a token means — highlighting, send-time resolution, and the
autocomplete triggers — goes through it.

**This is the invariant that matters most in this module.** Before it existed,
the `@` rule was written four times with divergent cleanup and the `/` rule
three times with different valid character sets, so a token could be painted as
a reference and then not resolve as one. Adding a construct meant finding every
copy.

- `mentions.ts` — `@` references. The `start..end` span is the reference
  itself and is what gets highlighted; in `see @a/b.ts,` the comma is sentence
  punctuation, not part of the file being referenced. Mentions are plain
  editable text: deleting a character edits the token and reopens the mention
  picker — not an atomic delete. The `@` stays in the box: a message or
  follow-up that leaves it names picked and dropped files by their plain path
  (`mentionsAsPaths`), because Pi's file tools take a leading `@` as part of the
  name. A name that starts with `#` goes as `./#name`, which no snippet matches.
  A typed `@name` is sent as written, since it can be a package.
- `prefixTokens.ts` — `/` invocations and `#snippet`. Scanning is deliberately
  generous; **membership in the command catalog is the authority**, not the
  pattern. An unknown `/token` stays plain prose. `/` allows `:` for native
  skill invocations (`/skill:name`) and Pi-generated extension suffixes
  (`/hello:2`) without weakening path (`a/b` stays prose), snippet, mention,
  or markdown parsing. `#name` is a PiChamber-owned snippet that performs
  literal inline text replacement without Pi prompt variables (`$1`, `$@`
  stay literal); `/name` invokes a Pi prompt template or extension command
  per Pi resolution (extension wins), `/skill:name` invokes a Pi skill (bare
  `/name` never invokes a skill). PiChamber only displays and inserts
  executable invocations and never implements `$1`/`$@` or skill expansion
  itself; `session.prompt()` remains authoritative.
- `triggers.ts` — which picker a caret position asks for. Exactly one can be
  active, with precedence `command > snippet > mention`. Slash autocomplete
  opens only when `/` is the first character of the message; a `/` after any
  other text (including whitespace or a newline) never opens a picker.
  `../ui/ComposerAutocompletePopups.tsx` lists the choices of each and
  `../ui/ComposerPicker.tsx` draws them all: selection, keys, the phone's
  height limit. The editor keeps the focus and announces the list as its
  combobox. A picker with nothing to pick gives Enter back to the message.
- `tokenize.ts` — one pass producing every highlight range. Adding a construct
  to the language means adding it here, once.

## The editor

`editor/` wraps CodeMirror. The document is a plain string: `getValue()` is
what gets sent, after snippets are written out and picked files lose their `@`,
so nothing downstream serializes a rich document model back into a prompt.

The composer previously painted a transparent `<textarea>` over a mirror
`<div>`. That restricted highlighting to styles which do not change glyph
advance width — colour, background, underline — because anything else made the
mirror drift out from under the caret. Bold and italic were impossible, and the
overlay was disabled outright on mobile, where wrapped text drifted anyway.
**Those constraints are gone**; adding a width-affecting style is now a
question of design, not of feasibility.

Selection rendering: every device runs CodeMirror's `drawSelection()` — it
keeps typing on the drawn-selection code path, and removing it makes
CodeMirror enforce cursor association on the native selection, which iOS
answers with severe input lag. Every device also layers
`composerNativeSelectionExtension` (`editor/theme.ts`) on top: it re-shows
the native selection, and — only while a range is selected — the native caret,
hiding the painted layers those replace. The native selection is the one that
shows for two reasons: the painted layer sits behind the content, so tokens
with their own background (inline code, fences) cover it completely; and
iOS's selection drag handles attach to the visible native selection and take
their colour from the caret, so a transparent caret means invisible handles.
The range-only caret scoping is load-bearing — a native caret visible while
typing makes WebKit re-render its caret UI after every keystroke, felt as
severe input lag. The selection tint comes from `--primary`, not the selection
token:
themes define `--interactive-selection` with its own alpha, so a translucent
mix of it is nearly invisible.

`composerLanguage.ts` retokenizes the whole document on every change. The
composer holds a prompt, not a source file: it is short enough that a full pass
is cheaper and far simpler than incremental mapping, and it keeps the editor
and the send path reading the same grammar.

Fenced-code syntax (`../composerCodeHighlight.ts`) loads CodeMirror language
packs on demand via `language/fencedCodeLanguages.ts` (one dynamic `import()`
per pack: javascript, json, css, html, markdown, python, shell). `highlight-
FencedCode` highlights only packs already cached and falls back to uniform
`codeFence` styling until a pack arrives; `preloadFencedCodeLanguages` starts
missing packs and the editor's view plugin dispatches `codeLanguagesChanged`
to re-highlight the same text (deduped, no flicker loop). No pack — including
markdown, which the composer editor never uses as a base language — is in the
eager startup graph; `lib/codemirror/languageByExtension.ts` keeps its
synchronous packs only for the lazy file viewer.

## Sending

- **The text and files stay in the box until Pi has them**, so a failed send
  needs no restoring. `box.sent(identity, text)` then empties the draft that was
  sent, and only if it still holds exactly that text.
- **A send belongs to the draft it left**, wherever the user is by then. It
  never touches the text, mentions, focus, or scroll of another session.
- The box that sent a message can be gone when Pi accepts it: the transcript
  replaces the empty chat. `sentDraftClear` in `input-store.ts` tells the box
  that is there now. It is used once, applies to its own draft key only, and
  does not survive a runtime switch.
- `/undo`, `/redo`, `/timeline`, and `/compact` (`slashCommands.ts`) are run by
  PiChamber and never reach the model as text, typed or queued. Only `/compact`
  waits for a running turn. In a new session they are refused and the text stays.
- The same text and files cannot leave the same draft again while Pi has not
  answered (`goingOut` in `useComposerSubmit.ts`), as they are still in the box.
- A follow-up taken back for editing goes above the text being written.
- A shell command never waits for a turn and needs no model, except in a new
  session, which needs one to be created.
- Nothing is added to a message that the user cannot see: text the app
  contributes is attached with `attachContext`.
- Every way to send checks the files again, since keys bypass a disabled button.
- **A follow-up sent now** (`sendFollowUpNow.ts`) goes alone, with the model and
  level it was queued with; the box has no part in it. It is claimed in
  `messageQueueStore` before any await, its attempt is written down before
  delivery (`kind: 'steer'`, the queue id as `operationId`, the current
  `streamEpoch`), and it always steers. A refusal marks it failed. An unconfirmed
  one is never sent again; Check status removes it on an `accepted` receipt.
  `hooks/useQueuedMessageAutoSend.ts` sends the others by the same rules.
- One send per new-session draft. Its id is recorded before the first await, so
  only that box locks; other sessions and newer drafts stay free.
- On desktop the first send moves the composer from the middle of the page to
  its foot (`../composerGlide.ts`). While the new session has no message yet its
  page keeps the composer where it was, then the docked one slides down from
  there. Opening another chat does not slide. Phones pin the composer, so it
  never moves there.

## Drafts

A draft belongs to a (runtime, directory, session) identity. Writes wait while
typing but are made at every point where the page may stop running, because a
pending timer is not a saved draft. A draft still waiting when its session is
deleted must not be written again.

Names picked from the `@` menu are kept with the draft (`box.mentions`), so a
name that does not look like a path stays a mention. The set is one object for
the life of the box. A shell command is saved with its `!` or `!!`
(`box.marks`), which the box does not show as text. Undo stays within a draft
(`editor/undoHistory.ts`), and dictated words go to the draft that was on screen
when dictation was finished.

`ctx.ui.setEditorText()` and `pasteToEditor()` from an extension apply once, and
only while their session is on screen. A reconnect never replays them over newer
text.

## Where a new session starts

- The folder list (`draftTargetProjects.ts`) begins with "Don't work in a
  folder", the literal `~`. If a project is registered at the home directory
  it owns home sessions, and that entry is dropped: `openNewSessionDraft` then
  opens on that project and makes it active. A project above or inside home
  keeps the entry. Otherwise the target follows the sidebar's active project,
  unless the user chose `~`, which must not snap back.
- Branches are painted from the cache and read again on every entry, so ones
  made by agents or terminals show. Existing sessions never load the list.
- **Choosing a branch only records it.** The first send checks it against Git,
  asks when a checkout is needed, naming the sessions at work in the project
  (asking again if another starts), and creates the session only after Git
  confirms the branch. A failure keeps the draft. PiChamber never stashes,
  forces, or rolls back a later change. A folder or project change drops the
  choice, and it is never saved with the last target.
- **New worktree** takes the branch as its start. `worktreeSend.ts` copies the
  prompt, mentions, and files into a background task, frees the box, waits for
  `setup-ready`, then creates the session in the directory the server confirmed.
  It never falls back to the source checkout, and uncommitted changes are not
  copied. A linked worktree gives a peer under the same project. Each draft is
  its own task, so several can run from one branch.
- A task that fails, before or after the session exists, keeps its prompt until
  Restore draft or Dismiss in the Background tasks menu. Restoring
  (`worktreeFailedSend.ts`) puts back only the attempt it read, never writes over
  newer text, and adds all missing files or none (20 at most).

## Files

Picker, drop, and paste show cards before they are ready. Each card reads its own
state (`preparing`, `uploading`, `ready`, `failed`) from `input-store.ts`; failed
ones keep Retry and Remove.

- Only real files, and the file tree's own drag type, make the box a drop
  target. Links and text are left to the editor.
- Pasted text over 16,000 characters becomes `pasted-text.txt`, exactly as
  copied. The paste is stopped before any await, so the browser never inserts it.
  If it cannot be attached the user is told, and it is not shortened instead.
- Pasted pictures are cited in the text by name. A link pasted over words wraps
  them.

## Layout

- Desktop: a card with 1.25rem corners and a 6rem resting height, drawn by the
  `input-card` utility: `--surface-elevated`, a hairline, and a soft shadow. Focus
  only firms the hairline. The extension prompt that takes its place looks the same.
  Mini Chat keeps a one-line box with the model below it.
- Above the card, in order: the target row (folder, branch, New worktree for a new
  session; git status for an open one, plus the branch on phones), then
  extension statuses, then the tray that stands on the card's top edge: reverted
  messages and queued follow-ups, gone when both are empty. Starters are below the
  card and insert text, never send.
- Send sits in the corner. While a turn runs Stop takes that corner and the
  follow-up button stands to its left once something is written, so Stop never
  moves and nothing covers the text.
- `ui/footerControls.ts` holds the look of every control under the text: one height,
  a fill under the pointer and a stronger one for keyboard focus. `design-system.css`
  removes focus rings everywhere, so a ring class here would never show.
- The text grows to 10 lines on desktop and 5 in Mini Chat, then scrolls.
- Phones keep the same card at rest. The send button sits as far from the corner as
  the text does (`pr-3 pb-3`), and attach opens the system picker directly.
- `data-composer-card` marks the card for the Performance overlay, which reads its
  bounds only.

## Model and thinking

Opening a session sets the box to the model and level it last used, so its prompt
cache stays valid; the user can still change them. A picked model stays local until
it is sent, so an echo for the previous one must not replace it. An extension's own
choice (`session.model` with `source: 'extension'`) is newer than an unsent pick and
applies once per `extensionModelSequence`, also after a reconnect. An unset level
is never invented. The thinking popover reserves the width of the longest level so
it does not move while the level changes.

## Dictation

The selection is captured before recording. The words are padded by
`withInlineInsertionBoundaries`, put there in one step, and never sent. Cancelling or
any failure leaves text and files alone. The recorder has one height in every state.
`ComposerVoiceVisualizer` draws levels on one canvas, outside React state.

## Phones

`state/useMobileComposerShell.ts` and `state/useMobileViewportPin.ts` are
mostly not state machines but corrections for specific platform behaviors:
mobile browsers dismissing the keyboard before a tap's click lands, iOS
refusing programmatic focus outside a gesture, WebKit leaving the layout
viewport panned after the keyboard hides, overlay chains handing off through a
frame where nothing is open.

A phone's keyboard comes up by itself only for a new session the user asked for.
An open session, and the draft the app starts on (`newSessionDraft.automatic`),
wait for a tap.

While `useMobileViewportPin` holds the composer over the new-session screen, its
box keeps the composer's height, so the heading is centred in what is left. The
wallpaper behind it is drawn for the whole screen and hangs from the top
(`DraftWallpaper.tsx`), so the keyboard and the browser's bars never move or
redraw it; the composer's own fade (`.oc-draft-composer` in `mobile.css`) ends
the pattern above it.

Installed iOS Home Screen apps with the black-translucent status bar get a
viewport 62px short of the screen while the page is no taller than that
viewport (WebKit bugs 301108 / 313800). iOS draws the rest as a strip the page
cannot use. `mobile.css` grows `<html>` by the top inset, capped at `100lvh`,
so the page is screen-tall and iOS restores the full viewport. If iOS keeps
the short viewport anyway, `lib/standaloneViewportInsets.ts` (installed from
the web entrypoint) publishes the strip as `--oc-viewport-bottom-strip`;
`<body>` shrinks to the visible area and `--oc-safe-area-bottom` drops the
inset the strip already covers, leaving the composer's 16px floor.
`scripts/test-pwa-layout.mjs` covers both outcomes and the opaque-status-bar
case, but Chromium cannot reproduce the iOS viewport resize itself.

**Every timeout and `flushSync` in them has a reason recorded next to it, and
none of them is verifiable outside a real device.** Change them only against
hardware.

## Testing

`../ChatInput.test.tsx` runs the whole box against `FakePi`, with a stand-in for
the editor, since CodeMirror needs a real browser. Add a row there first. The
language, text splicing, and menus have their own small tables. Focus, keyboards,
input methods, and system pickers need a browser or a device; do not report them
as checked on the strength of these tests.
