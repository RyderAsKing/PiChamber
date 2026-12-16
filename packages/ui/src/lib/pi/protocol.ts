/**
 * Pi IPC event and command protocol — public /api/pi/ envelope shapes.
 *
 * The browser talks to the PiChamber server, never to the private daemon.
 * The server proxies browser requests onto the daemon's private IPC. The
 * shapes here are the public contract for the `/api/pi/` namespace; the
 * daemon module owns the matching private protocol.
 *
 * The protocol guarantees:
 *
 * - Every session event has a monotonically increasing global `sequence`.
 * - `session.snapshot` is the reconnect baseline; it carries `lastSequence`.
 * - Errors are stable codes, never empty success or fabricated idle state.
 * - No credentials, pairing secrets, bearer tokens, or attachment bytes are
 *   ever returned through this protocol.
 *
 * These shapes are intentionally typed as discriminated unions so the
 * consumer can switch on `event` or `command` and trust the payload.
 */

import type {
  PiAttachment,
  PiAssistantMessage,
  PiCompactionInfo,
  PiExtensionMessageRender,
  PiModel,
  PiModelRef,
  PiProvider,
  PiResource,
  PiRetryInfo,
  PiSession,
  PiSessionId,
  PiSessionLifecycleState,
  PiSessionSnapshot,
  PiThinkingLevel,
  PiUsage,
  PiUserMessage,
} from './types';

/** Public PiChamber protocol version. Bumped in lockstep with the daemon. */
export const PI_PUBLIC_PROTOCOL_VERSION = 1 as const;

/** Capability advertised by runtimes whose event stream carries a
 *  restart-safe `streamEpoch` (an opaque random stream-lifetime id that
 *  regenerates on every daemon process start). Clients must verify this
 *  capability and fail visibly when it is absent: without it a daemon
 *  restart silently resets the sequence space under live cursors. */
export const PI_STREAM_EPOCH_CAPABILITY = 'events.streamEpoch' as const;

/** Stable, non-secret error codes returned by the Pi runtime. */
export type PiErrorCode =
  | 'DAEMON_UNAVAILABLE'
  | 'DAEMON_AUTH_FAILED'
  | 'DAEMON_REQUEST_FAILED'
  | 'DAEMON_TIMEOUT'
  /** The server's session daemon is still on its first start. Transient:
   *  the health route answers it at once instead of waiting for the start. */
  | 'DAEMON_STARTING'
  | 'DAEMON_PROTOCOL_MISMATCH'
  | 'INVALID_ARGUMENT'
  | 'INVALID_SESSION'
  | 'SESSION_CREATE_CANCELLED'
  | 'INVALID_PROMPT'
  | 'SESSION_BUSY'
  | 'STALE_STREAM_EPOCH'
  | 'OPERATION_PAYLOAD_MISMATCH'
  | 'OPERATION_EXPIRED'
  | 'SESSION_NOT_RUNNING'
  | 'INVALID_MODEL'
  | 'SESSION_INTERRUPTED'
  | 'SESSION_TREE_NOT_FOUND'
  | 'PROVIDER_NOT_FOUND'
  | 'PROVIDER_AUTH_REQUIRED'
  | 'PROJECT_UNTRUSTED'
  | 'PI_SETTINGS_INVALID'
  | 'PI_MODEL_CONFIG_INVALID'
  | 'RESOURCE_NOT_FOUND'
  | 'ATTACHMENT_FAILED'
  | 'ATTACHMENT_TOO_LARGE'
  | 'ATTACHMENT_MISSING'
  | 'DAEMON_ENDPOINT_UNVERIFIED'
  | 'DAEMON_CREDENTIAL_UNAVAILABLE'
  | 'DAEMON_OWNERSHIP_MISMATCH'
  | 'DAEMON_PROFILE_IN_USE'
  | 'DAEMON_LOCK_UNAVAILABLE'
  | 'DAEMON_LOCK_TIMEOUT'
  | 'MALFORMED_DAEMON_RESPONSE'
  | 'DAEMON_RESPONSE_TOO_LARGE'
  | 'MALFORMED_SESSION_JSONL'
  | 'SESSION_JSONL_UNREADABLE'
  | 'SESSION_IN_USE'
  | 'SESSION_LEASE_UNAVAILABLE'
  | 'ENGINE_UNSUPPORTED_OPERATION'
  | 'RUNTIME_DISPOSAL_FAILED'
  | 'ARCHIVE_METADATA_INVALID'
  | 'ASSISTANT_ERROR'
  | 'SANDBOX_UNAVAILABLE'
  | 'INVALID_SANDBOX_SETTING'
  | 'PROJECT_NOT_FOUND';

/** A stable error object returned in response and event payloads. */
export interface PiError {
  code: PiErrorCode;
  message?: string;
  /** Why, for `SANDBOX_UNAVAILABLE`: a launcher reason code such as
   *  `NOT_INSTALLED` or `NO_LANDLOCK`. */
  reason?: string;
  /** For `INVALID_SANDBOX_PROFILE`: what is wrong with the profile text. */
  messages?: string[];
}

// ---------------------------------------------------------------------------
// Runtime health
// ---------------------------------------------------------------------------

