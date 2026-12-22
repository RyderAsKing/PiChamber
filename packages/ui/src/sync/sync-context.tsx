/* eslint-disable @typescript-eslint/no-unused-vars */
import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { getPiSessionStore } from '@/apps/pi-session-store';
import { piProjectedToRecords, mapPart } from '@/lib/chat/pi-to-renderable';
import type { Message, Part, Session, SessionStatus } from '@/lib/chat/types';
import { projectSession, type PiReducerMessage, type PiReducerMessagePart, type PiReducerSessionState } from '@/lib/pi/event-reducer';
import type { PiExtensionNotice } from '@/lib/pi/reducers/reducerTypes';
import type { PiBashExecution, PiErrorCode, PiPendingInputSummary } from '@/lib/pi/protocol';
import type { PiCompactionInfo, PiRetryInfo } from '@/lib/pi/types';
import { sessionSandboxLabel, type SessionSandboxLabel } from '@/lib/pi/sandboxText';
import { usePiSessionSnapshot, usePiSessionStore } from './pi-session-context';
import {
  listUiSessionsFromCatalog,
  liveSessionRecordToUiSession,
  selectSessionsNeedingInput,
  sessionsNeedingInputEqual,
  uiSessionListEqual,
  type LiveSessionLifecycle,
  type SessionNeedingInput,
} from './pi-session-catalog';
import { hasSameTranscriptInputs, selectAwaitingPromptEcho, selectStreamingAssistantMessageId, shouldReuseSuspendedRecords, shouldReuseUserHistory } from './suspend-live-tail-records';

const IDLE: SessionStatus = { type: 'idle' };
const BUSY: SessionStatus = { type: 'busy' };
const RETRY: SessionStatus = { type: 'retry' };
const retryStatusByInfo = new WeakMap<PiRetryInfo, SessionStatus>();
const EMPTY_USER_HISTORY: string[] = [];
const EMPTY_MESSAGE_RECORDS: ReturnType<typeof piProjectedToRecords> = [];
const READY_LOAD_STATE = {
  loading: false,
  status: 'ready' as const,
  error: null as string | null,
  errorCode: null as PiErrorCode | null,
  /** Server reason code with `SANDBOX_UNAVAILABLE`. */
  errorReason: null as string | null,
};
const EMPTY_PARTS: Part[] = [];
const liveMappedParts = new WeakMap<PiReducerMessagePart, Part>();
const TOPIC_CATALOG = 'catalog';
const TOPIC_CHROME = 'chrome';
/** Build the per-session topic key for `usePiSessionSnapshot`. */
const sessionTopic = (sessionId: string) => `session:${sessionId}` as const;

const sessionStatusFromLifecycle = (
  lifecycle: LiveSessionLifecycle | undefined,
  retry?: PiRetryInfo,
): SessionStatus => {
  if (lifecycle === 'busy') return BUSY;
  if (lifecycle !== 'retry') return IDLE;
  if (!retry) return RETRY;
  const cached = retryStatusByInfo.get(retry);
  if (cached) return cached;
  const status: SessionStatus = { type: 'retry', ...retry };
  retryStatusByInfo.set(retry, status);
  return status;
};

export function useCatalogUiSessions(options?: { archived?: boolean; directory?: string | null }): Session[] {
  const archived = options?.archived ?? false;
  const directory = options?.directory;
  return usePiSessionSnapshot(
    (state) => listUiSessionsFromCatalog(state.catalog, { archived, directory }),
    uiSessionListEqual,
    TOPIC_CATALOG,
  );
}

export function useGlobalSessionStatus(sessionID: string, directory?: string): SessionStatus {
  return useSessionStatus(sessionID, directory);
}
/**
 * Pending-input summary for one session: the value the daemon reports for
 * "sessions needing input". `null` is authoritatively nothing pending;
 * `undefined` is unknown (older server or never observed).
 */
export function useSessionPendingInput(sessionID: string): PiPendingInputSummary | null | undefined {
  return usePiSessionSnapshot(
    (state) => (sessionID ? state.catalog.byId.get(sessionID)?.pendingInput : undefined),
    undefined,
    TOPIC_CATALOG,
    sessionID,
  );
}
/**
 * Whether the daemon is writing this session's title right now —
 * automatically on a new chat's first prompt, or on an explicit
 * regeneration. `false` for a session the catalog does not know, so a caller
 * renders no throbber rather than guessing. Selects the flag itself, so a
 * sidebar row re-renders only when its own flag flips.
 */
