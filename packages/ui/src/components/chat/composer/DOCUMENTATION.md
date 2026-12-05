# Composer

The chat composer: the prompt language, the editor that renders it, and
everything between typing and sending.

`ChatInput.tsx` (one directory up) is the orchestrator. It holds the composer's
own state and wires these modules together; it should not grow logic that
belongs to one of them. `ChatContainer` pins that chrome with `shrink-0` at the
bottom of the overflow-hidden chat column so the transcript scroller cannot
collapse the editor or the in-card footer.

`ModelControls.tsx` owns model/thinking selection and synchronization. Pure capability, modality, cost, limit, and date formatting lives in `../modelControlsMetadata.ts` so picker state is not mixed with metadata derivation.

## Layers

| Directory | Owns |
|---|---|
| `language/` | What the text *means*: `@` references, `/` and `#` tokens, markdown, and which picker a caret asks for |
| `editor/` | The CodeMirror view that renders the language and owns the caret |
| `state/` | Composer state with a lifecycle: drafts, mobile shell, history, popup placement, draft targeting, key navigation (`useComposerKeyNavigation`), and autocomplete item selection (`useComposerAutocompleteHandlers`) |
| `submit/` | Turning what the user has into what gets sent |
| `attachments/` | Files: paths, drop payloads (`useComposerDrop`), and clipboard paste handling (`useComposerPaste`). `../../input-store.ts` owns preparation and upload state. |
| `ui/` | Presentation. Dedicated subcomponents isolate visual concerns: `ComposerDragOverlay` renders the drag-over state, the shared Background tasks menu displays asynchronous worktree creation progress and dismissable failure alerts, and `ComposerAttachmentControls` renders the attach button (desktop dropdown, mobile direct picker) immediately to the left of the model picker with the same chrome. Desktop (except mini-chat) uses a stacked card with `1.5rem` corners, a `6rem` resting height, no border, and the input-area fill and a soft shadow (`--surface-elevated`, as on mobile and the extension prompt that takes its place): editor on top, in-card toolbar with attachments + model picker (name kept visible) + thinking slider after the model name (when the model has levels besides `off`) + send. Dedicated mobile keeps that same stacked composer up at rest (no collapsed pill and no tap-to-grow), and its footer pads the send side and bottom (`pr-3 pb-3`) so the send button sits as far in from the card's edges as the text and attach button do, not in the rounded corner; the attach button sits immediately to the left of the model and variant controls in the footer with their names always visible and opens the shared native picker (`ATTACHMENT_PICKER_INPUT_PROPS`: `multiple` + `ATTACHMENT_ACCEPT`) directly, reusing the runtime-agnostic preparation/upload pipeline in `input-store.ts`. On desktop, new-session drafts show folder and local-branch pickers plus a `New worktree` toggle on a row above the card (`data-composer-target-row`). Draft starter chips come below the card (prompt chips insert `/name ` and built-in text chips insert literal text, never send immediately). On dedicated mobile, new-session drafts right-align a borderless worktree toggle above the branch, keep the folder at the left of the target row, and omit the changed-file summary. Existing sessions keep their changed-file summary below the read-only branch row on dedicated mobile. Its tooltip explains that worktrees start from the selected branch's latest commit without copying uncommitted changes. The folder picker includes linked worktrees beneath their owning project. Selecting one targets that directory without registering another project. Selecting a different branch records a draft intent; it never mutates Git from the picker. The first send confirms and completes checkout before creating the session. `New worktree` is an on-demand mode that treats the selected branch as `Start from`, derives a task name with the configured small model (with a local slug fallback), creates a new branch/worktree without changing the source checkout, waits for `setup-ready`, then creates the session and sends against its server-confirmed directory. Existing sessions never load or display the branch list. On desktop the header already names the branch, so an existing session's row above the composer holds only the git workspace status, on the right (`justify-between`); the header's session menu has Copy branch name. Dedicated mobile shows a read-only current-branch label with a copy button and places git status below it, and omits git status from new-session drafts. If there is no branch label, git status stays on the row above the composer. Extension statuses (`ExtensionStatusStrip`, rendered by `ChatInput` when `showExtensionStatus` is set) sit between that row and the card, so the changes summary stays above them; they hide with the composer while an inline extension surface takes its place. In shell mode the send button becomes Run (a play icon), and an existing session can run a command with no model selected; a new-session draft still needs a model to create the session. Mini-chat keeps a one-line pill with the model picker under the composer. Folder icons in the picker use the sidebar muted grey. Composer thinking is Pi `thinkingLevels`, not a provider-specific `model.variants` field. Opening an existing session locks the composer to that Pi session's last used model and thinking variant so prompt cache identity stays with the transcript; the user can still change them manually. The chrome-less control after the model name opens a compact slider popover above the thinking trigger (centered on it, not flipped below the composer). The card contains the large discrete slider and a min/max legend; the current level stays on the trigger below. The trigger and hover tooltip reserve width for the longest level label so the popover does not drift when the current label changes. Choosing a level writes the composer override and, for an open session, live `sessions.setThinking`. Model picks remain local until send, so a thinking echo for the previous authoritative model must not overwrite the newer manual composer model. An extension command's own choice is newer than any unsent pick: a `session.model` with `source: 'extension'` (the reducer keeps its sequence as `extensionModelSequence`) replaces the composer's model and thinking once, even when only the thinking changed (a session detail or snapshot after a reconnect carries the same sequence, so a missed choice still applies), so a mode command shows in the composer and the next send does not switch the session back. Unset/Default does not invent a level. Keyboard `mod+shift+t` and picker `←→` cycle Default plus the model's levels. |
| `text.ts` | How inserted text meets the text already there |
| `../../../../lib/dictation/` | Microphone capture, 16 kHz PCM streaming, reconnect/replay, and the final-only dictation state machine |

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
  picker — not an atomic delete.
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
  The command palette (`../../CommandAutocomplete.tsx`) renders the rich
  categorized list on desktop and a compact one-line-per-command list on
  mobile with the same catalog, tap-vs-scroll guards, and listbox semantics.
  While it is open the focused composer editor owns the command-combobox
  linkage (`role=combobox`, `aria-expanded`, `aria-controls`,
  `aria-activedescendant`); the palette listbox itself carries no
  `aria-activedescendant`.
