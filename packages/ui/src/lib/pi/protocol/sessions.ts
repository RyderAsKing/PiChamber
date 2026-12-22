/** Sessions as the API lists and reads them, what they are doing right now, and the calls that act on one. */

import type {
  PiAttachment,
  PiCompactionInfo,
  PiMessage,
  PiMessageFile,
  PiModelRef,
  PiRetryInfo,
  PiSession,
  PiSessionId,
  PiSessionLifecycleState,
  PiThinkingLevel,
  PiToolCall,
} from '../types';
import type {
  PiComposerControl,
  PiExtensionDialogPayload,
  PiExtensionPanelPayload,
  PiExtensionSurfaceSnapshot,
} from './extensions';

// ---------------------------------------------------------------------------
// What a session is doing now
// ---------------------------------------------------------------------------

/** Facts about the running turn. */
export interface PiRunInfo {
  /** The extension command (`/name`) a busy session runs without an agent
   *  turn. New messages queue until it returns; there is nothing to steer. */
  command?: string;
  /** Server authoritative run start. Present only while busy or retrying. */
  runStartedAt?: number;
  /** Server wall clock when this was sampled, to correct for the device's own. */
  serverNow?: number;
}

/**
 * A session's live state, the same in a snapshot event and a session read.
 * Each list is the whole set, even when empty; an absent one means the
 * server did not say, which never clears what the client has.
 */
export interface PiSessionLiveState extends PiRunInfo {
  lifecycle: PiSessionLifecycleState;
  /** True while the daemon still has an in-flight assistant turn. */
  isStreaming: boolean;
  retry?: PiRetryInfo;
  /** Latest active or completed compaction. */
  compaction?: PiCompactionInfo;
  extensionStatuses?: Array<{ key: string; text: string }>;
  extensionControls?: PiComposerControl[];
  extensionPanels?: PiExtensionPanelPayload[];
  extensionWidgets?: Array<{ key: string; lines: string[]; placement?: 'aboveEditor' | 'belowEditor' }>;
  /** Blocking dialogs that wait for an answer. */
  extensionDialogs?: PiExtensionDialogPayload[];
  /** Window/tab title set by an extension. */
  extensionTitle?: string;
  extensionWorking?: { message?: string; visible?: boolean };
  /** Whether the daemon tracks the composer's draft text for extensions. */
  extensionDraftTracked?: boolean;
  /** Open `ctx.ui.custom()` surfaces with their current frames; absent means none. */
  extensionSurfaces?: PiExtensionSurfaceSnapshot[];
  inputState?: PiSessionInputState;
  /** User shell commands not yet recorded in the transcript. */
  bashExecutions?: PiBashExecution[];
}

/** The reconnect baseline: deltas resume after its `lastSequence`. */
export interface PiSessionSnapshot extends PiSessionLiveState {
  sessionId: PiSessionId;
  directory: string;
  /** Newest event the daemon had published for this session. */
  lastSequence: number;
  queue?: { steering: number; followUp: number };
  model?: PiModelRef;
  thinking?: PiThinkingLevel;
  /** See `PiSession.extensionModelSequence`. */
  extensionModelSequence?: number;
  /** The daemon could not replay from the client's cursor (the replay window
   *  passed, or it restarted): the client must read its sessions and lists
   *  again instead of assuming the replay covers the gap. */
  resync?: boolean;
}

// ---------------------------------------------------------------------------
// Lists and reads
// ---------------------------------------------------------------------------

/**
 * Which daemon answered. `streamEpoch` is its opaque stream-lifetime id: a
 * value different from the client's established epoch means the answer
 * predates a daemon restart and must not be committed. `stream` names the
 * project daemon the epoch and sequences belong to; absent for the main one.
 */
export interface PiStreamOrigin {
  stream?: string;
  streamEpoch?: string;
}

/**
 * Lifecycle of a runtime resident in the connected daemon, sampled while the
 * list was built. Absent means unknown (not resident here, another daemon, or
 * an older server), never idle.
 */
export interface PiSessionListLiveStatus extends PiRunInfo {
  lifecycle: 'idle' | 'busy' | 'retry';
  /** Daemon event sequence at sampling time. An accepted lifecycle-bearing
   *  event for the same session with a higher sequence is newer than this
   *  observation; content deltas are not. */
  sequence: number;
  retry?: PiRetryInfo;
}

