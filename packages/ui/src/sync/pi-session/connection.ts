import { bootstrapPiSession, projectStreamOf } from '@/lib/pi/bootstrap';
import { PiRequestError, piClient, type PiClientScope } from '@/lib/pi/client';
import type { PiSessionDetailResponse, PiSessionEvent } from '@/lib/pi/protocol';
import { reconnectPiSession } from '@/lib/pi/reconnect';
import { hydrateSessionFromDetail } from '@/lib/pi/event-reducer';
import { createPiEventStream, type PiStreamHandle, type PiStreamHandlers } from '@/lib/pi/transport';
import type { PiSessionId } from '@/lib/pi/types';
import { notifyRuntimeAuthExpired } from '@/lib/runtime-auth';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { applyLifecycleChange } from '@/sync/pi-session-catalog';
import { withSessionAndPosition } from './core';
import { asError, catalogLifecycleFromReducer, isInvalidSessionError, isSessionScopedRefusal } from './helpers';
import type { SessionStoreModules } from './modules';
import { adoptRunTiming, isRunning } from './session-activity';
import { stampedEpochOf } from './stream-epochs';
import type { HydrateOptions } from './transcripts';
import { RECOVERABLE_CONNECTION_CODES, TOPIC_CHROME, TOPIC_DIALOGS } from './types';

/**
 * Owns the runtime's one event stream, which carries every session's events
 * whatever is selected. The transport reconnects it by itself; this decides
 * what a dropped, replaced or refused stream means for the store.
 */
export class Connection {
  stream: PiStreamHandle | null = null;
  /** Counts streams, so the callbacks of a replaced one do nothing. */
  private streamGeneration = 0;
  /** Advances when the owned stream comes back by itself while a reconnect still runs. */
  private readyRevision = 0;
  private isReconnecting = false;
  /** The newest first attach, while it runs. */
  private attaching: Promise<boolean> | null = null;
  /** Restarts in a row that ended in another failure. */
  private failedRestarts = 0;
  private isAskingWhyStarting = false;

  constructor(
    private readonly store: Pick<
      SessionStoreModules,
      | 'core' | 'tracks' | 'epochs' | 'activity' | 'drafts' | 'pendingInput' | 'resets' | 'recovery'
      | 'transcripts' | 'events' | 'prompts' | 'focus'
    >,
  ) {}

  /** Once a folder is attached and healthy, another folder is only a change of focus. */
  isUsable(): boolean {
    const { connection } = this.store.core.state;
    return connection !== 'error' && (this.stream !== null || connection === 'ready');
  }

  closeStream(): void {
    this.stream?.dispose();
    this.stream = null;
  }

  clear(): void {
    this.closeStream();
    this.streamGeneration += 1;
    this.readyRevision += 1;
    this.failedRestarts = 0;
  }

  /** The first folder of this runtime is shown: the next failure restarts without a wait again. */
  markAttached(): void {
    this.failedRestarts = 0;
  }

  reportError(error: unknown): void {
    const reported = asError(error);
    this.store.core.commit({ error: reported, connection: 'error' });
    this.waitForServer(reported);
  }

  /** The login is no longer accepted. Shows the unlock screen; local work stays. */
  private handleAuthRequired(): void {
    this.reportError(new PiRequestError('DAEMON_AUTH_FAILED', 'The Pi runtime rejected the client authorization.'));
    notifyRuntimeAuthExpired();
  }

