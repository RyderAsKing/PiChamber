import { PiRequestError, piClient } from '@/lib/pi/client';
import { isValidPendingInputSummary, type PiPendingInputSummary, type PiSessionEvent } from '@/lib/pi/protocol';
import type { PiSessionId } from '@/lib/pi/types';
import { getRuntimeKey } from '@/lib/runtime-switch';
import {
  applyPendingInputListToCatalog,
  pendingInputEqual,
  type PiSessionCatalogState,
} from '@/sync/pi-session-catalog';
import { createListeners, oneAtATime } from './listeners';
import type { SessionStoreModules } from './modules';

type PendingInput = PiPendingInputSummary | null | undefined;
type PendingInputEvent = Extract<PiSessionEvent, { name: 'session.input' }>;

/**
 * A session started or stopped waiting for the user. Only live `session.input`
 * events cause one, and the end of what they opened: the session was deleted,
 * or its daemon restarted, which ends every question it had. Lists, snapshots
 * and details never do, and neither does a changed count.
 */
export interface PendingInputTransition {
  type: 'opened' | 'cleared';
  sessionId: PiSessionId;
  directory: string;
  /** The new summary for `opened`, `null` for `cleared`. */
  pending: PiPendingInputSummary | null;
  /** Server clock (epoch ms) at publish, for ages that a wrong client clock cannot skew. */
  serverNow?: number;
}

const transitionBetween = (
  before: PendingInput,
  after: PendingInput,
  session: { sessionId: PiSessionId; directory: string },
  serverNow?: number,
): PendingInputTransition[] => {
  if (before == null && after != null) {
    return [{ type: 'opened', ...session, pending: after, ...(serverNow !== undefined ? { serverNow } : {}) }];
  }
  return before != null && after == null ? [{ type: 'cleared', ...session, pending: null }] : [];
};

/** Which sessions wait for the user: orders the reports and tells alerts about changes. */
export class PendingInputs {
  /**
   * Folder of each session whose last transition was `opened`. Its catalog row
   * can drop out of a listing while the alert is still up; this is how the
   * alert is closed then.
   */
  private readonly openedById = new Map<PiSessionId, string>();
  private readonly transitions = createListeners<PendingInputTransition>('pending-input');
  readonly subscribe = this.transitions.subscribe;
  /** The server has no endpoint for the list (404), so it is not asked again. */
  private isUnsupported = false;
  private fetchList = this.createFetch();

  constructor(private readonly store: Pick<SessionStoreModules, 'core' | 'tracks' | 'epochs' | 'transcripts'>) {}

  /** The daemon restarted, and may be a newer one that has the list. */
  resetForEpoch(): void {
    this.isUnsupported = false;
    this.fetchList = this.createFetch();
  }

  clear(): void {
    this.resetForEpoch();
    this.openedById.clear();
  }

  notify(transitions: readonly PendingInputTransition[]): void {
    for (const { type, sessionId, directory } of transitions) {
      if (type === 'opened') this.openedById.set(sessionId, directory);
      else this.openedById.delete(sessionId);
    }
    for (const transition of transitions) this.transitions.notify(transition);
  }