/**
 * A row's own `stream`/`streamEpoch` are set when `live`/`inputState` came
 * from another daemon than the one that produced the list; there, `'main'`
 * names the main daemon.
 */
export interface PiSessionListItem extends PiStreamOrigin {
  session: PiSession;
  /** Last message preview for sidebar display. */
  preview?: string;
  /** Last message timestamp. */
  updatedAt: number;
  live?: PiSessionListLiveStatus;
  /** Sampled with the same daemon sequence as `live`. */
  inputState?: PiSessionInputState & { sequence: number };
}

export interface PiSessionListResponse extends PiStreamOrigin {
  sessions: PiSessionListItem[];
  /** Engine ids whose listing failed for this directory. The listing is
   *  partial and must not be treated as authoritative for those engines' rows. */
  incompleteEngines?: string[];
}

/** `GET /api/pi/engines`: the registered non-Pi session engines and the
 *  commands each implements. Empty when there are none. */
export interface PiEngineListResponse {
  engines: Array<{ id: string; label: string; commands: string[] }>;
}

export interface PiSessionCreateInput {
  parentId?: PiSessionId;
  title?: string;
  cwd: string;
  model?: PiModelRef;
  thinking?: PiThinkingLevel;
  /** Non-Pi session engine id (`'pi'` forces the built-in runtime). */
  engine?: string;
  /**
   * Start a draft session: a runtime for a new-session draft, before anything
   * is sent, so its extensions can declare composer controls. It is not
   * listed and its events carry `draft: true`. No title or parent.
   */
  draft?: boolean;
  /**
   * Adopt this draft session as the new session, keeping what its controls
   * did. When the draft is gone the daemon creates a session as usual.
   */
  draftSessionId?: PiSessionId;
}

/** One page of a session's messages, newest page first. */
interface PiMessagePage {
  session: PiSession;
  messages: PiMessageView[];
  /** True when older messages remain before this page. */
  hasMoreBefore?: boolean;
  /** Opaque cursor for the page before this one. */
  beforeCursor?: string;
  lastSequence: number;
}

export interface PiSessionDetailResponse extends PiMessagePage, PiSessionLiveState, PiStreamOrigin {
  /** Set when the server read this detail from the transcript on disk
   *  because the session's sandboxed project cannot run its daemon: history
   *  only, with `stream` but no `streamEpoch`, `lastSequence` -1, and no
   *  live or input state. Sends still fail with `SANDBOX_UNAVAILABLE`. */
  readOnly?: true;
  /** With `readOnly`: why the sandbox cannot run, as a stable reason code
   *  (see `sandboxReasonText`). */
  readOnlyReason?: string;
}

export interface PiSessionNavigateResponse extends PiSessionDetailResponse {
  navigation: {
    targetEntryId: string;
    previousLeafId: string | null;
    newLeafId: string | null;
    editorText?: string;
  };
}

/** A history page: its `lastSequence` does not cover the events in between. */
export interface PiSessionMessagesResponse extends PiMessagePage {
  hasMoreBefore: boolean;
  /** Server wall clock sampled for the timestamps in this page. */
  serverNow?: number;
}

export interface PiMessageView {
  message: PiMessage;
  parts: PiSessionMessagePart[];
}

interface PiPartBase {
  id: string;
  index: number;
}

export type PiFilePart = PiPartBase & PiMessageFile & { type: 'file' };

export type PiSessionMessagePart =
  | PiPartBase & { type: 'text' | 'thinking'; text: string }
  | PiPartBase & PiToolCall & { type: 'tool' }
  | PiPartBase & { type: 'attachment'; attachment: PiAttachment }
  | PiFilePart;

// ---------------------------------------------------------------------------
// Pending input ("sessions needing input")
//
// A session is "needing input" while the daemon holds an open blocking
// request for it (extension `select`/`confirm`/`input`/`editor`/`form`
// dialogs and their engine-reported equivalents). The daemon derives one
// summary per session and publishes `session.input` whenever it changes.
// ---------------------------------------------------------------------------

/**
 * Derived per-session pending-input summary. `null` means authoritatively
 * nothing is pending; an absent field (older server or malformed value)
 * means unknown and must keep the current value, never clear it.
 */