  /**
   * After a failure before any stream was attached, open one whose only job is
   * to keep trying. When the server accepts it, the store starts over.
   */
  private waitForServer(error: PiRequestError): void {
    if (this.stream || !RECOVERABLE_CONNECTION_CODES.has(error.code)) return;
    const { core, epochs, focus } = this.store;
    const isRuntimeCurrent = core.runtimeGuard();
    const streamGeneration = ++this.streamGeneration;
    const isCurrent = () => isRuntimeCurrent() && streamGeneration === this.streamGeneration && this.stream !== null;
    let restartTimer: ReturnType<typeof setTimeout> | undefined;
    const restart = () => {
      if (!isCurrent()) return;
      const failedRestarts = this.failedRestarts + 1;
      this.clear();
      this.failedRestarts = failedRestarts;
      const { directory, selectedSessionId } = core.state;
      void focus.start({ directory, sessionId: selectedSessionId });
    };
    this.stream = createPiEventStream({
      onEvent: () => {},
      onAuthRequired: () => this.handleAuthRequired(),
      // The server holds this stream open until its daemon is ready. When it
      // closes instead, starting the daemon may have failed.
      onDisconnect: () => {
        if (isCurrent()) void this.askWhyStarting(isCurrent);
      },
      onReconnect: () => {
        clearTimeout(restartTimer);
        // The stream opens whenever the server runs, even if the request that
        // failed always fails. Without a wait that restarts in a tight loop.
        if (this.failedRestarts === 0) restart();
        else restartTimer = setTimeout(restart, Math.min(1_000 * 2 ** (this.failedRestarts - 1), 30_000));
      },
    }, {
      fromSequence: epochs.resumePosition(),
      runtimeKey: getRuntimeKey(),
    });
  }

  /** While the daemon is said to be starting, ask health again and show any other failure it reports. */
  private async askWhyStarting(isCurrent: () => boolean): Promise<void> {
    const { core } = this.store;
    const saysStarting = () => core.state.connection === 'error' && core.state.error?.code === 'DAEMON_STARTING';
    if (this.isAskingWhyStarting || !saysStarting()) return;
    this.isAskingWhyStarting = true;
    try {
      const health = await piClient.health({ runtimeKey: getRuntimeKey() });
      if (health.state === 'ready' || !isCurrent() || !saysStarting()) return;
      const code = health.error?.code ?? 'DAEMON_UNAVAILABLE';
      if (code !== 'DAEMON_STARTING') this.reportError(new PiRequestError(code, health.error?.message));
    } catch (error) {
      if (isCurrent() && saysStarting()) this.reportError(error);
    } finally {
      this.isAskingWhyStarting = false;
    }
  }

  /**
   * Ask the runtime whether it is ready and adopt the epoch it names. Null when
   * a newer attach took over meanwhile; rejects when the runtime is not ready.
   */
  async checkHealth(scope: PiClientScope) {
    const { core, resets } = this.store;
    const { runtimeGeneration } = core;
    const health = await piClient.health(scope);
    if (runtimeGeneration !== core.runtimeGeneration) return null;
    if (health.state !== 'ready') {
      throw new PiRequestError(health.error?.code ?? 'DAEMON_UNAVAILABLE', health.error?.message);
    }
    if (health.streamEpoch) resets.handleMainEpoch(health.streamEpoch);
    return health;
  }

  /** Attach the event stream while no session is open, so the sidebar stays live. */
  attach(): void {
    if (this.stream) return;
    const { epochs, events } = this.store;
    this.stream = createPiEventStream(this.ownHandlers(++this.streamGeneration, (event) => events.receive(event)), {
      streamEpoch: epochs.main ?? undefined,
      fromSequence: epochs.main ? epochs.resumePosition() : undefined,
      cursor: events.cursor,
      runtimeKey: getRuntimeKey(),
    });
  }

  /** Handlers that do nothing once the stream was replaced or the runtime changed. */
  private ownHandlers(streamGeneration: number, onEvent: (event: PiSessionEvent) => void): PiStreamHandlers {
    const whenCurrent = this.whenCurrent(() => streamGeneration === this.streamGeneration);
    return {
      onEvent: whenCurrent(onEvent),
      onReconnect: whenCurrent(() => this.markReconnected()),
      onEpochChange: whenCurrent((epoch: string) => this.store.resets.handleMainEpoch(epoch)),
      onAuthRequired: whenCurrent(() => this.handleAuthRequired()),
    };
  }

  private whenCurrent(isCurrentStream: () => boolean) {
    const isRuntimeCurrent = this.store.core.runtimeGuard();
    return <T extends unknown[]>(handler: (...args: T) => void) => (...args: T): void => {
      if (isRuntimeCurrent() && isCurrentStream()) handler(...args);
    };
  }

  /** The owned stream is alive again. That proves nothing about what is still owed to a gap. */
  private markReconnected(): void {
    const { core, recovery } = this.store;
    this.readyRevision += 1;
    if (core.state.connection === 'ready' && !core.state.error) recovery.resume();
    else core.commit({ connection: 'ready', error: null });
  }

