/**
 * Pi service facade for the shared UI.
 *
 * The facade wraps the public `/api/pi/` API contract. It is the only place
 * UI code calls into; lower-level transport helpers live next to it but are
 * not imported directly by consumers.
 *
 * The contract intentionally exposes only Pi-native operations:
 *
 * - Sessions, messages, and parts come from a small set of typed RPCs.
 * - Provider, resource, and attachment calls return `null`/throw on failure
 *   so the caller can distinguish fetch failure from authoritative empty.
 * - Streamed mutations flow through the event stream, not service calls.
 *
 * Consumers share the `piClient` singleton.
 */

import { runtimeFetch } from '@/lib/runtime-fetch';
import { runtimeUpload, type RuntimeUploadProgress } from '@/lib/runtime-upload';
import { getRuntimeKey } from '@/lib/runtime-switch';
import {
  type PiError,
  type PiEngineListResponse,
  type PiPendingInputListResponse,
  type PiPromptInput,
  type PiPromptResult,
  type PiProviderListResponse,
  type PiSendKind,
  type PiSendReceiptInput,
  type PiSendReceiptResult,
  type PiProviderLoginInput,
  type PiProviderLoginResponse,
  type PiProviderLogoutInput,
  type PiSettingsSnapshot,
  type PiSettingsUpdateInput,
  type PiSettingsUpdateResponse,
  type PiChamberDefaultsUpdateInput,
  type PiProviderSetModelsInput,
  type PiProviderAddModelInput,
  type PiProviderConfigResponse,
  type PiResourceListResponse,
  type PiResourceUpdateInput,
  type PiPromptTemplateCreateInput,
  type PiPromptTemplateUpdateInput,
  type PiSnippetListResponse,
  type PiSnippetCreateInput,
  type PiSnippetUpdateInput,
  type PiCommandListResponse,
  type PiRuntimeHealth,
  type PiProjectListResponse,
  type PiProjectSelectResponse,
  type PiSessionCreateInput,
  type PiSessionDetailResponse,
  type PiSessionMessagesResponse,
  type PiSessionNavigateResponse,
  type PiSessionListResponse,
  type PiSessionTreeResponse,
  type PiAttachmentCreateResponse,
  type PiSetModelInput,
  type PiSetThinkingInput,
  type PiBashInput,
  type PiCompactInput,
  type PiForkInput,
  type PiRenameInput,
  type PiGenerateTitleInput,
  type PiGenerateTitleResponse,
  type PiDeleteInput,
  type PiArchiveInput,
  type PiSessionShelfEntry,
  type PiSessionShelfInput,
  type PiSessionShelfResponse,
  type PiSandboxStatusResponse,
  type PiProjectSandboxListResponse,
  type PiProjectSandboxUpdate,
  type PiSandboxDefaults,
  type PiSandboxDefaultsUpdate,
  type PiProjectSandboxState,
  type PiSandboxProfile,
  isValidSessionShelfEntry,
  isValidSessionShelfResponse,
  type PiAbortInput,
  type PiExtensionConfigResponse,
  type PiExtensionPackageInstall,
  type PiExtensionPackageInstallResponse,
  type PiMarketplaceFeaturedResponse,
  type PiMarketplacePackageDetail,
  type PiMarketplaceSearchResponse,
  type PiMarketplaceVersionsResponse,
  type PiExtensionConfigWrite,
  type PiPluginListResponse,
  type PiPluginSessionStateInput,
  type PiPluginSessionStateResponse,
  type PiPluginSessionStateUpdate,
  type PiPluginStateInput,
  type PiPluginView,
  type PiExtensionPalette,
  type PiTerminalColors,
  type PiExtensionDialogResponseInput,
  type PiExtensionSurfaceViewport,
  isValidPendingInputSummary,
} from './protocol';
import type {
  PiAttachment,
  PiSessionId,
} from './types';
import { fetchPiRuntimeHealth, getObservedPiStreamEpoch } from './transport';

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** For calls that can start a project's sandbox daemon, which the server allows 45 s. */
const SANDBOX_START_REQUEST_TIMEOUT_MS = 60_000;
const MAX_TRANSIENT_RETRIES = 1;
const TRANSIENT_RETRY_DELAY_MS = 300;

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface JsonRequestInit {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  /** An undefined or empty value is left out of the URL. */
  query?: Record<string, string | number | undefined>;
  runtimeKey?: string;
  /**
   * Ask once more after a lost connection or a daemon that is restarting.
   * On for GET. Every other call goes out once, because the server may have
   * done the work before its answer was lost; the ones that turn this on
   * only read, or carry a number the daemon drops repeats by.
   */
  retry?: boolean;
  /** Abort after this many ms instead of `DEFAULT_REQUEST_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/**
 * Package installs and updates wait on npm; the server allows them 10
 * minutes, so the page waits a little longer than that.
 */
const PACKAGE_WRITE_TIMEOUT_MS = 11 * 60 * 1000;

/**
 * A title is one short small-model round trip, which the server allows 45 s.
 * The page waits a little longer than that.
 */
const TITLE_GENERATION_REQUEST_TIMEOUT_MS = 50_000;

/** Refuse work for a server the app has left. */
const assertRuntimeUnchanged = (runtimeKey: string | undefined): void => {
  if (runtimeKey && runtimeKey !== getRuntimeKey()) {
    throw new PiRequestError('DAEMON_UNAVAILABLE', 'Runtime changed during request');
  }
};

const queryString = (query: JsonRequestInit['query'] = {}): string => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  return params.size > 0 ? `?${params}` : '';
};