export function useSessionTitleGenerating(sessionID: string): boolean {
  return usePiSessionSnapshot(
    (state) => (sessionID ? state.catalog.byId.get(sessionID)?.titleGenerating === true : false),
    undefined,
    TOPIC_CATALOG,
    sessionID,
  );
}
/**
 * Sandbox label for one session (#242): whether a sandbox daemon runs it
 * now, and any switch waiting for its turn to end. From the server's
 * session rows; a session the catalog does not know reads as unsandboxed.
 */
export function useSessionSandboxLabel(sessionID: string): SessionSandboxLabel | null {
  const sandboxed = usePiSessionSnapshot(
    (state) => state.catalog.byId.get(sessionID)?.sandboxed === true,
    undefined,
    TOPIC_CATALOG,
    sessionID,
  );
  const pendingTo = usePiSessionSnapshot(
    (state) => state.catalog.byId.get(sessionID)?.pendingSwitch?.to,
    undefined,
    TOPIC_CATALOG,
    sessionID,
  );
  return useMemo(
    () => sessionSandboxLabel({ sandboxed, pendingSwitch: pendingTo ? { to: pendingTo } : undefined }),
    [sandboxed, pendingTo],
  );
}
/**
 * Every session waiting for the user, oldest waiter first. Subscribes on
 * `catalog` only, so streaming token deltas never recompute it; the
 * reference stays stable unless the needing set actually changed.
 */
export function useSessionsNeedingInput(): ReadonlyArray<SessionNeedingInput> {
  return usePiSessionSnapshot(
    (state) => selectSessionsNeedingInput(state.catalog),
    sessionsNeedingInputEqual,
    TOPIC_CATALOG,
  );
}
/**
 * Which sessions are running (busy or retrying) and which wait on the user,
 * from the live catalog. The sidebar shelves read both: a working session
 * never sits in Settled, and only a request for the user ends a snooze early.
 * The selector returns a sorted key, so the sets keep their identity until
 * membership changes.
 */
export function useSessionShelfLiveState(enabled = true): {
  working: ReadonlySet<string>;
  needsInput: ReadonlySet<string>;
} {
  const key = usePiSessionSnapshot((state) => {
    if (!enabled) return '';
    const working: string[] = [];
    const needsInput: string[] = [];
    for (const record of state.catalog.byId.values()) {
      if (record.lifecycle === 'busy' || record.lifecycle === 'retry') working.push(record.id);
      if (record.pendingInput != null) needsInput.push(record.id);
    }
    if (working.length === 0 && needsInput.length === 0) return '';
    return JSON.stringify([working.sort(), needsInput.sort()]);
  }, undefined, TOPIC_CATALOG);
  return useMemo(() => {
    if (!key) return { working: EMPTY_ID_SET, needsInput: EMPTY_ID_SET };
    const [working, needsInput] = JSON.parse(key) as [string[], string[]];
    return { working: new Set(working), needsInput: new Set(needsInput) };
  }, [key]);
}
const EMPTY_ID_SET: ReadonlySet<string> = new Set();

export function setActiveSession(directory: string, sessionId: string) {
  // Cross-folder select is a runtime-cluster focus change, never a
  // teardown. `select` itself focuses the new directory without disposing
  // the stream or dropping other folders' hydrated transcripts.
  const store = getPiSessionStore();
  // Already selected: `directory` may be a guess (the active project), and
  // selecting again with it would open a folder the session is not in.
  if (store.getState().selectedSessionId === sessionId) return;
  void store.select(sessionId, directory || undefined);
}

export function useSessionMessages(sessionID: string, _directory?: string) {
  const records = useSessionMessageRecords(sessionID);
  return useMemo(() => records.map((record) => record.info), [records]);
}

/**
 * Live-tail part lookup. Pass a `sessionId` whenever the caller knows it so
 * the hook subscribes to a single session's reducer entry rather than the
 * whole cluster map (and never scans all sessions on every event).
 */
