import {
  createReducerPartMap,
  hydrateSessionFromDetail,
  type PiReducerSessionState,
} from '@/lib/pi/event-reducer';
import type { PiBootstrapOptions } from '@/lib/pi/bootstrap';
import { piClient, PiRequestError } from '@/lib/pi/client';
import type { PiSessionDetailResponse, PiSessionEvent, PiSessionNavigateResponse } from '@/lib/pi/protocol';
import type { PiSessionId } from '@/lib/pi/types';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { observeSessionActivityTiming } from '@/sync/session-activity-timing';
import {
  applyDetailMessageCount,
  applyLifecycleChange,
  applyPendingInputObservation,
  upsertStubRecord,
} from '@/sync/pi-session-catalog';
import { clearRevertNavigation, getRevertNavigation, setRevertNavigation } from '@/sync/revert-navigation-store';
import { withoutKey, withSession, withSessionAndPosition } from './core';
import {
  asError,
  catalogLifecycleFromReducer,
  isInvalidSessionError,
  isSessionRuntimeConflictError,
  isSessionScopedRefusal,
  mergeHydratedSession,
} from './helpers';
import type { SessionStoreModules } from './modules';
import { adoptRunTiming, isRunning } from './session-activity';
import { PI_TRANSCRIPT_EVICTION_SOFT_CAP, TOPIC_CHROME, TOPIC_DIALOGS } from './types';

export interface HydrateOptions {
  /** Read again although the transcript is resident. */
  force?: boolean;
  /** The answer that created or forked the session: trusted, not read again. */
  known?: PiSessionDetailResponse;
  /** First-attach reads the caller already made; checked like fresh ones. */
  initialHealth?: PiBootstrapOptions['initialHealth'];
  initialDetail?: PiSessionDetailResponse;
}

/** Reads transcripts into the reducer, and drops the longest unused ones above a cap. */
export class Transcripts {
  private isEvictionScheduled = false;

  constructor(
    private readonly store: Pick<
      SessionStoreModules,
      'core' | 'tracks' | 'epochs' | 'pendingInput' | 'events' | 'changes' | 'connection'
    >,
  ) {}

  /** A session as its daemon has it. `asked` goes to the epoch check, which refuses an answer its old daemon gave. */
  async read(sessionId: PiSessionId, directory: string): Promise<{ detail: PiSessionDetailResponse; asked: number }> {
    const asked = this.store.epochs.now;
    return { detail: await piClient.getSession(sessionId, { directory, runtimeKey: getRuntimeKey() }), asked };
  }

  /** Read a session without selecting it, unless it is resident. */
  async ensureHydrated(sessionId: PiSessionId): Promise<void> {
    if (!sessionId) return;
    if (this.isResident(sessionId)) this.store.tracks.touch(sessionId);
    else await this.hydrate(sessionId);
  }

  isResident(sessionId: PiSessionId): boolean {
    const { core } = this.store;
    return core.isHydrated(sessionId) && core.state.reducer.bySession.has(sessionId);
  }

  /** Load a session's transcript. Overlapping calls for one session share a request. */
  async hydrate(sessionId: PiSessionId, options: HydrateOptions = {}): Promise<void> {
    const { core, tracks } = this.store;
    if (core.isDeleted(sessionId)) return;
    const running = tracks.of(sessionId).hydrating;
    if (running) return running;
    const hydrating = this.load(sessionId, options).finally(() => {
      const track = tracks.of(sessionId);
      if (track.hydrating === hydrating) track.hydrating = undefined;
    });
    tracks.of(sessionId).hydrating = hydrating;
    return hydrating;
  }

