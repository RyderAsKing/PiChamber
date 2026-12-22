import { mapWithConcurrency } from '@/lib/concurrency';
import { projectStreamOf } from '@/lib/pi/bootstrap';
import { PiRequestError, piClient } from '@/lib/pi/client';
import type { PiSessionListItem } from '@/lib/pi/protocol';
import type { PiSessionId } from '@/lib/pi/types';
import { normalizePath } from '@/lib/pathNormalization';
import { getRuntimeKey } from '@/lib/runtime-switch';
import {
  applyDirectoryListToCatalog,
  liveSessionRecordToUiSession,
  markDirectoryFailed,
  markDirectoryLoading,
  type DirectoryListLiveOptions,
  type PiSessionCatalogState,
} from '@/sync/pi-session-catalog';
import { raiseSessionOrderingBaselines } from '@/sync/session-ordering';
import { asError } from './helpers';
import type { SessionStoreModules } from './modules';
import { adoptRunTiming } from './session-activity';
import { stampedEpochOf } from './stream-epochs';
import { BACKGROUND_REQUEST_CONCURRENCY, TOPIC_CATALOG, TOPIC_CHROME, type PiSessionStoreState } from './types';

type ListResult = { ok: true } | { ok: false; error: PiRequestError };

/** Wait before a folder is listed again because of an archive change made elsewhere; a burst shares one. */
const REMOTE_CHANGE_DELAY_MS = 1_500;

/**
 * Lists folders into the catalog. A list replaces its folder's rows only; a
 * failure keeps them and marks the folder failed.
 */
