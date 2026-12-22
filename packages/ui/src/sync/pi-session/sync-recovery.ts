import { mapWithConcurrency } from '@/lib/concurrency';
import { normalizePath } from '@/lib/pathNormalization';
import type { PiSessionId } from '@/lib/pi/types';
import { isInvalidSessionError } from './helpers';
import type { SessionStoreModules } from './modules';
import { BACKGROUND_REQUEST_CONCURRENCY, PI_SYNC_RECOVERY_MAX_ATTEMPTS } from './types';

/**
 * Reads again what the event stream could not replay. After a gap or a daemon
 * restart the store owes a read of each affected transcript and folder. One
 * that fails stays owed: it is retried with growing waits, and after the last
 * attempt it waits for the next sign that the stream is healthy.
 */
export class SyncRecovery {
  private readonly directories = new Set<string>();
  private readonly residents = new Set<PiSessionId>();
  private running = false;
  /** Advances with every new cause, so a pass does not settle what a later gap made stale again. */
  private revision = 0;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly store: Pick<SessionStoreModules, 'core' | 'epochs' | 'pendingInput' | 'transcripts' | 'lists' | 'changes'>,
  ) {}

  clear(): void {
    clearTimeout(this.timer);
    this.directories.clear();
    this.residents.clear();
    this.running = false;
    this.revision += 1;
    this.attempt = 0;
  }

  private isOwed(): boolean {
    return this.directories.size > 0 || this.residents.size > 0;
  }

  queue(scope: { directories: Iterable<string>; residents: Iterable<PiSessionId> }): void {
    // Which sessions wait for the user is known across folders only from its own list.
    this.store.pendingInput.refresh();
    for (const directory of scope.directories) {
      const normalized = normalizePath(directory);
      if (normalized) this.directories.add(normalized);
    }
    for (const resident of scope.residents) this.residents.add(resident);
    this.revision += 1;
    this.resume();
  }

  /** Start over with what is still owed, after a new cause or once the stream is healthy again. */
  resume(): void {
    this.attempt = 0;
    clearTimeout(this.timer);
    void this.run();
  }

  /** One pass over everything owed: transcripts first, then folders. */
  private async run(): Promise<void> {
    if (this.running || !this.isOwed()) return;
    this.running = true;
    const { core, epochs } = this.store;
    const isRuntimeCurrent = core.runtimeGuard();
    const { main } = epochs;
    const { revision } = this;
    const isSuperseded = () => main !== epochs.main || revision !== this.revision;
    const isCurrent = () => isRuntimeCurrent() && !isSuperseded();
    try {
      await this.readResidents(isCurrent);
      if (isCurrent()) await this.listDirectories(isCurrent);
    } finally {
      this.running = false;
    }
    if (!isRuntimeCurrent() || !this.isOwed()) return;
    if (isSuperseded()) {
      void this.run();
      return;
    }
    this.attempt += 1;
    if (this.attempt > PI_SYNC_RECOVERY_MAX_ATTEMPTS) return;
    this.timer = setTimeout(() => void this.run(), Math.min(16_000, 1_000 * 2 ** (this.attempt - 1)));
  }

  /** The selected session first. What arrived live meanwhile is kept. */
  private async readResidents(isCurrent: () => boolean): Promise<void> {
    const { core, epochs, transcripts, changes } = this.store;
    const { selectedSessionId } = core.state;
    const ordered = [...this.residents].sort((a, b) => Number(b === selectedSessionId) - Number(a === selectedSessionId));
    await mapWithConcurrency(ordered, BACKGROUND_REQUEST_CONCURRENCY, async (sessionId) => {
      if (!isCurrent()) return;
      const directory = core.directoryOf(sessionId) ?? core.state.directory;
      if (directory && !core.isDeleted(sessionId)) {
        try {
          const { detail, asked } = await transcripts.read(sessionId, directory);
          if (!isCurrent() || detail.session.id !== sessionId) return;
          if (!core.isDeleted(sessionId)) {
            if (!epochs.isResponseCurrent(detail, asked) || !isCurrent()) return;
            const resident = core.state.reducer.bySession.get(sessionId);
            if (!resident || resident.lastSequence <= detail.lastSequence) transcripts.commitDetail(detail);
          }
          this.residents.delete(sessionId);
        } catch (error) {
          // The gap can have hidden the deletion. Any other failure stays owed.
          if (isCurrent() && isInvalidSessionError(error)) changes.commitDeletion(sessionId, directory);
        }
      }
      if (core.isDeleted(sessionId)) this.residents.delete(sessionId);
    });
  }

  /** The focused folder first. */
  private async listDirectories(isCurrent: () => boolean): Promise<void> {
    const focused = normalizePath(this.store.core.state.directory);
    const ordered = [...this.directories].sort((a, b) => Number(b === focused) - Number(a === focused));
    await mapWithConcurrency(ordered, BACKGROUND_REQUEST_CONCURRENCY, async (directory) => {
      if (!isCurrent()) return;
      const { ok } = await this.store.lists.refresh(directory);
      if (ok && isCurrent()) this.directories.delete(directory);
    });
  }
}
