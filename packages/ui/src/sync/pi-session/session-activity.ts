import type { PiSessionEvent } from '@/lib/pi/protocol';
import type { PiSessionId } from '@/lib/pi/types';
import { dispatchSessionNotification, notifySessionTurnComplete } from '@/sync/notification-store';
import { adoptServerRunTiming, observeSessionActivityTiming } from '@/sync/session-activity-timing';
import type { SessionStoreModules } from './modules';

export const isRunning = (lifecycle: string | undefined): lifecycle is 'busy' | 'retry' => (
  lifecycle === 'busy' || lifecycle === 'retry'
);

/** Take over the server's clock for a turn that is still running. */
export const adoptRunTiming = (
  sessionId: PiSessionId,
  run: { lifecycle?: string; runStartedAt?: number; serverNow?: number },
): void => {
  if (isRunning(run.lifecycle) && typeof run.runStartedAt === 'number') {
    adoptServerRunTiming(sessionId, run.runStartedAt, run.serverNow);
  }
};

/** Follows when sessions work and settle: the turn clock, and a notification when one ends. */
export class SessionActivity {
  constructor(private readonly store: Pick<SessionStoreModules, 'core' | 'tracks'>) {}

  /** `ended` names the event that ended a turn; without one it settles quietly. */
  mark(
    sessionId: PiSessionId,
    phase: 'active' | 'settled',
    ended?: { kind: 'completion' | 'error'; sequence: number; directory?: string },
  ): void {
    const { state } = this.store.core;
    const track = this.store.tracks.of(sessionId);
    const wasActive = track.phase === 'active';
    track.phase = phase;
    observeSessionActivityTiming(sessionId, phase);
    if (!ended || phase !== 'settled' || !wasActive) return;
    const row = state.catalog.byId.get(sessionId);
    const directory = ended.directory ?? row?.directory ?? state.directory ?? undefined;
    if (state.selectedSessionId !== sessionId) {
      notifySessionTurnComplete(sessionId, directory, ended.kind === 'error' ? 'error' : 'turn-complete');
    }
    dispatchSessionNotification({ sessionId, directory, sequence: ended.sequence, kind: ended.kind, title: row?.title });
  }

  observe(event: PiSessionEvent): void {
    const { sessionId, sequence, directory } = event;
    if (event.name === 'session.lifecycle') {
      const { state } = event.payload;
      adoptRunTiming(sessionId, { ...event.payload, lifecycle: state });
      const kind = ({ idle: 'completion', error: 'error' } as const)[state as string];
      this.mark(sessionId, isRunning(state) ? 'active' : 'settled', kind && { kind, sequence, directory });
    } else if (event.name === 'session.snapshot') {
      const { snapshot } = event.payload;
      const lifecycle = snapshot.lifecycle ?? (snapshot.isStreaming ? 'busy' : 'idle');
      adoptRunTiming(sessionId, { ...snapshot, lifecycle });
      this.mark(sessionId, isRunning(lifecycle) || snapshot.isStreaming ? 'active' : 'settled');
    } else if (event.name === 'assistant.message.start') {
      this.mark(sessionId, 'active');
    } else if (event.name === 'session.interrupted') {
      this.mark(sessionId, 'settled');
    } else if (event.name === 'session.error') {
      this.mark(sessionId, 'settled', { kind: 'error', sequence, directory });
    }
  }
}
