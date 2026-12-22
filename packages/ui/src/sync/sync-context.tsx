import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { getPiSessionStore, type PiSessionTopic } from '@/apps/pi-session-store';
import { piProjectedToRecords, mapPart } from '@/lib/chat/pi-to-renderable';
import type { Part, Session, SessionStatus } from '@/lib/chat/types';
import { projectSession, type PiReducerMessagePart, type PiReducerSessionState } from '@/lib/pi/event-reducer';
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
  type LiveSessionRecord,
  type SessionNeedingInput,
} from './pi-session-catalog';
import { hasSameTranscriptInputs, isOnlyLiveTailChanged, selectAwaitingPromptEcho, selectStreamingAssistantMessageId, shouldReuseUserHistory } from './suspend-live-tail-records';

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

/** Reads one session's live transcript state. Other sessions' events do not wake the caller. */
function useSessionState<T>(
  sessionId: string | null | undefined,
  select: (session: PiReducerSessionState | null) => T,
  isEqual?: (a: T, b: T) => boolean,
): T {
  return usePiSessionSnapshot(
    (state) => select((sessionId ? state.reducer.bySession.get(sessionId) : null) ?? null),
    isEqual,
    sessionId ? `session:${sessionId}` : 'chrome',
  );
}

/** Reads one session's catalog row. Token deltas never touch the catalog. */
function useSessionRow<T>(
  sessionId: string | null | undefined,
  select: (row: LiveSessionRecord | undefined) => T,
): T {
  return usePiSessionSnapshot(
    (state) => select(sessionId ? state.catalog.byId.get(sessionId) : undefined),
    undefined,
    'catalog',
    sessionId ?? '',
  );
}

const toPart = (part: PiReducerMessagePart): Part => {
  const known = liveMappedParts.get(part);
  if (known) return known;
  const { id, type, text, streaming, tool, attachment } = part;
  const mapped = mapPart({ id, type, text, streaming, ...(tool ? { tool } : {}), ...(attachment ? { attachment } : {}) }, { full: true });
  liveMappedParts.set(part, mapped);
  return mapped;
};

const sessionStatusFromLifecycle = (
  lifecycle: LiveSessionRecord['lifecycle'] | undefined,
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
    'catalog',
  );
}

/**
 * Pending-input summary for one session: the value the daemon reports for
 * "sessions needing input". `null` is authoritatively nothing pending;
 * `undefined` is unknown (older server or never observed).
 */
export function useSessionPendingInput(sessionID: string): PiPendingInputSummary | null | undefined {
  return useSessionRow(sessionID, (row) => row?.pendingInput);
}

/** Whether the daemon is writing this session's title right now, for a new chat or on request. */
export function useSessionTitleGenerating(sessionID: string): boolean {
  return useSessionRow(sessionID, (row) => row?.titleGenerating === true);
}

/**
 * Sandbox label for one session (#242): whether a sandbox daemon runs it
 * now, and any switch waiting for its turn to end. From the server's
 * session rows; a session the catalog does not know reads as unsandboxed.
 */
export function useSessionSandboxLabel(sessionID: string): SessionSandboxLabel | null {
  const sandboxed = useSessionRow(sessionID, (row) => row?.sandboxed === true);
  const pendingTo = useSessionRow(sessionID, (row) => row?.pendingSwitch?.to);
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
    'catalog',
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
  }, undefined, 'catalog');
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

export function useSessionMessages(sessionID: string) {
  const records = useSessionMessageRecords(sessionID);
  return useMemo(() => records.map((record) => record.info), [records]);
}

/** One message's live parts, for the tail that `useSessionMessageRecords` freezes. */
export function useSessionParts(sessionId: string | null | undefined, messageID: string): Part[] {
  const session = useSessionState(sessionId, (state) => state);
  return useMemo(() => {
    const message = session?.messages.get(messageID);
    if (!session || !message) return EMPTY_PARTS;
    const order = session.partOrder.get(messageID);
    if (order?.length) {
      return order.flatMap((partId) => {
        const part = session.parts.get(partId);
        return part ? [toPart(part)] : [];
      });
    }
    return [
      ...(message.thinking ? [{ id: `${message.id}:thinking`, type: 'reasoning', text: message.thinking, streaming: false } as const] : []),
      ...(message.text ? [{ id: `${message.id}:text`, type: 'text', text: message.text } as const] : []),
    ];
  }, [messageID, session]);
}