const jsonRequest = async <TResponse>(path: string, init: JsonRequestInit): Promise<TResponse> => {
  const { method, body, runtimeKey } = init;
  assertRuntimeUnchanged(runtimeKey);
  const url = path + queryString(init.query);
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let retriesLeft = (init.retry ?? method === 'GET') ? MAX_TRANSIENT_RETRIES : 0;

  for (;;) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), init.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    try {
      const response = await runtimeFetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        const errorBody = (await response.json().catch(() => null)) as { error?: PiError } | null;
        const error: PiError = errorBody?.error ?? { code: 'DAEMON_REQUEST_FAILED' };
        throw new PiRequestError(error.code, error.message, response.status, error.reason, error.messages);
      }
      const result = response.status === 204 ? undefined : await response.json();
      assertRuntimeUnchanged(runtimeKey);
      return result as TResponse;
    } catch (error) {
      const isTransient = error instanceof PiRequestError
        ? error.status === 503 && (error.code === 'DAEMON_UNAVAILABLE' || error.code === 'DAEMON_TIMEOUT')
        : !(error instanceof DOMException && error.name === 'AbortError');
      if (!isTransient || retriesLeft === 0) throw error;
      retriesLeft -= 1;
    } finally {
      clearTimeout(timeoutId);
    }
    await wait(TRANSIENT_RETRY_DELAY_MS);
    assertRuntimeUnchanged(runtimeKey);
  }
};

export class PiRequestError extends Error {
  readonly code: string;
  readonly status?: number;
  /** The server's reason code, for `SANDBOX_UNAVAILABLE`. */
  readonly reason?: string;
  /** What is wrong with a refused sandbox profile (`INVALID_SANDBOX_PROFILE`). */
  readonly messages?: string[];
  constructor(code: string, message?: string, status?: number, reason?: string, messages?: unknown) {
    super(message ?? `Pi request failed: ${code}`);
    this.name = 'PiRequestError';
    this.code = code;
    if (status !== undefined) this.status = status;
    if (typeof reason === 'string') this.reason = reason;
    if (Array.isArray(messages)) this.messages = messages.filter((entry): entry is string => typeof entry === 'string');
  }
}

/**
 * A send (prompt/steer/followUp) whose outcome is unknown. The request may
 * have been accepted before a transport/network/timeout/5xx/runtime-change
 * or malformed reply, so the caller must not assume failure and must not
 * replay the send. When the send carried an `operationId`, the client has
 * already attempted the exact read-only receipt lookup; `accepted` recovers
 * through the original receipt, while every other outcome preserves this
 * error. Definite server preflight rejections (4xx except 408 and
 * `OPERATION_EXPIRED`) stay `PiRequestError` and are safe to surface
 * directly. No prompt text or sensitive content is retained on the error.
 */
