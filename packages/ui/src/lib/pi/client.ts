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
 * The facade is a plain class so consumers can use one per directory
 * A `piClient` singleton
 * is exported for global, non-directory-scoped calls.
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
  type PiProviderStatusResponse,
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
  type PiAttachmentCreateInput,
  type PiAttachmentCreateResponse,
  type PiSetModelInput,
  type PiSetThinkingInput,
  type PiBashInput,
  type PiCompactInput,
  type PiForkInput,
  type PiCloneInput,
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
  type PiExtensionListResponse,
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
  PiModelRef,
  PiSessionId,
  PiThinkingLevel,
} from './types';
import { fetchPiRuntimeHealth, getObservedPiStreamEpoch } from './transport';

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** For calls that can start a project's sandbox daemon, which the server allows 45 s. */
const SANDBOX_START_REQUEST_TIMEOUT_MS = 60_000;
const MAX_TRANSIENT_RETRIES = 1;
const TRANSIENT_RETRY_DELAY_MS = 300;

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface JsonRequestInit<TBody> {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: TBody;
  query?: Record<string, string | number | boolean>;
  signal?: AbortSignal;
  runtimeKey?: string;
  /**
   * Per-request retry control. When `false`, transient 503/network retries
   * are disabled and the request is attempted exactly once. Sends
   * (prompt/steer/followUp) must pass `false`: an accepted send whose reply
   * was lost cannot be retried across a daemon restart without risking a
   * duplicate turn. Custom-surface key input must pass `false` too: a
   * replayed batch would type the same keys twice. All other callers keep
   * the default transient retry.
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

const jsonRequest = async <TBody, TResponse>(
  path: string,
  init: JsonRequestInit<TBody>,
): Promise<TResponse> => {
  const requestRuntimeKey = init.runtimeKey;
  if (requestRuntimeKey && requestRuntimeKey !== getRuntimeKey()) {
    throw new PiRequestError('DAEMON_UNAVAILABLE', 'Runtime changed during request');
  }
  const query = init.query
    ? `?${new URLSearchParams(
        Object.entries(init.query).map(([key, value]) => [key, String(value)]),
      ).toString()}`
    : '';
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  const allowRetry = init.retry !== false;
  const maxTransientRetries = allowRetry ? MAX_TRANSIENT_RETRIES : 0;

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxTransientRetries; attempt += 1) {
    if (attempt > 0) {
      if (init.signal?.aborted) break;
      if (requestRuntimeKey && requestRuntimeKey !== getRuntimeKey()) {
        throw new PiRequestError('DAEMON_UNAVAILABLE', 'Runtime changed during request');
      }
      await wait(TRANSIENT_RETRY_DELAY_MS);
      if (init.signal?.aborted) break;
      if (requestRuntimeKey && requestRuntimeKey !== getRuntimeKey()) {
        throw new PiRequestError('DAEMON_UNAVAILABLE', 'Runtime changed during request');
      }
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), init.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    const externalSignal = init.signal;
    const onAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const response = await runtimeFetch(path + query, {
        method: init.method,
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: controller.signal,
      });
      if (!response.ok) {
        const errorBody = (await response.json().catch(() => null)) as { error?: PiError } | null;
        const error: PiError = errorBody?.error ?? { code: 'DAEMON_REQUEST_FAILED' };
        const isTransient = response.status === 503 && (error.code === 'DAEMON_UNAVAILABLE' || error.code === 'DAEMON_TIMEOUT');
        if (isTransient && attempt < maxTransientRetries && !externalSignal?.aborted) {
          lastError = new PiRequestError(error.code, error.message, response.status);
          continue;
        }
        throw new PiRequestError(error.code, error.message, response.status, error.reason, error.messages);
      }
      if (response.status === 204) {
        if (requestRuntimeKey && requestRuntimeKey !== getRuntimeKey()) {
          throw new PiRequestError('DAEMON_UNAVAILABLE', 'Runtime changed during request');
        }
        return undefined as TResponse;
      }
      const result = (await response.json()) as TResponse;
      if (requestRuntimeKey && requestRuntimeKey !== getRuntimeKey()) {
        throw new PiRequestError('DAEMON_UNAVAILABLE', 'Runtime changed during request');
      }
      return result;
    } catch (err) {
      lastError = err;
      if (err instanceof PiRequestError) {
        throw err;
      }
      const isAbort = externalSignal?.aborted || (err instanceof DOMException && err.name === 'AbortError');
      if (isAbort) {
        throw err;
      }
      if (attempt < maxTransientRetries && !externalSignal?.aborted) {
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onAbort);
      }
    }
  }

  throw lastError;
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
    if (options?.cause !== undefined && (this as { cause?: unknown }).cause === undefined) {
      (this as { cause?: unknown }).cause = options.cause;
    }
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

const assertRuntimeUnchanged = (scope?: PiClientScope): void => {
  if (!scope?.runtimeKey) return;
  if (scope.runtimeKey !== getRuntimeKey()) {
    throw new PiRequestError('DAEMON_UNAVAILABLE', 'Runtime changed during request');
  }
};

const assertSendEpochCurrent = (runtimeKey: string, sessionId: string, streamEpoch: string | undefined): string => {
  const current = getObservedPiStreamEpoch(runtimeKey, sessionId);
  if (!streamEpoch || !current || streamEpoch !== current) {
    throw new PiRequestError('STALE_STREAM_EPOCH', 'The Pi runtime restarted before this send could be verified.', 409);
  }
  return streamEpoch;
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

const clearResourcesMemoForRuntime = (runtimeKey: string): void => {
  resourcesRevisionByRuntime.set(runtimeKey, getResourcesRevision(runtimeKey) + 1);
  const prefix = `${runtimeKey}\n`;
  for (const key of [...resourcesMemoByKey.keys()]) {
    if (key.startsWith(prefix)) resourcesMemoByKey.delete(key);
  }
};

/**
 * Drop memoized resource discovery for the active runtime so the next load
 * reads fresh data. Bumps the runtime revision so in-flight results from
 * before the invalidation never repopulate the memo. With a non-empty
 * directory only that scope is dropped (the revision still advances for
 * every scope: a global prompt edit can affect all directory listings, so
 * in-flight work is never trusted after any resource invalidation).
 */
export const invalidateResourcesCache = (directory?: string | null): void => {
  const runtimeKey = getRuntimeKey();
  resourcesRevisionByRuntime.set(runtimeKey, getResourcesRevision(runtimeKey) + 1);
  if (typeof directory === 'string' && directory.trim().length > 0) {
    resourcesMemoByKey.delete(resourcesCacheKey(runtimeKey, directory));
    return;
  }
  const prefix = `${runtimeKey}\n`;
  for (const key of [...resourcesMemoByKey.keys()]) {
    if (key.startsWith(prefix)) resourcesMemoByKey.delete(key);
  }
};

const memoizeResourcesResponse = (
  cacheKey: string,
  response: PiResourceListResponse,
  settledAt: number,
): void => {
  if (resourcesMemoByKey.size >= MAX_RESOURCES_MEMO_KEYS) {
    const now = Date.now();
    for (const [key, entry] of resourcesMemoByKey) {
      if (now - entry.settledAt >= RESOURCES_MEMO_TTL_MS) resourcesMemoByKey.delete(key);
    }
    while (resourcesMemoByKey.size >= MAX_RESOURCES_MEMO_KEYS) {
      const oldest = resourcesMemoByKey.keys().next().value;
      if (typeof oldest !== 'string') break;
      resourcesMemoByKey.delete(oldest);
    }
  }
  resourcesMemoByKey.set(cacheKey, { response, settledAt });
};

// ---------------------------------------------------------------------------
// Service class
// ---------------------------------------------------------------------------

export class PiService {
  private currentDirectory: string | undefined;

  /** Set the directory context for non-scoped calls. */
  setDirectory(directory: string | undefined): void {
    this.currentDirectory = directory;
  }

  getDirectory(): string | undefined {
    return this.currentDirectory;
  }

  /** Runtime health — ready vs unavailable, never a synthetic idle state. */
  async health(scope?: PiClientScope): Promise<PiRuntimeHealth> {
    assertRuntimeUnchanged(scope);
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

  async listProjects(scope?: PiClientScope): Promise<PiProjectListResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiProjectListResponse>('/api/pi/projects', {
      method: 'GET',
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  async selectProject(directory: string, scope?: PiClientScope): Promise<PiProjectSelectResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<{ directory: string }, PiProjectSelectResponse>('/api/pi/projects/select', {
      method: 'POST',
      body: { directory },
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  // ----- Sessions ---------------------------------------------------------

  async listSessions(scope?: PiClientScope): Promise<PiSessionListResponse> {
    assertRuntimeUnchanged(scope);
    const directory = scope?.directory ?? this.currentDirectory;
    return jsonRequest<undefined, PiSessionListResponse>('/api/pi/sessions', {
      method: 'GET',
      ...(directory ? { query: { directory } } : {}),
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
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
    assertRuntimeUnchanged(scope);
    const result = await jsonRequest<undefined, PiPendingInputListResponse>('/api/pi/sessions/pending-input', {
      method: 'GET',
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
    if (!isValidPendingInputList(result)) {
      throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH', 'Malformed pending-input list');
    }
    return result;
  }

  async createSession(input: PiSessionCreateInput, scope?: PiClientScope): Promise<PiSessionDetailResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<PiSessionCreateInput, PiSessionDetailResponse>('/api/pi/sessions', {
      method: 'POST',
      body: input,
      timeoutMs: SANDBOX_START_REQUEST_TIMEOUT_MS,
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  async getSession(sessionId: PiSessionId, scope?: PiClientScope): Promise<PiSessionDetailResponse> {
    assertRuntimeUnchanged(scope);
    const directory = scope?.directory ?? this.currentDirectory;
    return jsonRequest<undefined, PiSessionDetailResponse>(
      `/api/pi/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: 'GET',
        timeoutMs: SANDBOX_START_REQUEST_TIMEOUT_MS,
        ...(directory ? { query: { directory } } : {}),
        ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
      },
    );
  }

  async getSessionMessages(
    sessionId: PiSessionId,
    input: { before?: string; limit?: number },
    scope?: PiClientScope,
  ): Promise<PiSessionMessagesResponse> {
    assertRuntimeUnchanged(scope);
    const directory = scope?.directory ?? this.currentDirectory;
    return jsonRequest<undefined, PiSessionMessagesResponse>(
      `/api/pi/sessions/${encodeURIComponent(sessionId)}/messages`,
      {
        method: 'GET',
        timeoutMs: SANDBOX_START_REQUEST_TIMEOUT_MS,
        query: {
          ...(directory ? { directory } : {}),
          ...(input.before ? { before: input.before } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        },
        ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
      },
    );
  }

  async renameSession(input: PiRenameInput, scope?: PiClientScope): Promise<void> {
    assertRuntimeUnchanged(scope);
    await jsonRequest<{ title: string; sessionId: PiSessionId }, undefined>(
      `/api/pi/sessions/${encodeURIComponent(input.sessionId)}`,
      {
        method: 'PATCH',
        body: { sessionId: input.sessionId, title: input.title },
        ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
      },
    );
  }

  /**
   * Rewrite a session's title from its first request and recent conversation,
   * with the small model or else the session's own. The server persists it and publishes `session.updated`, so this
   * call only reports the new title. It replaces the current title.
   */
  async generateSessionTitle(
    input: PiGenerateTitleInput,
    scope?: PiClientScope,
  ): Promise<PiGenerateTitleResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiGenerateTitleResponse>(
      `/api/pi/sessions/${encodeURIComponent(input.sessionId)}/generate-title`,
      {
        method: 'POST',
        timeoutMs: TITLE_GENERATION_REQUEST_TIMEOUT_MS,
        ...(input.directory ? { query: { directory: input.directory } } : {}),
        ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
      },
    );
  }

  /** Stop a draft session's runtime. Any other session is left alone (`false`). */
  async discardDraftSession(sessionId: PiSessionId, scope?: PiClientScope): Promise<boolean> {
    assertRuntimeUnchanged(scope);
    const result = await jsonRequest<undefined, { discarded?: unknown }>(
      `/api/pi/sessions/${encodeURIComponent(sessionId)}/discard-draft`,
      {
        method: 'POST',
        ...(scope?.directory ? { query: { directory: scope.directory } } : {}),
        ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
      },
    );
    return result?.discarded === true;
  }

  async deleteSession(input: PiDeleteInput, scope?: PiClientScope): Promise<boolean> {
    assertRuntimeUnchanged(scope);
    try {
      await jsonRequest<undefined, undefined>(
        `/api/pi/sessions/${encodeURIComponent(input.sessionId)}`,
        {
          method: 'DELETE',
          ...(scope?.directory ? { query: { directory: scope.directory } } : {}),
          ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
        },
      );
      return true;
    } catch (error) {
      if (error instanceof PiRequestError && error.status === 404) {
        // Already deleted is success.
        return true;
      }
      throw error;
    }
  }

  async archiveSession(input: PiArchiveInput, scope?: PiClientScope): Promise<void> {
    assertRuntimeUnchanged(scope);
    await jsonRequest<{ sessionId: PiSessionId; archived: boolean; directory?: string }, undefined>(
      `/api/pi/sessions/${encodeURIComponent(input.sessionId)}/archive`,
      {
        method: 'POST',
        body: { sessionId: input.sessionId, archived: input.archived, ...(scope?.directory ? { directory: scope.directory } : {}) },
        ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
      },
    );
  }

  /** Every session's sidebar shelf state on this server (PiChamber metadata). */
  async getSessionShelf(scope?: PiClientScope): Promise<PiSessionShelfResponse> {
    assertRuntimeUnchanged(scope);
    const result = await jsonRequest<undefined, PiSessionShelfResponse>('/api/pi/session-shelf', {
      method: 'GET',
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
    if (!isValidSessionShelfResponse(result)) {
      throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH', 'Malformed session shelf');
    }
    return result;
  }

  /** Snooze or wake a session. Returns its entry after the write. */
  async setSessionShelf(input: PiSessionShelfInput, scope?: PiClientScope): Promise<PiSessionShelfEntry | null> {
    assertRuntimeUnchanged(scope);
    const { sessionId, ...patch } = input;
    const result = await jsonRequest<Omit<PiSessionShelfInput, 'sessionId'> & { directory?: string }, { entry: unknown }>(
      `/api/pi/sessions/${encodeURIComponent(sessionId)}/shelf`,
      {
        method: 'POST',
        body: { ...patch, ...(scope?.directory ? { directory: scope.directory } : {}) },
        ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
      },
    );
    const entry = result?.entry;
    if (entry !== null && !isValidSessionShelfEntry(entry)) {
      throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH', 'Malformed session shelf entry');
    }
    return entry;
  }

  async getSessionTree(sessionId: PiSessionId, scope?: PiClientScope): Promise<PiSessionTreeResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiSessionTreeResponse>(
      `/api/pi/sessions/${encodeURIComponent(sessionId)}/tree`,
      { method: 'GET', ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
  }

  async navigateSession(
    sessionId: PiSessionId,
    messageId: string,
    scope?: PiClientScope,
  ): Promise<PiSessionNavigateResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<{ messageId: string }, PiSessionNavigateResponse>(
      `/api/pi/sessions/${encodeURIComponent(sessionId)}/navigate`,
      { method: 'POST', body: { messageId }, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
  }

  async forkSession(input: PiForkInput, scope?: PiClientScope): Promise<PiSessionDetailResponse> {
    assertRuntimeUnchanged(scope);
    // The daemon protocol nests the message id under the request; we keep
    // the wire body aligned with the daemon IPC.
    return jsonRequest<{ sessionId: PiSessionId; messageId?: string }, PiSessionDetailResponse>(
      `/api/pi/sessions/${encodeURIComponent(input.sessionId)}/fork`,
      {
        method: 'POST',
        timeoutMs: SANDBOX_START_REQUEST_TIMEOUT_MS,
        body: {
          sessionId: input.sessionId,
          ...(input.messageId ? { messageId: input.messageId } : {}),
        },
        ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
      },
    );
  }

  async cloneSession(input: PiCloneInput, scope?: PiClientScope): Promise<PiSessionDetailResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<PiCloneInput, PiSessionDetailResponse>(
      `/api/pi/sessions/${encodeURIComponent(input.sessionId)}/clone`,
      { method: 'POST', body: input, timeoutMs: SANDBOX_START_REQUEST_TIMEOUT_MS, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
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
  async sendPrompt(input: PiPromptInput, scope?: PiClientScope): Promise<PiPromptResult> {
    return this.sendWithReceipt(
      'prompt',
      input,
      `/api/pi/sessions/${encodeURIComponent(input.sessionId)}/prompt`,
      scope,
    );
  }

  async sendSteer(input: PiPromptInput, scope?: PiClientScope): Promise<PiPromptResult> {
    return this.sendWithReceipt(
      'steer',
      input,
      `/api/pi/sessions/${encodeURIComponent(input.sessionId)}/steer`,
      scope,
    );
  }

  async sendFollowUp(input: PiPromptInput, scope?: PiClientScope): Promise<PiPromptResult> {
    return this.sendWithReceipt(
      'followUp',
      input,
      `/api/pi/sessions/${encodeURIComponent(input.sessionId)}/follow-up`,
      scope,
    );
  }

  /**
   * Exact read-only receipt lookup for an uncertain send. POSTs
   * `{ kind, operationId }` to `/api/pi/sessions/:id/send-receipt` with the
   * directory scope; the daemon never invokes Pi and never replays the send.
   */
  async getSendReceipt(input: PiSendReceiptInput, scope?: PiClientScope): Promise<PiSendReceiptResult> {
    const runtimeKey = scope?.runtimeKey ?? getRuntimeKey();
    assertRuntimeUnchanged({ ...scope, runtimeKey });
    const streamEpoch = assertSendEpochCurrent(runtimeKey, input.sessionId, input.streamEpoch ?? scope?.streamEpoch ?? getObservedPiStreamEpoch(runtimeKey, input.sessionId));
    const directory = scope?.directory ?? this.currentDirectory;
    const result = await jsonRequest<{ kind: PiSendKind; operationId: string; streamEpoch: string }, unknown>(
      `/api/pi/sessions/${encodeURIComponent(input.sessionId)}/send-receipt`,
      {
        method: 'POST',
        body: { kind: input.kind, operationId: input.operationId, streamEpoch },
        ...(directory ? { query: { directory } } : {}),
        runtimeKey,
      },
    );
    assertRuntimeUnchanged({ ...scope, runtimeKey });
    assertSendEpochCurrent(runtimeKey, input.sessionId, streamEpoch);
    if (!result || typeof result !== 'object') {
      throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH', 'Malformed send receipt');
    }
    const status = (result as { status?: unknown }).status;
    if (status === 'accepted') {
      const receipt = (result as { receipt?: unknown }).receipt;
      if (!isValidPromptResult(receipt)) {
        throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH', 'Malformed send receipt');
      }
      return { status: 'accepted', receipt };
    }
    if (status === 'pending' || status === 'expired' || status === 'unknown') {
      return { status };
    }
    throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH', 'Malformed send receipt');
  }

  private async sendWithReceipt(
    kind: PiSendKind,
    input: PiPromptInput,
    path: string,
    scope?: PiClientScope,
  ): Promise<PiPromptResult> {
    const runtimeKey = scope?.runtimeKey ?? getRuntimeKey();
    let streamEpoch: string;
    try {
      assertRuntimeUnchanged({ ...scope, runtimeKey });
      streamEpoch = assertSendEpochCurrent(runtimeKey, input.sessionId, scope?.streamEpoch ?? getObservedPiStreamEpoch(runtimeKey, input.sessionId));
    } catch (error) {
      throw toSendUnconfirmedError(error);
    }
    const directory = scope?.directory ?? this.currentDirectory;
    try {
      const result = await jsonRequest<PiPromptInput & { streamEpoch: string }, unknown>(
        path,
        {
          method: 'POST',
          body: { ...input, streamEpoch },
          ...(directory ? { query: { directory } } : {}),
          runtimeKey,
          retry: false,
          timeoutMs: SANDBOX_START_REQUEST_TIMEOUT_MS,
        },
      );
      if (!isValidPromptResult(result)) {
        throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH', 'Malformed send response');
      }
      assertRuntimeUnchanged({ ...scope, runtimeKey });
      assertSendEpochCurrent(runtimeKey, input.sessionId, streamEpoch);
      return result;
    } catch (error) {
      if (error instanceof PiRequestError && error.code === 'STALE_STREAM_EPOCH') {
        throw toSendUnconfirmedError(error);
      }
      if (isDefiniteSendRejection(error)) {
        throw error;
      }
      const operationId = input.operationId;
      if (typeof operationId === 'string' && operationId.length > 0) {
        try {
          assertRuntimeUnchanged({ ...scope, runtimeKey });
          const getReceipt = this.getSendReceipt;
          if (!getReceipt) {
            throw new PiRequestError('DAEMON_UNAVAILABLE', 'Send receipt lookup unavailable');
          }
          const lookup: unknown = await getReceipt.call(
            this,
            { sessionId: input.sessionId, kind, operationId, streamEpoch },
            { ...scope, runtimeKey, streamEpoch },
          );
          assertRuntimeUnchanged({ ...scope, runtimeKey });
          if (
            typeof lookup === 'object'
            && lookup !== null
            && (lookup as { status?: unknown }).status === 'accepted'
            && isValidPromptResult((lookup as { receipt?: unknown }).receipt)
          ) {
            return (lookup as { receipt: PiPromptResult }).receipt;
          }
        } catch {
          // A failed lookup never masks the original send outcome.
        }
      }
      throw toSendUnconfirmedError(error);
    }
  }

  async abortSession(input: PiAbortInput, scope?: PiClientScope): Promise<void> {
    assertRuntimeUnchanged(scope);
    await jsonRequest<undefined, undefined>(
      `/api/pi/sessions/${encodeURIComponent(input.sessionId)}/abort`,
      { method: 'POST', ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
  }

  async setSessionModel(input: PiSetModelInput, scope?: PiClientScope): Promise<void> {
    assertRuntimeUnchanged(scope);
    await jsonRequest<{ sessionId: PiSessionId; model: PiModelRef }, undefined>(
      `/api/pi/sessions/${encodeURIComponent(input.sessionId)}/model`,
      { method: 'POST', body: { sessionId: input.sessionId, model: input.model }, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
  }

  async setSessionThinking(input: PiSetThinkingInput, scope?: PiClientScope): Promise<void> {
    assertRuntimeUnchanged(scope);
    await jsonRequest<{ sessionId: PiSessionId; thinking: PiThinkingLevel }, undefined>(
      `/api/pi/sessions/${encodeURIComponent(input.sessionId)}/thinking`,
      { method: 'POST', body: { sessionId: input.sessionId, thinking: input.thinking }, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
  }

  async compactSession(input: PiCompactInput, scope?: PiClientScope): Promise<void> {
    assertRuntimeUnchanged(scope);
    const result = await jsonRequest<PiCompactInput, { accepted: true }>(
      `/api/pi/sessions/${encodeURIComponent(input.sessionId)}/compact`,
      { method: 'POST', body: input, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
    if (result.accepted !== true) throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH');
  }

  /** Starts a user shell command. Acceptance is not completion: output and
   *  the recorded result arrive as `session.bash*` events. */
  async runBash(input: PiBashInput, scope?: PiClientScope): Promise<{ id: string }> {
    assertRuntimeUnchanged(scope);
    const result = await jsonRequest<Omit<PiBashInput, 'sessionId'>, { accepted: true; id: string }>(
      `/api/pi/sessions/${encodeURIComponent(input.sessionId)}/bash`,
      {
        method: 'POST',
        body: {
          command: input.command,
          ...(input.excludeFromContext ? { excludeFromContext: true } : {}),
          ...(input.clientId ? { clientId: input.clientId } : {}),
        },
        ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
      },
    );
    if (result?.accepted !== true || typeof result.id !== 'string') throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH');
    return { id: result.id };
  }

  async abortBash(input: PiAbortInput, scope?: PiClientScope): Promise<void> {
    assertRuntimeUnchanged(scope);
    await jsonRequest<undefined, undefined>(
      `/api/pi/sessions/${encodeURIComponent(input.sessionId)}/bash/abort`,
      { method: 'POST', ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
  }

  // ----- Providers --------------------------------------------------------

  async listProviders(scope?: PiClientScope): Promise<PiProviderListResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiProviderListResponse>('/api/pi/providers', { method: 'GET', ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) });
  }

  async listEngines(scope?: PiClientScope): Promise<PiEngineListResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiEngineListResponse>('/api/pi/engines', { method: 'GET', ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) });
  }

  async refreshProviders(scope?: PiClientScope): Promise<PiProviderListResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<{ directory?: string } | undefined, PiProviderListResponse>('/api/pi/providers/refresh', {
      method: 'POST',
      ...(scope?.directory ? { body: { directory: scope.directory } } : { body: undefined }),
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  async getProviderStatus(providerId: string, scope?: PiClientScope): Promise<PiProviderStatusResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiProviderStatusResponse>(
      `/api/pi/providers/${encodeURIComponent(providerId)}/status`,
      { method: 'GET', ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
  }

  async loginProvider(input: PiProviderLoginInput, scope?: PiClientScope): Promise<PiProviderLoginResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<PiProviderLoginInput, PiProviderLoginResponse>(
      `/api/pi/providers/${encodeURIComponent(input.providerId)}/login`,
      { method: 'POST', body: input, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
  }

  async getProviderLogin(providerId: string, loginId: string, scope?: PiClientScope): Promise<PiProviderLoginResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiProviderLoginResponse>(
      `/api/pi/providers/${encodeURIComponent(providerId)}/login/${encodeURIComponent(loginId)}`,
      { method: 'GET', ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
  }

  async respondProviderLogin(providerId: string, loginId: string, value: string, scope?: PiClientScope): Promise<PiProviderLoginResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<{ value: string }, PiProviderLoginResponse>(
      `/api/pi/providers/${encodeURIComponent(providerId)}/login/${encodeURIComponent(loginId)}/respond`,
      { method: 'POST', body: { value }, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
  }

  async logoutProvider(input: PiProviderLogoutInput, scope?: PiClientScope): Promise<void> {
    assertRuntimeUnchanged(scope);
    await jsonRequest<PiProviderLogoutInput, undefined>(
      `/api/pi/providers/${encodeURIComponent(input.providerId)}/logout`,
      { method: 'POST', body: input, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
  }

  async getProviderConfig(providerId: string, scope?: PiClientScope): Promise<PiProviderConfigResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiProviderConfigResponse>(
      `/api/pi/providers/${encodeURIComponent(providerId)}/config`,
      { method: 'GET', ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
  }

  async setProviderModels(input: PiProviderSetModelsInput, scope?: PiClientScope): Promise<PiProviderConfigResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<PiProviderSetModelsInput, PiProviderConfigResponse>(
      `/api/pi/providers/${encodeURIComponent(input.providerId)}/models`,
      { method: 'PUT', body: input, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
  }

  async addProviderModel(input: PiProviderAddModelInput, scope?: PiClientScope): Promise<PiProviderConfigResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<PiProviderAddModelInput['model'], PiProviderConfigResponse>(
      `/api/pi/providers/${encodeURIComponent(input.providerId)}/models`,
      { method: 'POST', body: input.model, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
  }

  // ----- Project sandboxes -----------------------------------------------

  /** Sandbox launchers on this server and whether each can run. */
  async getSandboxStatus(scope?: PiClientScope): Promise<PiSandboxStatusResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiSandboxStatusResponse>('/api/pi/sandbox', {
      method: 'GET',
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  /** Probe the launchers again (after installing one, say). */
  async recheckSandbox(scope?: PiClientScope): Promise<PiSandboxStatusResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiSandboxStatusResponse>('/api/pi/sandbox/recheck', {
      method: 'POST',
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  async listProjectSandboxes(scope?: PiClientScope): Promise<PiProjectSandboxListResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiProjectSandboxListResponse>('/api/pi/sandbox/projects', {
      method: 'GET',
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  async getSandboxDefaults(scope?: PiClientScope): Promise<PiSandboxDefaults> {
    assertRuntimeUnchanged(scope);
    const result = await jsonRequest<undefined, { defaults: PiSandboxDefaults }>('/api/pi/sandbox/defaults', {
      method: 'GET',
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
    return result.defaults;
  }

  /** Save the sandbox default. Send only the fields that changed; the server keeps the rest. Returns it and every project's state after it applied. */
  async setSandboxDefaults(
    defaults: PiSandboxDefaultsUpdate,
    scope?: PiClientScope,
  ): Promise<{ defaults: PiSandboxDefaults; projects: PiProjectSandboxState[] }> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<PiSandboxDefaultsUpdate, { defaults: PiSandboxDefaults; projects: PiProjectSandboxState[] }>(
      '/api/pi/sandbox/defaults',
      { method: 'PUT', body: defaults, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
  }

  /** Change the given fields of one project's sandbox setting; the server
   *  keeps the rest. Returns its state after the write. */
  async setProjectSandbox(
    projectId: string,
    update: PiProjectSandboxUpdate,
    scope?: PiClientScope,
  ): Promise<PiProjectSandboxState> {
    assertRuntimeUnchanged(scope);
    const result = await jsonRequest<PiProjectSandboxUpdate, { project: PiProjectSandboxState }>(
      `/api/pi/sandbox/projects/${encodeURIComponent(projectId)}`,
      { method: 'PUT', body: update, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
    return result.project;
  }

  /** The launcher profile sandboxes run under on this server, or null when
   *  the server's platform has none. */
  async getSandboxProfile(scope?: PiClientScope): Promise<PiSandboxProfile | null> {
    assertRuntimeUnchanged(scope);
    const result = await jsonRequest<undefined, { profile: PiSandboxProfile | null }>('/api/pi/sandbox/profile', {
      method: 'GET',
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
    return result.profile;
  }

  /** Save `content` as the custom profile. Refused with
   *  `INVALID_SANDBOX_PROFILE` (and `messages`) when nono does not accept it. */
  async saveSandboxProfile(content: string, scope?: PiClientScope): Promise<PiSandboxProfile | null> {
    assertRuntimeUnchanged(scope);
    const result = await jsonRequest<{ content: string }, { profile: PiSandboxProfile | null }>('/api/pi/sandbox/profile', {
      method: 'PUT',
      body: { content },
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
    return result.profile;
  }

  /** Remove the custom profile, so sandboxes use the built-in one again. */
  async resetSandboxProfile(scope?: PiClientScope): Promise<PiSandboxProfile | null> {
    assertRuntimeUnchanged(scope);
    const result = await jsonRequest<undefined, { profile: PiSandboxProfile | null }>('/api/pi/sandbox/profile', {
      method: 'DELETE',
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
    return result.profile;
  }

  // ----- Pi settings ------------------------------------------------------

  async getSettings(scope?: PiClientScope): Promise<PiSettingsSnapshot> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiSettingsSnapshot>('/api/pi/settings', {
      method: 'GET', ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  async setPiSettings(input: PiSettingsUpdateInput, scope?: PiClientScope): Promise<PiSettingsUpdateResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<PiSettingsUpdateInput, PiSettingsUpdateResponse>('/api/pi/settings/pi', {
      method: 'PUT', body: input, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  async setPiChamberDefaults(input: PiChamberDefaultsUpdateInput, scope?: PiClientScope): Promise<Pick<PiSettingsSnapshot, 'pichamber'>> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<PiChamberDefaultsUpdateInput, Pick<PiSettingsSnapshot, 'pichamber'>>('/api/pi/settings/defaults', {
      method: 'PUT', body: input, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  // ----- Resources --------------------------------------------------------

  async listResources(directoryOrScope?: string | PiClientScope, scope?: PiClientScope): Promise<PiResourceListResponse> {
    const resolvedScope = typeof directoryOrScope === 'string' ? scope : (directoryOrScope as PiClientScope | undefined);
    const directory = typeof directoryOrScope === 'string' ? directoryOrScope : undefined;
    assertRuntimeUnchanged(resolvedScope);
    const runtimeKey = resolvedScope?.runtimeKey ?? getRuntimeKey();
    const cacheKey = resourcesCacheKey(runtimeKey, directory);
    const revision = getResourcesRevision(runtimeKey);
    if (resolvedScope?.reload !== true) {
      const memoized = resourcesMemoByKey.get(cacheKey);
      if (memoized && Date.now() - memoized.settledAt < RESOURCES_MEMO_TTL_MS) {
        return structuredClone(memoized.response);
      }
    }
    const inFlight = resourcesInFlightByKey.get(cacheKey);
    if (inFlight && inFlight.revision === revision) {
      return structuredClone(await inFlight.promise);
    }
    const startedAt = Date.now();
    const requestRevision = getResourcesRevision(runtimeKey);
    const inFlightHolder: { promise?: Promise<PiResourceListResponse> } = {};
    const request: Promise<PiResourceListResponse> = (async () => {
      try {
        const response = await jsonRequest<undefined, PiResourceListResponse>('/api/pi/resources', {
          method: 'GET',
          ...(directory ? { query: { directory } } : {}),
          ...(resolvedScope?.runtimeKey ? { runtimeKey: resolvedScope.runtimeKey } : {}),
        });
        // Memoize only when this request is still current: same runtime,
        // no invalidation landed mid-flight, and no newer completion
        // already memoized a fresher result. Failures never reach here.
        if (getRuntimeKey() === runtimeKey && getResourcesRevision(runtimeKey) === requestRevision) {
          const existing = resourcesMemoByKey.get(cacheKey);
          if (!existing || existing.settledAt <= startedAt) {
            memoizeResourcesResponse(cacheKey, response, Date.now());
          }
        }
        return response;
      } finally {
        if (resourcesInFlightByKey.get(cacheKey)?.promise === inFlightHolder.promise) {
          resourcesInFlightByKey.delete(cacheKey);
        }
      }
    })();
    inFlightHolder.promise = request;
    resourcesInFlightByKey.set(cacheKey, { revision: requestRevision, promise: request });
    return structuredClone(await request);
  }

  async listCommands(directory?: string, scope?: PiClientScope): Promise<PiCommandListResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiCommandListResponse>('/api/pi/commands', {
      method: 'GET',
      ...(directory ? { query: { directory } } : {}),
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  async listSnippets(directory?: string, scope?: PiClientScope): Promise<PiSnippetListResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiSnippetListResponse>('/api/pi/snippets', {
      method: 'GET',
      ...(directory ? { query: { directory } } : {}),
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  async createSnippet(input: PiSnippetCreateInput, scope?: PiClientScope): Promise<PiSnippetListResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<PiSnippetCreateInput, PiSnippetListResponse>('/api/pi/snippets', {
      method: 'POST', body: input, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  async updateSnippet(snippetId: string, input: PiSnippetUpdateInput, directory?: string, scope?: PiClientScope): Promise<PiSnippetListResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<PiSnippetUpdateInput, PiSnippetListResponse>(`/api/pi/snippets/${encodeURIComponent(snippetId)}`, {
      method: 'PUT', body: input, ...(directory ? { query: { directory } } : {}), ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  async deleteSnippet(snippetId: string, directory?: string, scope?: PiClientScope): Promise<PiSnippetListResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiSnippetListResponse>(`/api/pi/snippets/${encodeURIComponent(snippetId)}`, {
      method: 'DELETE', ...(directory ? { query: { directory } } : {}), ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  async updateResource(input: PiResourceUpdateInput, scope?: PiClientScope): Promise<PiResourceListResponse> {
    assertRuntimeUnchanged(scope);
    const mutationRuntimeKey = scope?.runtimeKey ?? getRuntimeKey();
    const directory = input.directory ?? scope?.directory;
    const response = await jsonRequest<PiResourceUpdateInput, PiResourceListResponse>(`/api/pi/resources/${encodeURIComponent(input.resourceId)}`, {
      method: 'PUT', body: input, ...(directory ? { query: { directory } } : {}), ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
    clearResourcesMemoForRuntime(mutationRuntimeKey);
    return response;
  }

  async createPromptTemplate(input: PiPromptTemplateCreateInput, directory?: string, scope?: PiClientScope): Promise<PiResourceListResponse> {
    const effectiveDirectory = directory ?? input.directory ?? scope?.directory;
    assertRuntimeUnchanged(scope);
    const mutationRuntimeKey = scope?.runtimeKey ?? getRuntimeKey();
    const response = await jsonRequest<PiPromptTemplateCreateInput, PiResourceListResponse>('/api/pi/resources/prompts', {
      method: 'POST', body: input, ...(effectiveDirectory ? { query: { directory: effectiveDirectory } } : {}), ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
    clearResourcesMemoForRuntime(mutationRuntimeKey);
    return response;
  }

  async updatePromptTemplate(resourceId: string, input: PiPromptTemplateUpdateInput, directory?: string, scope?: PiClientScope): Promise<PiResourceListResponse> {
    assertRuntimeUnchanged(scope);
    const mutationRuntimeKey = scope?.runtimeKey ?? getRuntimeKey();
    const effectiveDirectory = directory ?? input.directory ?? scope?.directory;
    const response = await jsonRequest<PiPromptTemplateUpdateInput, PiResourceListResponse>(`/api/pi/resources/prompts/${encodeURIComponent(resourceId)}`, {
      method: 'PUT', body: input, ...(effectiveDirectory ? { query: { directory: effectiveDirectory } } : {}), ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
    clearResourcesMemoForRuntime(mutationRuntimeKey);
    return response;
  }

  async deletePromptTemplate(resourceId: string, directory?: string, scope?: PiClientScope): Promise<PiResourceListResponse> {
    assertRuntimeUnchanged(scope);
    const mutationRuntimeKey = scope?.runtimeKey ?? getRuntimeKey();
    const effectiveDirectory = directory ?? scope?.directory;
    const response = await jsonRequest<undefined, PiResourceListResponse>(`/api/pi/resources/prompts/${encodeURIComponent(resourceId)}`, {
      method: 'DELETE', ...(effectiveDirectory ? { query: { directory: effectiveDirectory } } : {}), ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
    clearResourcesMemoForRuntime(mutationRuntimeKey);
    return response;
  }

  // ----- Attachments ------------------------------------------------------

  async createAttachment(
    input: PiAttachmentCreateInput,
    scope?: PiClientScope,
  ): Promise<PiAttachment> {
    assertRuntimeUnchanged(scope);
    const response = await jsonRequest<PiAttachmentCreateInput, PiAttachmentCreateResponse>(
      '/api/pi/attachments',
      { method: 'POST', body: input, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
    return response.attachment;
  }

  async uploadAttachment(
    file: Blob,
    input: { filename: string; mime: string; signal?: AbortSignal; onProgress?: (progress: RuntimeUploadProgress) => void },
    scope?: PiClientScope,
  ): Promise<PiAttachment & { expiresAt: number }> {
    assertRuntimeUnchanged(scope);
    const response = await runtimeUpload('/api/pi/attachments', file, input);
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: PiError } | null;
      const error = body?.error ?? { code: 'ATTACHMENT_FAILED' };
      throw new PiRequestError(error.code, error.message, response.status);
    }
    const result = (await response.json()) as PiAttachmentCreateResponse;
    assertRuntimeUnchanged(scope);
    return result.attachment;
  }

  async deleteAttachment(id: string, scope?: PiClientScope): Promise<void> {
    assertRuntimeUnchanged(scope);
    await jsonRequest<undefined, undefined>(`/api/pi/attachments/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  // ----- Plugins ----------------------------------------------------------

  /** Plugins with their state resolved for `directory` (global values when omitted). */
  async listPlugins(directory?: string, scope?: PiClientScope): Promise<PiPluginListResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiPluginListResponse>('/api/pi/plugins', {
      method: 'GET',
      ...(directory ? { query: { directory } } : {}),
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  /** Turn a plugin on or off. Its agent half follows at the next safe edge. */
  async setPluginEnabled(id: string, enabled: boolean, scope?: PiClientScope): Promise<PiPluginView> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<{ enabled: boolean }, PiPluginView>(`/api/pi/plugins/${encodeURIComponent(id)}`, {
      method: 'PUT', body: { enabled }, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  /** Set one plugin state value; the reply is resolved for `input.directory`. */
  async setPluginState(id: string, input: PiPluginStateInput, scope?: PiClientScope): Promise<PiPluginView> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<PiPluginStateInput, PiPluginView>(`/api/pi/plugins/${encodeURIComponent(id)}/state`, {
      method: 'PUT', body: input, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  /** A session's own plugin values (composer switches). */
  async getPluginSessionState(sessionId: string, scope?: PiClientScope): Promise<PiPluginSessionStateResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiPluginSessionStateResponse>(`/api/pi/plugins/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'GET', ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  /** Set or clear (`value: null`) one session's own plugin value. */
  async setPluginSessionState(
    id: string,
    sessionId: string,
    input: PiPluginSessionStateInput,
    scope?: PiClientScope,
  ): Promise<PiPluginSessionStateUpdate> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<PiPluginSessionStateInput, PiPluginSessionStateUpdate>(
      `/api/pi/plugins/${encodeURIComponent(id)}/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'PUT', body: input, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
  }

  // ----- Extensions -------------------------------------------------------

  /** List pi extensions loaded for a directory and the commands they register. */
  async listExtensions(directory?: string, scope?: PiClientScope): Promise<PiExtensionListResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiExtensionListResponse>('/api/pi/extensions', {
      method: 'GET',
      ...(directory ? { query: { directory } } : {}),
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  /**
   * Extensions and packages Pi knows for `directory` (global only when
   * omitted), with whether each loads. Reading never installs anything.
   */
  async getExtensionConfig(directory?: string, scope?: PiClientScope): Promise<PiExtensionConfigResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiExtensionConfigResponse>('/api/pi/extensions/config', {
      method: 'GET',
      ...(directory ? { query: { directory } } : {}),
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  /**
   * Turn an extension on or off globally, or set a project's override. The
   * answer is the fresh list; `deferred` when a busy session delays it.
   */
  async setExtensionConfig(
    id: string,
    input: PiExtensionConfigWrite,
    scope?: PiClientScope,
  ): Promise<PiExtensionConfigResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<PiExtensionConfigWrite, PiExtensionConfigResponse>(
      `/api/pi/extensions/config/${encodeURIComponent(id)}`,
      { method: 'PUT', body: input, retry: false, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}) },
    );
  }

  /**
   * Remove an installed package (what `pi remove` does). A project package
   * needs its `directory`. The answer is the fresh list.
   */
  async removeExtensionPackage(
    id: string,
    directory?: string,
    scope?: PiClientScope,
  ): Promise<PiExtensionConfigResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiExtensionConfigResponse>(
      `/api/pi/extensions/packages/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
        retry: false,
        ...(directory ? { query: { directory } } : {}),
        ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
      },
    );
  }

  /**
   * Install an npm package (what `pi install npm:<name>` does, or with `-l`
   * for a project). npm can take minutes; the answer is the fresh list.
   */
  async installExtensionPackage(
    input: PiExtensionPackageInstall,
    scope?: PiClientScope,
  ): Promise<PiExtensionPackageInstallResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<PiExtensionPackageInstall, PiExtensionPackageInstallResponse>('/api/pi/extensions/packages', {
      method: 'POST',
      body: input,
      retry: false,
      timeoutMs: PACKAGE_WRITE_TIMEOUT_MS,
      ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  /** Update an installed npm or git package (what `pi update <source>` does). */
  async updateExtensionPackage(
    id: string,
    directory?: string,
    scope?: PiClientScope,
  ): Promise<PiExtensionConfigResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiExtensionConfigResponse>(
      `/api/pi/extensions/packages/${encodeURIComponent(id)}/update`,
      {
        method: 'POST',
        retry: false,
        timeoutMs: PACKAGE_WRITE_TIMEOUT_MS,
        ...(directory ? { query: { directory } } : {}),
        ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
      },
    );
  }

  // ----- Marketplace -----------------------------------------------------

  /** One page of Pi packages on npm; `from` is the previous page's `nextFrom`. */
  async searchMarketplace(
    input: { query?: string; from?: number; pichamberOnly?: boolean },
    scope?: PiClientScope,
  ): Promise<PiMarketplaceSearchResponse> {
    assertRuntimeUnchanged(scope);
    const query: Record<string, string> = {};
    if (input.query) query.q = input.query;
    if (input.from) query.from = String(input.from);
    if (input.pichamberOnly) query.pichamber = '1';
    return jsonRequest<undefined, PiMarketplaceSearchResponse>('/api/pi/marketplace/search', {
      method: 'GET', query, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  async getMarketplaceFeatured(scope?: PiClientScope): Promise<PiMarketplaceFeaturedResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiMarketplaceFeaturedResponse>('/api/pi/marketplace/featured', {
      method: 'GET', ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  async getMarketplacePackage(name: string, scope?: PiClientScope): Promise<PiMarketplacePackageDetail> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiMarketplacePackageDetail>('/api/pi/marketplace/package', {
      method: 'GET', query: { name }, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  /** Latest versions of npm packages, for update checks. */
  async getMarketplaceVersions(names: string[], scope?: PiClientScope): Promise<PiMarketplaceVersionsResponse> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<undefined, PiMarketplaceVersionsResponse>('/api/pi/marketplace/versions', {
      method: 'GET', query: { names: names.join(',') }, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  /**
   * Pi's colours for extension surfaces drawn with these terminal colours:
   * Pi's system theme generated from them, or the user's named Pi theme.
   */
  async getExtensionPalette(terminal: PiTerminalColors, scope?: PiClientScope): Promise<PiExtensionPalette> {
    assertRuntimeUnchanged(scope);
    return jsonRequest<{ terminal: PiTerminalColors }, PiExtensionPalette>('/api/pi/extensions/palette', {
      method: 'POST', body: { terminal }, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  /** Answer a blocking extension dialog. Omit all answer fields to cancel. */
  async respondToExtensionDialog(input: PiExtensionDialogResponseInput, scope?: PiClientScope): Promise<void> {
    assertRuntimeUnchanged(scope);
    await jsonRequest<PiExtensionDialogResponseInput, undefined>('/api/pi/extensions/respond', {
      method: 'POST', body: input, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
  }

  /**
   * Click on a composer control an extension declared: ask for `value` (a
   * toggle's new boolean, a cycle option's value, nothing for an action).
   * The daemon runs the extension's own command for it; `ran` is false when
   * the control is gone or already has that value. The new value arrives as
   * an `extension.control` event, never in this answer.
   */
  async runExtensionControl(
    input: { sessionId: string; id: string; value?: string | boolean; clientId?: string },
    scope?: PiClientScope,
  ): Promise<{ ran: boolean }> {
    assertRuntimeUnchanged(scope);
    // The folder routes a session the server has not written yet (a draft)
    // to the daemon that runs its project.
    const body = { ...input, ...(scope?.directory ? { directory: scope.directory } : {}) };
    const result = await jsonRequest<typeof body, { ran?: unknown }>('/api/pi/extensions/control', {
      // A click runs a command once; a lost answer must not run it again.
      method: 'POST', body, retry: false, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
    });
    return { ran: result?.ran === true };
  }

  /**
   * Click on a card action: runs
   * the extension's own `command` with `args`, like a composer control. The
   * daemon refuses a command the session's extensions do not register
   * (`COMMAND_UNAVAILABLE`), so it never reaches the model as a prompt, and
   * nothing is added to the transcript.
   */
  async runExtensionCommand(
    input: { sessionId: string; command: string; args?: string; clientId?: string },
    scope?: PiClientScope,
  ): Promise<{ ran: boolean }> {
    assertRuntimeUnchanged(scope);
    const body = { ...input, ...(scope?.directory ? { directory: scope.directory } : {}) };
    const result = await jsonRequest<typeof body, { ran?: unknown }>('/api/pi/extensions/command', {
      // A click runs a command once; a lost answer must not run it again.
      method: 'POST', body, retry: false, ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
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
    assertRuntimeUnchanged(scope);
    const { sessionId, ...body } = input;
    await jsonRequest<Omit<typeof input, 'sessionId'>, undefined>(
      `/api/pi/sessions/${encodeURIComponent(sessionId)}/extensions/custom/${action}`,
      {
        method: 'POST',
        body,
        // Keys are not idempotent: a batch the daemon handled but whose reply
        // was lost must not be sent again. Failed keys are dropped. `close`
        // is the Esc button, one Esc per press, so it is a key too.
        ...(action === 'input' || action === 'close' ? { retry: false } : {}),
        ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
      },
    );
  }

  /** Update extension editor draft mirror text for a session. */
  async updateExtensionDraft(
    input: { sessionId: string; text: string; revision: number; directory?: string },
    scope?: PiClientScope,
  ): Promise<void> {
    assertRuntimeUnchanged(scope);
    await jsonRequest<{ text: string; revision: number; directory?: string }, undefined>(
      `/api/pi/sessions/${encodeURIComponent(input.sessionId)}/editor-draft`,
      {
        method: 'POST',
        body: {
          text: input.text,
          revision: input.revision,
          ...(input.directory ? { directory: input.directory } : {}),
        },
        ...(scope?.runtimeKey ? { runtimeKey: scope.runtimeKey } : {}),
      },
    );
  }
}

// ---------------------------------------------------------------------------
// Singleton + scoping helpers
// ---------------------------------------------------------------------------

/** Global, non-directory-scoped service. */
export const piClient = new PiService();

/** Build a scoped service bound to a directory for direct calls. */
export const createScopedPiClient = (directory: string): PiService => {
  const scoped = new PiService();
  scoped.setDirectory(directory);
  return scoped;
};