export function useSessionParts(
  sessionId: string | null | undefined,
  messageID: string,
  directory?: string,
): Part[] {
  // Narrow subscription: subscribe to that one session's reducer record
  // only. When the caller doesn't know the session id (legacy
  // single-arg form), fall back to a broadcast scan — the legacy path
  // cannot be topic-narrowed because it has no session id to scope to.
  const narrow = usePiSessionSnapshot(
    (state) => (sessionId ? state.reducer.bySession.get(sessionId) ?? null : null),
    undefined,
    sessionId ? sessionTopic(sessionId) : '*',
  );
  // Legacy scan: subscribe to the cluster map and walk every session. The
  // topic stays broadcast (`*`) only when the caller has no id to narrow
  // on. When the caller does pass a session id the selector returns
  // `null`, but it must still sit on `session:{id}` — a leftover
  // `*` subscription wakes this hook on every catalog chrome flip even
  // though it has nothing to return for background sessions.
  const bySession = usePiSessionSnapshot(
    (state) => (sessionId ? null : state.reducer.bySession),
    undefined,
    sessionId ? sessionTopic(sessionId) : '*',
  );
  const legacyScan = useMemo(() => {
    if (sessionId) return null;
    if (!messageID || directory !== undefined) return null;
    if (!bySession) return null;
    for (const candidate of bySession.values()) {
      if (candidate.messages.has(messageID)) return candidate;
    }
    return null;
  }, [bySession, messageID, sessionId, directory]);
  const session = narrow ?? legacyScan;
  return useMemo(() => {
    if (!messageID || !session) return EMPTY_PARTS;
    const message = session.messages.get(messageID);
    if (!message) return EMPTY_PARTS;
    const order = session.partOrder.get(messageID) ?? [];
    if (order.length > 0) {
      const parts: Part[] = [];
      for (const partId of order) {
        const part = session.parts.get(partId);
        if (!part) continue;
        const cached = liveMappedParts.get(part);
        if (cached) {
          parts.push(cached);
          continue;
        }
        const mapped = mapPart({
          id: part.id,
          type: part.type,
          text: part.text,
          streaming: part.streaming,
          ...(part.tool ? { tool: part.tool } : {}),
          ...(part.attachment ? { attachment: part.attachment } : {}),
        }, { full: true });
        liveMappedParts.set(part, mapped);
        parts.push(mapped);
      }
      return parts;
    }
    const fallback: Part[] = [];
    if (message.thinking) {
      fallback.push({ id: `${message.id}:thinking`, type: 'reasoning', text: message.thinking, streaming: false });
    }
    if (message.text) {
      fallback.push({ id: `${message.id}:text`, type: 'text', text: message.text });
    }
    return fallback;
  }, [messageID, session]);
}

export function useSessionStatus(sessionID: string, _directory?: string): SessionStatus {
  const lifecycle = usePiSessionSnapshot(
    (state) => state.catalog.byId.get(sessionID)?.lifecycle,
    undefined,
    TOPIC_CATALOG,
    sessionID,
  );
  const retry = usePiSessionSnapshot(
    (state) => state.catalog.byId.get(sessionID)?.retry,
    undefined,
    TOPIC_CATALOG,
    sessionID,
  );
  return useMemo(() => (sessionID ? sessionStatusFromLifecycle(lifecycle, retry) : IDLE), [sessionID, lifecycle, retry]);
}

export function usePiConnectionState() {
  return usePiSessionSnapshot((state) => state.connection, undefined, TOPIC_CHROME);
}

export function useSessionCompaction(sessionID: string): PiCompactionInfo | null {
  return usePiSessionSnapshot(
    (state) => (sessionID ? state.reducer.bySession.get(sessionID)?.compaction ?? null : null),
    undefined,
    sessionID ? sessionTopic(sessionID) : '*',
  );
}

/**
 * The extension command (`/name`) a busy session is running without an agent
 * turn, or null. Like Pi, new messages wait for it: they queue instead of
 * steering, and Stop has no turn to stop.
 */
export function useSessionRunningCommand(sessionID: string): string | null {
  return usePiSessionSnapshot(
    (state) => (sessionID ? state.reducer.bySession.get(sessionID)?.runningCommand ?? null : null),
    undefined,
    sessionID ? sessionTopic(sessionID) : '*',
  );
}

const EMPTY_EXTENSION_NOTICES: PiExtensionNotice[] = [];

/**
 * Live-only extension notices (`ctx.ui.notify`) for one session, in arrival
 * order. The notice overlay projects them as transcript rows; snapshots and
 * details never replace this feed, so hydration keeps the same reference.
 */