export class PiSendUnconfirmedError extends Error {
  readonly code: string;
  readonly status?: number;
  /** The server's reason code, carried over from the request error. */
  readonly reason?: string;
  constructor(code: string, message?: string, options?: { status?: number; cause?: unknown; reason?: string }) {
    super(
      message ?? `Pi send outcome unknown: ${code}`,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = 'PiSendUnconfirmedError';
    this.code = code;
    if (options?.status !== undefined) this.status = options.status;
    if (typeof options?.reason === 'string') this.reason = options.reason;
  }
}

const isValidPendingInputList = (value: unknown): value is PiPendingInputListResponse => {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { sessions?: unknown; sequence?: unknown; incomplete?: unknown };
  if (!Array.isArray(candidate.sessions)) return false;
  // The main daemon's position is absent only when it failed to answer, and
  // then the list says so. Project daemon positions are checked per stream
  // where they are used.
  if (candidate.sequence === undefined) {
    if (candidate.incomplete !== true) return false;
  } else if (!Number.isSafeInteger(candidate.sequence) || (candidate.sequence as number) < 0) return false;
  for (const item of candidate.sessions) {
    if (!item || typeof item !== 'object') return false;
    const entry = item as { sessionId?: unknown; directory?: unknown; pending?: unknown };
    if (typeof entry.sessionId !== 'string' || entry.sessionId.length === 0) return false;
    if (typeof entry.directory !== 'string' || entry.directory.length === 0) return false;
    if (!isValidPendingInputSummary(entry.pending)) return false;
  }
  return true;
};

const isValidPromptResult = (value: unknown): value is PiPromptResult => {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { accepted?: unknown; messageId?: unknown; deduplicated?: unknown };
  if (candidate.accepted !== true) return false;
  if (typeof candidate.messageId !== 'string' || candidate.messageId.length === 0) return false;
  if (candidate.deduplicated !== undefined && candidate.deduplicated !== true) return false;
  return true;
};

/** Definite preflight rejections stay `PiRequestError`; everything else is unconfirmed. */
const isDefiniteSendRejection = (error: unknown): boolean => {
  if (!(error instanceof PiRequestError)) return false;
  const status = error.status;
  if (typeof status !== 'number' || !Number.isInteger(status)) return false;
  // The server answers this before any daemon sees the send: the project's
  // sandbox could not start, so nothing was accepted.
  if (status === 503 && error.code === 'SANDBOX_UNAVAILABLE') return true;
  // The session's transcript could not be read while activating it, so no
  // runtime existed to accept the send.
  if (status === 503 && (error.code === 'MALFORMED_SESSION_JSONL' || error.code === 'SESSION_JSONL_UNREADABLE')) return true;
  if (status < 400 || status > 499) return false;
  if (status === 408) return false;
  if (error.code === 'OPERATION_EXPIRED' || error.code === 'STALE_STREAM_EPOCH') return false;
  return true;
};

const toSendUnconfirmedError = (error: unknown): PiSendUnconfirmedError => {
  if (error instanceof PiSendUnconfirmedError) return error;
  if (error instanceof PiRequestError) {
    return new PiSendUnconfirmedError(error.code, error.message, { status: error.status, cause: error, reason: error.reason });
  }
  if (error instanceof DOMException && error.name === 'AbortError') {
    return new PiSendUnconfirmedError('DAEMON_TIMEOUT', error.message || 'Send timed out', { cause: error });
  }
  if (error instanceof Error) {
    return new PiSendUnconfirmedError('DAEMON_REQUEST_FAILED', error.message, { cause: error });
  }
  return new PiSendUnconfirmedError('DAEMON_REQUEST_FAILED', undefined, { cause: error });
};

/** Per-call directory scope. */
export interface PiClientScope {
  /** Canonical directory the session belongs to. */
  directory?: string;
  /** Runtime key captured at call time so a runtime switch can reject stale work. */
  runtimeKey?: string;
  /** Expected daemon lifetime for a queued send. Ordinary sends capture the
   * latest health-verified epoch at the Pi client call boundary. */
  streamEpoch?: string;
  /**
   * `listResources`-only: bypass the settled memo and force a fresh read.
   * The fresh result still shares same-revision in-flight work and
   * repopulates the memo. Explicit reload paths use this instead of
   * reaching around the cache.
   */
  reload?: boolean;
}

/** The daemon lifetime a send may go to: the one it was written for, or the current one. */
const assertSendEpochCurrent = (runtimeKey: string, sessionId: string, expected: string | undefined): string => {
  const current = getObservedPiStreamEpoch(runtimeKey, sessionId);
  if (!current || (expected ?? current) !== current) {
    throw new PiRequestError('STALE_STREAM_EPOCH', 'The Pi runtime restarted before this send could be verified.', 409);
  }
  return current;
};

// ---------------------------------------------------------------------------
// Resource discovery memo (`GET /api/pi/resources`)
// ---------------------------------------------------------------------------
//
// Two stores project the same Pi resource discovery response: prompt
// templates (`loadPrompts`, keyed by runtime + directory) and skills
// (`loadSkills`, keyed by runtime). They fire sequentially on startup, so the
// transport's concurrent-request coalescing never merges them. This memo
// shares one in-flight request plus a short settled result per
// runtime + directory scope, collapsing the sequential duplicate into a
// single GET while keeping every other behavior identical.
//
// Rules:
// - Failures never populate the memo; the next load retries the network.
// - Any successful resource mutation bumps the runtime revision, which
//   orphans older in-flight work (waiters still resolve; their results just
//   never populate the memo) so a stale completion cannot overwrite fresh
//   post-mutation data.
// - Memo entries are keyed by runtime identity, so a runtime switch can
//   never read the previous server's resources. A completion that lands
//   after a switch is returned to its waiter but not memoized.
// - Every return is an independent clone: callers never share mutable
//   state with the memo or with each other.

/** Settled `listResources` results stay fresh for one store TTL window. */
const RESOURCES_MEMO_TTL_MS = 5_000;

/** Bound on memoized scopes; entries are short-lived, so plain FIFO is enough. */
const MAX_RESOURCES_MEMO_KEYS = 32;

interface ResourcesMemoEntry {
  response: PiResourceListResponse;
  settledAt: number;
}

interface ResourcesInFlightEntry {
  revision: number;
  promise: Promise<PiResourceListResponse>;
}

const resourcesMemoByKey = new Map<string, ResourcesMemoEntry>();
const resourcesInFlightByKey = new Map<string, ResourcesInFlightEntry>();
const resourcesRevisionByRuntime = new Map<string, number>();

const resourcesCacheKey = (runtimeKey: string, directory?: string): string =>
  `${runtimeKey}\n${directory?.trim() ?? ''}`;

const getResourcesRevision = (runtimeKey: string): number =>
  resourcesRevisionByRuntime.get(runtimeKey) ?? 0;

/**
 * Drop memoized resource discovery for a server, so the next load reads
 * fresh data. Results already on their way never repopulate the memo.
 */
export const invalidateResourcesCache = (runtimeKey = getRuntimeKey()): void => {
  resourcesRevisionByRuntime.set(runtimeKey, getResourcesRevision(runtimeKey) + 1);
  for (const key of [...resourcesMemoByKey.keys()]) {
    if (key.startsWith(`${runtimeKey}\n`)) resourcesMemoByKey.delete(key);
  }
};

const memoizeResourcesResponse = (cacheKey: string, response: PiResourceListResponse): void => {
  resourcesMemoByKey.delete(cacheKey);
  resourcesMemoByKey.set(cacheKey, { response, settledAt: Date.now() });
  if (resourcesMemoByKey.size > MAX_RESOURCES_MEMO_KEYS) {
    resourcesMemoByKey.delete([...resourcesMemoByKey.keys()][0]);
  }
};

// ---------------------------------------------------------------------------
// Service class
// ---------------------------------------------------------------------------

type RequestOptions = Pick<JsonRequestInit, 'body' | 'query' | 'retry' | 'timeoutMs'>;

const request = <TResponse>(
  method: JsonRequestInit['method'],
  path: string,
  scope?: PiClientScope,
  options?: RequestOptions,
): Promise<TResponse> => (
  jsonRequest<TResponse>(`/api/pi${path}`, { method, ...options, runtimeKey: scope?.runtimeKey })
);

const sessionPath = (sessionId: PiSessionId, action = ''): string => (
  `/sessions/${encodeURIComponent(sessionId)}${action}`
);

const providerPath = (providerId: string, action: string): string => (
  `/providers/${encodeURIComponent(providerId)}${action}`
);

export class PiService {
  private currentDirectory: string | undefined;

  /** Set the directory context for non-scoped calls. */
  setDirectory(directory: string | undefined): void {
    this.currentDirectory = directory;
  }

  private directoryOf(scope?: PiClientScope): string | undefined {
    return scope?.directory ?? this.currentDirectory;
  }

  /** Runtime health — ready vs unavailable, never a synthetic idle state. */
  async health(scope?: PiClientScope): Promise<PiRuntimeHealth> {
    assertRuntimeUnchanged(scope?.runtimeKey);
    const health = await fetchPiRuntimeHealth(undefined, scope?.runtimeKey);
    if (health.state === 'ready') {
      return {
        protocolVersion: health.protocolVersion,
        state: 'ready',
        capabilities: health.capabilities,
        ...(health.streamEpoch ? { streamEpoch: health.streamEpoch } : {}),
      };
    }
    return {
      protocolVersion: health.protocolVersion,
      state: 'unavailable',
      capabilities: health.capabilities,
      ...(health.error ? { error: health.error as PiError } : {}),
    };
  }

  // ----- Projects ---------------------------------------------------------

  listProjects(scope?: PiClientScope): Promise<PiProjectListResponse> {
    return request('GET', '/projects', scope);
  }

  selectProject(directory: string, scope?: PiClientScope): Promise<PiProjectSelectResponse> {
    return request('POST', '/projects/select', scope, { body: { directory } });
  }

  // ----- Sessions ---------------------------------------------------------

