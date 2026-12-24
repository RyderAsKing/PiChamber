# Chat Message Parts: Rendering Architecture

This folder contains renderers for chat message parts (text, tools, reasoning, placeholders) and shared tool presentation helpers.

Use this doc when you ask an agent to change tool/header/description behavior.

## High-level flow

- Message parts are rendered from `MessageBody.tsx`.
- `MessageBody.tsx` owns message-level orchestration only. User subtask/shell rendering lives in `../UserAuxiliaryParts.tsx` with pure classification in `../userAuxiliaryPartsModel.ts`; assistant copy/fork/revert/save-image controls live in `../AssistantMessageActionButtons.tsx`.
- The assistant response body (`../AssistantMessageBody.tsx`) renders final text, the error notice, attachments, and the turn footer only. It renders no tool or reasoning rows. ChatMessage's `filterAssistantFinalParts` removes tool, reasoning, and rail-projected justification parts before the body mounts, so the body receives already-filtered final parts and performs no tool/reasoning/justification scanning of its own; its render loop only skips remaining non-text part kinds (for example step-start markers). The Settings → Chat option "Show all agent responses" lets mid-turn responses through as well: `TurnGroupingContext.revealedPartIds` names them, ChatMessage leaves them out of the parts it removes, and the body renders them in the subtle foreground token while confirmed final text in the same message keeps the full color. Ids, not Part objects, carry the membership, so a live patch that replaces Part objects keeps it.
- Turn activity is projected once by `components/TurnActivityRail.tsx`, which keeps reasoning, progress text, and tools in one chronological disclosure rail across all assistant records. The projection also owns the reveal: `projectTurnActivity` takes `revealAllJustification`, which `MessageList` passes from the Settings → Chat option "Show all agent responses", and returns `revealedPartIds`, the mid-turn responses the body shows too. They stay in `activityParts`, so the rail and its counts are the same with the option on or off. Text followed by a tool call or reasoning is progress while the turn works, so the rail stays open over the running tool. When the turn stops there, that latest text is its reply: the projection names it in `foldedReplyPartId`, and `TurnBlock` moves it from the rail to the body with `settleTurnReply` once the turn is not working, retrying, or waiting out an outage. Only `TurnBlock` can decide this, because every message of a working turn is complete while a tool runs. Compaction summaries stay in the rail only, and a turn with artifacts shows none in the body, because `TurnPluginArtifacts` already draws that text beside its calls (`TurnBlock` decides). The response gate still bounds the initial view: a settled turn with more final responses than the gate allows reveals the rest through its Load controls. `TurnAssistantBlock`'s mounted slots compare a per-part membership signature (`assistantSlotMemo.ts`) that marks rail and revealed parts apart, so a reply that becomes a mid-turn response re-renders. The rail is the only tool/reasoning renderer; per-message tool disclosure state lives in `../useTurnToolsState.ts`.
- Tool rendering has two presentation layers inside that rail:
  - **Static tools** -> `StaticToolRow.tsx`
  - **Expandable tools** -> `ToolPart.tsx`
- Shared tool icon mapping is centralized in `toolPresentation.tsx` (`getToolIcon`).

## Which file controls what

- `StaticToolRow.tsx`
  - Owns compact static-tool presentation, short-description derivation, and file/skill navigation.
  - Reuses the same tool-row typography constants as `ToolPart`.
  - If you want to change how `read` or classified skill rows look in compact mode, edit here.

- `ToolPart.tsx`
  - Orchestrates expandable tool rows (bash/edit/write/question/task + fallback).
  - Owns row lifecycle, task/session projection, header composition, timer state, editor navigation, and Git refresh side effects.
  - Keeps the entrypoint below the monolith threshold; expanded body rendering lives in `ToolExpandedContent.tsx`.

- `ToolExpandedContent.tsx`
  - Owns expanded tool input/output rendering, JSON views, diffs, diagnostics, attachments, and streaming bash output.
  - Rich diff rendering remains lazy so the `@pierre/diffs` + Shiki stack stays out of the eager chat graph.

- `useDeferredExpandedContent.ts`
  - Owns staggered post-click body mounting while preserving synchronous first-mount measurement for default-open/virtualized rows.

- `taskToolModel.ts`
  - Owns Task metadata parsing and child-session summary projection.
  - `part.state.metadata.sessionId` is the only live identity contract between a Task and its child session.
  - A running Task may briefly have no `sessionId`; render it as waiting until the authoritative part update arrives. Never match parallel children by order, title, timestamp, or status.
  - Part-level metadata and output parsing exist only for older persisted records and never override state metadata.

