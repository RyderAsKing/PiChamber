/** The event stream: every event the server sends, what it carries, and the check that lets one in. */

import type {
  PiCompactionInfo,
  PiExtensionMessageRender,
  PiModelRef,
  PiRetryInfo,
  PiSessionId,
  PiSessionLifecycleState,
  PiThinkingLevel,
  PiToolCall,
  PiUsage,
} from '../types';
import type {
  PiComposerControl,
  PiExtensionDialogPayload,
  PiExtensionPanelPayload,
  PiExtensionSurfaceFrame,
  PiExtensionSurfaceMeta,
} from './extensions';
import { PI_PUBLIC_PROTOCOL_VERSION, type PiError, type PiErrorCode } from './runtime';
import type {
  PI_BASH_CUSTOM_TYPE,
  PiBashExecution,
  PiBashRecordedDetails,
  PiFilePart,
  PiPendingInputSummary,
  PiRunInfo,
  PiSessionSnapshot,
} from './sessions';

/** Every event on the public stream and what it carries. */
export interface PiEventPayloads {
  'session.snapshot': {
    snapshot: PiSessionSnapshot;
  };
  'session.lifecycle': {
    state: PiSessionLifecycleState;
  } & PiRunInfo & PiRetryInfo;
  /** Catalog metadata from another client: create, first-prompt title, or rename. */
  'session.updated': {
    /** New display title. An empty string means Pi cleared the session
     *  name; clients fall back to the title derived from the first prompt. */
    title: string;
  };
  /** A title is being written for this session: true from the moment a
   *  generation starts until it settles, whether the title landed or not. A
   *  client that connects in between keeps showing the title it has. */
  'session.title': {
    generating: boolean;
  };
  /** A user shell command started or changed phase (full current view). */
  'session.bash': { bash: PiBashExecution };
  /** Coalesced live output: append `delta`, or replace with `output` on `reset`. */
  'session.bash.output': { id: string; delta: string; output?: never; reset?: never } | { id: string; output: string; reset: true; delta?: never };
  /** Pi recorded a shell command in the session file. `id` names the live
   *  execution it settles; the message is the authoritative transcript row. */
  'session.bash.recorded': {
    id?: string;
    message: { id: string; createdAt: number; customType: typeof PI_BASH_CUSTOM_TYPE; details: PiBashRecordedDetails };
  };
  /** A Pi label/bookmark changed; mounted tree consumers should refetch. */
  'session.tree.updated': Record<string, never>;
  /** Authoritative session deletion. Every connected and replaying client must
   *  drop the catalog row, transcript, live activity, and caches for this
   *  session. Archive and directory moves keep the session id and never emit
   *  this event. Empty payload keeps the wire shape stable and idempotent:
   *  applying the same deletion twice is a no-op. */
  'session.deleted': Record<string, never>;
  'assistant.message.start': PiMessageStartPayload;
  'assistant.message.delta': PiMessageDeltaPayload;
  'assistant.message.end': PiMessageEndPayload;
  'assistant.thinking.delta': PiMessageDeltaPayload;
  'session.tool.start': PiToolUpdatePayload;
  'session.tool.update': PiToolUpdatePayload;
  'session.tool.end': PiToolUpdatePayload;
  'session.queue': {
    steering: number;
    followUp: number;
  };
  'session.model': {
    model: PiModelRef;
    /** `extension`: an extension command chose this model or a new thinking
     *  level for it (a mode command). Clients replace an unsent composer
     *  pick with it, even when the model itself is unchanged. */
    source?: 'extension';
  };
  'session.thinking': {
    thinking: PiThinkingLevel;
  };
  'session.compaction': PiCompactionInfo;
  'session.error': {
    code: PiErrorCode;
    message?: string;
  };
  'session.interrupted': {
    reason: 'daemon-restart' | 'daemon-crash' | 'runtime-change' | 'user-abort' | 'unknown';
    /** True when the message is mid-stream at interruption time. */
    streaming: boolean;
  };
  /**
   * An Open request: something on the server machine asked PiChamber to show
   * the person a URL (an extension's review page, `$BROWSER`). Never part of
   * the transcript; a device acts on it once, as a side effect.
   */
  'session.openUrl': {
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
  };
  /**
   * The session's live owner changed: it moved to another session daemon (a
   * project switched sandboxing), or the daemon that ran it restarted or
   * stopped. Its sequences and live state from the old daemon no longer
   * apply: drop them and refetch the session. Server-made, so `sequence` is
   * 0 and it carries no `streamEpoch` or `stream`.
   */
  'session.moved': Record<string, never>;
  /**
   * A session's archive mark changed on the server (archive, unarchive, or
   * unarchive on send, from any device). Not transcript state: a device whose
   * catalog row disagrees re-lists the session's folder.
   */
  'session.archive': {
    archived: boolean;
  };
  'session.input': {
    pending: PiPendingInputSummary | null;
    /** Server wall clock (epoch ms) at publish. Absent on older servers. */
    serverNow?: number;
  };
  /** A custom entry appended via `pi.appendEntry(customType, data)`. */
  'extension.entry': {
    id: string;
    customType: string;
    data?: unknown;
    createdAt: number;
  };
  /** A custom message sent via `pi.sendMessage({ customType, content, display })`. */
  'extension.message': {
    id: string;
    customType: string;
    text: string;
    details?: unknown;
    /** Daemon-rendered ANSI lines when the extension registered a message renderer. */
    render?: PiExtensionMessageRender;
    createdAt: number;
  };
  'extension.notify': {
    message: string;
    level: 'info' | 'warning' | 'error';
    /** Stable server id, unique per daemon lifetime. Absent when the daemon
     *  predates inline notice rows; clients fall back to a local id. */
    id?: string;
    /** Daemon wall clock (epoch ms) at publish, on the same clock as
     *  extension.message createdAt. Absent on older servers. */
    createdAt?: number;
  };
  /** Extension-owned catalogs changed inside the daemon and should be reloaded. */
  'extension.catalog': { providers?: true; resources?: true; commands?: true };
  /** Standard Pi RPC editor replacement or insertion for the owning session composer. */
  'extension.editor': { text: string; mode?: 'set' | 'paste' };
  /** Standard Pi RPC window/tab title; no title clears the session override. */
  'extension.title': { title?: string };
  /** Status text keyed like `ctx.ui.setStatus(key, text)`; no `text` clears. */
  'extension.status': {
    key: string;
    text?: string;
  };
  /** A declared or changed control, or `removed` when it is gone. */
  'extension.control': { control: PiComposerControl; id?: undefined; removed?: undefined } | { id: string; removed: true; control?: undefined };
  /**
   * A declared or changed panel, or `removed` when it is gone. `keepBody`: the
   * header only, its body unchanged since the last event. `keepHtml`: the body
   * carries `data` only, its page unchanged.
   */
  'extension.panel':
    | { panel: PiExtensionPanelPayload; keepBody?: true; keepHtml?: true; id?: undefined; removed?: undefined }
    | { id: string; removed: true; panel?: undefined; keepBody?: undefined; keepHtml?: undefined };
  /** Widget lines keyed like `ctx.ui.setWidget(key, lines)`; no `lines` clears. */
  'extension.widget': {
    key: string;
    lines?: string[];
    placement?: 'aboveEditor' | 'belowEditor';
  };
  'extension.dialog': PiExtensionDialogPayload;
  /** Authoritative removal of a dialog after response, timeout, abort, or runtime disposal. */
  'extension.dialog.dismiss': { requestId: string; reason: 'answered' | 'cancelled' | 'timeout' | 'aborted' | 'session-closed' | 'daemon-stopped' };
  /** Session-scoped working indicator message or visibility set via `ctx.ui.setWorkingMessage` / `setWorkingVisible`. */
  'extension.working': {
    message?: string;
    visible?: boolean;
  };
  /** Session-scoped notification that an extension is reading editor text and requires draft tracking. */
  'extension.editor.track': {
    enabled: boolean;
  };
  'extension.error': {
    /** Path-free extension display name or `<runtime>` source label; server paths are never sent. */
    source: string;
    event?: string;
    message: string;
  };
  'extension.custom': PiExtensionSurfaceMeta;
  'extension.custom.frame': PiExtensionSurfaceFrame;
  'extension.custom.dismiss': { surfaceId: string; reason: 'done' | 'cancelled' | 'session-closed' | 'reload' | 'daemon-stopped' };
}