/** `GET /api/pi/runtime` response. */
export interface PiRuntimeHealth {
  protocolVersion: number;
  state: 'ready' | 'unavailable';
  /** Capability names the daemon currently advertises. */
  capabilities: string[];
  /** Opaque stream-lifetime id of the live daemon process. Present when the
   *  daemon advertises `events.streamEpoch`; regenerates on every restart. */
  streamEpoch?: string;
  /** Set when `state === 'unavailable'`. */
  error?: PiError;
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

export interface PiProject {
  directory: string;
  selected: boolean;
}

export interface PiProjectListResponse {
  projects: PiProject[];
}

export interface PiProjectSelectResponse {
  directory: string;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/**
 * Lifecycle of a runtime resident in the connected daemon, sampled while the
 * list was built. Absent means unknown (not resident here, another daemon, or
 * an older server), never idle.
 */
export interface PiSessionListLiveStatus {
  lifecycle: 'idle' | 'busy' | 'retry';
  /** Daemon event sequence at sampling time. An accepted lifecycle-bearing
   *  event for the same session with a higher sequence is newer than this
   *  observation; content deltas are not. */
  sequence: number;
  retry?: PiRetryInfo;
  /** The extension command (`/name`) a busy session is running without an agent turn. New messages queue until it returns; there is nothing to steer. */
  command?: string;
  /** Server authoritative run start. Present only while busy/retry. */
  runStartedAt?: number;
  /** Server wall clock at sampling time. */
  serverNow?: number;
}

export interface PiSessionListItem {
  session: PiSession;
  /** Last message preview for sidebar display. */
  preview?: string;
  /** Last message timestamp. */
  updatedAt: number;
  /** Live lifecycle when the session is resident in the connected daemon. */
  live?: PiSessionListLiveStatus;
  /** Pending-input state sampled with the same daemon sequence as `live`.
   *  Absent means unknown (older server), never authoritatively empty. */
  inputState?: PiSessionListInputState;
  /** Set when `live`/`inputState` came from a daemon other than the one that
   *  produced the list (a draining daemon, or a project daemon's residents
   *  in the all-sessions list): that daemon's stream (`'main'` for the main
   *  daemon) and stream epoch, whose sequence space the values belong to. */
  stream?: string;
  streamEpoch?: string;
}

export interface PiSessionListResponse {
  sessions: PiSessionListItem[];
  /** Optional cursor for paginated loading. */
  nextCursor?: string | null;
  /** Engine ids whose listing failed for this directory. The listing is
   *  partial and must not be treated as authoritative for those engines' rows. */
  incompleteEngines?: string[];
  /** Opaque stream-lifetime id of the daemon that produced this response.
   *  A value different from the client's established epoch means the
   *  response predates a daemon restart and must not be committed. */
  streamEpoch?: string;
  /** Opaque id of the project daemon stream `streamEpoch` belongs to. Absent
   *  for the main daemon. See `PiEventEnvelope.stream`. */
  stream?: string;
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

/** A registered non-Pi session engine and the commands it implements. */
export interface PiEngineInfo {
  id: string;
  label: string;
  commands: string[];
}

/** `GET /api/pi/engines` response. Empty when no engines are registered. */
export interface PiEngineListResponse {
  engines: PiEngineInfo[];
}

export interface PiSessionDetailResponse extends Pick<
  PiSessionSnapshot,
  | 'extensionStatuses'
  | 'extensionControls'
  | 'extensionPanels'
  | 'extensionWidgets'
  | 'extensionDialogs'
  | 'extensionTitle'
  | 'extensionWorking'
  | 'extensionDraftTracked'
  | 'extensionSurfaces'
  | 'inputState'
  | 'bashExecutions'
> {
  session: PiSession;
  messages: PiMessageView[];
  /** Opaque id of the project daemon stream this detail's `streamEpoch` and
   *  `lastSequence` belong to. Absent for the main daemon. */
  stream?: string;
  /** True when older projected messages remain before this response page. */
  hasMoreBefore?: boolean;
  /** Opaque cursor accepted by the older-message endpoint. */
  beforeCursor?: string;
  /** Last sequence number the daemon has published for this session. */
  lastSequence: number;
  /** True while the daemon still has an in-flight assistant turn. */
  isStreaming: boolean;
  /** Authoritative lifecycle at getSession time. Idle is not proof the stream is dead. */
  lifecycle: PiSessionLifecycleState;
  /** Set when the server read this detail from the transcript on disk
   *  because the session's sandboxed project cannot run its daemon: history
   *  only, with `stream` but no `streamEpoch`, `lastSequence` -1, and no
   *  live or input state. Sends still fail with `SANDBOX_UNAVAILABLE`. */
  readOnly?: true;
  /** With `readOnly`: why the sandbox cannot run, as a stable reason code
   *  (see `sandboxReasonText`). */
  readOnlyReason?: string;
  /** Retry countdown/error context while `lifecycle` is `retry`. */
  retry?: PiRetryInfo;
  /** Latest active or completed compaction state. */
  compaction?: PiCompactionInfo;
  /** The extension command (`/name`) a busy session is running without an agent turn. New messages queue until it returns; there is nothing to steer. */
  command?: string;
  /** Server authoritative run start for an active turn. Present only while busy/retry. */
  runStartedAt?: number;
  /** Server wall clock at the time the response was generated. */
  serverNow?: number;
  /** Opaque stream-lifetime id of the daemon that produced this response.
   *  A value different from the client's established epoch means the
   *  response predates a daemon restart and must not be committed. */
  streamEpoch?: string;
}

/** Metadata returned after a successful tree navigation. */
export interface PiNavigationMeta {
  targetEntryId: string;
  previousLeafId: string | null;
  newLeafId: string | null;
  editorText?: string;
}

export interface PiSessionNavigateResponse extends PiSessionDetailResponse {
  navigation: PiNavigationMeta;
}

export interface PiSessionMessagesResponse {
  session: PiSession;
  messages: PiMessageView[];
  hasMoreBefore: boolean;
  beforeCursor?: string;
  /** Observation time only. A history page does not cover intervening events. */
  lastSequence: number;
  /** Server wall clock sampled for the timestamps in this page. */
  serverNow?: number;
}

/** A message view returned by the API, including part data. */
export interface PiMessageView {
  message: PiUserMessage | PiAssistantMessage;
  parts: PiSessionMessagePart[];
}

export type PiSessionMessagePart =
  | {
      type: 'text';
      id: string;
      index: number;
      text: string;
    }
  | {
      type: 'thinking';
      id: string;
      index: number;
      text: string;
    }
  | {
      type: 'tool';
      id: string;
      index: number;
      toolCallId: string;
      name: string;
      input?: unknown;
      output?: unknown;
      render?: PiToolRender;
      isError?: boolean;
      state: 'pending' | 'running' | 'completed' | 'error' | 'cancelled';
      startedAt?: number;
      endedAt?: number;
    }
  | {
      type: 'attachment';
      id: string;
      index: number;
      attachment: PiAttachment;
    }
  | {
      type: 'file';
      id: string;
      index: number;
      mime?: string;
      filename?: string;
      url?: string;
    };

// ---------------------------------------------------------------------------
// Pending input ("sessions needing input")
//
// A session is "needing input" while the daemon holds an open blocking
// request for it (extension `select`/`confirm`/`input`/`editor`/`form`
// dialogs and their engine-reported equivalents). The daemon derives one
// summary per session and publishes `session.input` whenever it changes.
// ---------------------------------------------------------------------------

/** What the oldest open request is waiting for. Unknown kinds normalize to `'input'` server-side. */
export type PiPendingInputKind = 'input' | 'approval';

/**
 * Derived per-session pending-input summary. `null` means authoritatively
 * nothing is pending; an absent field (older server or malformed value)
 * means unknown and must keep the current value, never clear it.
 */
export interface PiPendingInputSummary {
  /** Open request count, clamped to 1..99. */
  count: number;
  kind: PiPendingInputKind;
  /** Epoch ms of the oldest open request; drives oldest-first ordering. */
  since: number;
}

/** Pending-input state without a sequence (snapshots and details). */
export interface PiSessionInputState {
  pending: PiPendingInputSummary | null;
}

/** Pending-input state on a list row, sampled with the same daemon sequence as `live`. */
export interface PiSessionListInputState extends PiSessionInputState {
  sequence: number;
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

/** Validate a pending-input summary. Malformed values are unknown (never
 *  empty): callers must keep the current value instead of adopting them. */
export const isValidPendingInputSummary = (value: unknown): value is PiPendingInputSummary => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as { count?: unknown; kind?: unknown; since?: unknown };
  return (
    Number.isSafeInteger(candidate.count)
    && (candidate.count as number) >= 1
    && (candidate.count as number) <= 99
    && (candidate.kind === 'input' || candidate.kind === 'approval')
    && typeof candidate.since === 'number'
    && Number.isFinite(candidate.since)
    && (candidate.since as number) > 0
  );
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

export interface PiAbortInput {
  sessionId: PiSessionId;
}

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

export interface PiSetModelInput {
  sessionId: PiSessionId;
  model: PiModelRef;
}

export interface PiSetThinkingInput {
  sessionId: PiSessionId;
  thinking: PiThinkingLevel;
}

export interface PiCompactInput {
  sessionId: PiSessionId;
  /** Optional instructions for the compaction summary. */
  customInstructions?: string;
  /** Optional model override for the compacting turn. */
  model?: PiModelRef;
  thinking?: PiThinkingLevel;
}

export interface PiForkInput {
  sessionId: PiSessionId;
  messageId?: string;
  cwd?: string;
}

export interface PiCloneInput {
  sessionId: PiSessionId;
  cwd?: string;
}

export interface PiRenameInput {
  sessionId: PiSessionId;
  title: string;
}

export interface PiGenerateTitleInput {
  sessionId: PiSessionId;
  /** The session's own folder; omitted means the connected server decides. */
  directory?: string;
}

/** The title a regeneration wrote and persisted. */
export interface PiGenerateTitleResponse {
  title: string;
}

export interface PiDeleteInput {
  sessionId: PiSessionId;
  /** When true, do not throw on missing sessions. */
  ignoreMissing?: boolean;
}

export interface PiArchiveInput {
  sessionId: PiSessionId;
  /** When true, archive; when false, unarchive (PiChamber-only metadata). */
  archived: boolean;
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

// ---------------------------------------------------------------------------
// Project sandboxes (`/api/pi/sandbox/*`). Host-local: the setting lives in
// this server's runtime state and never travels with portable settings.
// ---------------------------------------------------------------------------

export type PiSandboxMode = 'off' | 'nono';
/** A project's own choice: `default` follows the server's sandbox default. */
export type PiProjectSandboxChoice = 'default' | PiSandboxMode;

/** Something a sandbox cannot enforce on the server machine.
 *  `UNIX_SOCKETS`: Unix sockets are not mediated (nono on WSL2).
 *  `PROXY_PORT`: the proxy's port is open to every host (nono on WSL2). */
export type PiSandboxLimit = string;

/** The server's sandbox default (`GET`/`PUT /api/pi/sandbox/defaults`):
 *  whether projects that follow it are sandboxed, and hosts every sandboxed
 *  project may reach on top of its own. `invalid` means the stored default
 *  is unreadable, so projects that follow it fail closed. `acceptedLimits`
 *  are the host limits the owner accepted. */
export interface PiSandboxDefaults {
  mode: PiSandboxMode;
  allowHosts: string[];
  /** Host limits the owner accepted; absent from older servers. */
  acceptedLimits?: PiSandboxLimit[];
  invalid?: boolean;
}

/** Body of `PUT /api/pi/sandbox/defaults`: at least one field; an omitted
 *  field keeps the stored value, so a stale page cannot overwrite it. */
export interface PiSandboxDefaultsUpdate {
  mode?: PiSandboxMode;
  allowHosts?: string[];
  acceptedLimits?: PiSandboxLimit[];
}

/** A sandbox launcher on this server. Unavailable launchers carry a reason
 *  code (`NOT_INSTALLED`, `NO_LANDLOCK`, `TOO_OLD`, `VERSION_UNKNOWN`,
 *  `SETUP_CHECK_FAILED`, `UNSUPPORTED_PLATFORM`, `WSL_KERNEL_TOO_OLD`). An
 *  available one may name `limits` it cannot enforce on this host; sandboxed
 *  projects run only once the owner accepted all of them (`limitsAccepted`). */
export interface PiSandboxLauncherStatus {
  id: string;
  available: boolean;
  version?: string;
  reason?: string;
  limits?: PiSandboxLimit[];
  limitsAccepted?: boolean;
}

/** `GET /api/pi/sandbox` and `POST /api/pi/sandbox/recheck`. */
export interface PiSandboxStatusResponse {
  launchers: PiSandboxLauncherStatus[];
}

export interface PiSandboxExtraFolder {
  path: string;
  access: 'read' | 'readWrite';
}

/** What a client sends to `PUT /api/pi/sandbox/projects/:projectId`. */
export interface PiProjectSandboxSetting {
  mode: PiProjectSandboxChoice;
  allowHosts?: string[];
  allowLocalPorts?: number[];
  extraFolders?: PiSandboxExtraFolder[];
}

/** A change to a project's sandbox setting: the fields that changed. The
 *  server keeps its stored value for every field left out, so a copy that
 *  went stale on this device cannot undo what another device saved. */
export type PiProjectSandboxUpdate = Partial<PiProjectSandboxSetting>;

/** One project's sandbox setting and whether it can run now. `off` means no
 *  sandbox; `unavailable` means its Pi requests fail closed with
 *  `SANDBOX_UNAVAILABLE` and the same reason. */
export interface PiProjectSandboxState {
  projectId: string;
  /** What the project runs with now, after the default is applied. */
  mode: PiSandboxMode;
  launcher?: string;
  availability: { state: 'off' | 'available' | 'unavailable'; reason?: string };
  /** The project's own choice. Older servers omit it (read as its `mode`). */
  choice?: PiProjectSandboxChoice;
  /** The project's own hosts; the default's hosts apply on top. */
  allowHosts: string[];
  allowLocalPorts: number[];
  extraFolders: PiSandboxExtraFolder[];
}

export interface PiProjectSandboxListResponse {
  projects: PiProjectSandboxState[];
}

/** The launcher profile sandboxes run under on this server
 *  (`/api/pi/sandbox/profile`): PiChamber's built-in one, or the owner's
 *  custom copy while that file exists. Paths are on the server machine.
 *  `unreadable` means the custom file is there but cannot be read, so no
 *  sandbox starts until it is fixed or reset. */
export interface PiSandboxProfile {
  launcher: string;
  custom: boolean;
  /** The file in use. */
  path: string;
  builtInPath: string;
  customPath: string | null;
  /** The text of the file in use. */
  content: string;
  unreadable?: boolean;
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

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

export interface PiProviderListResponse {
  providers: PiProvider[];
  /** Default model for new sessions (PiChamber or Pi fallback). */
  default?: PiModelRef;
}

export interface PiProviderStatusResponse {
  providerId: string;
  authenticated: boolean;
  error?: PiError;
}

export interface PiProviderLoginInput {
  providerId: string;
  type: 'api_key' | 'oauth';
  /** API key submission. The browser POSTs the value once; the server writes
   * it through Pi's credential runtime and never returns it. */
  apiKey?: string;
}

export interface PiProviderLoginState {
  id: string;
  providerId: string;
  state: 'pending' | 'complete' | 'failed';
  prompt?: {
    type: 'text' | 'secret' | 'select' | 'manual_code';
    message?: string;
    placeholder?: string;
    options?: Array<{ id: string; label: string; description?: string }>;
  };
  authUrl?: { url: string; instructions?: string };
  deviceCode?: { userCode: string; verificationUri: string; intervalSeconds?: number; expiresInSeconds?: number };
  error?: PiError;
}

export interface PiProviderLoginResponse {
  login: PiProviderLoginState;
}

export interface PiProviderLogoutInput {
  providerId: string;
}

type PiProviderApi =
  | 'openai-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-generative-ai';

/** Model fields configurable through PiChamber. Omitted values use Pi defaults. */
export interface PiProviderAddModelDetails {
  id: string;
  name?: string;
  reasoning?: boolean;
  thinkingLevelMap?: Partial<Record<PiThinkingLevel, string | null>>;
  input?: Array<'text' | 'image'>;
  contextWindow?: number;
  maxTokens?: number;
}

export interface PiProviderModelsConfig {
  providerId: string;
  label: string;
  baseUrl: string;
  api: PiProviderApi;
  models: Array<PiModel & PiProviderAddModelDetails>;
}

export interface PiProviderConfigResponse {
  config: PiProviderModelsConfig | null;
  /** True when the file is saved but active Pi runtimes await an idle edge. */
  deferred?: boolean;
}

export interface PiProviderSetModelsInput extends Omit<PiProviderModelsConfig, 'models'> {
  models: Array<PiModel & PiProviderAddModelDetails>;
  /** Optional non-secret Pi models.json environment reference, e.g. `{env:API_KEY}`. */
  apiKeyReference?: string;
  /** Optional per-provider headers. Values are write-only and never returned. */
  headers?: Record<string, string>;
}

/** Single-model append to Pi `models.json` without replacing the provider. */
export interface PiProviderAddModelInput {
  providerId: string;
  model: PiProviderAddModelDetails;
}

// ---------------------------------------------------------------------------
// Pi settings
// ---------------------------------------------------------------------------

export type PiConfigThinkingLevel = PiThinkingLevel;

export interface PiSettingsSnapshot {
  pi: {
    global: { defaultProvider?: string; defaultModel?: string; defaultThinking?: PiConfigThinkingLevel; defaultProjectTrust?: 'ask' | 'always' | 'never' };
    project: { trusted: boolean; denied?: boolean; requiresTrust?: boolean; defaultProvider?: string; defaultModel?: string; defaultThinking?: PiConfigThinkingLevel };
  };
  pichamber: {
    version: 1;
    defaultModel?: PiModelRef;
    defaultThinking?: PiThinkingLevel;
    defaultThinkingByModel?: Record<string, PiThinkingLevel>;
    smallModel?: PiModelRef;
    walkthroughModel?: PiModelRef;
    defaultRetryLimit?: number;
    /** How extensions draw their UI; unset means `terminal`. */
    extensionUi?: PiExtensionUiMode;
    /** Whether a session's first prompt is titled by the small model. */
    autoGenerateTitles?: boolean;
  };
}

/**
 * `terminal`: extensions see Pi's TUI mode and may draw `ctx.ui.custom()`
 * components. `dialogs`: they see RPC mode, so those that branch on the mode
 * use Pi's standard dialogs. Applies to sessions started after a change.
 */
export type PiExtensionUiMode = 'terminal' | 'dialogs';

/** A terminal's colours as `#rrggbb`: background, foreground and the 16-colour palette. */
export interface PiTerminalColors {
  background: string;
  foreground: string;
  palette: string[];
}

/**
 * Pi's colours for extension surfaces: Pi theme token names (`accent`,
 * `border`, `selectedBg`, ...) to `#rrggbb`. Tokens Pi leaves to the
 * terminal's default are absent. `background` is the theme's own page
 * background, for named themes that have one.
 */
export interface PiExtensionPalette {
  theme: string;
  appearance: 'light' | 'dark';
  background?: string;
  colors: Record<string, string>;
}

export interface PiSettingsUpdateInput {
  scope: 'global' | 'project';
  defaultModel?: PiModelRef | null;
  defaultThinking?: PiConfigThinkingLevel | null;
  trust?: boolean | null;
}

export interface PiSettingsUpdateResponse extends Pick<PiSettingsSnapshot, 'pi'> {
  /** True when the file is saved but active Pi runtimes await an idle edge. */
  deferred?: boolean;
}

export interface PiChamberDefaultsUpdateInput {
  defaultModel?: PiModelRef | null;
  defaultThinking?: PiThinkingLevel | null;
  /** Per-model thinking. `null` clears the map; a per-key `null` deletes that model. */
  defaultThinkingByModel?: Record<string, PiThinkingLevel | null> | null;
  smallModel?: PiModelRef | null;
  walkthroughModel?: PiModelRef | null;
  defaultRetryLimit?: number | null;
  extensionUi?: PiExtensionUiMode | null;
  /** Write a title for a session's first prompt with the small model. */
  autoGenerateTitles?: boolean | null;
}

// ---------------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------------

export interface PiResourceListResponse {
  skills: PiResource[];
  prompts: PiResource[];
  agents: PiResource[];
  /** True when the file is saved but active Pi runtimes await an idle edge. */
  deferred?: boolean;
}

export interface PiResourceUpdateInput {
  resourceId: string;
  content: string;
  directory?: string;
}

export interface PiPromptTemplateCreateInput {
  name: string;
  description: string;
  content: string;
  location: 'global' | 'project';
  directory?: string;
}

export interface PiPromptTemplateUpdateInput {
  name?: string;
  description?: string;
  content?: string;
  location?: 'global' | 'project';
  directory?: string;
}

// ---------------------------------------------------------------------------
// PiChamber snippets (PiChamber-owned `#name` text expansion)
// ---------------------------------------------------------------------------

export interface PiSnippet {
  id: string;
  name: string;
  content: string;
  description?: string;
  aliases: string[];
  scope: 'global' | 'project';
  directory?: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface PiSnippetListResponse {
  snippets: PiSnippet[];
  /** Absolute path of the server file holding global and project snippets; absent from older servers. */
  file?: string;
}

export interface PiSnippetCreateInput {
  name: string;
  content: string;
  description?: string;
  aliases?: string[];
  scope: 'global' | 'project';
  directory?: string;
}

export interface PiSnippetUpdateInput {
  name?: string;
  content?: string;
  description?: string;
  aliases?: string[];
  scope?: 'global' | 'project';
  directory?: string;
}

// ---------------------------------------------------------------------------
// Pi native commands (`/name` resolved by the Pi session runtime)
// ---------------------------------------------------------------------------

export interface PiCommand {
  name: string;
  description?: string;
  source: 'prompt' | 'extension' | 'skill';
  scope?: string;
}

export interface PiCommandListResponse {
  directory?: string;
  commands: PiCommand[];
}

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------

export interface PiAttachmentCreateInput {
  /** Original client filename. Sanitized at the server. */
  filename: string;
  /** Mime type as advertised by the browser. */
  mime: string;
  /** Original bytes, base64 encoded. The server writes the file to temp storage. */
  base64: string;
}

export interface PiAttachmentCreateResponse {
  attachment: PiAttachment & { expiresAt: number };
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/** Discriminator for the public event stream. */
export type PiEventName =
  | 'session.snapshot'
  | 'session.lifecycle'
  | 'session.deleted'
  | 'session.updated'
  | 'session.title'
  | 'session.tree.updated'
  | 'session.input'
  | 'session.bash'
  | 'session.bash.output'
  | 'session.bash.recorded'
  | 'assistant.message.start'
  | 'assistant.message.delta'
  | 'assistant.message.end'
  | 'assistant.thinking.delta'
  | 'session.tool.start'
  | 'session.tool.update'
  | 'session.tool.end'
  | 'session.queue'
  | 'session.model'
  | 'session.thinking'
  | 'session.compaction'
  | 'session.error'
  | 'session.interrupted'
  | 'session.openUrl'
  | 'session.archive'
  | 'session.moved'
  | 'extension.entry'
  | 'extension.message'
  | 'extension.notify'
  | 'extension.catalog'
  | 'extension.editor'
  | 'extension.title'
  | 'extension.status'
  | 'extension.control'
  | 'extension.panel'
  | 'extension.widget'
  | 'extension.dialog'
  | 'extension.dialog.dismiss'
  | 'extension.working'
  | 'extension.editor.track'
  | 'extension.custom'
  | 'extension.custom.frame'
  | 'extension.custom.dismiss'
  | 'extension.error';

/** Common envelope for every public event. */
export interface PiEventEnvelope<TName extends PiEventName, TPayload> {
  protocolVersion: number;
  kind: 'event';
  name: TName;
  sequence: number;
  sessionId: PiSessionId;
  directory: string;
  payload: TPayload;
  /** Opaque stream-lifetime id of the emitting daemon process. Present on
   *  every event from a runtime advertising `events.streamEpoch`. A value
   *  different from the client's established epoch means the daemon
   *  restarted: only a snapshot may establish the new baseline. */
  streamEpoch?: string;
  /** Opaque id of the project daemon (sandboxed project) that emitted the
   *  event. Absent for the main daemon. `streamEpoch` and `sequence` belong
   *  to that daemon's own stream. */
  stream?: string;
  /** Opaque resume position of every project daemon after this event. The
   *  client sends the newest one back as the `cursor` subscribe parameter
   *  next to its main `fromSequence`/`streamEpoch`. */
  cursor?: string;
  /** Set on a draft session's events (see `PiSessionCreateInput.draft`):
   *  only the drafting client uses them; nothing is listed for them. */
  draft?: true;
}

export type PiSessionSnapshotEvent = PiEventEnvelope<
  'session.snapshot',
  {
    snapshot: PiSessionSnapshot;
  }
>;

export type PiSessionLifecycleEvent = PiEventEnvelope<
  'session.lifecycle',
  {
    state: PiSessionLifecycleState;
    /** The extension command (`/name`) a busy session is running without an agent turn. New messages queue until it returns; there is nothing to steer. */
    command?: string;
    runStartedAt?: number;
    serverNow?: number;
  } & PiRetryInfo
>;

/** Catalog metadata from another client: create, first-prompt title, or rename. */
export type PiSessionUpdatedEvent = PiEventEnvelope<
  'session.updated',
  {
    /** New display title. An empty string means Pi cleared the session
     *  name; clients fall back to the title derived from the first prompt. */
    title: string;
  }
>;

/** Whether a title is being written from this session's prompt right now.
 *  The daemon is the only writer, so this is true from the moment a generation
 *  starts — automatically on a new chat's first prompt, or on an explicit
 *  regeneration — until it settles, whether the title landed or not. A client
 *  that connects while one runs has not seen the start and simply shows the
 *  title it already has until the new one arrives. */
export type PiSessionTitleEvent = PiEventEnvelope<
  'session.title',
  {
    generating: boolean;
  }
>;

/** A user shell command started or changed phase (full current view). */
export type PiSessionBashEvent = PiEventEnvelope<'session.bash', { bash: PiBashExecution }>;

/** Coalesced live output: append `delta`, or replace with `output` on `reset`. */
export type PiSessionBashOutputEvent = PiEventEnvelope<
  'session.bash.output',
  { id: string; delta: string; output?: never; reset?: never } | { id: string; output: string; reset: true; delta?: never }
>;

/** Pi recorded a shell command in the session file. `id` names the live
 *  execution it settles; the message is the authoritative transcript row. */
export type PiSessionBashRecordedEvent = PiEventEnvelope<
  'session.bash.recorded',
  {
    id?: string;
    message: { id: string; createdAt: number; customType: typeof PI_BASH_CUSTOM_TYPE; details: PiBashRecordedDetails };
  }
>;

/** A Pi label/bookmark changed; mounted tree consumers should refetch. */
export type PiSessionTreeUpdatedEvent = PiEventEnvelope<'session.tree.updated', Record<string, never>>;

/** Authoritative session deletion. Every connected and replaying client must
 *  drop the catalog row, transcript, live activity, and caches for this
 *  session. Archive and directory moves keep the session id and never emit
 *  this event. Empty payload keeps the wire shape stable and idempotent:
 *  applying the same deletion twice is a no-op. */
export type PiSessionDeletedEvent = PiEventEnvelope<'session.deleted', Record<string, never>>;

export interface PiMessageStartPayload {
  messageId: string;
  role: 'assistant' | 'user';
  parentId?: string;
  /** User messages do not have a delta stream, so their text arrives here. */
  text?: string;
  /** Files known at prompt time, before the persisted user entry is readable. */
  files?: Array<Extract<PiSessionMessagePart, { type: 'file' }>>;
  /** When the assistant turn started, in ms epoch. */
  startedAt: number;
  model?: PiModelRef;
  thinkingLevel?: PiThinkingLevel;
}

export interface PiMessageEndPayload {
  messageId: string;
  /** Final text/thinking of the assistant message. */
  text?: string;
  thinking?: string;
  /** Final thinking level the daemon persisted. */
  thinkingLevel?: PiThinkingLevel;
  durationMs?: number;
  /** True when Pi is about to execute tool calls from this assistant message. */
  continuing?: boolean;
  error?: PiError;
  /**
   * Pi-native usage for the turn that just ended. The daemon sanitizes the
   * raw Pi `Usage` (numbers only, finite, ≥ 0) before publishing so the UI
   * never sees NaN, strings, or unknown keys. Omitted when Pi did not
   * publish usage (e.g. an interrupted turn with no provider response).
   */
  usage?: PiUsage;
}

export interface PiAssistantMessageDeltaPayload {
  messageId: string;
  /** Optional part identity when the daemon exposes multiple text parts. */
  partId?: string;
  /** Pi content-block index; repeated deltas for one block share this value. */
  contentIndex: number;
  delta: string;
}

export interface PiAssistantThinkingDeltaPayload {
  messageId: string;
  /** Optional part identity when the daemon exposes multiple thinking parts. */
  partId?: string;
  /** Pi content-block index; repeated deltas for one block share this value. */
  contentIndex: number;
  delta: string;
}

export type PiAssistantMessageStartEvent = PiEventEnvelope<
  'assistant.message.start',
  PiMessageStartPayload
>;

export type PiAssistantMessageDeltaEvent = PiEventEnvelope<
  'assistant.message.delta',
  PiAssistantMessageDeltaPayload
>;

export type PiAssistantMessageEndEvent = PiEventEnvelope<
  'assistant.message.end',
  PiMessageEndPayload
>;

export type PiAssistantThinkingDeltaEvent = PiEventEnvelope<
  'assistant.thinking.delta',
  PiAssistantThinkingDeltaPayload
>;

export interface PiToolRender {
  call?: string[];
  result?: string[];
  resultExpanded?: string[];
}

export interface PiToolUpdatePayload {
  toolCallId: string;
  partId: string;
  messageId: string;
  name: string;
  state: 'pending' | 'running' | 'completed' | 'error' | 'cancelled';
  input?: unknown;
  output?: unknown;
  /** Custom ANSI line rendering for extension tools. */
  render?: PiToolRender;
  /** Tool error message when the execution ended in an error state. */
  error?: string;
  /** Renderer metadata (edit diffs, truncation notes) without temp paths. */
  metadata?: Record<string, unknown>;
  isError?: boolean;
  /** Server epoch when the tool started. */
  startedAt?: number;
  /** Server epoch when the tool ended. */
  endedAt?: number;
  /** Server epoch sampled with the timestamps, for client clock correction. */
  serverNow?: number;
}

export type PiSessionToolStartEvent = PiEventEnvelope<
  'session.tool.start',
  PiToolUpdatePayload
>;

export type PiSessionToolUpdateEvent = PiEventEnvelope<
  'session.tool.update',
  PiToolUpdatePayload
>;

export type PiSessionToolEndEvent = PiEventEnvelope<
  'session.tool.end',
  PiToolUpdatePayload
>;

export type PiSessionQueueEvent = PiEventEnvelope<
  'session.queue',
  {
    steering: number;
    followUp: number;
  }
>;

export type PiSessionModelEvent = PiEventEnvelope<
  'session.model',
  {
    model: PiModelRef;
    /** `extension`: an extension command chose this model or a new thinking
     *  level for it (a mode command). Clients replace an unsent composer
     *  pick with it, even when the model itself is unchanged. */
    source?: 'extension';
  }
>;

export type PiSessionThinkingEvent = PiEventEnvelope<
  'session.thinking',
  {
    thinking: PiThinkingLevel;
  }
>;

export type PiSessionCompactionEvent = PiEventEnvelope<
  'session.compaction',
  PiCompactionInfo
>;

export type PiSessionErrorEvent = PiEventEnvelope<
  'session.error',
  {
    code: PiErrorCode;
    message?: string;
  }
>;

export type PiSessionInterruptedEvent = PiEventEnvelope<
  'session.interrupted',
  {
    reason: 'daemon-restart' | 'daemon-crash' | 'runtime-change' | 'user-abort' | 'unknown';
    /** True when the message is mid-stream at interruption time. */
    streaming: boolean;
  }
>;

/**
 * An Open request: something on the server machine asked PiChamber to show
 * the person a URL (an extension's review page, `$BROWSER`). Never part of
 * the transcript; a device acts on it once, as a side effect.
 */
export type PiSessionOpenUrlEvent = PiEventEnvelope<
  'session.openUrl',
  {
    id: string;
    url: string;
    /** False when the server could not tell which session asked; the event
     *  then only rides on this session and must never open by itself. */
    attributed: boolean;
    /** Server wall clock (epoch ms) when the request was made. */
    createdAt: number;
    /** Server wall clock when this event was delivered; with `createdAt`
     *  it tells a live request from a replayed one without device clocks. */
    serverNow: number;
  }
>;

/**
 * The session's live owner changed: it moved to another session daemon (a
 * project switched sandboxing), or the daemon that ran it restarted or
 * stopped. Its sequences and live state from the old daemon no longer
 * apply: drop them and refetch the session. Server-made, so `sequence` is
 * 0 and it carries no `streamEpoch` or `stream`.
 */
export type PiSessionMovedEvent = PiEventEnvelope<'session.moved', Record<string, never>>;

/**
 * A session's archive mark changed on the server (archive, unarchive, or
 * unarchive on send, from any device). Not transcript state: a device whose
 * catalog row disagrees re-lists the session's folder.
 */
export type PiSessionArchiveEvent = PiEventEnvelope<
  'session.archive',
  {
    archived: boolean;
  }
>;

export type PiSessionInputEvent = PiEventEnvelope<
  'session.input',
  {
    pending: PiPendingInputSummary | null;
    /** Server wall clock (epoch ms) at publish. Absent on older servers. */
    serverNow?: number;
  }
>;

// ---------------------------------------------------------------------------
// Extensions
//
// pi extensions run inside the session daemon. Their user-facing surface is
// projected onto these public events; blocking dialogs are answered through
// POST /api/pi/extensions/respond.
// ---------------------------------------------------------------------------

/** A custom entry appended via `pi.appendEntry(customType, data)`. */
export type PiExtensionEntryEvent = PiEventEnvelope<
  'extension.entry',
  {
    id: string;
    customType: string;
    data?: unknown;
    createdAt: number;
  }
>;

/** A custom message sent via `pi.sendMessage({ customType, content, display })`. */
export type PiExtensionMessageEvent = PiEventEnvelope<
  'extension.message',
  {
    id: string;
    customType: string;
    text: string;
    details?: unknown;
    /** Daemon-rendered ANSI lines when the extension registered a message renderer. */
    render?: PiExtensionMessageRender;
    createdAt: number;
  }
>;

export type PiExtensionNotifyEvent = PiEventEnvelope<
  'extension.notify',
  {
    message: string;
    level: 'info' | 'warning' | 'error';
    /** Stable server id, unique per daemon lifetime. Absent when the daemon
     *  predates inline notice rows; clients fall back to a local id. */
    id?: string;
    /** Daemon wall clock (epoch ms) at publish, on the same clock as
     *  extension.message createdAt. Absent on older servers. */
    createdAt?: number;
  }
>;

/** Extension-owned catalogs changed inside the daemon and should be reloaded. */
export type PiExtensionCatalogEvent = PiEventEnvelope<
  'extension.catalog',
  { providers?: true; resources?: true; commands?: true }
>;

/** Standard Pi RPC editor replacement or insertion for the owning session composer. */
export type PiExtensionEditorEvent = PiEventEnvelope<'extension.editor', { text: string; mode?: 'set' | 'paste' }>;

/** Standard Pi RPC window/tab title; no title clears the session override. */
export type PiExtensionTitleEvent = PiEventEnvelope<'extension.title', { title?: string }>;

/** Status text keyed like `ctx.ui.setStatus(key, text)`; no `text` clears. */
export type PiExtensionStatusEvent = PiEventEnvelope<
  'extension.status',
  {
    key: string;
    text?: string;
  }
>;

/**
 * A composer control a Pi extension declared with `pichamber.control(ctx, ...)`.
 * Each names the extension's own slash commands; the daemon
 * runs one for a click (`piClient.runExtensionControl`) and the extension
 * reports its new value with a new declaration.
 */
interface PiComposerControlBase {
  id: string;
  label: string;
  description?: string;
  /** A sprite icon name; unknown names draw no icon. */
  icon?: string;
}
export interface PiComposerControlOption {
  value: string;
  label: string;
  command: string;
}
/** A menu entry: an item that runs its command, or a separator between groups. */
export type PiComposerControlMenuEntry =
  | { id: string; label: string; command: string; description?: string; disabled?: boolean; separator?: undefined }
  | { separator: true; id?: undefined };
export type PiComposerControl =
  | (PiComposerControlBase & { kind: 'toggle'; value: boolean; command: string })
  | (PiComposerControlBase & { kind: 'cycle'; options: PiComposerControlOption[]; value?: string })
  | (PiComposerControlBase & { kind: 'action'; command: string })
  | (PiComposerControlBase & { kind: 'menu'; items: PiComposerControlMenuEntry[] });

/** A declared or changed control, or `removed` when it is gone. */
export type PiExtensionControlEvent = PiEventEnvelope<
  'extension.control',
  { control: PiComposerControl; id?: undefined; removed?: undefined } | { id: string; removed: true; control?: undefined }
>;

/**
 * A rail panel an extension declared with `pichamber.panel`, as the daemon
 * publishes it: the whole panel after every change, or `removed`. The body's
 * blocks are parsed in the browser (`lib/pi/extension-blocks.ts`).
 */
export interface PiExtensionPanelPayload {
  id: string;
  title: string;
  icon?: string;
  badge?: string;
  count?: number;
  attention?: 'warning' | 'error';
  body?: { blocks?: unknown[]; html?: string; data?: unknown };
}

/**
 * A declared or changed panel, or `removed` when it is gone. `keepBody`: the
 * header only, its body unchanged since the last event. `keepHtml`: the body
 * carries `data` only, its page unchanged.
 */
export type PiExtensionPanelEvent = PiEventEnvelope<
  'extension.panel',
  | { panel: PiExtensionPanelPayload; keepBody?: true; keepHtml?: true; id?: undefined; removed?: undefined }
  | { id: string; removed: true; panel?: undefined; keepBody?: undefined; keepHtml?: undefined }
>;

/** Widget lines keyed like `ctx.ui.setWidget(key, lines)`; no `lines` clears. */
export type PiExtensionWidgetEvent = PiEventEnvelope<
  'extension.widget',
  {
    key: string;
    lines?: string[];
    placement?: 'aboveEditor' | 'belowEditor';
  }
>;

/** One typed input of a `form` dialog (`pichamber.form`). */
export interface PiExtensionFormField {
  id: string;
  label: string;
  type: 'text' | 'textarea' | 'number' | 'select' | 'checkbox';
  required?: boolean;
  placeholder?: string;
  /** Select choices. */
  options?: string[];
  /** Initial value as a string (checkbox: 'true'/'false'). */
  initial?: string;
  min?: number;
  max?: number;
}

/** One choice of a `choose` dialog (`pichamber.choose`). */
export interface PiExtensionChoice {
  id: string;
  label: string;
  description?: string;
}

export interface PiExtensionDialogPayload {
  requestId: string;
  method: 'select' | 'confirm' | 'input' | 'editor' | 'form' | 'choose';
  title: string;
  /** Confirm/dialog body text. */
  message?: string;
  /** Select choices. */
  options?: string[];
  /** Input placeholder. */
  placeholder?: string;
  /** Editor prefill. */
  prefill?: string;
  /** Form dialog inputs. */
  fields?: PiExtensionFormField[];
  /** `choose` choices; the answer is one of their ids. */
  choices?: PiExtensionChoice[];
  /** `choose`: the answer may carry a free-text note. */
  allowNote?: boolean;
  /** `choose`: the tool call that asks, when a tool does. */
  toolCallId?: string;
  /** When present, the dialog auto-cancels after this many milliseconds. */
  timeoutMs?: number;
}

export type PiExtensionDialogEvent = PiEventEnvelope<'extension.dialog', PiExtensionDialogPayload>;

/** Authoritative removal of a dialog after response, timeout, abort, or runtime disposal. */
export type PiExtensionDialogDismissEvent = PiEventEnvelope<
  'extension.dialog.dismiss',
  { requestId: string; reason: 'answered' | 'cancelled' | 'timeout' | 'aborted' | 'session-closed' | 'daemon-stopped' }
>;

/** Answer for a blocking extension dialog. Omit all answer fields to cancel. */
export interface PiExtensionDialogResponseInput {
  requestId: string;
  /** The session that asks: the server answers in the daemon running it. */
  sessionId?: string;
  directory?: string;
  /** Explicit cancellation (Escape). */
  cancelled?: boolean;
  /** Confirm-dialog acceptance; absent/`false` declines. */
  confirmed?: boolean;
  /** Select choice, input text, editor content, or the id of a `choose` choice. */
  value?: string;
  /** A note with a `choose` answer, when the dialog allows one. */
  note?: string;
  /** Form dialog answers keyed by field id. */
  values?: Record<string, string>;
}

/** Session-scoped working indicator message or visibility set via `ctx.ui.setWorkingMessage` / `setWorkingVisible`. */
export type PiExtensionWorkingEvent = PiEventEnvelope<
  'extension.working',
  {
    message?: string;
    visible?: boolean;
  }
>;

/** Session-scoped notification that an extension is reading editor text and requires draft tracking. */
export type PiExtensionEditorTrackEvent = PiEventEnvelope<
  'extension.editor.track',
  {
    enabled: boolean;
  }
>;

/** Extensions loaded for a directory plus the slash commands they register. */
export interface PiExtensionListResponse {
  directory?: string;
  /** Opaque ids only — server filesystem paths never cross the API. */
  extensions: Array<{ id: string; name: string }>;
  commands: Array<{
    name: string;
    description?: string;
    source?: 'extension' | 'prompt' | 'skill';
    scope?: 'user' | 'project' | 'temporary';
  }>;
}
// ---------------------------------------------------------------------------
// Pi extension configuration (`/api/pi/extensions/config`)
//
// What `pi config`, `pi list`, and `pi remove` do, for a directory: which
// extensions and packages Pi knows, whether each loads globally and in this
// project, and removing a package. IDs are opaque; server paths never cross
// the API.
// ---------------------------------------------------------------------------

/** A project's own choice for an extension: follow the global setting, or load / leave it out here. */
export type PiExtensionOverrideState = 'inherit' | 'load' | 'unload';

export interface PiExtensionConfigPackage {
  id: string;
  /** As written in settings for npm and git sources; the folder name for a local one. */
  source: string;
  scope: 'user' | 'project';
  kind: 'npm' | 'git' | 'local';
  installed: boolean;
  /** The settings entry narrows what the package loads. */
  filtered: boolean;
  /** From the installed package's own package.json; absent when unreadable. */
  name?: string;
  version?: string;
  /** The package has a `pichamber` block: it supports PiChamber's own UI. */
  pichamber?: boolean;
  /** An npm source that names a version; Pi never updates it. */
  pinned?: boolean;
}

export interface PiExtensionConfigItem {
  id: string;
  /** Display name; never a path. */
  name: string;
  /** `package`: from an installed package. `auto`: found in an extensions folder. `settings`: listed in settings. `builtin`: ships with Pi. */
  group: 'package' | 'auto' | 'settings' | 'builtin';
  /** Set when `group` is `package`. */
  packageId?: string;
  /** Where it is declared. */
  scope: 'user' | 'project';
  /** On or off in global settings. Absent for an extension a project declares. */
  global?: boolean;
  /** Present only when a trusted project directory was given. */
  project?: {
    /** The project's own override. */
    state: PiExtensionOverrideState;
    /** What it would be with `inherit`. */
    inherited: boolean;
    /** Whether it loads in this project. */
    enabled: boolean;
  };
}

/**
 * A plugin or built-in that is on but that Pi left out of a live session,
 * because another extension registers the same tool, command, or flag.
 */
export interface PiExtensionReplacement {
  kind: 'plugin' | 'builtin';
  /** The plugin id, or the built-in's id in `extensions`. */
  id: string;
  /** The name both register, without `/` or `--`. */
  registers?: { kind: 'tool' | 'command' | 'flag'; name: string };
  /** The extension Pi loaded instead; `id` when `extensions` lists it. */
  by?: { id?: string; name: string };
}

export interface PiExtensionConfigResponse {
  directory?: string;
  /** `available`: a directory was given. `trusted`: its project scope can be read and written. */
  project: { available: boolean; trusted: boolean };
  packages: PiExtensionConfigPackage[];
  extensions: PiExtensionConfigItem[];
  /** Packages Pi could not resolve; the rest of the list is still complete. */
  installFailures: Array<{ source: string; message: string }>;
  /**
   * What a live session in this folder left out. Absent when no session is
   * running there, which means unknown, not none.
   */
  replaced?: PiExtensionReplacement[];
  /** On a write: the change waits for a busy session before it applies. */
  deferred?: boolean;
}

export type PiExtensionConfigWrite =
  | { scope: 'global'; enabled: boolean }
  | { scope: 'project'; state: PiExtensionOverrideState; directory: string }
  /** On or off in this project; the server keeps no override when the project would get that anyway. */
  | { scope: 'project'; enabled: boolean; directory: string };

// ---------------------------------------------------------------------------
// PiChamber plugins (`/api/pi/plugins`)
//
// A plugin is a Pi package with a `pichamber` block. Its agent half loads only
// while it is enabled; its UI half is compiled into the app (native plugins).
// ---------------------------------------------------------------------------

export type PiPluginStateValue = boolean | string;

export interface PiPluginStateField {
  type: 'boolean' | 'enum';
  /** `global` applies everywhere; `project` is set per project directory. */
  scope: 'global' | 'project';
  default: PiPluginStateValue;
  label: string;
  description?: string;
  options?: Array<{ value: string; label: string }>;
}

export interface PiPluginComposerToggle {
  id: string;
  /** Boolean state key the toggle flips. */
  state: string;
  label: string;
  /** Sprite icon name; unknown names fall back to a neutral mark. */
  icon?: string;
  description?: string;
}

export interface PiPluginImpact {
  tools: Array<{ name: string; exposure: string; tokens: number }>;
  /** Events the agent half hooks that can change the prompt or the request. */
  hooks: string[];
  commands: string[];
}

export interface PiPluginView {
  id: string;
  name: string;
  description: string;
  icon?: string;
  version: string;
  /** What the plugin is about (package keywords), to match a marketplace search. */
  keywords?: string[];
  bundled: boolean;
  enabled: boolean;
  /** Values resolved for the requested directory: project over global over default. */
  state: Record<string, PiPluginStateValue>;
  stateSchema: Record<string, PiPluginStateField>;
  contributes: {
    composerToggles?: PiPluginComposerToggle[];
    /** Order of state fields on the Settings page. */
    settings?: string[];
    /** Id of the native UI half compiled into the app. */
    ui?: string;
  };
  /** Measured agent cost; `null` when the plugin has no agent half. */
  impact: PiPluginImpact | null;
  impactError?: string;
}

export interface PiPluginListResponse {
  plugins: PiPluginView[];
}

/**
 * One session's own plugin values, set from the composer: `{ [pluginId]:
 * { [key]: value } }`, only for plugins that have any. Every other value
 * follows the plugin's settings.
 */
export interface PiPluginSessionStateResponse {
  sessionId: string;
  overrides: Record<string, Record<string, PiPluginStateValue>>;
}

/** `value: null` clears the session's own value. */
export interface PiPluginSessionStateInput {
  key: string;
  value: PiPluginStateValue | null;
}

export interface PiPluginSessionStateUpdate {
  id: string;
  sessionId: string;
  overrides: Record<string, PiPluginStateValue>;
}

export interface PiPluginStateInput {
  key: string;
  value: PiPluginStateValue;
  /** Required for `project`-scoped keys. */
  directory?: string;
}

export type PiExtensionErrorEvent = PiEventEnvelope<
  'extension.error',
  {
    /** Path-free extension display name or `<runtime>` source label; server paths are never sent. */
    source: string;
    event?: string;
    message: string;
  }
>;

/** Discriminated union of every event the public stream can publish. */
// ---------------------------------------------------------------------------
// ctx.ui.custom() surfaces
//
// Pi components render on the daemon; these events carry the rendered lines.
// Inline surfaces replace the composer; overlays are laid out by Pi's own
// rules on the chat pane ("screen"). Frames are live-only: a client that
// reconnects gets full frames from the snapshot or a keyframe.

/** Pi `custom({ blocked })`: what the session is blocked on. */
export interface PiExtensionSurfaceBlocked {
  kind: 'permission' | 'question' | 'auth';
  message: string;
}

/** Surface metadata (`extension.custom`); latest wins per surfaceId. */
export interface PiExtensionSurfaceMeta {
  surfaceId: string;
  /** Set for overlays a component opened itself (`tui.showOverlay`). */
  parentId?: string;
  /** What opened it: the running tool or command, else "Extension". */
  title: string;
  mode: 'inline' | 'overlay';
  /** False for `nonCapturing` overlays: no focus, no dim, no pending input. */
  capturing: boolean;
  /** Hidden by the extension (`handle.setHidden`). */
  hidden: boolean;
  /**
   * The user asked to see an overlay its own `visible()` rule keeps off
   * this screen size. The daemon then shows it and lets it take input.
   */
  revealed?: boolean;
  /** Holds the session's key focus. */
  focused: boolean;
  /** Stacking order; higher draws in front. */
  z: number;
  blocked?: PiExtensionSurfaceBlocked;
}

/** Overlay box on the screen, in cells. */
export interface PiExtensionSurfaceLayout {
  row: number;
  col: number;
  width: number;
  height: number;
}

interface PiExtensionSurfaceFrameCommon {
  surfaceId: string;
  version: number;
  /** Line count after this frame. */
  length: number;
  cursor: { row: number; col: number } | null;
  /** Overlay placement; `null` for inline surfaces. */
  layout: PiExtensionSurfaceLayout | null;
  /** False when the overlay's `visible()` rejects the current size. */
  visible: boolean;
  /** Width the component rendered at. */
  columns: number;
  /** Screen the overlay layout used. */
  screenColumns: number;
  rows: number;
}

/** Pi cell width of every grapheme that is not one cell wide, by grapheme index. */
export type PiExtensionSurfaceLineCells = Record<number, number>;

export interface PiExtensionSurfaceFullFrame extends PiExtensionSurfaceFrameCommon {
  lines: string[];
  /** Line index -> wide cells, only for lines that have any. */
  cells?: Record<number, PiExtensionSurfaceLineCells>;
}

export interface PiExtensionSurfacePatchFrame extends PiExtensionSurfaceFrameCommon {
  /** The version this patch applies to. */
  base: number;
  changes: Array<{ index: number; line: string; cells?: PiExtensionSurfaceLineCells }>;
}

export type PiExtensionSurfaceFrame = PiExtensionSurfaceFullFrame | PiExtensionSurfacePatchFrame;

export type PiExtensionSurfaceEvent = PiEventEnvelope<'extension.custom', PiExtensionSurfaceMeta>;
export type PiExtensionSurfaceFrameEvent = PiEventEnvelope<'extension.custom.frame', PiExtensionSurfaceFrame>;
export type PiExtensionSurfaceDismissEvent = PiEventEnvelope<
  'extension.custom.dismiss',
  { surfaceId: string; reason: 'done' | 'cancelled' | 'session-closed' | 'reload' | 'daemon-stopped' }
>;

/** Snapshot entry: metadata plus the current full frame. */
export interface PiExtensionSurfaceSnapshot extends PiExtensionSurfaceMeta {
  frame?: PiExtensionSurfaceFullFrame;
}

/** Terminal size a client reports for custom() surfaces. */
export interface PiExtensionSurfaceViewport {
  /** Composer column width, for inline surfaces. */
  columns: number;
  /** Chat pane width, the overlay "screen". */
  screenColumns: number;
  rows: number;
}

export type PiSessionEvent =
  | PiSessionSnapshotEvent
  | PiSessionLifecycleEvent
  | PiSessionDeletedEvent
  | PiSessionUpdatedEvent
  | PiSessionTitleEvent
  | PiSessionTreeUpdatedEvent
  | PiSessionInputEvent
  | PiSessionBashEvent
  | PiSessionBashOutputEvent
  | PiSessionBashRecordedEvent
  | PiAssistantMessageStartEvent
  | PiAssistantMessageDeltaEvent
  | PiAssistantMessageEndEvent
  | PiAssistantThinkingDeltaEvent
  | PiSessionToolStartEvent
  | PiSessionToolUpdateEvent
  | PiSessionToolEndEvent
  | PiSessionQueueEvent
  | PiSessionModelEvent
  | PiSessionThinkingEvent
  | PiSessionCompactionEvent
  | PiSessionErrorEvent
  | PiSessionInterruptedEvent
  | PiSessionOpenUrlEvent
  | PiSessionArchiveEvent
  | PiSessionMovedEvent
  | PiExtensionEntryEvent
  | PiExtensionMessageEvent
  | PiExtensionNotifyEvent
  | PiExtensionCatalogEvent
  | PiExtensionEditorEvent
  | PiExtensionTitleEvent
  | PiExtensionStatusEvent
  | PiExtensionControlEvent
  | PiExtensionPanelEvent
  | PiExtensionWidgetEvent
  | PiExtensionDialogEvent
  | PiExtensionDialogDismissEvent
  | PiExtensionWorkingEvent
  | PiExtensionEditorTrackEvent
  | PiExtensionSurfaceEvent
  | PiExtensionSurfaceFrameEvent
  | PiExtensionSurfaceDismissEvent
  | PiExtensionErrorEvent;

// ---------------------------------------------------------------------------
// Snapshot / protocol helpers
// ---------------------------------------------------------------------------

/** A snapshot is also a valid event for code that reduces both. */
export const PI_EVENT_KINDS = [
  'session.snapshot',
  'session.lifecycle',
  'session.deleted',
  'session.updated',
  'session.title',
  'session.tree.updated',
  'session.input',
  'session.bash',
  'session.bash.output',
  'session.bash.recorded',
  'assistant.message.start',
  'assistant.message.delta',
  'assistant.message.end',
  'assistant.thinking.delta',
  'session.tool.start',
  'session.tool.update',
  'session.tool.end',
  'session.queue',
  'session.model',
  'session.thinking',
  'session.compaction',
  'session.error',
  'session.interrupted',
  'session.openUrl',
  'session.archive',
  'session.moved',
  'extension.entry',
  'extension.message',
  'extension.notify',
  'extension.catalog',
  'extension.editor',
  'extension.title',
  'extension.status',
  'extension.control',
  'extension.panel',
  'extension.widget',
  'extension.dialog',
  'extension.dialog.dismiss',
  'extension.working',
  'extension.editor.track',
  'extension.custom',
  'extension.custom.frame',
  'extension.custom.dismiss',
  'extension.error',
] as const satisfies readonly PiEventName[];

/** Discriminator guard. */
export const isPiEvent = (value: unknown): value is PiSessionEvent => {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as {
    protocolVersion?: unknown;
    name?: unknown;
    kind?: unknown;
    sequence?: unknown;
    sessionId?: unknown;
    directory?: unknown;
    payload?: unknown;
  };
  return (
    candidate.protocolVersion === PI_PUBLIC_PROTOCOL_VERSION
    && candidate.kind === 'event'
    && typeof candidate.name === 'string'
    && Number.isSafeInteger(candidate.sequence)
    && (candidate.sequence as number) >= 0
    && typeof candidate.sessionId === 'string'
    && candidate.sessionId.length > 0
    && typeof candidate.directory === 'string'
    && candidate.directory.length > 0
    && Boolean(candidate.payload && typeof candidate.payload === 'object' && !Array.isArray(candidate.payload))
    && (PI_EVENT_KINDS as readonly string[]).includes(candidate.name)
  );
};

// ----- Marketplace (server routes /api/pi/marketplace/*) --------------------

/** One npm package as the marketplace lists it. */
export interface PiMarketplacePackage {
  name: string;
  version?: string;
  description?: string;
  keywords: string[];
  /** The first maintainer's npm name. */
  publisher?: string;
  /** When the latest version was published (ISO). */
  date?: string;
  weeklyDownloads?: number;
  /** The package's keywords say it supports PiChamber. Confirmed on its page. */
  pichamberKeyword: boolean;
  links: { npm: string; repository?: string; homepage?: string };
  /** Featured only: why it is picked. */
  note?: string;
  /** Featured only: npm did not answer for it, so only its name and note are known. */
  unavailable?: boolean;
}

export interface PiMarketplaceSearchResponse {
  packages: PiMarketplacePackage[];
  /** How many Pi packages there are; only without search text. */
  total?: number;
  /** Offset of the next page, `null` at the end. */
  nextFrom: number | null;
}

export interface PiMarketplaceFeaturedResponse {
  packages: PiMarketplacePackage[];
  updated: string | null;
  source: 'remote' | 'builtin';
}

/** A package's own page: what its latest manifest says. */
export interface PiMarketplacePackageDetail extends PiMarketplacePackage {
  license?: string;
  /** Resource types its `pi` block adds. */
  contains: Array<'extensions' | 'skills' | 'prompts' | 'themes'>;
  /** It has a `pichamber` block: confirmed PiChamber support. */
  pichamber: boolean;
  /** It carries Pi's `pi-package` keyword. */
  isPiPackage: boolean;
}

export interface PiMarketplaceVersionsResponse {
  /** Latest version per name; a name npm did not answer for is left out. */
  versions: Record<string, string>;
}

export interface PiExtensionPackageInstall {
  /** An npm package name, no version. */
  name: string;
  scope: 'user' | 'project';
  directory?: string;
}

export interface PiExtensionPackageInstallResponse extends PiExtensionConfigResponse {
  /** List id of the package just installed. */
  installedId?: string;
}