- `toolPresentation.tsx`
  - Shared icon mapping for tool names (`getToolIcon`).
  - Used by both `StaticToolRow.tsx` and `ToolPart.tsx`.

- `toolRenderUtils.ts`
  - Owns core tool classification plus pure display derivation shared by the expandable row/body: normalized names, display paths/descriptions, diff/write stats, write previews, question parsing, and diagnostic normalization.
  - If a tool should switch between static vs expandable, change its classification here.

- `ReasoningPart.tsx`
  - Thinking block UI (`ReasoningTimelineBlock`), summary + optional duration.

- `../useAssistantMessageLifecycle.ts`
  - Owns assistant response-body footer/timing lifecycle: footer animation gate (live-to-settled mounted turns only), timestamp text, completion state, and the loopback preview URL derived from final text. Tool/reasoning hold and completion bookkeeping was removed because the filtered final-parts contract guarantees tool and reasoning parts never reach the body; the activity rail owns that lifecycle.

- `../useTurnToolsState.ts`
  - Owns tool disclosure state for the turn-level rail while preserving the per-message expansion caches.

- `JustificationBlock.tsx`
  - Justification block wrapper over `ReasoningTimelineBlock`.

## Current important behavior

- Assistant markdown treats raw HTML as inert visible text. The final generated
  HTML is sanitized as defense in depth, with script and style elements
  forbidden, so message content cannot inject active DOM or application-wide
  CSS into any runtime surface.
