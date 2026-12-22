import { MAIN_STREAM_ID, projectStreamOf } from '@/lib/pi/bootstrap';
import type { PiSessionListItem } from '@/lib/pi/protocol';
import type { PiSessionId } from '@/lib/pi/types';
import type { SessionStoreModules } from './modules';

/** The daemon lifetime a frame or response is stamped with. */
export const stampedEpochOf = (value: unknown): string | undefined => {
  const epoch = (value as { streamEpoch?: unknown } | null | undefined)?.streamEpoch;
  return typeof epoch === 'string' && epoch.length > 0 ? epoch : undefined;
};

/**
 * Which daemon lifetimes are current, and which daemon numbers each session.
 *
 * Every daemon counts its events from zero, so a position means something only
 * together with the daemon's epoch, an opaque id per process. The main daemon
 * runs most sessions; a sandboxed project has its own daemon with its own
 * `stream` id and epoch, checked here and never against the main one. Epochs
 * cannot be ordered, so a replaced one is remembered as retired and refused.
 */
export class StreamEpochs {
  /** The main daemon's epoch, null until a verified source names it. */
  main: string | null = null;
  private readonly retired = new Set<string>();
  private readonly byProjectStream = new Map<string, string>();
  /** The project stream that numbers a session. Absent means the main daemon. */
  private readonly streamBySession = new Map<PiSessionId, string>();
  /**
   * When each session last changed daemons, on a clock that ticks once per
   * change. An answer asked for before that may come from the daemon the
   * session left, so it counts only if it names the owner of now. After a
   * `session.moved` notice the owner is unknown until the next observation, and
   * every earlier answer is refused.
   */
  private readonly ownerChangedAt = new Map<PiSessionId, number>();
  private readonly ownerUnknown = new Set<PiSessionId>();
  /** The ownership clock. Read it before asking for a session. */
  now = 0;

  constructor(private readonly store: Pick<SessionStoreModules, 'core' | 'tracks' | 'resets'>) {}

  clear(): void {
    this.main = null;
    this.retired.clear();
    this.byProjectStream.clear();
    this.streamBySession.clear();
    this.ownerChangedAt.clear();
    this.ownerUnknown.clear();
  }

  adoptMain(epoch: string): void {
    if (this.main === epoch) return;
    if (this.main !== null) this.retired.add(this.main);
    this.main = epoch;
  }

  isRetired(epoch: string): boolean {
    return this.retired.has(epoch);
  }

  /** The epoch of a session's project daemon: null when not established yet, undefined on the main daemon. */
  projectEpochOf(sessionId: PiSessionId): string | null | undefined {
    const stream = this.streamBySession.get(sessionId);
    return stream === undefined ? undefined : this.byProjectStream.get(stream) ?? null;
  }

  streamOf(sessionId: PiSessionId): string | undefined {
    return this.streamBySession.get(sessionId);
  }

  setStream(sessionId: PiSessionId, stream: string | undefined, { isOwnerUnknown = false } = {}): void {
    if (stream === undefined) this.streamBySession.delete(sessionId);
    else this.streamBySession.set(sessionId, stream);
    this.now += 1;
    this.ownerChangedAt.set(sessionId, this.now);
    if (isOwnerUnknown) this.ownerUnknown.add(sessionId);
    else this.ownerUnknown.delete(sessionId);
  }

  /** Whether anything the store holds about the session is numbered by a stream. */
  hasLiveState(sessionId: PiSessionId, reducer = this.store.core.state.reducer): boolean {
    const track = this.store.tracks.of(sessionId);
    return reducer.lastSequence.has(sessionId)
      || reducer.bySession.has(sessionId)
      || track.lifecycleSequence >= 0
      || track.inputSequence >= 0
      || this.store.core.isHydrated(sessionId);
  }

  /** The session is numbered by `stream` from now on. State from another stream is dropped and read again. */
  moveSession(sessionId: PiSessionId, stream: string | undefined): void {
    if (this.streamBySession.get(sessionId) === stream) return;
    if (this.hasLiveState(sessionId)) this.store.resets.publish(this.store.resets.dropMoved([sessionId]));
    this.setStream(sessionId, stream);
  }