  listSessions(scope?: PiClientScope): Promise<PiSessionListResponse> {
    return request('GET', '/sessions', scope, { query: { directory: this.directoryOf(scope) } });
  }

  /**
   * List every session with pending input across all directories. Throws
   * on failure — never returns an empty list on failure — so callers keep
   * prior/unknown state instead of clearing it. A 404 means an older
   * server without the endpoint; callers treat that as "feature
   * unavailable", not as authoritative empty. Malformed payloads throw
   * `DAEMON_PROTOCOL_MISMATCH`.
   */
  async listPendingInput(scope?: PiClientScope): Promise<PiPendingInputListResponse> {
    const result = await request<unknown>('GET', '/sessions/pending-input', scope);
    if (!isValidPendingInputList(result)) {
      throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH', 'Malformed pending-input list');
    }
    return result;
  }

  createSession(input: PiSessionCreateInput, scope?: PiClientScope): Promise<PiSessionDetailResponse> {
    return request('POST', '/sessions', scope, { body: input, timeoutMs: SANDBOX_START_REQUEST_TIMEOUT_MS });
  }

  getSession(sessionId: PiSessionId, scope?: PiClientScope): Promise<PiSessionDetailResponse> {
    return request('GET', sessionPath(sessionId), scope, {
      query: { directory: this.directoryOf(scope) },
      timeoutMs: SANDBOX_START_REQUEST_TIMEOUT_MS,
    });
  }

  getSessionMessages(
    sessionId: PiSessionId,
    input: { before?: string; limit?: number },
    scope?: PiClientScope,
  ): Promise<PiSessionMessagesResponse> {
    return request('GET', sessionPath(sessionId, '/messages'), scope, {
      query: { directory: this.directoryOf(scope), before: input.before, limit: input.limit },
      timeoutMs: SANDBOX_START_REQUEST_TIMEOUT_MS,
    });
  }

  async renameSession({ sessionId, title }: PiRenameInput, scope?: PiClientScope): Promise<void> {
    await request('PATCH', sessionPath(sessionId), scope, { body: { sessionId, title } });
  }

  /**
   * Rewrite a session's title from its first request and recent conversation,
   * with the small model or else the session's own. The server persists it and
   * publishes `session.updated`, so this call only reports the new title. It
   * replaces the current title.
   */
  generateSessionTitle(input: PiGenerateTitleInput, scope?: PiClientScope): Promise<PiGenerateTitleResponse> {
    return request('POST', sessionPath(input.sessionId, '/generate-title'), scope, {
      query: { directory: input.directory },
      timeoutMs: TITLE_GENERATION_REQUEST_TIMEOUT_MS,
    });
  }

  /** Stop a draft session's runtime. Any other session is left alone (`false`). */
  async discardDraftSession(sessionId: PiSessionId, scope?: PiClientScope): Promise<boolean> {
    const result = await request<{ discarded?: unknown }>('POST', sessionPath(sessionId, '/discard-draft'), scope, {
      query: { directory: scope?.directory },
    });
    return result?.discarded === true;
  }

  async deleteSession({ sessionId }: PiDeleteInput, scope?: PiClientScope): Promise<boolean> {
    try {
      await request('DELETE', sessionPath(sessionId), scope, { query: { directory: scope?.directory } });
    } catch (error) {
      const isAlreadyDeleted = error instanceof PiRequestError && error.status === 404;
      if (!isAlreadyDeleted) throw error;
    }
    return true;
  }

  async archiveSession({ sessionId, archived }: PiArchiveInput, scope?: PiClientScope): Promise<void> {
    await request('POST', sessionPath(sessionId, '/archive'), scope, {
      body: { sessionId, archived, directory: scope?.directory || undefined },
    });
  }

  /** Every session's sidebar shelf state on this server (PiChamber metadata). */
  async getSessionShelf(scope?: PiClientScope): Promise<PiSessionShelfResponse> {
    const result = await request<unknown>('GET', '/session-shelf', scope);
    if (!isValidSessionShelfResponse(result)) {
      throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH', 'Malformed session shelf');
    }
    return result;
  }

  /** Snooze or wake a session. Returns its entry after the write. */
  async setSessionShelf(input: PiSessionShelfInput, scope?: PiClientScope): Promise<PiSessionShelfEntry | null> {
    const { sessionId, ...patch } = input;
    const result = await request<{ entry: unknown }>('POST', sessionPath(sessionId, '/shelf'), scope, {
      body: { ...patch, directory: scope?.directory || undefined },
    });
    const entry = result?.entry;
    if (entry !== null && !isValidSessionShelfEntry(entry)) {
      throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH', 'Malformed session shelf entry');
    }
    return entry;
  }

  getSessionTree(sessionId: PiSessionId, scope?: PiClientScope): Promise<PiSessionTreeResponse> {
    return request('GET', sessionPath(sessionId, '/tree'), scope);
  }

  navigateSession(sessionId: PiSessionId, messageId: string, scope?: PiClientScope): Promise<PiSessionNavigateResponse> {
    return request('POST', sessionPath(sessionId, '/navigate'), scope, { body: { messageId } });
  }

  forkSession({ sessionId, messageId }: PiForkInput, scope?: PiClientScope): Promise<PiSessionDetailResponse> {
    return request('POST', sessionPath(sessionId, '/fork'), scope, {
      body: { sessionId, messageId: messageId || undefined },
      timeoutMs: SANDBOX_START_REQUEST_TIMEOUT_MS,
    });
  }

  // ----- Session operations ----------------------------------------------

  /**
   * Send a prompt without transient retries. A lost reply means the daemon
   * may have accepted the turn before a restart, so retrying would risk a
   * duplicate turn. Unconfirmed transport/5xx/timeout/runtime/malformed
   * failures attempt the exact read-only receipt lookup when `operationId`
   * is present and return the original receipt only on `accepted`; every
   * other outcome preserves the original failure as `PiSendUnconfirmedError`.
   * Definite 4xx preflight rejections (except 408/`OPERATION_EXPIRED`) stay
   * `PiRequestError`. No replay, no sensitive content in errors.
   */
  sendPrompt(input: PiPromptInput, scope?: PiClientScope): Promise<PiPromptResult> {
    return this.sendWithReceipt('prompt', input, '/prompt', scope);
  }