export class DirectoryLists {
  /** Newest listing per folder; the answer of an older one commits nothing. */
  private readonly newest = new Map<string, object>();
  /** Folders queued or running in a `refreshAll`, which a second one joins. */
  private readonly passes = new Map<string, { isRuntimeCurrent: () => boolean; done: Promise<void> }>();
  private readonly remoteChangeTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly store: Pick<SessionStoreModules, 'core' | 'tracks' | 'epochs' | 'pendingInput' | 'connection' | 'prompts'>,
  ) {}

  /** The connection is rebuilt: what is being listed no longer counts. */
  dropRunning(): void {
    this.newest.clear();
  }

  clear(): void {
    this.dropRunning();
    for (const timer of this.remoteChangeTimers.values()) clearTimeout(timer);
    this.remoteChangeTimers.clear();
  }

  async refresh(directory: string): Promise<ListResult> {
    const { core } = this.store;
    const normalized = normalizePath(directory);
    if (!normalized) return { ok: false, error: new PiRequestError('INVALID_ARGUMENT', 'directory is required') };
    const listing = {};
    this.newest.set(normalized, listing);
    const isRuntimeCurrent = core.runtimeGuard();
    const isSuperseded = () => this.newest.get(normalized) !== listing || !isRuntimeCurrent();
    const baseline = core.state.catalog;
    core.commit({ catalog: markDirectoryLoading(baseline, normalized) }, []);
    try {
      const response = await piClient.listSessions({ directory: normalized, runtimeKey: getRuntimeKey() });
      if (isSuperseded()) return { ok: true };
      this.assertCurrent(response);
      this.commit(normalized, response, response.sessions, baseline);
      return { ok: true };
    } catch (cause) {
      if (isSuperseded()) return { ok: true };
      const error = asError(cause);
      const isFocused = normalizePath(core.state.directory) === normalized;
      core.commit(
        { catalog: markDirectoryFailed(core.state.catalog, normalized), ...(isFocused ? { error } : {}) },
        isFocused ? [TOPIC_CHROME] : [],
      );
      return { ok: false, error };
    }
  }

  /** List many folders, a few at a time. Each succeeds or fails alone. */
  async refreshAll(directories: Iterable<string>): Promise<void> {
    const isRuntimeCurrent = this.store.core.runtimeGuard();
    const joined: Promise<void>[] = [];
    const owned: Array<{ directory: string; finish: () => void }> = [];
    for (const directory of new Set([...directories].map(normalizePath))) {
      if (!directory) continue;
      const running = this.passes.get(directory);
      if (running?.isRuntimeCurrent()) {
        joined.push(running.done);
        continue;
      }
      const done = new Promise<void>((resolve) => {
        const finish = () => {
          if (this.passes.get(directory)?.isRuntimeCurrent === isRuntimeCurrent) this.passes.delete(directory);
          resolve();
        };
        owned.push({ directory, finish });
      });
      this.passes.set(directory, { isRuntimeCurrent, done });
    }
    try {
      await mapWithConcurrency(owned, BACKGROUND_REQUEST_CONCURRENCY, async ({ directory, finish }) => {
        await this.refresh(directory).finally(finish);
      });
    } finally {
      // One that throws must not leave others waiting for folders it never reached.
      for (const { finish } of owned) finish();
    }
    await Promise.all(joined);
  }

  /** List a folder a moment from now, after an archive change or a send made by another client. */
  refreshSoon(directory: string): void {
    if (!directory || this.remoteChangeTimers.has(directory)) return;
    this.remoteChangeTimers.set(directory, setTimeout(() => {
      this.remoteChangeTimers.delete(directory);
      void this.refresh(directory);
    }, REMOTE_CHANGE_DELAY_MS));
  }

  /** Reject a list that a previous daemon lifetime answered. */
  assertCurrent(response: unknown): void {
    if (!this.store.epochs.isListCurrent(response)) {
      throw new PiRequestError('DAEMON_REQUEST_FAILED', 'Session list predates the current stream epoch');
    }
  }

  /**
   * Commit one folder's list together with `patch`. `baseline` is the catalog
   * when the request started; what changed since then is newer than the list.
   */
  commit(
    directory: string,
    response: { streamEpoch?: unknown },
    sessions: readonly PiSessionListItem[],
    baseline: PiSessionCatalogState,
    { patch, streamAttaching = false }: { patch?: Partial<PiSessionStoreState>; streamAttaching?: boolean } = {},
  ): void {
    const { core } = this.store;
    const live = this.liveObservations(response, streamAttaching);
    const catalog = applyDirectoryListToCatalog(core.state.catalog, directory, sessions, Date.now(), {
      ...live?.gates, baseline, tombstones: core.deletedSessionIds,
    });
    const topics = [...(patch ? [TOPIC_CHROME] : []), ...(catalog !== core.state.catalog ? [TOPIC_CATALOG] : [])];
    core.patch({ ...patch, catalog });
    live?.accept(sessions);
    core.emit(topics);
    this.raiseOrderingBaselines(directory);
  }

  /** Place sessions by the times this list gives them. A place earned live is never lost to it. */
  private raiseOrderingBaselines(directory: string): void {
    const { byId, byDirectory } = this.store.core.state.catalog;
    const rows = (byDirectory.get(normalizePath(directory) ?? directory) ?? []).flatMap((id) => byId.get(id) ?? []);
    raiseSessionOrderingBaselines(rows.filter((row) => !row.archived).map(liveSessionRecordToUiSession));
  }

  /**
   * What a list says about running sessions and waiting questions, sampled by
   * the daemon at a position in its stream. It counts only under the current
   * epoch, when it is not older than what was accepted for the session, and
   * while an event stream is attached (or `streamAttaching`): nothing else
   * could later settle a row the list calls busy. `accept` runs once the rows
   * are committed. A list never notifies, reorders, or ends a turn's clock.
   */
  private liveObservations(response: { streamEpoch?: unknown }, streamAttaching: boolean): {
    gates: DirectoryListLiveOptions;
    accept: (items: readonly PiSessionListItem[]) => void;
  } | undefined {
    const { core, tracks, epochs, pendingInput, connection, prompts } = this.store;
    const epoch = stampedEpochOf(response);
    const listStream = projectStreamOf(response);
    if (!epochs.isCurrent(listStream, epoch) || (!connection.stream && !streamAttaching)) return undefined;
    const accepted = new Set<PiSessionId>();
    const isOrdered = (sequence: number, item: PiSessionListItem) => (
      Number.isSafeInteger(sequence) && sequence >= 0 && epochs.bindListRow(item, listStream)
    );
    return {
      gates: {
        acceptLiveObservation: (sessionId, sequence, item) => {
          if (!isOrdered(sequence, item)) return false;
          // A read transcript's position covers its lifecycle too. Without one
          // the position only follows content, which cannot change a lifecycle.
          const read = core.isHydrated(sessionId) ? core.state.reducer.lastSequence.get(sessionId) ?? -1 : -1;
          if (sequence < Math.max(tracks.of(sessionId).lifecycleSequence, read)) return false;
          // The list can predate a prompt this client is sending; `accept` looks closer.
          if (tracks.isSending(sessionId)) return false;
          accepted.add(sessionId);
          return true;
        },
        acceptPendingInputObservation: (sessionId, sequence, item) => (
          isOrdered(sequence, item) && pendingInput.accept(sessionId, sequence)
        ),
      },
      accept: (items) => {
        for (const { session: { id }, live } of items) {
          if (!live) continue;
          if (live.lifecycle === 'idle') prompts.confirmAccepted(id);
          if (!accepted.has(id)) continue;
          const track = tracks.of(id);
          track.lifecycleSequence = Math.max(track.lifecycleSequence, live.sequence);
          if (core.state.catalog.byId.get(id)?.lifecycle === live.lifecycle) adoptRunTiming(id, live);
        }
      },
    };
  }
}