  /**
   * Whether an observation in a list comes from the stream that numbers the
   * session, which is bound to it when nothing numbers it yet. On a mismatch
   * the observation is unknown; events or a `session.moved` notice move it.
   */
  bindObservation(sessionId: PiSessionId, stream: string | undefined): boolean {
    if (this.streamBySession.get(sessionId) === stream) return true;
    if (this.hasLiveState(sessionId)) return false;
    this.setStream(sessionId, stream);
    return true;
  }

  /** Like `bindObservation` for a list row, which can name its own stream and epoch. */
  bindListRow(item: PiSessionListItem, listStream: string | undefined): boolean {
    let stream = listStream;
    if (typeof item.stream === 'string' && item.stream.length > 0) {
      stream = item.stream === MAIN_STREAM_ID ? undefined : item.stream;
      if (!this.isCurrent(stream, item.streamEpoch)) return false;
    }
    return this.bindObservation(item.session.id, stream);
  }

  /** Whether `epoch` is the established one. A project stream's first epoch is adopted. */
  isCurrent(stream: string | undefined, epoch: string | null | undefined): boolean {
    if (!epoch) return false;
    return stream === undefined ? epoch === this.main : this.acceptProjectEpoch(stream, epoch);
  }

  /**
   * Check a project stream's epoch. Only the stream's snapshot frame
   * (`onRestart` given) may replace an established one: its daemon restarted,
   * and `onRestart` gets that stream's sessions to reset.
   */
  acceptProjectEpoch(stream: string, epoch: string, onRestart?: (sessionIds: PiSessionId[]) => void): boolean {
    if (this.retired.has(epoch)) return false;
    const known = this.byProjectStream.get(stream);
    if (known === epoch) return true;
    if (known !== undefined && !onRestart) return false;
    this.byProjectStream.set(stream, epoch);
    if (known !== undefined) {
      this.retired.add(known);
      onRestart?.([...this.streamBySession].flatMap(([sessionId, owner]) => (owner === stream ? [sessionId] : [])));
    }
    return true;
  }

  /**
   * Whether a stamped response may be committed. `asked` is `now` as it was
   * when the request was made. An unstamped response is accepted only until a
   * daemon that names its epoch was seen.
   */
  isResponseCurrent(response: unknown, asked?: number): boolean {
    const epoch = stampedEpochOf(response);
    const stream = projectStreamOf(response);
    const { session, readOnly } = (response ?? {}) as { session?: { id?: unknown }; readOnly?: unknown };
    const sessionId = typeof session?.id === 'string' ? session.id : undefined;
    const owner = sessionId === undefined ? undefined : this.streamBySession.get(sessionId);
    if (sessionId !== undefined && asked !== undefined && (this.ownerChangedAt.get(sessionId) ?? 0) > asked
      && (this.ownerUnknown.has(sessionId) || owner !== stream)) {
      return false;
    }
    // History read from disk while the project's daemon cannot run. It has no
    // position, so it counts only while no project stream numbers the session,
    // and binds it to none: the daemon's first epoch is adopted once it starts.
    if (!epoch && stream !== undefined && readOnly === true) return sessionId !== undefined && owner === undefined;
    if (stream !== undefined || owner !== undefined) {
      if (!this.isCurrent(stream, epoch)) return false;
      if (sessionId !== undefined) this.moveSession(sessionId, stream);
      return true;
    }
    if (!epoch) return this.main === null;
    if (this.retired.has(epoch)) return false;
    this.main ??= epoch;
    return epoch === this.main;
  }

  /**
   * `isResponseCurrent` for a session list. A list that names a project stream
   * without an epoch was read from disk while that daemon was not running: its
   * rows are good metadata, and the per-row checks accept no live state from it.
   */
  isListCurrent(response: unknown): boolean {
    return (projectStreamOf(response) !== undefined && !stampedEpochOf(response)) || this.isResponseCurrent(response);
  }

  /**
   * Where the main daemon's event stream resumes. Sessions on project daemons
   * are numbered elsewhere and resume through the opaque cursor.
   */
  resumePosition(): number | undefined {
    let newest = -1;
    for (const [sessionId, sequence] of this.store.core.state.reducer.lastSequence) {
      if (sequence > newest && !this.streamBySession.has(sessionId)) newest = sequence;
    }
    return newest >= 0 ? newest : undefined;
  }
}
