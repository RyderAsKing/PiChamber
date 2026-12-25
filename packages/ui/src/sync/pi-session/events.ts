import {
  applyPiEvent,
  createReducerState,
  type PiReducerState,
} from '@/lib/pi/event-reducer';
import { projectStreamOf } from '@/lib/pi/bootstrap';
import type { PiEvent, PiEventPayloads, PiSessionEvent } from '@/lib/pi/protocol';
import type { PiExtensionSurfaceState } from '@/lib/pi/reducers/customSurfaceReducers';
import { PiStreamCadence } from '@/lib/pi/stream-cadence';
import type { PiSessionId } from '@/lib/pi/types';
import { selectAwaitingPromptEcho } from '@/sync/suspend-live-tail-records';
import { withoutSession, withSession } from './core';
import { affectsCatalogLifecycle, mirrorIntoCatalog } from './event-catalog';
import { ExtensionCatalogs } from './extension-catalogs';
import { announceFileChange } from './file-changes';
import { createListeners } from './listeners';
import type { SessionStoreModules } from './modules';
import { isRunning } from './session-activity';
import { stampedEpochOf } from './stream-epochs';
import { TOPIC_CHROME, TOPIC_CATALOG, TOPIC_DIALOGS } from './types';

/**
 * A `ctx.ui.custom()` surface this tab held, ended by an accepted
 * `extension.custom.dismiss`. `surface` is the surface as it was just before.
 */
export interface ExtensionSurfaceDismissal {
  sessionId: PiSessionId;
  reason: PiEventPayloads['extension.custom.dismiss']['reason'];
  surface: PiExtensionSurfaceState;
}

/** A session deleted within a batch, in one daemon lifetime. */
const deletionKey = (event: PiSessionEvent): string => `${stampedEpochOf(event) ?? ''} ${event.sessionId}`;

/** Takes the stream's events, a frame at a time, into the transcripts and the catalog. */
export class Events {
  /** Newest opaque resume cursor on the stream, sent with the next one so project daemons resume too. */
  cursor: string | undefined;
  private readonly cadence = new PiStreamCadence((events) => this.commit(events));
  private readonly extensionCatalogs = new ExtensionCatalogs();
  private readonly surfaceDismissals = createListeners<ExtensionSurfaceDismissal>('surface dismiss');
  private readonly openRequests = createListeners<PiEvent<'session.openUrl'>>('open-request');
  readonly subscribeSurfaceDismissals = this.surfaceDismissals.subscribe;
  readonly subscribeOpenRequests = this.openRequests.subscribe;

  constructor(
    private readonly store: Pick<
      SessionStoreModules,
      'core' | 'tracks' | 'epochs' | 'activity' | 'drafts' | 'pendingInput' | 'resets' | 'lists' | 'transcripts' | 'changes'
    >,
  ) {}

  clear(): void {
    this.cursor = undefined;
    this.cadence.drop();
    this.extensionCatalogs.clear();
  }

  receive(event: PiSessionEvent): void {
    if (typeof event.cursor === 'string' && event.cursor.length > 0) this.cursor = event.cursor;
    // A draft session's events stay out of the session list and transcripts.
    if (event.draft === true) this.store.drafts.notify(event);
    else this.cadence.push(event);
  }

  /** Commit the events that wait for their frame now. */
  flush(): void {
    this.cadence.flush();
  }

