import type { PiSessionId } from '@/lib/pi/types';

/** The newest prompt this client sent to a session. */
export interface SentPrompt {
  /** The daemon has not reported the run yet, so the row stays busy for it. */
  pending: boolean;
  /**
   * The daemon took it. Pi marks the run active before it answers, so state
   * read after this is right for the prompt even when its events were missed.
   */
  accepted: boolean;
  /** Reads the session to settle a prompt whose events were missed; see `Prompts.confirmAccepted`. */
  confirm?: () => void;
}

/** What the store remembers about one session beside its state. */
interface SessionTrack {
  /** Newest accepted event that could change the lifecycle; orders what a listing samples. */
  lifecycleSequence: number;
  /** Newest accepted report about pending input, whichever source it came from. */
  inputSequence: number;
  /** Its details were read once to name it in a list of waiting sessions. */
  metadataAsked: boolean;
  /** Whether it was last seen working; a notification marks the change to settled. */
  phase?: 'active' | 'settled';
  /** Position on a counter, not a time, so the order holds in a hidden tab. */
  lastAccess: number;
  prompt?: SentPrompt;
  /** Replaced when the branch changes; a read that started on another one is dropped. */
  branch: object;
  /** Reads under way, shared by everyone who asks meanwhile. */
  hydrating?: Promise<void>;
  loadingOlder?: Promise<boolean>;
  isRestoring: boolean;
}

const newTrack = (): SessionTrack => ({
  lifecycleSequence: -1, inputSequence: -1, metadataAsked: false, lastAccess: 0, branch: {}, isRestoring: false,
});

export class SessionTracks {
  private readonly byId = new Map<PiSessionId, SessionTrack>();
  private accessCount = 0;

  of(sessionId: PiSessionId): SessionTrack {
    let track = this.byId.get(sessionId);
    if (!track) this.byId.set(sessionId, track = newTrack());
    return track;
  }

  ids(): IterableIterator<PiSessionId> {
    return this.byId.keys();
  }

  /** Mark a session as used now, so its transcript is dropped last. */
  touch(sessionId: PiSessionId): void {
    this.accessCount += 1;
    this.of(sessionId).lastAccess = this.accessCount;
  }

  isSending(sessionId: PiSessionId): boolean {
    return this.byId.get(sessionId)?.prompt?.pending === true;
  }

  /** Its daemon's event numbering ended: forget positions in it and reads it answers. */
  forgetStream(sessionId: PiSessionId): void {
    const track = this.byId.get(sessionId);
    if (!track) return;
    this.byId.set(sessionId, {
      ...newTrack(), phase: track.phase, lastAccess: track.lastAccess, prompt: track.prompt, branch: track.branch,
    });
  }

  /** The connection is rebuilt on the same runtime: only positions and branches stay. */
  forgetConnection(): void {
    for (const [id, { lifecycleSequence, inputSequence, metadataAsked, branch }] of this.byId) {
      this.byId.set(id, { ...newTrack(), lifecycleSequence, inputSequence, metadataAsked, branch });
    }
  }

  forget(sessionId: PiSessionId): void {
    this.byId.delete(sessionId);
  }

  clear(): void {
    this.byId.clear();
  }
}
