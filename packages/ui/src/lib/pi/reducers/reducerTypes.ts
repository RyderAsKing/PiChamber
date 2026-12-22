import { CowMap } from '../cow-map';
import type { ExtensionPanel } from '../extension-blocks';
import type { PiBashExecution, PiComposerControl, PiExtensionDialogPayload } from '../protocol';
import type {
  PiAttachment,
  PiCompactionInfo,
  PiExtensionMessageRender,
  PiMessageFile,
  PiModelRef,
  PiRetryInfo,
  PiSessionLifecycleState,
  PiSessionId,
  PiThinkingLevel,
  PiToolCall,
  PiUsage,
} from '../types';
import type { PiExtensionSurfaceState } from './customSurfaceReducers';

/** Replaced, never changed in place, so readers can compare by reference. */
export interface PiReducerMessagePart {
  id: string;
  index: number;
  type: 'text' | 'thinking' | 'tool' | 'attachment' | 'file';
  /** Text content for text/thinking parts (assembled from deltas). */
  text: string;
  /** Set while the part is still accepting deltas. */
  streaming: boolean;
  tool?: PiToolCall;
  attachment?: PiAttachment;
  file?: PiMessageFile;
}

export interface PiReducerMessage {
  id: string;
  sessionId: PiSessionId;
  directory: string;
  role: 'user' | 'assistant' | 'extension';
  /** Extension rows only; see `PiMessage`. */
  customType?: string;
  data?: unknown;
  details?: unknown;
  render?: PiExtensionMessageRender;
  /** User message that owns this assistant turn. */
  parentId?: string;
  /** Created-at (ms epoch) the reducer keeps for ordering. */
  createdAt: number;
  /** Replies only: what produced them. */
  model?: PiModelRef;
  thinkingLevel?: PiThinkingLevel;
  /** Final assembled text/thinking for assistant messages. */
  text: string;
  thinking: string;
  durationMs?: number;
  /** True while the assistant message is still streaming. */
  streaming: boolean;
  /** Set when the assistant message ended in an interrupted/error state. */
  error?: { code: string; message?: string };
  usage?: PiUsage;
}

export type PiReducerPartMap = CowMap<PiReducerMessagePart>;

export const createReducerPartMap = (
  entries?: Iterable<readonly [string, PiReducerMessagePart]>,
): PiReducerPartMap => (entries ? CowMap.from(entries) : CowMap.empty());

/** Live-only fire-and-forget extension notification (`ctx.ui.notify`).
 *  Rendered inline in the chat where it arrived; never persisted. */
export interface PiExtensionNotice {
  id: string;
  message: string;
  level: 'info' | 'warning' | 'error';
  createdAt: number;
}

export interface PiExtensionEditorOp {
  text: string;
  mode: 'set' | 'paste';
  sequence: number;
}