  sendSteer(input: PiPromptInput, scope?: PiClientScope): Promise<PiPromptResult> {
    return this.sendWithReceipt('steer', input, '/steer', scope);
  }

  sendFollowUp(input: PiPromptInput, scope?: PiClientScope): Promise<PiPromptResult> {
    return this.sendWithReceipt('followUp', input, '/follow-up', scope);
  }

  /**
   * Exact read-only receipt lookup for an uncertain send. POSTs
   * `{ kind, operationId }` to `/api/pi/sessions/:id/send-receipt` with the
   * directory scope; the daemon never invokes Pi and never replays the send.
   */
  async getSendReceipt(input: PiSendReceiptInput, scope?: PiClientScope): Promise<PiSendReceiptResult> {
    const { sessionId, kind, operationId } = input;
    const runtimeKey = scope?.runtimeKey ?? getRuntimeKey();
    const streamEpoch = assertSendEpochCurrent(runtimeKey, sessionId, input.streamEpoch ?? scope?.streamEpoch);
    const result = await request<{ status?: unknown; receipt?: unknown } | null>(
      'POST',
      sessionPath(sessionId, '/send-receipt'),
      { runtimeKey },
      { body: { kind, operationId, streamEpoch }, query: { directory: this.directoryOf(scope) }, retry: true },
    );
    assertSendEpochCurrent(runtimeKey, sessionId, streamEpoch);
    const status = result?.status;
    if (status === 'accepted' && isValidPromptResult(result?.receipt)) {
      return { status, receipt: result.receipt };
    }
    if (status === 'pending' || status === 'expired' || status === 'unknown') {
      return { status };
    }
    throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH', 'Malformed send receipt');
  }

  private async sendWithReceipt(
    kind: PiSendKind,
    input: PiPromptInput,
    action: string,
    scope?: PiClientScope,
  ): Promise<PiPromptResult> {
    const { sessionId, operationId } = input;
    const runtimeKey = scope?.runtimeKey ?? getRuntimeKey();
    let streamEpoch: string;
    try {
      assertRuntimeUnchanged(runtimeKey);
      streamEpoch = assertSendEpochCurrent(runtimeKey, sessionId, scope?.streamEpoch);
    } catch (error) {
      throw toSendUnconfirmedError(error);
    }
    try {
      const result = await request<unknown>('POST', sessionPath(sessionId, action), { runtimeKey }, {
        body: { ...input, streamEpoch },
        query: { directory: this.directoryOf(scope) },
        timeoutMs: SANDBOX_START_REQUEST_TIMEOUT_MS,
      });
      if (!isValidPromptResult(result)) {
        throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH', 'Malformed send response');
      }
      assertSendEpochCurrent(runtimeKey, sessionId, streamEpoch);
      return result;
    } catch (error) {
      if (isDefiniteSendRejection(error)) throw error;
      const isStaleEpoch = error instanceof PiRequestError && error.code === 'STALE_STREAM_EPOCH';
      if (operationId && !isStaleEpoch) {
        // A failed lookup never masks the original send outcome.
        const lookup = await this.getSendReceipt(
          { sessionId, kind, operationId, streamEpoch },
          { ...scope, runtimeKey },
        ).catch(() => null);
        if (lookup?.status === 'accepted') return lookup.receipt;
      }
      throw toSendUnconfirmedError(error);
    }
  }

  async abortSession({ sessionId }: PiAbortInput, scope?: PiClientScope): Promise<void> {
    await request('POST', sessionPath(sessionId, '/abort'), scope);
  }

  async setSessionModel({ sessionId, model }: PiSetModelInput, scope?: PiClientScope): Promise<void> {
    await request('POST', sessionPath(sessionId, '/model'), scope, { body: { sessionId, model } });
  }

  async setSessionThinking({ sessionId, thinking }: PiSetThinkingInput, scope?: PiClientScope): Promise<void> {
    await request('POST', sessionPath(sessionId, '/thinking'), scope, { body: { sessionId, thinking } });
  }

  async compactSession(input: PiCompactInput, scope?: PiClientScope): Promise<void> {
    const result = await request<{ accepted?: unknown }>('POST', sessionPath(input.sessionId, '/compact'), scope, { body: input });
    if (result.accepted !== true) throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH');
  }

  /** Starts a user shell command. Acceptance is not completion: output and
   *  the recorded result arrive as `session.bash*` events. */
  async runBash(input: PiBashInput, scope?: PiClientScope): Promise<{ id: string }> {
    const result = await request<{ accepted?: unknown; id?: unknown }>('POST', sessionPath(input.sessionId, '/bash'), scope, {
      body: {
        command: input.command,
        excludeFromContext: input.excludeFromContext || undefined,
        clientId: input.clientId || undefined,
      },
    });
    if (result?.accepted !== true || typeof result.id !== 'string') throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH');
    return { id: result.id };
  }

  async abortBash({ sessionId }: PiAbortInput, scope?: PiClientScope): Promise<void> {
    await request('POST', sessionPath(sessionId, '/bash/abort'), scope);
  }

  // ----- Providers --------------------------------------------------------

  listProviders(scope?: PiClientScope): Promise<PiProviderListResponse> {
    return request('GET', '/providers', scope);
  }

  listEngines(scope?: PiClientScope): Promise<PiEngineListResponse> {
    return request('GET', '/engines', scope);
  }

  refreshProviders(scope?: PiClientScope): Promise<PiProviderListResponse> {
    return request('POST', '/providers/refresh', scope, {
      body: scope?.directory ? { directory: scope.directory } : undefined,
    });
  }

  loginProvider(input: PiProviderLoginInput, scope?: PiClientScope): Promise<PiProviderLoginResponse> {
    return request('POST', providerPath(input.providerId, '/login'), scope, { body: input });
  }

  getProviderLogin(providerId: string, loginId: string, scope?: PiClientScope): Promise<PiProviderLoginResponse> {
    return request('GET', providerPath(providerId, `/login/${encodeURIComponent(loginId)}`), scope);
  }