- `read` and the legacy explicit `skill` tool are **static navigation tools** and render via `StaticToolRow`. Pi loads skills through `read`; when the daemon attaches authoritative `metadata.pichamber.skill`, that read renders as a one-line Skill row and opens the discovered skill in Settings instead of opening `SKILL.md` as a file.
- Every other tool, including Pi built-ins such as search and fetch, custom tools, plugins, and MCP tools, is **expandable** and renders through `ToolPart`.
- Tool rows are not grouped under count labels. Each activity keeps its stable part identity, individual disclosure state, metadata, duration, output, and lifecycle in the turn-level rail.
- The managed `pichamber` plugin tool uses the expandable path and hides its broad protocol input. The plugin supplies the selected action's human description as the native tool title; the UI renders that metadata without owning an action map. The full versioned result envelope renders through the same neutral JSON summary/tree/raw views as other tools, without a tool-specific output card.
- `ToolPart` defers expanded content after a user toggle, preventing large tool input/output payloads from mounting during the initial chat render. Settled historical tools whose output or patch exceeds the render-record budget arrive as `state.deferredBody` stubs; expanding hydrates the canonical reducer part through `useSessionReducerPart` instead of keeping full bodies in every transcript record. Task child transcripts are requested only while the Task is active or expanded; a settled collapsed Task uses its persisted metadata/output and does no child-session work.
- Extension tools carrying custom ANSI `render` lines follow the row's collapse state: collapsed shows only the row header, expanded shows a monospace block below it (`render.call` followed by `render.resultExpanded`, falling back to `render.result`) and bypass generic `ToolExpandedContent`.
- Extension messages carrying daemon-rendered `render.message` lines (`registerMessageRenderer`, rendered by `extension/ExtensionNoteRow.tsx`) show those lines as the main body in the same monospace `AnsiText` block treatment, tidied by `tidyMessageRender` (`lib/pi/extension-ui.ts`): one background filling every line (a terminal box) is dropped along with its padding rows, common indent, and trailing spaces, lines naming a terminal expand key go when the chat has its own Show more, and only lined-up lines keep `whitespace-pre` while prose wraps. A render with no styling of its own that only restates the message text, hard-wrapped (`renderRestatesText`), gives way to the text. `render.messageExpanded` hides behind Show more/less and the raw text and `details` payload behind Raw (closed by default), both small actions on the header line rather than rows under the body. Messages without `render` keep the legacy prose plus details-disclosure display; prose laid out for the terminal (`isTerminalReport` in `lib/pi/terminal-report.ts`: a box, bars, or two lined-up lines, and no Markdown fence or table) reads through `extension/TerminalReport.tsx` instead of Markdown, which would join its lines: the box (or, with no box, a capitalised name the first line opens with) as a title with its ` · ` line as quiet meta, `Label: value` lines as one ruled list of fields with a label's closing `(…)` as a hint under it and each value split by `splitFieldValue` into a lead (a share with a small meter) and a muted note, a line over an indented run as a section label with its `(…)` aside and a rule, in that run column rows (two or more spaces inside, bars, drawing, or a labelled line among labelled column rows) in mono in a frame while a run of only sentences gets a side rule, sentences with a short `label:` opener in weight and ` · ` lists spaced out, `⚠` lines as warning callouts with an icon, a lone short first line as the title and a drawn `────` line as a divider, links shown without their scheme on one line and opening like the chat's, and reports (and Markdown messages) over 24 lines folded behind Show all, and `pichamber.ui` / `pichamber.*` rich cards are unaffected.
- The message list folds settled history turns older than the most recent two behind a centered **Load older history** control. That control reveals the two turns immediately above the visible window; **Load all history** restores every folded turn. Neither action changes the session log. A settled turn with more than 32 assistant records carrying final response content initially mounts the response header and its newest 31 records. Activity-only records (tools, reasoning, and progress text projected to the activity rail) never mount in the response block or trigger its gate, so tool-heavy turns avoid both null message rows and a response pill. **Load earlier response** reveals 32 more final-response records and **Load full response** mounts the rest. Active streaming turns remain complete so incoming tool and text records never land behind the gate. Tool bodies stay deferred until expanded. During a stream, token updates patch only the live assistant record when part membership is unchanged; sibling messages and turn activity keep their previous identities so they do not rebuild with the growing text.
- Closed timeline and context surfaces do not subscribe to the active transcript. Inactive context-panel diff tabs are unmounted; only the visible diff owns session-derived work.
- The rich tool diff preview lives in `ToolPartDiffPreview.tsx` and is lazy-loaded from `ToolPart`. It is the only tool-card piece that imports the `@pierre/diffs` + Shiki rendering stack, keeping that stack out of the eager chat startup graph. While its chunk loads (first rendered diff only) the plain-text patch from `PlainDiffFallback.tsx` renders as the Suspense fallback, mirroring the preview's error fallback. `ToolPart` itself must not statically import `@pierre/diffs` runtime modules or `@/lib/shiki/appThemeRegistry`.
- `PierreDiffViewer` with `layout="inline"` (git stacked view, PR review, history) mounts `<StickyHorizontalScrollbar>` (`components/views/` + `pierreScrollSync.ts`) when lines are not wrapped: a `position: sticky; bottom: 0` proxy bar drives Pierre's shadow `[data-code]` scroller(s), and injected `unsafeCSS` hides the native per-file bar. Chat tool previews are unaffected (they render `overflow: wrap` via `PatchDiff`, never the inline viewer), and the proxy module imports only React, so the lazy-loading invariant above still holds.
- Running bash output falls back to `state.metadata.output` until canonical `state.output` arrives. Live output keeps at most 16 lines in the DOM inside a compact viewport; it follows new output until the user scrolls up, then resumes following when the user returns to the bottom. Live output appends or replaces rewritten snapshots as plain text without worker highlighting; finalized output normalizes ANSI terminal controls with a bounded synthetic-cell budget, bypasses the throttle, and receives the normal one-time highlighted rendering.
- Thinking blocks show duration when timing is available (`ReasoningPart.tsx`).
- User messages always render markdown and are collapsible. Tool rows always show file icons. Code blocks always wrap. Mermaid always renders SVG. Bash/edit tools never auto-open; manual expansion is preserved.
- The last assistant message in a settled turn renders a footer in `MessageBody.tsx` (model name, optional thinking variant, timestamp; no duration, which the turn's `Worked for` header already shows; no changed-files footer). It stays hidden while that assistant is in the live reducer `streamingMessages` set or while an explicit `SessionRetry` notice represents the active retry. Catalog or generic session `busy` after the stream ends must not keep the last-turn footer unmounted; older turns already skipped that heuristic because they are not the latest turn. Its entry animation runs only when the same mounted message transitions from working to settled. Historical mounts, session switches, and earlier footers exposed by a new send remain static.
- Each assistant turn keeps a one-line working header immediately below its user prompt. The live latest turn reads its active message directly from the reducer `streamingMessages` set rather than waiting for the intentionally frozen transcript tail, then renders each real phase in the same React pass rather than mirroring it through effect-driven state. A first generic frame uses `Thinking`, generic between-step status retains the latest useful phase, and live phase labels enter without changing the row height. Settled turns retain the header as `Worked for <duration>`; a settled turn with disclosed activity but no usable timing reads `Agent activity` rather than leaving a bare chevron, and never manufactures a duration. While the transport is unverified (`connection !== 'ready'` or the native resume probe's uncertainty flag), the latest turn that was last seen working reads `Reconnecting · last seen working`: static, no live timer, no `Worked for`, and its last assistant keeps the completion footer hidden until authoritative state returns (`resolveSessionWorkingPresentation`, `isTurnAssistantWorking({ isAwaitingRecovery })`). Earlier turns keep their footers. A session in that state with no rendered turn yet stays on the chat surface with the same static reconnecting line instead of falling back to the empty-session composer. A chevron is present only when the turn has disclosed activity, and reopening it restores the process rail. On a settled turn with activity the whole line is one disclosure button, and after the duration it says what the tools did (`summarizeTurnActivity` in `lib/turns`): count first (`2 files read · 1 search · 2 files edited · 2 commands`), then `N errors` in the error colour when calls failed. Sub-agents count the children a `subagent` call starts (`lib/chat/subagentCall.ts`: one per `tasks` or `chain` entry, one for `agent` or `workflow`); its management calls (`action`: guide, list, status) and failed launches start none and count as other tools. The same helper gives `subagent` rows their description (`scout · Explore this repo`, `guide · workflows`). Live and reconnecting turns show no counts, because their activity is not final. Shell rows (`BashExecutionRow`) mark exit codes, truncation and `Not sent to the model` as quiet text; only a failure takes the error colour. The composer keeps its separate `StatusRow` for task/abort accessories.
- `TurnActivityRail.tsx` mounts only the latest 40 tool activities initially and reveals earlier batches on demand via **Load earlier activity**, which renders only while the rail is expanded. A rail that has never been opened remains unmounted; after its first opening, closing hides but retains the lightweight rows so reopening does not remount settled tools or replay arrival work. Individual tool bodies remain unmounted while collapsed. Memoized per-tool row boundaries and stable event callbacks isolate disclosure and popup updates to the affected tool. Stable tool IDs drive arrival transitions; activity order remains authoritative across assistant records.
- Thinking blocks start collapsed for both live and history, mounting only the header preview until the user expands. The block never automatically opens or closes; only click/keyboard toggles change disclosure, and that explicit open or closed choice survives streaming-to-settled updates of the mounted block. The header keeps the streaming latest-line preview with its accessible toggle, and an expanded live block keeps the bounded `max-h-80` plain-text pane that scrolls internally (markdown after settle).

## "I want to change description for Perplexity" (example recipe)

If task is: "change text shown near Read or Skill in compact mode":

1. Edit `StaticToolRow.tsx` -> `getToolShortDescription(activity)`.
2. Update the branch that handles file reads or classified skill reads in `StaticToolRow`.
3. Keep all other tool header/output behavior in `ToolPart.tsx`.
4. Keep icon changes (if any) in `toolPresentation.tsx`.

Why: only navigation tools use the compact static path; all other tools need observable input and output.

## "I want tool to become expandable" (example)

1. Update `toolRenderUtils.ts`:
   - add/remove a tool name from `STATIC_TOOL_NAMES` only when it has a reliable direct in-app navigation action
2. Ensure `ToolPart.tsx` supports desired header + expanded output format for that tool.
3. Validate live streaming of assistant text and tools.

## Safe editing checklist

- Do not duplicate icon logic; keep it in `toolPresentation.tsx`.
- For static tool copy/navigation changes, edit `StaticToolRow.tsx`.
- For expanded output changes, edit `ToolExpandedContent.tsx`; keep row lifecycle/header changes in `ToolPart.tsx`.
- After edits run:
  - `bun run type-check`
  - `bun run lint`
  - `bun run build`

## Quick map of files in this folder

- Text: `AssistantTextPart.tsx`, `UserTextPart.tsx`
- Tools: `ToolPart.tsx`, `ToolExpandedContent.tsx`, `useDeferredExpandedContent.ts`, `ToolPartDiffPreview.tsx`, `PlainDiffFallback.tsx`, `StaticToolRow.tsx`, `toolPresentation.tsx`, `toolRenderUtils.ts`, `ToolRevealOnMount.tsx`
- Reasoning: `ReasoningPart.tsx`
- Status/placeholders: `WorkingPlaceholder.tsx`, `SessionActiveSpinner.tsx`, `MigratingPart.tsx`, `BusyDots.tsx`
- Utility renderers: `VirtualizedCodeBlock.tsx`, `MinDurationShineText.tsx`