export interface PiReducerSessionState {
  sessionId: PiSessionId;
  directory: string;
  /** Last sequence the reducer has accepted for this session. */
  lastSequence: number;
  lifecycle: PiSessionLifecycleState;
  /** Retry countdown/error context while `lifecycle` is `retry`. */
  retry?: PiRetryInfo;
  /** While busy: the extension command (`/name`) running without an agent
   *  turn. Messages queue instead of steering; Stop has nothing to stop. */
  runningCommand?: string;
  /** Set while this transcript was read from disk because the session's
   *  sandbox cannot start (`PiSessionDetailResponse.readOnly`): history
   *  only. `reason` is the server's reason code. A live detail replaces the
   *  whole session state, which clears it. */
  readOnly?: { reason?: string };
  /** Latest authoritative compaction progress or outcome. */
  compaction?: PiCompactionInfo;
  /** Active model/thinking the session is using. */
  model?: PiModelRef;
  thinking?: PiThinkingLevel;
  /** Sequence of the last `session.model` an extension command published
   *  (`source: 'extension'`): a newer choice than any unsent composer pick. */
  extensionModelSequence?: number;
  /** Whether the server has older projected messages before this resident page. */
  hasMoreBefore?: boolean;
  /** Opaque cursor for the next older page. */
  beforeCursor?: string;
  /** Messages by id. A live id may name the same message as its stored id. */
  messages: Map<string, PiReducerMessage>;
  /** Part order per message id. */
  partOrder: Map<string, string[]>;
  parts: PiReducerPartMap;
  /** Tool calls (toolCallId → messageId) so an end event can find its parent. */
  toolsByCallId: Map<string, string>;
  /** Assistant messages that still own live token or tool-continuation work. */
  streamingMessages: Set<string>;
  /**
   * Set by the local send path for a plain prompt while the new turn's
   * user message has not been echoed by the server yet. While the session's
   * latest user message id still equals `baselineUserMessageId`, the busy
   * state belongs to a turn whose user message has not arrived, so no
   * existing turn may present it as live work.
   */
  awaitingPromptEcho?: { baselineUserMessageId: string | null };
  /** Queue depths at the time of the last `session.queue` event. */
  queue: { steering: number; followUp: number };
  /** Live extension status texts (`ctx.ui.setStatus`). Key → text. */
  extensionStatuses: Map<string, string>;
  /** Composer controls extensions declared (`pichamber.control`), by id. */
  extensionControls?: Map<string, PiComposerControl>;
  /** Rail panels extensions declared (`pichamber.panel`), parsed, by id. */
  extensionPanels?: Map<string, ExtensionPanel>;
  /** Live extension widgets (`ctx.ui.setWidget`). Key → lines + placement. */
  extensionWidgets: Map<string, { lines: string[]; placement: 'aboveEditor' | 'belowEditor' }>;
  /** Blocking extension dialogs awaiting a user answer, in arrival order. */
  extensionDialogs: PiExtensionDialogPayload[];
  /** Bounded feed of live-only extension notifications, rendered inline. */
  extensionNotices: PiExtensionNotice[];
  /** Bounded feed of extension runtime errors. */
  extensionErrors: Array<{ id: string; source: string; event?: string; message: string; createdAt: number }>;
  /** Counts changes to the session tree, so its reader loads it again. */
  sessionTreeRevision?: number;
  /** Pending live standard-RPC editor operations, applied in order by the composer. */
  extensionEditorOps?: PiExtensionEditorOp[];
  /** Session-scoped standard-RPC window/tab title. */
  extensionTitle?: string;
  /** Live extension working message/visibility. */
  extensionWorking?: { message?: string; visible?: boolean };
  /** Whether the session daemon is tracking editor draft text for extensions. */
  extensionDraftTracked?: boolean;
  /** Open `ctx.ui.custom()` surfaces by id. Absent when none are open. */
  extensionSurfaces?: Map<string, PiExtensionSurfaceState>;
  /** User shell commands not yet recorded in the transcript, in start order.
   *  Absent when there are none. */
  bashExecutions?: PiBashExecution[];
  /**
   * Last message a part-level or structural write touched. Live-tail freeze
   * uses this instead of walking every historical part on each token.
   */
  lastMutatedMessageId?: string;
  lastMutationKind?: 'part' | 'structure';
}

export interface PiReducerState {
  bySession: Map<PiSessionId, PiReducerSessionState>;
  /** Last sequence per session id; `-1` means "no events yet". */
  lastSequence: Map<PiSessionId, number>;
}

export const createReducerState = (): PiReducerState => ({
  bySession: new Map(),
  lastSequence: new Map(),
});

export type PiProjectedMessagePart = Omit<PiReducerMessagePart, 'index'>;

export interface PiProjectedMessage extends Omit<PiReducerMessage, 'sessionId' | 'directory'> {
  parts: PiProjectedMessagePart[];
}

export interface PiProjectedSession extends Pick<
  PiReducerSessionState,
  'sessionId' | 'directory' | 'lifecycle' | 'model' | 'thinking' | 'queue'
> {
  messages: PiProjectedMessage[];
}