- `tokenize.ts` — one pass producing every highlight range. Adding a construct
  to the language means adding it here, once.

## The editor

`editor/` wraps CodeMirror. The document is a plain string: `getValue()` is
exactly what gets sent, so nothing downstream serializes a rich document model
back into a prompt.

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

## Ordering rules worth knowing

- A live standard-RPC `ctx.ui.setEditorText()` or `pasteToEditor()` event replaces the owning session's draft only while that session is the visible composer. The event is sequence-gated and applied once; reconnect snapshots never replay editor text over a newer local draft.
- `editor/ComposerEditor.tsx` forwards a click on the composer's padding by
  focusing the view *before* setting the selection: CodeMirror reveals its
  drawn caret through a class it only writes while applying an update, so the
  selection has to be the update that follows the focus.
- `submit/buildOutgoingMessage.ts` flattens its inputs — at most one pending
  follow-up plus optional composer text — synthetic context, attachments, and
  skill instructions into Pi's one-primary-plus-parts shape. Callers never
  merge: normal and steering submits pass `queued: []` with only the composer;
  a single Send now passes one claimed follow-up with `composerText: null` and
  `composerAttachments: []`, preserving the unrelated draft/uploads. Each
  pending entry is a distinct follow-up with its queue-time provider/model/
  agent/variant used as-is (an absent variant never falls back to the mutable
  current variant). Both submit paths claim atomically via the shared
  `messageQueueStore` claim before any await and complete only the captured id
  after confirmed acceptance (via `completeQueuedSend`, the only remover
  allowed while claimed); the transient claim releases in `finally`. Send now
  records the persisted attempt (`kind: 'steer'` + stable queue id as
  `operationId` + current `streamEpoch`) synchronously before delivery so a reload holds instead of
  resending, always steers (`delivery: 'steer'`, typed `SendMessageOptions`
  with no casts) irrespective of stale client idle — the daemon decides the
  new turn. A confirmed rejection clears the attempt and persists a fixed
  failure label (no retry-loop; Steer may still claim it); a
  `PiSendUnconfirmedError` or epoch change retains the attempt with no
  cross-kind or cross-epoch resend. Recovery is Check status. The chips show Sending/Checking status, disable
  edit/remove/send while sending, refuse claimed ids on the latest store, and
  offer Check status (read-only receipt query, removes only on `accepted`)
  for uncertain attempts instead of Steer.