  /** Settles when no first attach runs any more, however the last one ended. */
  async whenAttached(): Promise<void> {
    while (this.attaching) await this.attaching.catch(() => undefined);
  }

  /**
   * First attach: open the event stream together with a session. Part of a
   * transcript read, whose checks it uses. False when a newer attach took over
   * and this session was not read.
   */
  attachWithSession(...read: Parameters<Connection['openWithSession']>): Promise<boolean> {
    const attaching = this.openWithSession(...read).finally(() => {
      if (this.attaching === attaching) this.attaching = null;
    });
    this.attaching = attaching;
    return attaching;
  }

  private async openWithSession(
    sessionId: PiSessionId,
    directory: string,
    options: HydrateOptions,
    isWanted: () => boolean,
    readCurrent: () => Promise<PiSessionDetailResponse | undefined>,
  ): Promise<boolean> {
    const { core, epochs, resets, transcripts, events } = this.store;
    // Events that arrive while the session is read wait for it, then take the
    // same path as live ones. A draft's events touch no session.
    let buffered: PiSessionEvent[] | null = [];
    const streamGeneration = ++this.streamGeneration;
    const isRuntimeCurrent = core.runtimeGuard();
    const isCurrent = () => isRuntimeCurrent() && streamGeneration === this.streamGeneration;
    const attached = await bootstrapPiSession({
      directory,
      sessionId,
      runtimeKey: getRuntimeKey(),
      initialHealth: options.initialHealth,
      initialDetail: options.initialDetail,
      handlers: {
        ...this.ownHandlers(streamGeneration, (event) => {
          if (buffered && event.draft !== true) buffered.push(event);
          else events.receive(event);
        }),
        onDisconnect: () => {
          if (isCurrent()) void this.reconnect(core.state.selectedSessionId ?? sessionId);
        },
      },
    });
    const keepStream = () => {
      this.stream = attached.stream;
      const waiting = buffered ?? [];
      buffered = null;
      return waiting;
    };
    try {
      if (!isCurrent()) return false;
      let { known } = options;
      if (known && attached.detail) {
        // The answer handed in can come from a daemon that restarted before
        // this stream opened; the running one's epoch decides.
        resets.handleMainEpoch(attached.streamEpoch);
        if (!epochs.isResponseCurrent(known)) known = undefined;
      }
      const detail = known ?? attached.detail ?? await readCurrent();
      if (!isCurrent()) return false;
      if (!detail || !isWanted()) return true;
      const waiting = keepStream();
      transcripts.commitDetail(detail);
      events.commit(waiting);
    } catch (error) {
      if (!isCurrent()) return false;
      // The daemon has just answered, so a failed read of one session, such as
      // a stale deep link, must not cost the others their stream or events.
      if (isInvalidSessionError(error) || isSessionScopedRefusal(error)) {
        transcripts.handleRefusal(sessionId, directory, error, keepStream());
        return true;
      }
      if (asError(error).code !== 'DAEMON_REQUEST_FAILED') throw error;
      events.commit(keepStream());
      transcripts.failLoad(sessionId, asError(error));
    } finally {
      if (this.stream !== attached.stream) attached.stream.dispose();
    }
    return true;
  }

  /** The way to the same server changed: open the stream again on the new one. */
  reconnectAfterTransportSwitch(): void {
    const { selectedSessionId, directory } = this.store.core.state;
    if (this.stream && selectedSessionId && directory) void this.reconnect(selectedSessionId);
  }