  commit(events: readonly PiSessionEvent[]): void {
    if (events.length === 0) return;
    const { core, tracks, epochs, activity, resets, transcripts, changes } = this.store;
    let working = core.state.reducer;
    /** Mirrored into the catalog below; refused and skipped events are not. */
    let accepted: PiSessionEvent[] = [];
    let restartResidents: PiSessionId[] | null = null;
    const moves: ReturnType<typeof resets.dropMoved>[] = [];
    const deleted = new Map<PiSessionId, string>();
    const toRestore = new Set<PiSessionId>();
    const dismissals: ExtensionSurfaceDismissal[] = [];
    const deletions = new Set(events.filter((event) => event.name === 'session.deleted').map(deletionKey));

    /** The sessions changed daemons: drop them from the state and from this batch's work. */
    const dropMoved = (sessionIds: readonly PiSessionId[]) => {
      moves.push(resets.dropMoved(sessionIds));
      working = sessionIds.reduce(withoutSession, working);
      for (const id of sessionIds) toRestore.delete(id);
      accepted = accepted.filter((event) => !sessionIds.includes(event.sessionId));
    };
    /**
     * Whether the event comes from a current daemon lifetime. Only a snapshot
     * establishes a new one, which first drops what the old one numbered,
     * earlier events of this batch included. Once an epoch is established, an
     * event that names none cannot be placed.
     */
    const isCurrent = (event: PiSessionEvent, stream: string | undefined): boolean => {
      const epoch = stampedEpochOf(event);
      const isSnapshot = event.name === 'session.snapshot';
      if (stream !== undefined) {
        return epoch !== undefined && epochs.acceptProjectEpoch(stream, epoch, isSnapshot ? dropMoved : undefined);
      }
      if (epoch === undefined) return epochs.main === null;
      if (epochs.isRetired(epoch)) return false;
      if (epochs.main !== null && epoch !== epochs.main && !isSnapshot) return false;
      const residents = resets.adoptMainEpoch(epoch);
      if (residents) {
        restartResidents = [...restartResidents ?? [], ...residents];
        working = createReducerState();
        accepted = [];
        deleted.clear();
        toRestore.clear();
      }
      return true;
    };

    for (const event of events) {
      const { sessionId } = event;
      if (event.name === 'session.moved') {
        dropMoved([sessionId]);
        epochs.setStream(sessionId, undefined, { isOwnerUnknown: true });
        continue;
      }
      const stream = projectStreamOf(event);
      if (!isCurrent(event, stream)) continue;
      if (epochs.streamOf(sessionId) !== stream) {
        if (epochs.hasLiveState(sessionId, working)) dropMoved([sessionId]);
        epochs.setStream(sessionId, stream);
      }
      if (core.isDeleted(sessionId)) continue;
      const isDeletion = event.name === 'session.deleted';
      // The batch ends with the session deleted, so its other events are moot.
      if (!isDeletion && deletions.has(deletionKey(event))) continue;
      const before = working.bySession.get(sessionId);
      const hadPosition = (working.lastSequence.get(sessionId) ?? -1) >= 0;
      const result = applyPiEvent(working, event);
      working = result.state;
      if (!result.didApply) continue;
      accepted.push(event);
      if (isDeletion) {
        deleted.set(sessionId, event.directory);
        toRestore.delete(sessionId);
        continue;
      }
      // A transcript that was dropped, or a snapshot, which carries none.
      if ((!before && hadPosition) || event.name === 'session.snapshot') toRestore.add(sessionId);
      if (event.name === 'extension.custom.dismiss') {
        const surface = before?.extensionSurfaces?.get(event.payload.surfaceId);
        if (surface) dismissals.push({ sessionId, reason: event.payload.reason, surface });
      }
      if (event.name === 'session.openUrl') this.openRequests.notify(event);
      const followed = this.followPrompt(event, working);
      working = followed.reducer;
      if (followed.isStillSending) continue;
      activity.observe(event);
      tracks.touch(sessionId);
    }

    if (accepted.length > 0 || restartResidents) {
      core.patch({ reducer: working });
      for (const [sessionId, directory] of deleted) changes.commitDeletion(sessionId, directory);
      this.publish(accepted, restartResidents, dismissals);
      transcripts.scheduleEviction();
      for (const sessionId of toRestore) transcripts.restore(sessionId);
      if (restartResidents) resets.rereadAll(restartResidents);
      for (const event of accepted) {
        if (event.name === 'extension.catalog') this.extensionCatalogs.reload(event, core.state.directory);
      }
    }
    for (const move of moves) resets.publish(move);
  }

