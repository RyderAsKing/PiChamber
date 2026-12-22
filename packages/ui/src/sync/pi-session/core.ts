import type { PiReducerSessionState, PiReducerState } from '@/lib/pi/event-reducer';
import { PiRequestError, type PiClientScope } from '@/lib/pi/client';
import type { PiSessionId } from '@/lib/pi/types';
import { recordMobileDiagnostic } from '@/lib/mobile-error-log';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { initialCatalog } from '@/sync/pi-session-catalog';
import type { PiSessionCatalogCache } from '@/sync/pi-session-catalog-cache';
import { initialSessionStoreState } from './helpers';
import { TOPIC_BROADCAST, TOPIC_CATALOG, TOPIC_CHROME, type Listener, type PiSessionStoreState } from './types';

/** Deleted ids kept to refuse late answers; the oldest go first. */
const MAX_DELETED_SESSIONS = 4_096;

export const withoutKey = <K, V>(map: ReadonlyMap<K, V>, key: K): ReadonlyMap<K, V> => {
  if (!map.has(key)) return map;
  const next = new Map(map);
  next.delete(key);
  return next;
};

/** Reducer state with one session replaced. */
export const withSession = (reducer: PiReducerState, session: PiReducerSessionState): PiReducerState => ({
  ...reducer,
  bySession: new Map(reducer.bySession).set(session.sessionId, session),
});

/** Reducer state with one session replaced and its event position set to the session's own. */
export const withSessionAndPosition = (reducer: PiReducerState, session: PiReducerSessionState): PiReducerState => ({
  ...withSession(reducer, session),
  lastSequence: new Map(reducer.lastSequence).set(session.sessionId, session.lastSequence),
});

/** Reducer state without one session's transcript or event position. */
export const withoutSession = (reducer: PiReducerState, sessionId: PiSessionId): PiReducerState => ({
  ...reducer,
  bySession: withoutKey(reducer.bySession, sessionId) as PiReducerState['bySession'],
  lastSequence: withoutKey(reducer.lastSequence, sessionId) as PiReducerState['lastSequence'],
});

/** The store's state, who listens to it, and which runtime it belongs to. */
export class SessionStoreCore {
  state: PiSessionStoreState;
  /**
   * Advances when the connection is built anew: first attach, runtime switch,
   * `clear()` and `dispose()`. Every answer that arrives later is checked
   * against it, so one from an earlier runtime commits nothing.
   */
  runtimeGeneration = 0;
  /**
   * Sessions deleted on this runtime. A listing, detail or event that started
   * before the deletion cannot bring one back. Archiving keeps the id and never
   * enters this set.
   */
  readonly deletedSessionIds = new Set<PiSessionId>();
  private readonly listenersByTopic = new Map<string, Set<Listener>>();

  constructor(private readonly catalogCache: PiSessionCatalogCache) {
    this.state = this.cachedState();
  }

  /** An empty state that shows the runtime's sessions as they were last known. */
  private cachedState(): PiSessionStoreState {
    try {
      return initialSessionStoreState(this.catalogCache.read(getRuntimeKey()) ?? initialCatalog());
    } catch {
      return initialSessionStoreState();
    }
  }

  subscribe(listener: Listener, topic: string): () => void {
    const listeners = this.listenersByTopic.get(topic) ?? new Set();
    this.listenersByTopic.set(topic, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  /** Change the state without telling anyone yet; the caller emits or commits next. */
  patch(patch: Partial<PiSessionStoreState>): void {
    if (patch.connection && patch.connection !== this.state.connection) {
      recordMobileDiagnostic('pi-connection', { code: patch.connection, detail: patch.error?.code });
    }
    this.state = { ...this.state, ...patch };
  }

  /** Change the state and tell the listeners of `topics`. A changed catalog always reaches the catalog's. */
  commit(patch: Partial<PiSessionStoreState>, topics: readonly string[] = [TOPIC_CHROME]): void {
    const catalogChanged = patch.catalog !== undefined && patch.catalog !== this.state.catalog;
    this.patch(patch);
    this.emit(catalogChanged ? [...topics, TOPIC_CATALOG] : topics);
  }

  /** Notify the listeners of these topics, and those of every change, once each. */
  emit(topics: readonly string[]): void {
    if (topics.length === 0) return;
    if (topics.includes(TOPIC_CATALOG)) this.catalogCache.schedule(getRuntimeKey(), this.state.catalog);
    this.notify([...topics, TOPIC_BROADCAST]);
  }

  /** Replace the whole state and tell every listener. */
  reset(from: 'cache' | 'empty', patch: Partial<PiSessionStoreState> = {}): void {
    this.patch({ ...(from === 'cache' ? this.cachedState() : initialSessionStoreState()), ...patch });
    this.notify([...this.listenersByTopic.keys()]);
  }

  dropListeners(): void {
    this.listenersByTopic.clear();
  }

  private notify(topics: Iterable<string>): void {
    const listeners = new Set<Listener>();
    for (const topic of topics) {
      for (const listener of this.listenersByTopic.get(topic) ?? []) listeners.add(listener);
    }
    for (const listener of listeners) listener();
  }

  /** Whether the runtime this call was made under is still the current one. */
  runtimeGuard(): () => boolean {
    const generation = this.runtimeGeneration;
    const runtimeKey = getRuntimeKey();
    return () => generation === this.runtimeGeneration && runtimeKey === getRuntimeKey();
  }

  /** Remember a deletion. Returns the id that made room for it, if any. */
  markDeleted(sessionId: PiSessionId): PiSessionId | undefined {
    this.deletedSessionIds.add(sessionId);
    if (this.deletedSessionIds.size <= MAX_DELETED_SESSIONS) return undefined;
    const [oldest] = this.deletedSessionIds;
    this.deletedSessionIds.delete(oldest);
    return oldest;
  }

  isDeleted(sessionId: PiSessionId): boolean {
    return this.deletedSessionIds.has(sessionId);
  }

  isHydrated(sessionId: PiSessionId): boolean {
    return this.state.hydratedSessionIds.has(sessionId);
  }

  /** The focused folder; a request that needs one fails without it. */
  focusedDirectory(): string {
    if (!this.state.directory) throw new PiRequestError('DAEMON_UNAVAILABLE');
    return this.state.directory;
  }

  /** The folder a known session belongs to. */
  directoryOf(sessionId: PiSessionId): string | undefined {
    return this.state.catalog.byId.get(sessionId)?.directory;
  }

  scope(directory?: string): PiClientScope {
    return { directory: directory || this.focusedDirectory(), runtimeKey: getRuntimeKey() };
  }
}