export function useSessionStatus(sessionID: string): SessionStatus {
  const lifecycle = useSessionRow(sessionID, (row) => row?.lifecycle);
  const retry = useSessionRow(sessionID, (row) => row?.retry);
  return sessionStatusFromLifecycle(lifecycle, retry);
}

export function usePiConnectionState() {
  return usePiSessionSnapshot((state) => state.connection, undefined, 'chrome');
}

export function useSessionCompaction(sessionID: string): PiCompactionInfo | null {
  return useSessionState(sessionID, (session) => session?.compaction ?? null);
}

/**
 * The extension command (`/name`) a busy session is running without an agent
 * turn, or null. Like Pi, new messages wait for it: they queue instead of
 * steering, and Stop has no turn to stop.
 */
export function useSessionRunningCommand(sessionID: string): string | null {
  return useSessionState(sessionID, (session) => session?.runningCommand ?? null);
}

const EMPTY_EXTENSION_NOTICES: PiExtensionNotice[] = [];

/**
 * Live-only extension notices (`ctx.ui.notify`) for one session, in arrival
 * order. The notice overlay projects them as transcript rows; snapshots and
 * details never replace this feed, so hydration keeps the same reference.
 */
export function useSessionExtensionNotices(sessionID: string): PiExtensionNotice[] {
  return useSessionState(
    sessionID,
    (session) => session?.extensionNotices ?? EMPTY_EXTENSION_NOTICES,
    (previous, next) => previous.length === next.length
      && previous.every((notice, index) => notice.id === next[index]?.id),
  );
}

const EMPTY_BASH_EXECUTIONS: PiBashExecution[] = [];

/**
 * User shell commands (`!cmd`) not yet recorded in the transcript. The reducer
 * replaces the list on every change, so reference equality is exact.
 */
export function useSessionBashExecutions(sessionID: string): PiBashExecution[] {
  return useSessionState(sessionID, (session) => session?.bashExecutions ?? EMPTY_BASH_EXECUTIONS);
}

/**
 * Whether the session has a user shell command not yet recorded. Boolean so
 * subscribers re-render when one starts or settles, not on every output delta.
 */
export function useSessionHasLiveBashExecution(sessionID: string): boolean {
  return useSessionState(sessionID, (session) => Boolean(session?.bashExecutions?.length));
}

/** The open folder's sessions, without the archived ones. */
export function useSessions(): Session[] {
  return useCatalogUiSessions({ archived: false, directory: useSyncDirectory() || null });
}

export function useSession(sessionID?: string | null): Session | undefined {
  const row = useSessionRow(sessionID, (record) => record);
  return row && liveSessionRecordToUiSession(row);
}

/** The session's folder, or the open folder while the session is unknown. */
export function useSessionDirectory(sessionID?: string | null): string | undefined {
  const directory = useSessionRow(sessionID, (row) => row?.directory);
  const openDirectory = useSyncDirectory();
  return directory ?? (openDirectory || undefined);
}

export function useSyncDirectory(): string {
  return usePiSessionSnapshot((state) => state.directory ?? '', undefined, 'chrome');
}

export function useSessionMessageLoadState(sessionID: string) {
  const isReady = useSessionRenderable(sessionID);
  const isSelected = usePiSessionSnapshot((state) => state.selectedSessionId === sessionID, undefined, 'chrome', sessionID);
  const connection = usePiConnectionState();
  const connectionError = usePiSessionSnapshot((state) => state.error, undefined, 'chrome');
  const loadError = usePiSessionSnapshot((state) => state.sessionLoadErrorById.get(sessionID), undefined, 'chrome', sessionID);
  return useMemo(() => {
    if (isReady) return READY_LOAD_STATE;
    // A daemon still on its first start is not a load failure: the chat
    // keeps loading while connection recovery waits for it.
    const error = loadError
      ?? (connection === 'error' && connectionError?.code !== 'DAEMON_STARTING' ? connectionError : null);
    if (error) {
      return {
        loading: false,
        status: 'error' as const,
        error: error.message ?? 'Session load failed',
        errorCode: error.code as PiErrorCode,
        errorReason: error.reason ?? null,
      };
    }
    const loading = isSelected || connection === 'loading';
    return { ...READY_LOAD_STATE, loading, status: loading ? 'loading' as const : 'ready' as const };
  }, [connection, connectionError, isReady, isSelected, loadError]);
}