- Response-style injection (`@/lib/responseStyle`) is a first-user-prompt
  behavior. The submit gate reads the live `PiSessionStore` snapshot
  synchronously, before the settings-fetch await: new-session drafts always
  qualify, while an existing session qualifies only when its authoritatively
  hydrated, complete transcript (`hydratedSessionIds` plus a resident reducer
  row with no `hasMoreBefore` cursor) establishes no earlier user message.
  A cold, hydration-failed, evicted, or paged tail transcript is not proof of
  a first prompt and skips injection — the selected session hydrates on open
  and `prompt()` re-hydrates blank rows before dispatch, so the gate spends no
  extra RPC or history download. `resolveResponseStyleInstruction` owns this
  boundary: it evaluates the gate on the captured send target synchronously,
  awaits the runtime-scoped settings fetch, then re-checks the same captured
  session's transcript so a first user message committed while the fetch was
  in flight (another send or a remote event) is not injected twice.
  New-session drafts skip the re-check because their captured session does not
  exist until materialization, and selection changes during the fetch never
  drop the captured decision. The settings snapshot is runtime-key scoped and
  resolves to null after a runtime switch, and `sendMessage` separately
  rejects a captured target whose runtimeKey no longer matches, so neither
  the instruction nor the dispatch can cross runtimes.
- `state/useComposerDraft.ts` — a draft belongs to a (runtime, directory,
  session) identity. Writes are debounced while typing but forced at every edge
  where the page may stop running, because a pending timer is not a saved
  draft. Two orderings are load-bearing: the debounced write is skipped once
  while a draft is being restored, and a deleted draft's empty signature is
  recorded before a queued write could resurrect it.
- `state/useDraftTarget.ts` keeps directory selection separate from branch
  intent. `state/draftTargetProjects.ts` builds the target list with the
  identity-based "Don't work in a folder" target at literal `~` first, unless a
  project is registered at the home directory itself: that project owns home
  sessions, so the list drops the global target. `openNewSessionDraft` opens a
  global request on the home project and makes it active, so the sidebar's
  active project does not pull the draft away; an open draft still set to the
  global target (restored, or opened before home was registered) moves to it
  and makes it the active project. Mini chat does not run that move; its draft
  still sends at home, which the home project owns. A project above or inside
  home keeps the global target. While a new-session
  draft is open, it paints cached local branches for that exact directory and
  then revalidates them on every draft entry. The cache must not hide refs
  created by agents or terminals. The sidebar's active project remains
  authoritative unless the user explicitly selected the global target, which
  must not snap back to that active project. The draft welcome heading omits
  a folder name for that global target. A project or directory change clears
  the old branch intent. Existing sessions subscribe only to the current branch from
  lightweight Git status; they do not load a branch list and render no branch
  picker.
- A pending worktree intent is separate from branch-checkout intent and is scoped to runtime, owning project, source directory, and start ref. Each submitted draft receives a unique task identity, so separate drafts can create worktrees from the same source and branch concurrently. The first send captures the draft, derives a safe name, creates the worktree, and polls the server bootstrap phases. Only that submitted draft is read-only while checkout/setup runs; existing sessions and newer drafts remain interactive. The send toasts that the worktree is queued and opens a fresh new-session draft, so the captured prompt materializes into the worktree session on `setup-ready` without stealing the current view. Progress and failures live in the desktop header Background tasks menu and, on dedicated mobile, in the sidebar control above New session. It never materializes the session before `setup-ready` and never falls back to the source checkout. The creation receipt carries the returned path into materialization; the session's returned directory is authoritative afterward. Creating from a linked worktree creates a peer worktree under the same project, and uncommitted source changes are not copied.
- A pending branch intent is scoped to runtime and normalized directory and is
  never written to the persisted last-draft target. Send preflights it against
  authoritative Git status and branches before displaying confirmation. Cancel
  consumes nothing. Checkout must finish and return the requested current
  branch before session materialization can proceed. The same confirmation
  lists every known working session in the selected project, including its
  worktrees, and warns that checkout may disrupt or conflict with their work.
  If another session starts while the dialog is open, the dialog updates and
  requires a fresh confirmation instead of opening a second dialog. Checkout
  failure preserves the draft, prompt, and attachments.
  PiChamber never auto-stashes, force-checks out, or rolls back a later branch
  change.