export function useSessionExtensionNotices(sessionID: string): PiExtensionNotice[] {
  return usePiSessionSnapshot(
    (state) => (sessionID ? state.reducer.bySession.get(sessionID)?.extensionNotices ?? EMPTY_EXTENSION_NOTICES : EMPTY_EXTENSION_NOTICES),
    (previous, next) => previous.length === next.length
      && previous.every((notice, index) => notice.id === next[index]?.id),
    sessionID ? sessionTopic(sessionID) : '*',
  );
}

const EMPTY_BASH_EXECUTIONS: PiBashExecution[] = [];

/**
 * User shell commands (`!cmd`) not yet recorded in the transcript. The reducer
 * replaces the list on every change, so reference equality is exact.
 */
export function useSessionBashExecutions(sessionID: string): PiBashExecution[] {
  return usePiSessionSnapshot(
    (state) => (sessionID ? state.reducer.bySession.get(sessionID)?.bashExecutions ?? EMPTY_BASH_EXECUTIONS : EMPTY_BASH_EXECUTIONS),
    undefined,
    sessionID ? sessionTopic(sessionID) : '*',
  );
}

/**
 * Whether the session has a user shell command not yet recorded. Boolean so
 * subscribers re-render when one starts or settles, not on every output delta.
 */
export function useSessionHasLiveBashExecution(sessionID: string): boolean {
  return usePiSessionSnapshot(
    (state) => Boolean(sessionID && state.reducer.bySession.get(sessionID)?.bashExecutions?.length),
    undefined,
    sessionID ? sessionTopic(sessionID) : '*',
  );
}

export function useSessions(): Session[] {
  // Directory pointer lives on `chrome`; the catalog-driven list comes
  // from `useCatalogUiSessions` on `catalog`. Both are needed because
  // `refreshDirectoryCatalog` success is catalog-only — chrome-only
  // would miss list/title/membership updates.
  const directory = usePiSessionSnapshot((state) => state.directory, undefined, TOPIC_CHROME);
  return useCatalogUiSessions({ archived: false, directory: directory || null });
}
export function useSession(sessionID?: string | null, _directory?: string): Session | undefined {
  // Select this session's record only: a row or header must not re-render
  // because another session changed. The id is the cache key, so switching ids
  // without a store commit still resolves the new entity.
  const record = usePiSessionSnapshot(
    (state) => (sessionID ? state.catalog.byId.get(sessionID) ?? null : null),
    undefined,
    TOPIC_CATALOG,
    sessionID ?? '',
  );
  return record ? liveSessionRecordToUiSession(record) : undefined;
}

export function useSessionDirectory(sessionID?: string | null): string | undefined {
  const recordDirectory = usePiSessionSnapshot(
    (state) => (sessionID ? state.catalog.byId.get(sessionID)?.directory : undefined),
    undefined,
    TOPIC_CATALOG,
    sessionID ?? '',
  );
  const directory = usePiSessionSnapshot((state) => state.directory, undefined, TOPIC_CHROME);
  return recordDirectory ?? directory ?? undefined;
}
export function useSyncDirectory(): string {
  return usePiSessionSnapshot((state) => state.directory ?? '', undefined, TOPIC_CHROME);
}
export function useSessionMessageLoadState(sessionID: string, _directory?: string) {
  // Load state is a chrome signal — it depends on `hydratedSessionIds`,
  // `selectedSessionId`, `connection`, and `error`. Token deltas on
  // background sessions must not wake the loader math.
  const hydratedSessionIds = usePiSessionSnapshot((state) => state.hydratedSessionIds, undefined, TOPIC_CHROME);
  const selectedSessionId = usePiSessionSnapshot((state) => state.selectedSessionId, undefined, TOPIC_CHROME);
  const connection = usePiSessionSnapshot((state) => state.connection, undefined, TOPIC_CHROME);
  const error = usePiSessionSnapshot((state) => state.error, undefined, TOPIC_CHROME);
  const sessionLoadErrorById = usePiSessionSnapshot((state) => state.sessionLoadErrorById, undefined, TOPIC_CHROME);
  return useMemo(() => {
    if (!sessionID) return READY_LOAD_STATE;
    const isHydrated = hydratedSessionIds.has(sessionID);
    if (isHydrated) return READY_LOAD_STATE;
    // A daemon still on its first start is not a load failure: the chat
    // keeps loading while connection recovery waits for it.
    const sessionError = sessionLoadErrorById.get(sessionID)
      ?? (connection === 'error' && error && error.code !== 'DAEMON_STARTING' ? error : null);
    if (sessionError) {
      return {
        loading: false,
        status: 'error' as const,
        error: sessionError.message ?? 'Session load failed',
        errorCode: sessionError.code as PiErrorCode,
        errorReason: sessionError.reason ?? null,
      };
    }
    const isLoading = selectedSessionId === sessionID || connection === 'loading';
    return {
      loading: isLoading,
      status: isLoading ? ('loading' as const) : ('ready' as const),
      error: null,
      errorCode: null,
      errorReason: null,
    };
  }, [connection, error, hydratedSessionIds, selectedSessionId, sessionID, sessionLoadErrorById]);
}