  respondProviderLogin(providerId: string, loginId: string, value: string, scope?: PiClientScope): Promise<PiProviderLoginResponse> {
    return request('POST', providerPath(providerId, `/login/${encodeURIComponent(loginId)}/respond`), scope, { body: { value } });
  }

  async logoutProvider(input: PiProviderLogoutInput, scope?: PiClientScope): Promise<void> {
    await request('POST', providerPath(input.providerId, '/logout'), scope, { body: input });
  }

  getProviderConfig(providerId: string, scope?: PiClientScope): Promise<PiProviderConfigResponse> {
    return request('GET', providerPath(providerId, '/config'), scope);
  }

  setProviderModels(input: PiProviderSetModelsInput, scope?: PiClientScope): Promise<PiProviderConfigResponse> {
    return request('PUT', providerPath(input.providerId, '/models'), scope, { body: input });
  }

  addProviderModel(input: PiProviderAddModelInput, scope?: PiClientScope): Promise<PiProviderConfigResponse> {
    return request('POST', providerPath(input.providerId, '/models'), scope, { body: input.model });
  }

  // ----- Project sandboxes -----------------------------------------------

  /** Sandbox launchers on this server and whether each can run. */
  getSandboxStatus(scope?: PiClientScope): Promise<PiSandboxStatusResponse> {
    return request('GET', '/sandbox', scope);
  }

  /** Probe the launchers again (after installing one, say). */
  recheckSandbox(scope?: PiClientScope): Promise<PiSandboxStatusResponse> {
    return request('POST', '/sandbox/recheck', scope);
  }

  listProjectSandboxes(scope?: PiClientScope): Promise<PiProjectSandboxListResponse> {
    return request('GET', '/sandbox/projects', scope);
  }

  async getSandboxDefaults(scope?: PiClientScope): Promise<PiSandboxDefaults> {
    return (await request<{ defaults: PiSandboxDefaults }>('GET', '/sandbox/defaults', scope)).defaults;
  }

  /** Save the sandbox default. Send only the fields that changed; the server keeps the rest. Returns it and every project's state after it applied. */
  setSandboxDefaults(
    defaults: PiSandboxDefaultsUpdate,
    scope?: PiClientScope,
  ): Promise<{ defaults: PiSandboxDefaults; projects: PiProjectSandboxState[] }> {
    return request('PUT', '/sandbox/defaults', scope, { body: defaults });
  }

  /** Change the given fields of one project's sandbox setting; the server
   *  keeps the rest. Returns its state after the write. */
  async setProjectSandbox(projectId: string, update: PiProjectSandboxUpdate, scope?: PiClientScope): Promise<PiProjectSandboxState> {
    const path = `/sandbox/projects/${encodeURIComponent(projectId)}`;
    return (await request<{ project: PiProjectSandboxState }>('PUT', path, scope, { body: update })).project;
  }

  /** The launcher profile sandboxes run under on this server, or null when
   *  the server's platform has none. */
  getSandboxProfile(scope?: PiClientScope): Promise<PiSandboxProfile | null> {
    return this.sandboxProfile('GET', scope);
  }

  /** Save `content` as the custom profile. Refused with
   *  `INVALID_SANDBOX_PROFILE` (and `messages`) when nono does not accept it. */
  saveSandboxProfile(content: string, scope?: PiClientScope): Promise<PiSandboxProfile | null> {
    return this.sandboxProfile('PUT', scope, { content });
  }

  /** Remove the custom profile, so sandboxes use the built-in one again. */
  resetSandboxProfile(scope?: PiClientScope): Promise<PiSandboxProfile | null> {
    return this.sandboxProfile('DELETE', scope);
  }

  private async sandboxProfile(
    method: 'GET' | 'PUT' | 'DELETE',
    scope?: PiClientScope,
    body?: { content: string },
  ): Promise<PiSandboxProfile | null> {
    return (await request<{ profile: PiSandboxProfile | null }>(method, '/sandbox/profile', scope, { body })).profile;
  }

  // ----- Pi settings ------------------------------------------------------

  getSettings(scope?: PiClientScope): Promise<PiSettingsSnapshot> {
    return request('GET', '/settings', scope);
  }

  setPiSettings(input: PiSettingsUpdateInput, scope?: PiClientScope): Promise<PiSettingsUpdateResponse> {
    return request('PUT', '/settings/pi', scope, { body: input });
  }

  setPiChamberDefaults(input: PiChamberDefaultsUpdateInput, scope?: PiClientScope): Promise<Pick<PiSettingsSnapshot, 'pichamber'>> {
    return request('PUT', '/settings/defaults', scope, { body: input });
  }

  // ----- Resources --------------------------------------------------------

  async listResources(scope?: PiClientScope): Promise<PiResourceListResponse> {
    assertRuntimeUnchanged(scope?.runtimeKey);
    const runtimeKey = scope?.runtimeKey ?? getRuntimeKey();
    const cacheKey = resourcesCacheKey(runtimeKey, scope?.directory);
    const revision = getResourcesRevision(runtimeKey);
    const memoized = resourcesMemoByKey.get(cacheKey);
    if (memoized && !scope?.reload && Date.now() - memoized.settledAt < RESOURCES_MEMO_TTL_MS) {
      return structuredClone(memoized.response);
    }
    const inFlight = resourcesInFlightByKey.get(cacheKey);
    if (inFlight?.revision === revision) {
      return structuredClone(await inFlight.promise);
    }
    const promise = request<PiResourceListResponse>('GET', '/resources', scope, { query: { directory: scope?.directory } });
    const entry: ResourcesInFlightEntry = { revision, promise };
    resourcesInFlightByKey.set(cacheKey, entry);
    try {
      const response = await promise;
      if (getRuntimeKey() === runtimeKey && getResourcesRevision(runtimeKey) === revision) {
        memoizeResourcesResponse(cacheKey, response);
      }
      return structuredClone(response);
    } finally {
      if (resourcesInFlightByKey.get(cacheKey) === entry) resourcesInFlightByKey.delete(cacheKey);
    }
  }