## Draft attachments

Picker, drop, and paste add cards before preparation completes. The composer renders one attachment strip inside the card as a grid that fills the composer width with up to three columns (two on narrow layouts); a lone card takes a single column. Each card reads its own `preparing`, `uploading`, `ready`, or `failed` state from `input-store.ts`. Upload progress is determinate when the runtime transport reports a byte count. Failed and expired uploads stay visible with Retry and Remove actions.

Oversized plain-text paste (`attachments/useComposerPaste.ts`) becomes a `text/plain` `.txt` attachment instead of inline editor text. The explicit threshold is 16,000 UTF-16 code units (`OVERSIZED_PASTE_TEXT_THRESHOLD`): pastes at or below it keep native semantics, pastes above it are intercepted. The handler prevents default synchronously (before any await) so native insertion never runs, creates one `pasted-text.txt` `File` with the exact clipboard bytes (Unicode and newlines preserved), and enqueues it once through the existing `input-store.addAttachedFile` pipeline (20-file and 100 MB limits still apply). No huge text and no unsolicited citation is inserted; at-or-below-threshold URL-over-selection wrapping, image paste, `@` mention suppression, and disabled/read-only composers keep their existing behavior. Oversized URLs never wrap as markdown links and take the same `.txt` attachment path. Mixed image-plus-oversized-text keeps the image citation (without the huge text) and enqueues the `.txt` plus the images. Enqueue rejection or throw toasts `Failed to attach pasted text as file`, preserves the draft text and clipboard, and never falls back to inline truncation. Performance contract: O(1) threshold decision, zero editor insertion for the oversized payload, one attachment enqueue for pure text, no ongoing work after settle, and no new dependencies. No root cause for downstream truncation is claimed; this is a deliberate product boundary.