export interface PiPendingInputSummary {
  /** Open request count, clamped to 1..99. */
  count: number;
  /** What the oldest one waits for. Unknown kinds normalize to `'input'` server-side. */
  kind: 'input' | 'approval';
  /** Epoch ms of the oldest open request; drives oldest-first ordering. */
  since: number;
}

interface PiSessionInputState {
  pending: PiPendingInputSummary | null;
}

/** `GET /api/pi/sessions/pending-input` response: every session with
 *  something pending across all directories. Errors are HTTP errors, never
 *  an empty success; older servers return 404. */
export interface PiPendingInputListResponse {
  sessions: Array<{
    sessionId: PiSessionId;
    directory: string;
    pending: PiPendingInputSummary;
    /** Project daemon stream that numbers this entry; absent for the main
     *  daemon. Its position is `streams[stream]`. */
    stream?: string;
  }>;
  /** Main daemon event sequence at sampling time; gates per-session adoption
   *  of entries without `stream`. Absent only when the main daemon failed to
   *  answer (then `incomplete` is set). */
  sequence?: number;
  /** Opaque stream-lifetime id of the main daemon. */
  streamEpoch?: string;
  /** Sampling cursor of each project daemon that answered, keyed by the
   *  `stream` its entries carry. */
  streams?: Record<string, { sequence: number; streamEpoch?: string }>;
  /** Set when some session daemon failed to answer: the listed entries are
   *  real, but a session missing from the list may still be pending. */
  incomplete?: true;
}

/** A malformed summary is unknown, never empty: keep the current value. */
export const isValidPendingInputSummary = (value: unknown): value is PiPendingInputSummary => {
  if (!value || typeof value !== 'object') return false;
  const { count, kind, since } = value as { count?: unknown; kind?: unknown; since?: unknown };
  return Number.isSafeInteger(count) && (count as number) >= 1 && (count as number) <= 99
    && (kind === 'input' || kind === 'approval')
    && Number.isFinite(since) && (since as number) > 0;
};

const isFilled = (value: unknown): boolean => typeof value === 'string' && value.length > 0;

export const isValidPendingInputList = (value: unknown): value is PiPendingInputListResponse => {
  if (!value || typeof value !== 'object') return false;
  const { sessions, sequence, incomplete } = value as Partial<Record<keyof PiPendingInputListResponse, unknown>>;
  // The main daemon's position is absent only when it failed to answer, and
  // then the list says so. Project daemon positions are checked per stream
  // where they are used.
  const hasPosition = sequence === undefined
    ? incomplete === true
    : Number.isSafeInteger(sequence) && (sequence as number) >= 0;
  return hasPosition && Array.isArray(sessions) && sessions.every((entry) => (
    isFilled(entry?.sessionId) && isFilled(entry.directory) && isValidPendingInputSummary(entry.pending)
  ));
};

// ---------------------------------------------------------------------------
// Session operations
// ---------------------------------------------------------------------------

export interface PiPromptInput {
  sessionId: PiSessionId;
  text: string;
  /** Optional client-generated message id so SSE can reconcile in place. */
  messageId?: string;
  /** Model override for the new turn. */
  model?: PiModelRef;
  /** Thinking override for the new turn. */
  thinking?: PiThinkingLevel;
  /** Server-side attachments the user has already uploaded. */
  attachments?: Array<{ id: string }>;
  /**
   * Stable client-generated send intent id. The full identity is
   * `kind + sessionId + operationId + streamEpoch`; the daemon claims it
   * before Pi activation so a lost reply can be recovered through the exact
   * read-only send-receipt lookup without replay across daemon lifetimes.
   */
  operationId?: string;
  /**
   * This tab's id (`getTabClientId`). A `custom()` surface this input opens
   * is drawn at the size this tab reports for the session's surfaces.
   */
  clientId?: string;
}

export interface PiPromptResult {
  accepted: true;
  /** The id the daemon assigned to the user message. */
  messageId: string;
  /** Present when the daemon deduplicated an identical retry. */
  deduplicated?: true;
}

/** Send kind for the epoch-bound receipt identity. */
export type PiSendKind = 'prompt' | 'steer' | 'followUp';

/** Exact read-only receipt lookup identity. Never invokes Pi. */
export interface PiSendReceiptInput {
  sessionId: PiSessionId;
  kind: PiSendKind;
  operationId: string;
  /** Epoch captured for the original send. Omit only when no exact identity
   * is available; the daemon then returns `unknown`. */
  streamEpoch?: string;
}

