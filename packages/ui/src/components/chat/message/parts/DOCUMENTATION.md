# Chat messages: how a turn is drawn

Read this before changing how messages, tool calls, or thinking look in chat.

## From transcript to rows

1. `lib/turns/projectTurnRecords.ts` groups messages into turns: a prompt, the
   replies to it, and the notices that arrived while it ran. Its activity
   (tools, thinking, and text written before the answer) is separated from the
   answer once, here.
2. `lib/turns/renderEntries.ts` places the rows before and after the last turn.
   `withLiveParts` puts the parts being streamed into that turn. When only text
   grew, every other message and the activity keep their identity, so nothing
   else redraws.
3. `MessageList.tsx` draws the rows: `components/TurnBlock.tsx` for a turn,
   `components/ExtensionRow.tsx` for an extension's own message.

A turn is drawn by:

| File | Draws |
|---|---|
| `message/UserMessage.tsx` | the prompt, its attachments and actions |
| `components/TurnWorkingHeader.tsx` | the line under it: what Pi is doing, then `Worked for 47s · 2 files read` |
| `components/TurnActivityRail.tsx` | the activity, in one list across all replies |
| `components/TurnAnswer.tsx`, `message/AssistantMessage.tsx` | the answer, its error, footer and actions |
| `components/TurnPluginArtifacts.tsx` | pages and cards a plugin shows beside the answer |

The body of a reply never holds tools or thinking. With Settings → Chat →
"Show all agent responses", `revealedPartIds` names the earlier text that the
body shows as well; the rail and its counts stay the same.

Text that a tool or thinking follows is progress while the turn can go on. When
the turn ends there, that text is its answer: the projection names it in
`foldedReplyPartId`, and `TurnBlock.tsx` moves it from the rail to the body
(`lib/turns/settleTurnReply.ts`) once the turn is not working, retrying, or
waiting for the connection. The projection cannot decide this, because every
message of a working turn is complete while a tool runs.

The rail is open while the turn works, also while Pi writes. The projection
already picks that text as the summary, but the pick can change until the turn
ends, so closing on it would close and open the rail with every line said
between tools. It closes once, when the turn ends on its answer
(`components/turnActivityDisclosure.ts`), unless the person opened or closed it.
A turn that ended on a tool or an error leaves it open.

The chat keeps the reader's place while the rail closes (`closeAbove` in
`hooks/useChatAutoFollow.ts`). A reader at the end stays at the end. For one who
scrolled up, the answer stays where they see it, and the rail stays open when
that cannot be: the answer is out of view or not drawn, or the chat is scrolled
by less than the rail's height. It is asked once, so scrolling down to the
answer later does not close the rail.

## Tools

`lib/chat/tools.ts` is the one place that knows Pi's tools: their titles, icons,
status phrases, and which input tells one call from another. An extension's
tool goes by its name. To change a title or description, edit that table.

- `ReadToolRow.tsx`: a `read` call. It has nothing to open, so pressing it opens
  the file, or the skill in Settings when Pi marked the read as one
  (`metadata.pichamber.skill`).
- `ToolPart.tsx`: every other call, as a row that opens. The row owns the header,
  timer, and disclosure; `ToolExpandedContent.tsx` owns what opens.
- `ToolPartDiffPreview.tsx`: the only file here that may import `@pierre/diffs`.
  It loads on the first open diff, with `PlainDiffFallback.tsx` in its place
  until then and after a failure.
- `extension/`: rows an extension draws itself. Its lines, page or panel replace
  the generic input and output.

Rules:

- Rows never open by themselves, and stay as the person left them.
- Closed rows mount no input or output. Long settled output is left out of the
  transcript (`state.deferredBody`) and read from the session when opened.
- Running shell output shows the last 16 lines as plain text and follows new
  output until the person scrolls up. Settled output loses its terminal codes and
  is highlighted once.
- The rail mounts the newest 40 calls. A rail that was opened stays mounted when
  closed, so opening it again replays nothing.
- A row that grows or shrinks says so through `contentChangeContext.ts`, which
  keeps the end of the chat in view.

## Thinking

`ReasoningPart.tsx` is one line, with the newest thought while Pi thinks, that
opens to all of it. While it streams, the open block shows the last 40 lines as
plain text and scrolls inside itself; it becomes Markdown when it settles.

## Whether the last turn is working

`lib/turns/assistantWorkingState.ts` decides, from the reducer's live state and
never from stored messages: the turn holds the reply being written, or the
session works and no newer prompt is on its way. While the connection is not
verified, the header says `Reconnecting · last seen working`, with no timer and
no `Worked for`, and the footer waits. Counts and the footer appear only when
the turn has settled. The footer fades in only on a turn that settles in view.

The line's counts come from `lib/turns/summarizeTurnActivity.ts`: each file
once, and one sub-agent per child a `subagent` call starts.

## Long sessions

Settled turns before the last two are folded behind **Load older history**. A
settled turn with more than 32 answers shows the newest 32, with **Load earlier
response** for the rest. The live turn is always whole.

## Safety

Raw HTML in a message is shown as text, and rendered Markdown is sanitized, so a
message cannot add active elements or styles to the app.

## Extension messages

`extension/ExtensionNoteRow.tsx` shows `registerMessageRenderer` lines in mono,
tidied by `tidyMessageRender` (`lib/pi/extension-ui.ts`): the terminal box, its
padding, and key hints go, and prose wraps. Lines that only repeat the message
text give way to it. The longer form is behind Show more, the text and `details`
behind Raw. Text laid out for a terminal (`lib/pi/terminal-report.ts`) reads
through `extension/TerminalReport.tsx`. `pichamber.*` cards have their own
renderers.