  /** Replace the stream, reading the open session again on the way. */
  async reconnect(sessionId: PiSessionId): Promise<void> {
    if (this.isReconnecting) return;
    this.isReconnecting = true;
    const { core, epochs, drafts, resets, events } = this.store;
    events.flush();
    const isRuntimeCurrent = core.runtimeGuard();
    const { readyRevision } = this;
    const replacement = this.streamGeneration + 1;
    // The replacement's callbacks count from the moment it opens, while the
    // old stream still has its place, unless the old one came back.
    const whenCurrent = this.whenCurrent(() => (
      this.streamGeneration === replacement
      || (this.streamGeneration === replacement - 1 && readyRevision === this.readyRevision)
    ));
    let isAuthRequired = false;
    let sawResync = false;
    try {
      const { detail, epoch, stream } = await reconnectPiSession({
        directory: core.focusedDirectory(),
        sessionId,
        runtimeKey: getRuntimeKey(),
        lastKnownSequence: epochs.resumePosition(),
        streamEpoch: epochs.main ?? undefined,
        cursor: events.cursor,
        handlers: {
          onEvent: whenCurrent((event: PiSessionEvent) => {
            // The daemon could not replay from this client's position, so
            // events are missing: read every known folder and transcript.
            if (!sawResync && event.name === 'session.snapshot' && event.payload.snapshot.resync === true) {
              sawResync = true;
              resets.rereadAll(core.state.hydratedSessionIds);
              // A draft listener may have missed its draft's end too.
              drafts.reset();
            }
            events.receive(event);
          }),
          onDisconnect: whenCurrent(() => void this.reconnect(core.state.selectedSessionId ?? sessionId)),
          onReconnect: () => {
            if (isRuntimeCurrent() && this.streamGeneration === replacement) this.markReconnected();
          },
          onAuthRequired: whenCurrent(() => {
            isAuthRequired = true;
            this.handleAuthRequired();
          }),
          // A restarted daemon sends nothing for a session it no longer holds,
          // so this can be the only sign of the restart.
          onEpochChange: whenCurrent((next: string) => resets.handleMainEpoch(next)),
        },
      });
      if (!isRuntimeCurrent() || readyRevision !== this.readyRevision) {
        stream.dispose();
        return;
      }
      // A restarted daemon counts from zero, so what the old one numbered goes
      // before the new, lower position is merged.
      resets.handleMainEpoch(epoch);
      this.closeStream();
      this.streamGeneration = replacement;
      this.stream = stream;
      this.commitReconnected(detail);
    } catch (error) {
      if (isRuntimeCurrent() && readyRevision === this.readyRevision && !isAuthRequired) this.reportError(error);
    } finally {
      this.isReconnecting = false;
    }
  }

  /**
   * Merge the open session as read during a reconnect and mark the connection
   * ready. The other sessions need no read: the replay covers what they missed,
   * or a recovery was queued.
   */
  private commitReconnected(detail: PiSessionDetailResponse): void {
    const { core, tracks, epochs, activity, pendingInput, transcripts, prompts } = this.store;
    const sessionId = detail.session.id;
    const stream = projectStreamOf(detail);
    // History read from disk binds the session to no daemon; see `isResponseCurrent`.
    const isReadOnly = stream !== undefined && !stampedEpochOf(detail);
    const isAccepted = isReadOnly
      ? epochs.streamOf(sessionId) === undefined
      : stream === undefined || epochs.isCurrent(stream, detail.streamEpoch);
    if (!isAccepted) {
      core.commit({ connection: 'ready', error: null });
      pendingInput.refresh();
      return;
    }
    if (!isReadOnly) epochs.moveSession(sessionId, stream);
    adoptRunTiming(sessionId, detail);
    const wasRunning = isRunning(core.state.reducer.bySession.get(sessionId)?.lifecycle);
    const session = transcripts.mergeWithResident(hydrateSessionFromDetail(detail));
    tracks.touch(sessionId);
    core.commit({
      reducer: withSessionAndPosition(core.state.reducer, session),
      // The new position can lie behind the events that settled the turn, so
      // the row follows this detail.
      catalog: applyLifecycleChange(core.state.catalog, sessionId, catalogLifecycleFromReducer(session.lifecycle), session.retry),
      connection: 'ready',
      error: null,
      hydratedSessionIds: new Set(core.state.hydratedSessionIds).add(sessionId),
    }, [TOPIC_CHROME, TOPIC_DIALOGS, `session:${sessionId}`]);
    pendingInput.refresh();
    if (wasRunning && !isRunning(session.lifecycle)) activity.mark(sessionId, 'settled');
    // A prompt the daemon accepted keeps the row busy through the merge.
    if (!isRunning(detail.lifecycle)) prompts.confirmAccepted(sessionId);
    transcripts.scheduleEviction();
  }
}