/**
 * Exact receipt outcome:
 * - `accepted` carries the original acceptance receipt.
 * - `pending` means the claim is still being accepted.
 * - `expired` means the retention window is gone; the outcome is unknown.
 * - `unknown` means never seen (or rejected before Pi ran).
 * Only `accepted` proves the send executed. Never replay on the others.
 */
export type PiSendReceiptResult =
  | { status: 'accepted'; receipt: PiPromptResult }
  | { status: 'pending' }
  | { status: 'expired' }
  | { status: 'unknown' };

/** A user shell command (`!cmd`, or `!!cmd` with `excludeFromContext`). */
export interface PiBashInput {
  sessionId: PiSessionId;
  command: string;
  /** `!!`: run and record the command, but never send it to the model. */
  excludeFromContext?: boolean;
  /** This tab: custom() surfaces the command opens are drawn at its size. */
  clientId?: string;
}

/** Reserved extension custom type for recorded user shell commands. */
export const PI_BASH_CUSTOM_TYPE = 'pichamber.bash' as const;

/** Output kept for a live command and for recorded transcript rows. */
export const PI_BASH_OUTPUT_MAX_CHARS = 64 * 1024;

/** Recorded user shell command details (`pichamber.bash` transcript rows). */
export interface PiBashRecordedDetails {
  command: string;
  /** Tail of the output; `truncated` means Pi kept only the last 50 KB. */
  output: string;
  exitCode?: number;
  cancelled?: boolean;
  truncated?: boolean;
  excludeFromContext?: boolean;
  /** Server-local file holding the full output when truncated. */
  fullOutputPath?: string;
}

/**
 * A user shell command that has not been recorded in the transcript yet.
 * `completed`/`cancelled` executions wait for Pi to record them, which Pi
 * defers until the running agent turn ends. `failed` never records.
 */
export interface PiBashExecution {
  id: string;
  command: string;
  phase: 'running' | 'completed' | 'cancelled' | 'failed';
  startedAt: number;
  excludeFromContext?: boolean;
  completedAt?: number;
  exitCode?: number;
  truncated?: boolean;
  fullOutputPath?: string;
  /** Live output tail, capped at `PI_BASH_OUTPUT_MAX_CHARS`. */
  output?: string;
  error?: string;
}

export interface PiCompactInput {
  sessionId: PiSessionId;
  /** Optional instructions for the compaction summary. */
  customInstructions?: string;
  /** Optional model override for the compacting turn. */
  model?: PiModelRef;
  thinking?: PiThinkingLevel;
}

/**
 * PiChamber-only sidebar shelf state for one session (`GET /api/pi/session-shelf`).
 * `snoozedUntil` hides it until that time (ms epoch). A send to the session
 * clears the entry on the server.
 */
export interface PiSessionShelfEntry {
  snoozedUntil?: number;
  snoozedAt?: number;
}

export interface PiSessionShelfResponse {
  sessions: Record<PiSessionId, PiSessionShelfEntry>;
}

/** Omitted fields are left alone; `null` clears them. */
export interface PiSessionShelfInput {
  sessionId: PiSessionId;
  snoozedUntil?: number | null;
}

const isPositiveTimestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export const isValidSessionShelfEntry = (value: unknown): value is PiSessionShelfEntry => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  if (entry.snoozedUntil !== undefined && (!isPositiveTimestamp(entry.snoozedUntil) || !isPositiveTimestamp(entry.snoozedAt))) return false;
  return true;
};

export const isValidSessionShelfResponse = (value: unknown): value is PiSessionShelfResponse => {
  if (!value || typeof value !== 'object') return false;
  const sessions = (value as { sessions?: unknown }).sessions;
  if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions)) return false;
  return Object.values(sessions).every(isValidSessionShelfEntry);
};

export interface PiSessionTreeNode {
  /** Pi history entry identity accepted by `sessions.navigate`. */
  entryId: string;
  parentId: string | null;
  title?: string;
  /** Latest Pi label/bookmark attached to this history entry. */
  label?: string;
  labelTimestamp?: string;
  updatedAt: number;
  children: PiSessionTreeNode[];
}

export interface PiSessionTreeResponse {
  rootId: PiSessionId;
  nodes: PiSessionTreeNode[];
}
