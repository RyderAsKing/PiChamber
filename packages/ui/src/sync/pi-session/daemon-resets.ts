import { createReducerState } from '@/lib/pi/event-reducer';
import type { PiSessionId } from '@/lib/pi/types';
import { removeSessionActivityTiming } from '@/sync/session-activity-timing';
import { applyLifecycleChange, forgetPendingInput } from '@/sync/pi-session-catalog';
import { withoutSession } from './core';
import type { SessionStoreModules } from './modules';
import type { PendingInputTransition } from './pending-input';
import { TOPIC_CATALOG, TOPIC_CHROME } from './types';

interface DaemonReset {
  /** Every session that was reset. */
  sessionIds: PiSessionId[];
  /** Those whose transcript was resident, to be read again. */
  residents: PiSessionId[];
  directories: string[];
  cleared: PendingInputTransition[];
}

/**
 * Drops what a daemon reported once that daemon no longer runs the sessions:
 * the main one restarted, a project's restarted, or a session changed daemons.
 * Catalog metadata stays, and so do prompts, drafts and the selection.
 */
export class DaemonResets {
  constructor(
    private readonly store: Pick<SessionStoreModules, 'core' | 'tracks' | 'epochs' | 'pendingInput' | 'recovery' | 'drafts'>,
  ) {}

  /** Reset sessions whose daemon changed. Pass the result to `publish` once the state is committed. */
  dropMoved(sessionIds: readonly PiSessionId[]): DaemonReset {
    const { core } = this.store;
    const reset = this.drop(sessionIds);
    core.patch({ reducer: sessionIds.reduce(withoutSession, core.state.reducer) });
    return reset;
  }

  /** Tell the listeners, and read the sessions and their folders again from the daemons that run them now. */
  publish({ sessionIds, residents, directories, cleared }: DaemonReset): void {
    const { core, pendingInput, recovery } = this.store;
    pendingInput.notify(cleared);
    core.emit([TOPIC_CHROME, TOPIC_CATALOG, ...sessionIds.map((id) => `session:${id}`)]);
    if (residents.length > 0 || directories.length > 0) recovery.queue({ directories, residents });
  }

  /**
   * Adopt the main daemon's epoch. When another one was established, the daemon
   * restarted: everything it numbered is dropped. Returns the sessions whose
   * transcript was resident, for `rereadAll`; null when nothing changed.
   */
  adoptMainEpoch(epoch: string): PiSessionId[] | null {
    const { core, tracks, epochs, pendingInput, drafts } = this.store;
    const isRestart = epochs.main !== null && epochs.main !== epoch;
    epochs.adoptMain(epoch);
    if (!isRestart) return null;
    // The restarted daemon has none of the old one's draft sessions.
    drafts.reset();
    const { cleared, residents } = this.drop([
      ...core.state.catalog.byId.keys(), ...tracks.ids(), ...core.state.hydratedSessionIds, ...pendingInput.waitingIds(),
    ]);
    core.patch({ reducer: createReducerState() });
    pendingInput.resetForEpoch();
    pendingInput.notify(cleared);
    return residents;
  }

  /** Read every known folder and the given transcripts again: either can have changed unseen. */
  rereadAll(residents: Iterable<PiSessionId>): void {
    this.store.recovery.queue({ directories: this.store.core.state.catalog.listStatusByDirectory.keys(), residents });
  }

  /** Adopt an epoch named by a health answer or the transport, and recover and notify after a restart. */
  handleMainEpoch(epoch: string): void {
    const residents = this.adoptMainEpoch(epoch);
    if (!residents) return;
    this.rereadAll(residents);
    this.store.core.emit([TOPIC_CHROME, TOPIC_CATALOG, ...residents.map((id) => `session:${id}`)]);
  }

  /**
   * A turn that was running ended with its daemon, and nothing will report
   * that: settle its row quietly, without a notification, a new place in the
   * list, or a duration. The new daemon reports the work it really holds. A
   * prompt this client is still sending settles its own row.
   */
  private drop(ids: Iterable<PiSessionId>): DaemonReset {
    const { core, tracks, pendingInput } = this.store;
    const sessionIds = [...new Set(ids)];
    const cleared = pendingInput.clearedFor(sessionIds);
    const residents = sessionIds.filter((id) => core.isHydrated(id));
    const directories = new Set<string>();
    let catalog = forgetPendingInput(core.state.catalog, sessionIds);
    for (const id of sessionIds) {
      tracks.forgetStream(id);
      const row = catalog.byId.get(id);
      if (!row) continue;
      directories.add(row.directory);
      if ((row.lifecycle !== 'busy' && row.lifecycle !== 'retry') || tracks.isSending(id)) continue;
      catalog = applyLifecycleChange(catalog, id, 'idle');
      removeSessionActivityTiming(id);
    }
    const hydratedSessionIds = new Set(core.state.hydratedSessionIds);
    for (const id of residents) hydratedSessionIds.delete(id);
    core.patch({ catalog, hydratedSessionIds });
    return { sessionIds, residents, directories: [...directories], cleared };
  }
}