export function useSessionRenderable(sessionID: string): boolean {
  return usePiSessionSnapshot((state) => !sessionID || state.hydratedSessionIds.has(sessionID), undefined, 'chrome', sessionID);
}

/** What the user has sent in this session, newest first. */
export function useUserMessageHistory(sessionID: string): string[] {
  // The composer must not walk every past message on each assistant token.
  const session = useSessionState(
    sessionID,
    (state) => state,
    (previous, next) => previous === next || Boolean(previous && next && shouldReuseUserHistory(previous, next)),
  );
  return useMemo(() => {
    if (!session) return EMPTY_USER_HISTORY;
    // A message can sit in the map under two ids for a while, so go by its own.
    const sent = new Map([...session.messages.values()]
      .filter((message) => message.role === 'user')
      .map((message) => [message.id, message]));
    return [...sent.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((message) => {
        const order = session.partOrder.get(message.id);
        if (!order?.length) return message.text ?? '';
        return order
          .map((partId) => session.parts.get(partId))
          .map((part) => (part?.type === 'text' ? part.text ?? '' : ''))
          .join('');
      })
      .filter(Boolean)
      .reverse();
  }, [session]);
}

export function useSessionStreamingMessageId(sessionID: string): string | null {
  return useSessionState(sessionID, selectStreamingAssistantMessageId);
}

export function useSessionAwaitingPromptEcho(sessionID: string): boolean {
  return useSessionState(sessionID, selectAwaitingPromptEcho);
}

/**
 * A session's transcript records. While a message streams they stay as they
 * are, so the chat, the composer, and the status row do not go through the
 * whole transcript on every token; `useSessionParts` supplies the live tail.
 */
export function useSessionMessageRecords(sessionID: string) {
  const session = useSessionState(
    sessionID,
    (state) => state,
    (previous, next) => {
      if (previous === next) return true;
      if (!previous || !next) return false;
      return hasSameTranscriptInputs(previous, next) || isOnlyLiveTailChanged(previous, next);
    },
  );
  const previousRef = useRef<{
    session: PiReducerSessionState;
    projection: ReturnType<typeof projectSession>;
    records: ReturnType<typeof piProjectedToRecords>;
  } | null>(null);

  return useMemo(() => {
    if (!session) {
      previousRef.current = null;
      return EMPTY_MESSAGE_RECORDS;
    }
    const previous = previousRef.current?.session.sessionId === session.sessionId ? previousRef.current : null;
    if (previous && isOnlyLiveTailChanged(previous.session, session)) {
      previousRef.current = { ...previous, session };
      return previous.records;
    }
    const projection = projectSession(session, previous?.projection);
    let records = piProjectedToRecords(projection);
    if (previous?.records.length === records.length && previous.records.every((record, index) => record === records[index])) {
      records = previous.records;
    }
    previousRef.current = { session, projection, records };
    return records;
  }, [session]);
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
  const topic: PiSessionTopic = enabled && sessionId ? `session:${sessionId}` : 'chrome';
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener, topic), [store, topic]);
  const getPart = useCallback(() => {
    if (!enabled || !sessionId || !partId) return null;
    return store.getState().reducer.bySession.get(sessionId)?.parts.get(partId) ?? null;
  }, [enabled, partId, sessionId, store]);
  const part = useSyncExternalStore(subscribe, getPart, getPart);
  return part ? toPart(part) : null;
}

export function useSessionMessageCount(sessionID: string): number {
  return useSessionState(sessionID, (session) => session?.messages.size ?? 0);
}

export function useSessionHistoryPagination(sessionID: string | null | undefined) {
  const store = usePiSessionStore();
  const hasMoreBefore = useSessionState(sessionID, (session) => Boolean(session?.hasMoreBefore));
  const beforeCursor = useSessionState(sessionID, (session) => session?.beforeCursor);
  const loadOlder = useCallback(
    () => (sessionID ? store.loadOlderMessages(sessionID) : Promise.resolve(false)),
    [sessionID, store],
  );
  return { hasMoreBefore, beforeCursor, loadOlder };
}
