/**
 * Sessions, messages, models, and resources as the public Pi API returns
 * them. Identities are Pi session ids; the directory is the workspace that
 * owns the session. What a session is doing right now is in
 * `protocol/sessions.ts`, the event stream in `protocol/events.ts`.
 */

export type PiSessionId = string;

export interface PiSession {
  id: PiSessionId;
  /** Canonical directory the session belongs to (server-confirmed). */
  directory: string;
  /** Non-Pi session engine id; absent for built-in Pi sessions. */
  engine?: string;
  title?: string;
  parentId?: PiSessionId | null;
  createdAt: number;
  updatedAt: number;
  /** What the session's next prompt runs on. Composer picks stay pending until send. */
  model?: PiModelRef;
  thinking?: PiThinkingLevel;
  /** Event sequence of the last model/thinking an extension command chose
   *  (`session.model` with `source: 'extension'`), for reconnect. */
  extensionModelSequence?: number;
  /** Hidden from the sidebar by PiChamber, without modifying Pi's file. */
  archived?: boolean;
  timeArchived?: number;
  messageCount?: number;
  /** Set by the server when a sandbox daemon runs the session right now. */
  sandboxed?: boolean;
  /** Set by the server while the session finishes a turn in its old daemon
   *  after its project switched sandbox mode; it moves at its next idle
   *  edge. `to` is the project's new mode. */
  pendingSwitch?: PiSessionPendingSwitch;
}

/** Sandbox mode a busy session switches to after its turn. */
export interface PiSessionPendingSwitch {
  to: 'nono' | 'off';
}

export interface PiModelRef {
  providerId: string;
  modelId: string;
}

export type PiThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export type PiSessionLifecycleState = 'idle' | 'busy' | 'retry' | 'error' | 'interrupted';

/** Countdown and error while a session's lifecycle is `retry`. */
export interface PiRetryInfo {
  attempt?: number;
  next?: number;
  message?: string;
}

export interface PiCompactionInfo {
  phase: 'running' | 'retrying' | 'completed' | 'failed' | 'aborted';
  reason?: 'manual' | 'threshold' | 'overflow';
  startedAt?: number;
  completedAt?: number;
  attempt?: number;
  maxAttempts?: number;
  next?: number;
  tokensBefore?: number;
  estimatedTokensAfter?: number;
  willRetry?: boolean;
  message?: string;
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

interface PiMessageBase {
  id: string;
  sessionId: PiSessionId;
  directory: string;
  createdAt: number;
  /** The user message this one answers. */
  parentId?: string | null;
}

interface PiUserMessage extends PiMessageBase {
  role: 'user';
  text: string;
  attachments?: PiAttachment[];
}

interface PiAssistantMessage extends PiMessageBase {
  role: 'assistant';
  text: string;
  thinking: string;
  /** The model that produced this message, whatever is picked later. */
  model?: PiModelRef;
  thinkingLevel?: PiThinkingLevel;
  /** Wall-clock duration of the producing turn in milliseconds. */
  durationMs?: number;
  /** Set when the message ended in an error or an interruption. */
  error?: { code: string; message?: string };
  usage?: PiUsage;
}

/**
 * A row an extension added: a custom entry (`pi.appendEntry`, with `data`) or
 * a custom message (`pi.sendMessage`, with `text` and maybe `details`).
 */
interface PiExtensionMessage extends PiMessageBase {
  role: 'extension';
  customType: string;
  text?: string;
  data?: unknown;
  details?: unknown;
  render?: PiExtensionMessageRender;
}

export type PiMessage = PiUserMessage | PiAssistantMessage | PiExtensionMessage;

/**
 * Daemon-rendered ANSI lines for a custom extension message
 * (`registerMessageRenderer`). Already sanitized, redacted, and capped
 * server-side. `messageExpanded` is present only when it differs from
 * `message`.
 */
export interface PiExtensionMessageRender {
  message: string[];
  messageExpanded?: string[];
}

/**
 * Pi's usage for the turn that produced a message: finite numbers, never
 * negative. Pi has no separate count for reasoning tokens.
 */
export interface PiUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}

/** ANSI lines an extension draws for its own tool. */
export interface PiToolRender {
  call?: string[];
  result?: string[];
  resultExpanded?: string[];
}

export interface PiToolCall {
  toolCallId: string;
  name: string;
  state: 'pending' | 'running' | 'completed' | 'error' | 'cancelled';
  /** JSON arguments; their shape is the tool's own. */
  input?: unknown;
  output?: unknown;
  render?: PiToolRender;
  /** Why it failed, when it ended in an error state. */
  error?: string;
  /** Renderer metadata (edit diffs, truncation notes) without temp paths. */
  metadata?: Record<string, unknown>;
  isError?: boolean;
  startedAt?: number;
  endedAt?: number;
}

/** A file named in a message: an image, or only the name of an attachment. */
export interface PiMessageFile {
  mime?: string;
  filename?: string;
  url?: string;
}

/** An upload the server keeps in a temporary file until a prompt uses it. */
export interface PiAttachment {
  id: string;
  /** Original client-side filename, sanitized. */
  name: string;
  /** Resolved mime type, normalized to `text/plain` when applicable. */
  mime: string;
  size: number;
  /** Time when an unused upload stops being available for prompt dispatch. */
  expiresAt?: number;
}

// ---------------------------------------------------------------------------
// Models and resources
// ---------------------------------------------------------------------------

/** A provider's status is a code, so credentials never reach the browser. */
export interface PiProvider {
  id: string;
  label: string;
  /** Whether the provider currently has working credentials. */
  authenticated: boolean;
  error?: { code: string; message?: string };
  models: PiModel[];
}

export interface PiModel {
  id: string;
  providerId: string;
  label?: string;
  contextWindow?: number;
  /** Model supports reasoning output. */
  supportsThinking?: boolean;
  /** Allowed thinking levels for this model. */
  thinkingLevels?: PiThinkingLevel[];
}

/** A skill, prompt template, or AGENTS.md file, as Pi's own discovery finds it. */
export interface PiResource {
  /** Opaque daemon identifier; it never encodes a server filesystem path. */
  id: string;
  kind: 'skill' | 'prompt' | 'agents';
  name: string;
  description?: string;
  /** Where Pi found this resource. */
  location: 'global' | 'project' | 'package' | 'path';
  /** True only when the Pi-owned source can be safely edited through the daemon. */
  editable?: boolean;
  /** Body for prompt templates or applicable instruction files. */
  content?: string;
}