  private async load(sessionId: PiSessionId, options: HydrateOptions): Promise<void> {
    const { core, tracks, epochs, connection } = this.store;
    const { known } = options;
    const { runtimeGeneration } = core;
    const isRuntimeCurrent = () => runtimeGeneration === core.runtimeGeneration;
    const directory = core.directoryOf(sessionId) || core.state.directory;
    if (!directory) {
      // A start under way reads the session itself, once it knows its folder.
      if (core.state.connection !== 'loading') connection.reportError(new PiRequestError('DAEMON_UNAVAILABLE'));
      return;
    }
    const attachedStream = connection.stream;
    if (!options.force && !known && attachedStream && this.isResident(sessionId)) {
      // Opening a resident chat is no evidence that the connection is back; a
      // reconnect finds that out.
      if (core.state.connection === 'error') void connection.reconnect(sessionId);
      else if (core.state.connection === 'ready' && core.state.error) core.commit({ error: null });
      return;
    }
    const { branch } = tracks.of(sessionId);
    // A deletion or a revert made while the request was in flight wins over the answer.
    const isWanted = () => isRuntimeCurrent() && !core.isDeleted(sessionId) && tracks.of(sessionId).branch === branch;
    const readCurrent = async (): Promise<PiSessionDetailResponse | undefined> => {
      const { detail, asked } = await this.read(sessionId, directory);
      return isWanted() && detail.session.id === sessionId && epochs.isResponseCurrent(detail, asked) ? detail : undefined;
    };
    const readAndCommit = async () => {
      const detail = await readCurrent();
      if (detail) this.commitDetail(detail);
    };
    this.clearLoadError(sessionId);
    try {
      if (!attachedStream) {
        if (await connection.attachWithSession(sessionId, directory, options, isWanted, readCurrent)) return;
        // Another session's read opened the stream instead: read this one through
        // that. After a failure the connection starts over and reads it itself.
        await connection.whenAttached();
        if (isWanted() && core.state.connection !== 'error') await this.load(sessionId, { force: options.force, known });
      } else if (!known) await readAndCommit();
      else if (isWanted() && epochs.isResponseCurrent(known)) this.commitDetail(known);
    } catch (error) {
      if (!isRuntimeCurrent()) return;
      if (isSessionRuntimeConflictError(error)) {
        await readAndCommit().catch((retryError) => {
          if (isRuntimeCurrent()) this.failLoad(sessionId, asError(retryError));
        });
        return;
      }
      if (this.handleRefusal(sessionId, directory, error)) return;
      // While its stream is attached the connection reports its own health.
      // Calling it broken because one read failed would leave the error up
      // behind a healthy stream, so only this chat fails.
      if (attachedStream && connection.stream === attachedStream && asError(error).code !== 'DAEMON_AUTH_FAILED') {
        this.failLoad(sessionId, asError(error));
        return;
      }
      connection.reportError(error);
    }
  }

  /** Show one chat's load error. The connection stays ready for the others. */
  failLoad(sessionId: PiSessionId, error: PiRequestError): void {
    const { core } = this.store;
    core.commit({
      sessionLoadErrorById: new Map(core.state.sessionLoadErrorById).set(sessionId, error),
      focusPending: core.state.selectedSessionId !== sessionId && core.state.focusPending,
    });
  }

  private clearLoadError(sessionId: PiSessionId): void {
    const { core } = this.store;
    const sessionLoadErrorById = withoutKey(core.state.sessionLoadErrorById, sessionId);
    if (sessionLoadErrorById !== core.state.sessionLoadErrorById) core.commit({ sessionLoadErrorById });
  }

  /**
   * Handle a failure that concerns one session only: a missing session is
   * removed and navigated away from; one that another owner holds, or whose
   * sandbox or transcript is unusable, stays and shows its load error.
   * `buffered` are the events that waited for the read.
   */
  handleRefusal(sessionId: PiSessionId, directory: string, error: unknown, buffered: readonly PiSessionEvent[] = []): boolean {
    const { core, events, changes } = this.store;
    if (isSessionScopedRefusal(error)) {
      events.commit(buffered);
      this.failLoad(sessionId, error);
      return true;
    }
    if (!isInvalidSessionError(error)) return false;
    const { runtimeGeneration } = core;
    const wasSelected = core.state.selectedSessionId === sessionId;
    // Deleted first, so that its own events among the buffered ones are skipped.
    changes.commitDeletion(sessionId, directory);
    events.commit(buffered);
    if (runtimeGeneration !== core.runtimeGeneration || !wasSelected) return true;
    const next = core.state.selectedSessionId;
    const focusPending = next !== null && !core.isHydrated(next);
    if (focusPending !== core.state.focusPending) core.commit({ focusPending });
    if (focusPending) void this.hydrate(next);
    return true;
  }

  commitDetail(detail: PiSessionDetailResponse): void {
    // Events that wait for their frame are older than what is merged here.
    this.store.events.flush();
    adoptRunTiming(detail.session.id, detail);
    const fetched = hydrateSessionFromDetail(detail);
    this.commit(this.mergeWithResident(fetched), detail);
  }

  /** The read transcript with the newer content that arrived live. */
  mergeWithResident(fetched: PiReducerSessionState): PiReducerSessionState {
    const { core, tracks } = this.store;
    return mergeHydratedSession(fetched, core.state.reducer.bySession.get(fetched.sessionId), {
      localSendPending: tracks.isSending(fetched.sessionId),
    });
  }