export function useSessionRenderable(sessionID: string, _directory?: string): boolean {
  const hydratedSessionIds = usePiSessionSnapshot((state) => state.hydratedSessionIds, undefined, TOPIC_CHROME);
  return !sessionID || hydratedSessionIds.has(sessionID);
}

/** What the user has sent in this session, newest first. */
export function useUserMessageHistory(sessionID: string): string[] {
  // Subscribe narrowly to one session's reducer record — other sessions'
  // events won't invalidate the memo. Assistant token deltas keep the same
  // published session for this hook so the composer does not walk every
  // historical user turn on each token.
  const session = usePiSessionSnapshot(
    (state) => (sessionID ? state.reducer.bySession.get(sessionID) ?? null : null),
    (previous, next) => {
      if (Object.is(previous, next)) return true;
      if (!previous || !next) return false;
      return shouldReuseUserHistory(previous, next);
    },
    sessionID ? sessionTopic(sessionID) : '*',
  );
  return useMemo(() => {
    if (!session) return EMPTY_USER_HISTORY;
    const history: string[] = [];
    const seen = new Set<string>();
    const users: PiReducerMessage[] = [];
    for (const message of session.messages.values()) {
      if (message.role !== 'user' || seen.has(message.id)) continue;
      seen.add(message.id);
      users.push(message);
    }
    users.sort((a, b) => a.createdAt - b.createdAt);
    for (const message of users) {
      const order = session.partOrder.get(message.id) ?? [];
      const text = order.length > 0
        ? order
          .map((partId) => session.parts.get(partId))
          .filter((part) => part?.type === 'text')
          .map((part) => part?.text ?? '')
          .join('')
        : (message.text ?? '');
      if (text) history.push(text);
    }
    return history.reverse();
  }, [session]);
}

export function useSessionStreamingMessageId(sessionID: string): string | null {
  return usePiSessionSnapshot(
    (state) => selectStreamingAssistantMessageId(
      sessionID ? state.reducer.bySession.get(sessionID) ?? null : null,
    ),
    Object.is,
    sessionID ? sessionTopic(sessionID) : '*',
  );
}

export function useSessionAwaitingPromptEcho(sessionID: string): boolean {
  return usePiSessionSnapshot(
    (state) => selectAwaitingPromptEcho(
      sessionID ? state.reducer.bySession.get(sessionID) ?? null : null,
    ),
    Object.is,
    sessionID ? sessionTopic(sessionID) : '*',
  );
}