  listCommands(directory?: string, scope?: PiClientScope): Promise<PiCommandListResponse> {
    return request('GET', '/commands', scope, { query: { directory } });
  }

  listSnippets(directory?: string, scope?: PiClientScope): Promise<PiSnippetListResponse> {
    return request('GET', '/snippets', scope, { query: { directory } });
  }

  createSnippet(input: PiSnippetCreateInput, scope?: PiClientScope): Promise<PiSnippetListResponse> {
    return request('POST', '/snippets', scope, { body: input });
  }

  updateSnippet(snippetId: string, input: PiSnippetUpdateInput, directory?: string, scope?: PiClientScope): Promise<PiSnippetListResponse> {
    return request('PUT', `/snippets/${encodeURIComponent(snippetId)}`, scope, { body: input, query: { directory } });
  }

  deleteSnippet(snippetId: string, directory?: string, scope?: PiClientScope): Promise<PiSnippetListResponse> {
    return request('DELETE', `/snippets/${encodeURIComponent(snippetId)}`, scope, { query: { directory } });
  }

  updateResource(input: PiResourceUpdateInput, scope?: PiClientScope): Promise<PiResourceListResponse> {
    return this.writeResource('PUT', `/${encodeURIComponent(input.resourceId)}`, scope, {
      body: input,
      query: { directory: input.directory ?? scope?.directory },
    });
  }

  createPromptTemplate(input: PiPromptTemplateCreateInput, directory?: string, scope?: PiClientScope): Promise<PiResourceListResponse> {
    return this.writeResource('POST', '/prompts', scope, {
      body: input,
      query: { directory: directory ?? input.directory ?? scope?.directory },
    });
  }

  updatePromptTemplate(resourceId: string, input: PiPromptTemplateUpdateInput, directory?: string, scope?: PiClientScope): Promise<PiResourceListResponse> {
    return this.writeResource('PUT', `/prompts/${encodeURIComponent(resourceId)}`, scope, {
      body: input,
      query: { directory: directory ?? input.directory ?? scope?.directory },
    });
  }

  deletePromptTemplate(resourceId: string, directory?: string, scope?: PiClientScope): Promise<PiResourceListResponse> {
    return this.writeResource('DELETE', `/prompts/${encodeURIComponent(resourceId)}`, scope, {
      query: { directory: directory ?? scope?.directory },
    });
  }

  private async writeResource(
    method: 'POST' | 'PUT' | 'DELETE',
    path: string,
    scope: PiClientScope | undefined,
    options: RequestOptions,
  ): Promise<PiResourceListResponse> {
    const runtimeKey = scope?.runtimeKey ?? getRuntimeKey();
    const response = await request<PiResourceListResponse>(method, `/resources${path}`, scope, options);
    invalidateResourcesCache(runtimeKey);
    return response;
  }

  // ----- Attachments ------------------------------------------------------