  /** Commit a session's transcript and what its detail says about the catalog row. */
  private commit(session: PiReducerSessionState, detail: PiSessionDetailResponse): void {
    const { core, tracks, pendingInput } = this.store;
    const { sessionId, directory } = session;
    if (core.isDeleted(sessionId)) return;
    if (isRunning(session.lifecycle)) observeSessionActivityTiming(sessionId, 'active');
    tracks.touch(sessionId);
    const lifecycle = catalogLifecycleFromReducer(session.lifecycle);
    let { catalog } = core.state;
    // An older server sends no `inputState`, which leaves the value as it is.
    if (detail.inputState && pendingInput.accept(sessionId, detail.lastSequence)) {
      catalog = applyPendingInputObservation(catalog, sessionId, directory, detail.inputState.pending);
    }
    catalog = upsertStubRecord(catalog, sessionId, directory, lifecycle);
    catalog = applyLifecycleChange(catalog, sessionId, lifecycle, session.retry);
    catalog = applyDetailMessageCount(catalog, sessionId, directory, detail.session.messageCount);
    const hydratedSessionIds = new Set(core.state.hydratedSessionIds).add(sessionId);
    const { selectedSessionId } = core.state;
    core.commit({
      reducer: withSessionAndPosition(core.state.reducer, session),
      error: null,
      focusPending: core.state.focusPending && !hydratedSessionIds.has(selectedSessionId ?? ''),
      hydratedSessionIds,
      sessionLoadErrorById: withoutKey(core.state.sessionLoadErrorById, sessionId),
      catalog,
    }, [`session:${sessionId}`, TOPIC_CHROME, TOPIC_DIALOGS]);
    this.scheduleEviction();
  }

  /** Read back a transcript that was dropped, after a live event for it. */
  restore(sessionId: PiSessionId): void {
    const { core, tracks } = this.store;
    const track = tracks.of(sessionId);
    if (track.isRestoring) return;
    // Without a folder there is nowhere to read from yet, as with a draft's
    // session on a new install; opening the session reads it.
    if (!core.directoryOf(sessionId) && !core.state.directory) return;
    track.isRestoring = true;
    // Forced: the event may have made a one-turn row that looks resident.
    void this.hydrate(sessionId, { force: true }).finally(() => {
      tracks.of(sessionId).isRestoring = false;
    });
  }

  /** Read the page before the oldest resident message. Resolves to whether there is more. */
  async loadOlder(sessionId: PiSessionId): Promise<boolean> {
    const { core, tracks, epochs } = this.store;
    const track = tracks.of(sessionId);
    if (track.loadingOlder) return track.loadingOlder;
    const resident = core.state.reducer.bySession.get(sessionId);
    if (!resident?.hasMoreBefore || !resident.beforeCursor || core.isDeleted(sessionId)) return false;
    const { beforeCursor } = resident;
    const { branch } = track;
    const isRuntimeCurrent = core.runtimeGuard();
    const asked = epochs.now;
    const loadingOlder = piClient.getSessionMessages(sessionId, { before: beforeCursor }, {
      directory: resident.directory,
      runtimeKey: getRuntimeKey(),
    }).then((detail) => {
      if (!isRuntimeCurrent() || core.isDeleted(sessionId) || tracks.of(sessionId).branch !== branch) return false;
      if (detail.session.id !== sessionId || !epochs.isResponseCurrent(detail, asked)) return false;
      const current = core.state.reducer.bySession.get(sessionId);
      if (current?.beforeCursor !== beforeCursor) return false;
      const page = hydrateSessionFromDetail(detail);
      // What is resident wins over the page: it may hold newer live content.
      const withCurrent = <K, V>(older: Iterable<[K, V]>, newer: Iterable<[K, V]>) => new Map([...older, ...newer]);
      const parts = createReducerPartMap(page.parts);
      for (const [id, part] of current.parts) parts.set(id, part);
      const hasMoreBefore = page.hasMoreBefore === true;
      tracks.touch(sessionId);
      // The session's position stays: a page of history covers no live events,
      // and moving it back would let a replayed one apply twice.
      core.commit({
        reducer: withSession(core.state.reducer, {
          ...current,
          messages: withCurrent(page.messages, current.messages),
          partOrder: withCurrent(page.partOrder, current.partOrder),
          parts,
          toolsByCallId: withCurrent(page.toolsByCallId, current.toolsByCallId),
          hasMoreBefore,
          beforeCursor: page.beforeCursor,
        }),
      }, [`session:${sessionId}`]);
      return hasMoreBefore;
    }).finally(() => {
      const latest = tracks.of(sessionId);
      if (latest.loadingOlder === loadingOlder) latest.loadingOlder = undefined;
    });
    track.loadingOlder = loadingOlder;
    return loadingOlder;
  }