export function useSessionMessageRecords(
  sessionID: string,
  _directory?: string,
  options?: {
    /** Set `false` to rebuild records on every part delta. Default freezes the live tail. */
    suspendPartUpdates?: boolean;
    suspendPartUpdatesForMessageId?: string | null;
  },
) {
  const suspendPartUpdates = options?.suspendPartUpdates !== false;
  const explicitSuspendMessageId = options?.suspendPartUpdatesForMessageId ?? null;
  // Subscribe to one session's reducer entry; other sessions' stream
  // events keep the same reference so React skips recomputation.
  // Live-tail text/thinking/tool-part updates freeze the published records
  // array so ChatContainer, the composer, and the status row do not
  // re-project the whole transcript on every token. The live tail overlays
  // parts from `useSessionParts`.
  const session = usePiSessionSnapshot(
    (state) => (sessionID ? state.reducer.bySession.get(sessionID) ?? null : null),
    (previous, next) => {
      if (Object.is(previous, next)) return true;
      if (previous && next && hasSameTranscriptInputs(previous, next)) return true;
      if (!suspendPartUpdates || !previous || !next) return false;
      const suspendMessageId = explicitSuspendMessageId ?? selectStreamingAssistantMessageId(next);
      if (!suspendMessageId) return false;
      return shouldReuseSuspendedRecords(previous, next, suspendMessageId);
    },
    sessionID ? sessionTopic(sessionID) : '*',
  );
  const previousRef = useRef<{
    sessionId: string;
    session: PiReducerSessionState;
    projection: ReturnType<typeof projectSession>;
    records: ReturnType<typeof piProjectedToRecords>;
  } | null>(null);

  return useMemo(() => {
    if (!session) {
      previousRef.current = null;
      return EMPTY_MESSAGE_RECORDS;
    }

    const previous = previousRef.current;
    const suspendMessageId = explicitSuspendMessageId ?? selectStreamingAssistantMessageId(session);
    if (
      suspendPartUpdates
      && suspendMessageId
      && previous
      && previous.sessionId === sessionID
      && shouldReuseSuspendedRecords(previous.session, session, suspendMessageId)
    ) {
      previousRef.current = {
        sessionId: sessionID,
        session,
        projection: previous.projection,
        records: previous.records,
      };
      return previous.records;
    }

    const projection = projectSession(
      session,
      previous && previous.sessionId === sessionID
        ? { session: previous.session, projection: previous.projection }
        : null,
    );
    const records = piProjectedToRecords(projection);
    const previousRecords = previous?.records;
    const reusedRecords = previousRecords
      && previousRecords.length === records.length
      && previousRecords.every((record, index) => record === records[index])
      ? previousRecords
      : records;
    previousRef.current = { sessionId: sessionID, session, projection, records: reusedRecords };
    return reusedRecords;
  }, [explicitSuspendMessageId, session, sessionID, suspendPartUpdates]);
}

export function useSessionReducerPart(
  sessionId: string | null | undefined,
  partId: string | null | undefined,
  enabled: boolean,
): Part | null {
  // Not usePiSessionSnapshot: its cache keys on store snapshot identity, so
  // flipping `enabled` (expanding a settled tool row) without a store change
  // would keep returning the earlier null. getSnapshot is rebuilt per input.
  const store = usePiSessionStore();
  const topic = enabled && sessionId ? sessionTopic(sessionId) : TOPIC_CHROME;
  const subscribe = useMemo(
    () => (listener: () => void) => store.subscribe(listener, topic),
    [store, topic],
  );
  const getPart = useCallback(() => {
    if (!enabled || !sessionId || !partId) return null;
    return store.getState().reducer.bySession.get(sessionId)?.parts.get(partId) ?? null;
  }, [enabled, partId, sessionId, store]);
  const part = useSyncExternalStore(subscribe, getPart, getPart);
  return useMemo(() => {
    if (!enabled || !part) return null;
    return mapPart({
      id: part.id,
      type: part.type,
      text: part.text,
      streaming: part.streaming,
      ...(part.tool ? { tool: part.tool } : {}),
      ...(part.attachment ? { attachment: part.attachment } : {}),
    }, { full: true });
  }, [enabled, part]);
}

export function useSessionMessageCount(sessionID: string, _directory?: string): number {
  return usePiSessionSnapshot(
    (state) => (sessionID ? state.reducer.bySession.get(sessionID)?.messages.size ?? 0 : 0),
    undefined,
    sessionID ? sessionTopic(sessionID) : '*',
  );
}

export function useSessionHistoryPagination(sessionID: string | null | undefined) {
  const store = usePiSessionStore();
  const hasMoreBefore = usePiSessionSnapshot(
    (state) => Boolean(sessionID && state.reducer.bySession.get(sessionID)?.hasMoreBefore),
    undefined,
    sessionID ? sessionTopic(sessionID) : '*',
  );
  const beforeCursor = usePiSessionSnapshot(
    (state) => sessionID ? state.reducer.bySession.get(sessionID)?.beforeCursor : undefined,
    undefined,
    sessionID ? sessionTopic(sessionID) : '*',
  );
  const loadOlder = useCallback(() => {
    if (!sessionID) return Promise.resolve(false);
    return store.loadOlderMessages(sessionID);
  }, [sessionID, store]);
  return { hasMoreBefore, beforeCursor, loadOlder };
}

export function useEnsureSessionMessages(sessionID: string, _directory?: string, enabled = true) {
  const store = usePiSessionStore();
  if (!enabled || !sessionID) return;
  // Background hydrations (e.g. child sessions inside a tool call) must
  // not change `selectedSessionId` or directory focus: they would steal
  // the visible chat. The store's `ensureHydrated` hydrates the session
  // if it isn't already resident and is otherwise a no-op.
  void store.ensureHydrated(sessionID);
}