  /**
   * Follow the prompt this client sent. Its session shows busy from the moment
   * of sending, before the daemon reports anything:
   *
   * - the first event about the run hands the row over to the daemon;
   * - the mark for the user message that was not echoed yet goes with the echo,
   *   or with the end of the turn. The selector would see the echo by itself,
   *   but at the cost of a transcript scan on every streamed token;
   * - an idle snapshot was taken before the prompt arrived and does not settle it.
   */
  private followPrompt(event: PiSessionEvent, reducer: PiReducerState): { reducer: PiReducerState; isStillSending: boolean } {
    const { sessionId } = event;
    const { prompt } = this.store.tracks.of(sessionId);
    const isEnd = event.name === 'session.error'
      || event.name === 'session.interrupted'
      || (event.name === 'session.lifecycle' && !isRunning(event.payload.state));
    if (prompt && (isEnd || event.name === 'session.lifecycle' || event.name === 'assistant.message.start')) {
      prompt.pending = false;
    }
    const session = reducer.bySession.get(sessionId);
    if (!session) return { reducer, isStillSending: false };
    let next = session;
    const mayCarryEcho = event.name === 'session.snapshot'
      || (event.name === 'assistant.message.start' && event.payload.role === 'user');
    if (session.awaitingPromptEcho && (isEnd || (mayCarryEcho && !selectAwaitingPromptEcho(session)))) {
      next = { ...next, awaitingPromptEcho: undefined };
    }
    const isStillSending = prompt?.pending === true
      && event.name === 'session.snapshot'
      && !event.payload.snapshot.isStreaming;
    if (isStillSending) {
      if (!isRunning(next.lifecycle)) next = { ...next, lifecycle: 'busy' };
      this.store.activity.mark(sessionId, 'active');
    }
    return { reducer: next === session ? reducer : withSession(reducer, next), isStillSending };
  }

  /** Mirror a batch's accepted events into the catalog and tell the listeners. */
  private publish(
    accepted: readonly PiSessionEvent[],
    restartResidents: readonly PiSessionId[] | null,
    dismissals: readonly ExtensionSurfaceDismissal[],
  ): void {
    const { core, tracks, pendingInput, lists } = this.store;
    for (const event of accepted) {
      // Text newer than a list says nothing about the lifecycle, so it does not
      // outrank what the list says about it.
      if (!affectsCatalogLifecycle(event) || !Number.isSafeInteger(event.sequence)) continue;
      const track = tracks.of(event.sessionId);
      track.lifecycleSequence = Math.max(track.lifecycleSequence, event.sequence);
    }
    const catalog = mirrorIntoCatalog(core, pendingInput, accepted);
    for (const event of accepted) {
      // The server keeps the archive: list a folder again when it disagrees
      // with this client, or when someone sent to a session archived here.
      const row = catalog.byId.get(event.sessionId);
      const isSend = event.name === 'session.bash'
        || (event.name === 'assistant.message.start' && event.payload.role === 'user');
      const isStale = event.name === 'session.archive'
        ? row && row.archived !== event.payload.archived
        : isSend && row?.archived;
      if (isStale) lists.refreshSoon(row!.directory || event.directory);
    }
    const inputEvents = accepted.filter((event) => event.name === 'session.input');
    const transitions = pendingInput.transitionsOf(inputEvents, catalog);
    const sessionIds = new Set([...accepted.map((event) => event.sessionId), ...restartResidents ?? []]);
    const mayChangeDialogs = accepted.some(({ name }) => (
      name === 'extension.dialog' || name === 'extension.dialog.dismiss' || name === 'session.snapshot'
    ));
    core.commit({ catalog }, [
      ...[...sessionIds].map((id) => `session:${id}`),
      ...(mayChangeDialogs ? [TOPIC_DIALOGS] : []),
      ...(restartResidents ? [TOPIC_CHROME, TOPIC_CATALOG] : []),
    ]);
    pendingInput.notify(transitions);
    for (const event of accepted) announceFileChange(event, core.state.reducer);
    for (const dismissal of dismissals) this.surfaceDismissals.notify(dismissal);
    pendingInput.readMissingMetadata(inputEvents.map((event) => event.sessionId));
  }
}