Send and Queue require every draft attachment to be ready. The handlers repeat that check so keyboard submission cannot bypass it. A new-session send synchronously records the submitting draft ID before its first await, so only that composer locks (send, voice, model, attach, and draft-target controls disable with a pending shimmer) until materialization and the first prompt settle. Existing sessions and newer drafts remain interactive, and runtime switching clears a stale owner. A submitted worktree prompt clears from the generic draft slot as soon as the background task owns it, preventing navigation from restoring it as a new prompt; the snapshot survives receipt while materialization/prompt dispatch is pending, prompt acceptance consumes the exact generation so Background tasks does not linger with a misleading Open action, and post-receipt prompt failure transitions the same entry to failed with the snapshot intact and Restore draft available without relying on the submitted draft still being current (both guarded so a late result never clears a newer generation). Prompt-dispatch-pending entries (`receipt && failedSend && !state`) render as non-destructive `Sending prompt...` with no Open or dismiss/clear actions, and only completed entries announce Worktree ready. Post-receipt empty dispatch settles as failed recovery with the snapshot intact for explicit Restore, while a successfully consumed local command settles as success and detaches only its captured attachments so newer-draft files survive (never a retry that would re-execute it). Pre-receipt creation failure retains the prompt, confirmed mentions, and immutable attachment snapshot in task-owned memory (`failedSend` in `useWorktreeCreationStore`) until an explicit Restore draft action or dismiss, never merging into a newer draft automatically. Re-entering naming/in-flight clears a prior `failedSend` so stale payloads cannot linger. The Background tasks menu offers Restore draft for failed entries: it reopens a new-session draft targeting the original source directory and worktree intent (runtime-guarded; a mismatch, occupied target, or attachment-limit overflow keeps the record with a clear failure and actionable copy), restores confirmed mentions with the prompt, and restores attachments via transactional missing-ID append (all-or-none against the 20-attachment limit; exact limit succeeds) so newer files survive and expired upload ids fall back to the retained data URL. Each Restore draft button keeps the visible copy but carries a task-identifying accessible name (source directory, start ref, and concise task identifier). Different-directory restores open the target draft first and then write the target slot before the identity-switch effect loads it; same-directory restores defer through memory-only `pendingWorktreeRestore` (cleared on runtime reset/switch). Both consume only the same failed payload they read via a guarded store operation, so a newer in-flight/completed/re-failed generation is never cleared. Dismiss and runtime reset release the retained snapshot. A worktree send captures its files before that await (`submit/worktreeAttachments.ts`): the snapshot clones every entry including `uploadState`, strips ephemeral preview object URLs (dispatch previews fall back to the retained `dataUrl`), and retains local bytes so an upload ID that expires during setup can still be refreshed at dispatch. Queueing transfers ownership to the task and immediately detaches only the captured cards without deleting their server uploads. Dispatch after setup-ready uses the snapshot, never live draft state; later cleanup remains scoped to the captured ids, so newer draft files survive. Failure recovery restores only missing captured ids on explicit Restore draft, never overwriting newer draft files. Normal prompt dispatch keeps cards in place until Pi accepts the prompt; failure leaves them available for another attempt. Normal sent text follows the same rule: it stays visible until dispatch settles, then clears on success (only if the composer still shows exactly what was sent and still belongs to that draft) and stays for editing on failure. The success clear is remount-safe: `prompt()` flips the session busy synchronously, so the transcript branch can unmount the sending `ChatInput` mid-send (its unmount flush persists the still-unsent text and the remount initialises from that draft, while the dead instance's `setMessage("")` is a no-op). After persisting the cleared draft the sender therefore publishes a one-shot `sentDraftClear` signal in `input-store.ts` keyed by the chat-draft identity key with the exact sent text and a monotonic nonce. The mounted instance owning that key consumes the signal (on change and on mount, so a remount that initialised from the stale draft still clears) and clears only on strict text equality — edited or retyped-different text is never wiped, and clearing through `setMessage` cancels the pending debounced write for the sent text so it cannot re-persist. Consumption is nonce-guarded and one-shot, so repeated identical sends each publish a distinct signal while a second mount never refires. Signals for other draft keys are ignored, never consumed; the signal is memory-only and is dropped on runtime switch. Failure paths publish nothing, so text and attachments stay for retry. Sent-message attachments use `MessageFilesDisplay` and do not share the draft-card lifecycle.

## Dictation

`ChatInput.tsx` captures the editor selection before recording and replaces only the editor area with the full-width recording controls. The footer stays mounted: icon-only Cancel and Done controls replace the microphone and send actions in the trailing action slot while dictation is active, with elapsed time beside them. The recorder area has one fixed height across permission, recording, reconnecting, and transcribing states, so status text cannot resize the composer. Audio levels stay outside React state. `ComposerVoiceVisualizer` coalesces them through `requestAnimationFrame` on a single canvas. Each frame shifts the existing bitmap left and paints one new level at the right edge, so older history moves left without rewriting a row of DOM nodes. Canvas dimensions update only through `ResizeObserver`, device-pixel ratio is capped at 2, and the resize history is bounded to 512 levels.

The server returns one authoritative transcript after Done. `ChatInput` pads it through `withInlineInsertionBoundaries`, inserts it at the captured range in one CodeMirror transaction, restores focus, and leaves sending to the user. Cancel, permission denial, disconnect, empty audio, model download, and transcription failure leave the draft and attachments unchanged.

## Mobile

The composer card exposes `data-composer-card` for opt-in Performance overlay
layout measurements. The collector reads its bounds, not editor text or state.

`state/useMobileComposerShell.ts` and `state/useMobileViewportPin.ts` are
mostly not state machines but corrections for specific platform behaviors:
mobile browsers dismissing the keyboard before a tap's click lands, iOS
refusing programmatic focus outside a gesture, WebKit leaving the layout
viewport panned after the keyboard hides, overlay chains handing off through a
frame where nothing is open.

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

The package has no DOM test environment, so most coverage stays at the state
and logic layers: the language, the submit assembly, path and drop handling,
text splicing, message history, and the CodeMirror language extension at the
`EditorState` level.

Static `renderToStaticMarkup` assertions plus a minimal fake-DOM harness extend
that to composer attachment chrome and interaction wiring: attach-button
placement/chrome, writable-state gating, and that activating the mobile button
invokes the shared picker callback, plus the shared picker input props. That
harness does not exercise real browser/WebView focus, keyboard behavior, IME and
WKWebView, or OS picker behavior, which remain unverified and require browser
or device validation. Do not report a change to them as validated on the
strength of type-check and unit tests.

Run tests per file (`bun test <path>`): `mock.module` is process-global, so
suites that install module mocks are order-dependent.