  /** Move the conversation back (or forward again) to a message. */
  async navigate(sessionId: PiSessionId, messageId: string): Promise<PiSessionNavigateResponse> {
    const { core, tracks, epochs, events } = this.store;
    const before = [...core.state.reducer.bySession.get(sessionId)?.messages.values() ?? []];
    const { runtimeGeneration } = core;
    const track = tracks.of(sessionId);
    const previousBranch = track.branch;
    const branch = {};
    // Reads under way are of the old branch.
    Object.assign(track, { branch, hydrating: undefined, loadingOlder: undefined });
    let detail: PiSessionNavigateResponse;
    try {
      detail = await piClient.navigateSession(sessionId, messageId, core.scope());
    } catch (error) {
      const latest = tracks.of(sessionId);
      if (latest.branch === branch) latest.branch = previousBranch;
      throw error;
    }
    if (tracks.of(sessionId).branch !== branch || runtimeGeneration !== core.runtimeGeneration) return detail;
    if (!epochs.isResponseCurrent(detail)) return detail;
    events.flush();
    const fetched = hydrateSessionFromDetail(detail);
    const existing = core.state.reducer.bySession.get(sessionId);
    // The daemon's active branch is the truth, so the old tail is not merged back in.
    this.commit(existing ? {
      ...fetched,
      lastSequence: Math.max(fetched.lastSequence, existing.lastSequence),
      model: fetched.model ?? existing.model,
      thinking: fetched.thinking ?? existing.thinking,
      queue: existing.queue.steering > 0 || existing.queue.followUp > 0 ? existing.queue : fetched.queue,
    } : fetched, detail);
    this.recordAbandoned(sessionId, before, detail);
    return detail;
  }

  /**
   * Keep the messages the conversation left behind for the dock, together with
   * those of an earlier revert: going back to 6 and then to 3 shows 3 to 10. A
   * detail that is only the last page cannot tell what was left behind.
   */
  private recordAbandoned(
    sessionId: PiSessionId,
    before: ReadonlyArray<{ id: string; role: string; text?: string }>,
    { navigation, messages, hasMoreBefore }: PiSessionNavigateResponse,
  ): void {
    if (!navigation || hasMoreBefore === true) return;
    const onBranch = new Set(messages.map((entry) => entry.message.id));
    const earlier = getRevertNavigation(sessionId);
    const abandoned = [
      ...before.map((message) => ({
        id: message.id,
        role: message.role === 'assistant' ? 'assistant' as const : 'user' as const,
        preview: (message.text ?? '').trim().replace(/\s+/g, ' ').slice(0, 120) || '[No text]',
      })),
      ...earlier?.abandoned ?? [],
    ].filter(({ id }, index, all) => !onBranch.has(id) && all.findIndex((entry) => entry.id === id) === index);
    if (abandoned.length === 0) {
      clearRevertNavigation(sessionId);
      return;
    }
    setRevertNavigation(sessionId, {
      targetEntryId: navigation.targetEntryId,
      previousLeafId: (earlier ?? navigation).previousLeafId,
      abandoned,
    });
  }

  /** Check the cap soon, outside the commit that may have exceeded it. */
  scheduleEviction(): void {
    if (this.isEvictionScheduled || this.store.core.state.reducer.bySession.size <= PI_TRANSCRIPT_EVICTION_SOFT_CAP) return;
    this.isEvictionScheduled = true;
    queueMicrotask(() => {
      this.isEvictionScheduled = false;
      this.evict();
    });
  }

  /** Drop the longest unused transcripts above the cap. Their catalog rows stay. */
  private evict(): void {
    const { core, tracks } = this.store;
    const { reducer: { bySession, lastSequence }, catalog, selectedSessionId } = core.state;
    const excess = bySession.size - PI_TRANSCRIPT_EVICTION_SOFT_CAP;
    if (excess <= 0) return;
    // Running sessions, and those with a question or an extension surface
    // that still waits for the user, must keep what they show.
    const isProtected = (session: PiReducerSessionState) => session.sessionId === selectedSessionId
      || isRunning(session.lifecycle)
      || session.extensionDialogs.length > 0
      || (session.extensionSurfaces?.size ?? 0) > 0
      || catalog.byId.get(session.sessionId)?.pendingInput != null
      || tracks.isSending(session.sessionId);
    const evicted = [...bySession.values()]
      .filter((session) => !isProtected(session))
      .map((session) => session.sessionId)
      .sort((left, right) => tracks.of(left).lastAccess - tracks.of(right).lastAccess)
      .slice(0, excess);
    if (evicted.length === 0) return;
    const kept = new Map(bySession);
    const hydratedSessionIds = new Set(core.state.hydratedSessionIds);
    for (const sessionId of evicted) {
      kept.delete(sessionId);
      hydratedSessionIds.delete(sessionId);
      Object.assign(tracks.of(sessionId), { lastAccess: 0, phase: undefined });
    }
    core.commit(
      { reducer: { bySession: kept, lastSequence }, hydratedSessionIds },
      [TOPIC_CHROME, ...evicted.map((id) => `session:${id}`)],
    );
  }
}