  async uploadAttachment(
    file: Blob,
    input: { filename: string; mime: string; signal?: AbortSignal; onProgress?: (progress: RuntimeUploadProgress) => void },
    scope?: PiClientScope,
  ): Promise<PiAttachment & { expiresAt: number }> {
    assertRuntimeUnchanged(scope?.runtimeKey);
    const response = await runtimeUpload('/api/pi/attachments', file, input);
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: PiError } | null;
      const error = body?.error ?? { code: 'ATTACHMENT_FAILED' };
      throw new PiRequestError(error.code, error.message, response.status);
    }
    const result = (await response.json()) as PiAttachmentCreateResponse;
    assertRuntimeUnchanged(scope?.runtimeKey);
    return result.attachment;
  }

  async deleteAttachment(id: string, scope?: PiClientScope): Promise<void> {
    await request('DELETE', `/attachments/${encodeURIComponent(id)}`, scope);
  }

  // ----- Plugins ----------------------------------------------------------

  /** Plugins with their state resolved for `directory` (global values when omitted). */
  listPlugins(directory?: string, scope?: PiClientScope): Promise<PiPluginListResponse> {
    return request('GET', '/plugins', scope, { query: { directory } });
  }

  /** Turn a plugin on or off. Its agent half follows at the next safe edge. */
  setPluginEnabled(id: string, enabled: boolean, scope?: PiClientScope): Promise<PiPluginView> {
    return request('PUT', `/plugins/${encodeURIComponent(id)}`, scope, { body: { enabled } });
  }

  /** Set one plugin state value; the reply is resolved for `input.directory`. */
  setPluginState(id: string, input: PiPluginStateInput, scope?: PiClientScope): Promise<PiPluginView> {
    return request('PUT', `/plugins/${encodeURIComponent(id)}/state`, scope, { body: input });
  }

  /** A session's own plugin values (composer switches). */
  getPluginSessionState(sessionId: string, scope?: PiClientScope): Promise<PiPluginSessionStateResponse> {
    return request('GET', `/plugins${sessionPath(sessionId)}`, scope);
  }

  /** Set or clear (`value: null`) one session's own plugin value. */
  setPluginSessionState(id: string, sessionId: string, input: PiPluginSessionStateInput, scope?: PiClientScope): Promise<PiPluginSessionStateUpdate> {
    return request('PUT', `/plugins/${encodeURIComponent(id)}${sessionPath(sessionId)}`, scope, { body: input });
  }

  // ----- Extensions -------------------------------------------------------

  /**
   * Extensions and packages Pi knows for `directory` (global only when
   * omitted), with whether each loads. Reading never installs anything.
   */
  getExtensionConfig(directory?: string, scope?: PiClientScope): Promise<PiExtensionConfigResponse> {
    return request('GET', '/extensions/config', scope, { query: { directory } });
  }

  /**
   * Turn an extension on or off globally, or set a project's override. The
   * answer is the fresh list; `deferred` when a busy session delays it.
   */
  setExtensionConfig(id: string, input: PiExtensionConfigWrite, scope?: PiClientScope): Promise<PiExtensionConfigResponse> {
    return request('PUT', `/extensions/config/${encodeURIComponent(id)}`, scope, { body: input });
  }

  /**
   * Remove an installed package (what `pi remove` does). A project package
   * needs its `directory`. The answer is the fresh list.
   */
  removeExtensionPackage(id: string, directory?: string, scope?: PiClientScope): Promise<PiExtensionConfigResponse> {
    return request('DELETE', `/extensions/packages/${encodeURIComponent(id)}`, scope, { query: { directory } });
  }

  /**
   * Install an npm package (what `pi install npm:<name>` does, or with `-l`
   * for a project). npm can take minutes; the answer is the fresh list.
   */
  installExtensionPackage(input: PiExtensionPackageInstall, scope?: PiClientScope): Promise<PiExtensionPackageInstallResponse> {
    return request('POST', '/extensions/packages', scope, { body: input, timeoutMs: PACKAGE_WRITE_TIMEOUT_MS });
  }

  /** Update an installed npm or git package (what `pi update <source>` does). */
  updateExtensionPackage(id: string, directory?: string, scope?: PiClientScope): Promise<PiExtensionConfigResponse> {
    return request('POST', `/extensions/packages/${encodeURIComponent(id)}/update`, scope, {
      query: { directory },
      timeoutMs: PACKAGE_WRITE_TIMEOUT_MS,
    });
  }

  // ----- Marketplace -----------------------------------------------------

  /** One page of Pi packages on npm; `from` is the previous page's `nextFrom`. */
  searchMarketplace(
    input: { query?: string; from?: number; pichamberOnly?: boolean },
    scope?: PiClientScope,
  ): Promise<PiMarketplaceSearchResponse> {
    return request('GET', '/marketplace/search', scope, {
      query: { q: input.query, from: input.from || undefined, pichamber: input.pichamberOnly ? '1' : undefined },
    });
  }

  getMarketplaceFeatured(scope?: PiClientScope): Promise<PiMarketplaceFeaturedResponse> {
    return request('GET', '/marketplace/featured', scope);
  }

  getMarketplacePackage(name: string, scope?: PiClientScope): Promise<PiMarketplacePackageDetail> {
    return request('GET', '/marketplace/package', scope, { query: { name } });
  }

  /** Latest versions of npm packages, for update checks. */
  getMarketplaceVersions(names: string[], scope?: PiClientScope): Promise<PiMarketplaceVersionsResponse> {
    return request('GET', '/marketplace/versions', scope, { query: { names: names.join(',') } });
  }

  /**
   * Pi's colours for extension surfaces drawn with these terminal colours:
   * Pi's system theme generated from them, or the user's named Pi theme.
   */
  getExtensionPalette(terminal: PiTerminalColors, scope?: PiClientScope): Promise<PiExtensionPalette> {
    return request('POST', '/extensions/palette', scope, { body: { terminal }, retry: true });
  }

  /** Answer a blocking extension dialog. Omit all answer fields to cancel. */
  async respondToExtensionDialog(input: PiExtensionDialogResponseInput, scope?: PiClientScope): Promise<void> {
    await request('POST', '/extensions/respond', scope, { body: input });
  }

  /**
   * Click on a composer control an extension declared: ask for `value` (a
   * toggle's new boolean, a cycle option's value, nothing for an action).
   * The daemon runs the extension's own command for it; `ran` is false when
   * the control is gone or already has that value. The new value arrives as
   * an `extension.control` event, never in this answer.
   */
  runExtensionControl(
    input: { sessionId: string; id: string; value?: string | boolean; clientId?: string },
    scope?: PiClientScope,
  ): Promise<{ ran: boolean }> {
    return this.runForExtension('/extensions/control', input, scope);
  }

  /**
   * Click on a card action: runs
   * the extension's own `command` with `args`, like a composer control. The
   * daemon refuses a command the session's extensions do not register
   * (`COMMAND_UNAVAILABLE`), so it never reaches the model as a prompt, and
   * nothing is added to the transcript.
   */
  runExtensionCommand(
    input: { sessionId: string; command: string; args?: string; clientId?: string },
    scope?: PiClientScope,
  ): Promise<{ ran: boolean }> {
    return this.runForExtension('/extensions/command', input, scope);
  }

  private async runForExtension(path: string, input: object, scope?: PiClientScope): Promise<{ ran: boolean }> {
    // The folder routes a session the server has not written yet (a draft)
    // to the daemon that runs its project.
    const result = await request<{ ran?: unknown }>('POST', path, scope, {
      body: { ...input, directory: scope?.directory || undefined },
    });
    return { ran: result?.ran === true };
  }

  /**
   * Sends one `ctx.ui.custom()` request: keys (`input`), this client's
   * viewport (`viewport`, `claim` makes it drive the size), the host Close
   * button (`close`), a panel picked in a tab stack (`focus`), Show or Hide
   * for an overlay its own `visible()` rule keeps off this screen
   * (`reveal`), or a full-frame refresh after a missed patch (`refresh`). A
   * surface that already closed rejects with
   * `EXTENSION_SURFACE_NOT_OPEN`.
   */
  async sendExtensionSurface(
    action: 'input' | 'viewport' | 'close' | 'focus' | 'reveal' | 'refresh',
    input: {
      sessionId: string;
      directory?: string;
      surfaceId?: string;
      clientId?: string;
      viewport?: PiExtensionSurfaceViewport;
      items?: string[];
      claim?: boolean;
      revealed?: boolean;
    },
    scope?: PiClientScope,
  ): Promise<void> {
    const { sessionId, ...body } = input;
    await request('POST', sessionPath(sessionId, `/extensions/custom/${action}`), scope, {
      body,
      // A refresh only asks for full frames. Keys (and `close`, which is one
      // Esc press) must never be typed twice.
      retry: action === 'refresh',
    });
  }

  /** Update extension editor draft mirror text for a session. */
  async updateExtensionDraft(
    input: { sessionId: string; text: string; revision: number; directory?: string },
    scope?: PiClientScope,
  ): Promise<void> {
    const { sessionId, text, revision, directory } = input;
    await request('POST', sessionPath(sessionId, '/editor-draft'), scope, {
      body: { text, revision, directory: directory || undefined },
      // The daemon ignores a revision it already has.
      retry: true,
    });
  }
}

/** Global, non-directory-scoped service. */
export const piClient = new PiService();