type PiEventName = keyof PiEventPayloads;

/** Common envelope for every public event. */
export interface PiEvent<TName extends PiEventName> {
  protocolVersion: number;
  kind: 'event';
  name: TName;
  sequence: number;
  sessionId: PiSessionId;
  directory: string;
  payload: PiEventPayloads[TName];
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

export interface PiMessageStartPayload {
  messageId: string;
  role: 'assistant' | 'user';
  parentId?: string;
  /** User messages do not have a delta stream, so their text arrives here. */
  text?: string;
  /** Files known at prompt time, before the persisted user entry is readable. */
  files?: PiFilePart[];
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

/** One piece of a reply's text or thinking. */
export interface PiMessageDeltaPayload {
  messageId: string;
  /** Part identity when the daemon exposes several parts of this kind. */
  partId?: string;
  /** Pi content-block index; repeated deltas for one block share this value. */
  contentIndex: number;
  delta: string;
}

export interface PiToolUpdatePayload extends PiToolCall {
  partId: string;
  messageId: string;
  /** Server clock sampled with `startedAt` and `endedAt`, to correct for the device's own. */
  serverNow?: number;
}

/** Any event of the public stream; `name` tells which. */
export type PiSessionEvent = { [TName in PiEventName]: PiEvent<TName> }[PiEventName];

/** Names this client understands; an event with any other name is dropped. */
const PI_EVENT_KINDS = [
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
  const candidate = value as Partial<Record<keyof PiSessionEvent, unknown>>;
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