  /** Accept a report only when it is not older than the newest accepted one. */
  accept(sessionId: PiSessionId, sequence: number): boolean {
    const track = this.store.tracks.of(sessionId);
    if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence < track.inputSequence) return false;
    track.inputSequence = sequence;
    return true;
  }

  /** Every session that has an alert up, with or without a row. */
  waitingIds(): PiSessionId[] {
    const rows = [...this.store.core.state.catalog.byId.values()];
    return [...rows.filter((row) => row.pendingInput != null).map((row) => row.id), ...this.openedById.keys()];
  }

  /** The `cleared` transitions for those of `sessionIds` that wait. */
  clearedFor(sessionIds: Iterable<PiSessionId>): PendingInputTransition[] {
    const { byId } = this.store.core.state.catalog;
    return [...new Set(sessionIds)].flatMap((sessionId) => {
      const row = byId.get(sessionId);
      const directory = row ? row.directory : this.openedById.get(sessionId);
      if (directory === undefined || (row && row.pendingInput == null)) return [];
      return [{ type: 'cleared' as const, sessionId, directory, pending: null }];
    });
  }

  /**
   * Ask the server which sessions wait, in every folder. Nobody waits for the
   * answer and a failure changes nothing: first attach, reconnect and recovery
   * each ask again. Before the epoch is known the answer could not be ordered.
   */
  refresh(): void {
    if (!this.isUnsupported && this.store.epochs.main !== null) this.fetchList();
  }

  private createFetch(): () => void {
    const fetchList: () => void = oneAtATime(async () => {
      const isRuntimeCurrent = this.store.core.runtimeGuard();
      try {
        const response = await piClient.listPendingInput({ runtimeKey: getRuntimeKey() });
        if (isRuntimeCurrent()) this.applyList(response);
      } catch (error) {
        if (isRuntimeCurrent() && error instanceof PiRequestError && error.status === 404) this.isUnsupported = true;
      }
    }, () => this.fetchList === fetchList && !this.isUnsupported);
    return fetchList;
  }

  private applyList(response: Awaited<ReturnType<typeof piClient.listPendingInput>>): void {
    const { core, epochs } = this.store;
    core.commit({
      catalog: applyPendingInputListToCatalog(core.state.catalog, response, {
        acceptPendingInputObservation: (sessionId, sequence, stream) => (
          epochs.bindObservation(sessionId, stream) && this.accept(sessionId, sequence)
        ),
        streamEpoch: epochs.main,
        acceptProjectStreamEpoch: (stream, epoch) => epochs.isCurrent(stream, epoch),
        streamOf: (sessionId) => epochs.streamOf(sessionId),
      }),
    }, []);
    this.readMissingMetadata(response.sessions.map((entry) => entry.sessionId));
  }

  /**
   * A waiting session in a folder this device never listed has only a stub row:
   * no title, and no message count to choose a fallback label by. Read such a
   * session once, without selecting it. A failed read may be tried again by the
   * next event or list, so it cannot loop.
   */
  readMissingMetadata(sessionIds: readonly PiSessionId[]): void {
    const { core, tracks, transcripts } = this.store;
    for (const sessionId of sessionIds) {
      const row = core.state.catalog.byId.get(sessionId);
      if (row?.pendingInput == null || row.title.trim() || typeof row.messageCount === 'number') continue;
      const track = tracks.of(sessionId);
      if (track.metadataAsked || track.hydrating || core.isHydrated(sessionId)) continue;
      track.metadataAsked = true;
      void transcripts.ensureHydrated(sessionId).catch(() => undefined).then(() => {
        if (!core.isHydrated(sessionId)) tracks.of(sessionId).metadataAsked = false;
      });
    }
  }

  /**
   * The transitions a batch's accepted `session.input` events caused, walked in
   * order from each session's value before the batch. When the walk ends
   * somewhere else than the row about to be committed, an event was refused, and
   * only the two ends are compared.
   */
  transitionsOf(events: readonly PendingInputEvent[], nextCatalog: PiSessionCatalogState): PendingInputTransition[] {
    const { catalog } = this.store.core.state;
    return [...new Set(events.map((event) => event.sessionId))].flatMap((sessionId) => {
      const sessionEvents = events.filter((event) => event.sessionId === sessionId);
      const committed = nextCatalog.byId.get(sessionId);
      if (!committed) {
        // No row is left to change, but the alert must close.
        const last = sessionEvents[sessionEvents.length - 1];
        const wasAccepted = this.store.tracks.of(sessionId).inputSequence === last.sequence;
        return last.payload.pending === null && wasAccepted ? this.clearedFor([sessionId]) : [];
      }
      if (nextCatalog === catalog) return [];
      const session = { sessionId, directory: committed.directory };
      const before = catalog.byId.get(sessionId)?.pendingInput;
      let current: PendingInput = before;
      const walked: PendingInputTransition[] = [];
      for (const { payload: { pending, serverNow } } of sessionEvents) {
        // A malformed summary is unknown and changes nothing.
        if (pending !== null && !isValidPendingInputSummary(pending)) continue;
        const hasServerNow = typeof serverNow === 'number' && Number.isFinite(serverNow) && serverNow > 0;
        walked.push(...transitionBetween(current, pending, session, hasServerNow ? serverNow : undefined));
        current = pending;
      }
      return pendingInputEqual(current, committed.pendingInput)
        ? walked
        : transitionBetween(before, committed.pendingInput, session);
    });
  }
}
