import type { PiSessionEvent } from '@/lib/pi/protocol';
import { createListeners } from './listeners';
import type { SessionStoreModules } from './modules';

/**
 * Receives a draft session's events (`draft: true`: a runtime warmed for a
 * new-session draft). They never reach the reducer or the catalog, so no
 * sidebar row or transcript exists for them. `onReset` fires when every
 * draft runtime is gone: a daemon restart or a runtime switch.
 */
export interface DraftEventListener {
  onEvent: (event: PiSessionEvent) => void;
  onReset: () => void;
}

export class DraftEvents {
  private readonly events = createListeners<PiSessionEvent>('draft');
  private readonly resets = createListeners<void>('draft');
  /**
   * Newest draft event heard. Draft events share the daemon's numbering but
   * move no session's position, so a reconnect may replay them.
   */
  private sequence = -1;

  constructor(private readonly store: Pick<SessionStoreModules, 'epochs'>) {}

  subscribe = (listener: DraftEventListener): (() => void) => {
    const unsubscribeEvents = this.events.subscribe((event) => listener.onEvent(event));
    const unsubscribeResets = this.resets.subscribe(() => listener.onReset());
    return () => {
      unsubscribeEvents();
      unsubscribeResets();
    };
  };

  notify(event: PiSessionEvent): void {
    const epoch = this.store.epochs.main;
    if (epoch !== null) {
      // Another lifetime's frame describes a runtime that is gone.
      if (event.streamEpoch !== epoch) return;
      if (Number.isSafeInteger(event.sequence)) {
        if (event.sequence <= this.sequence) return;
        this.sequence = event.sequence;
      }
    }
    this.events.notify(event);
  }

  reset(): void {
    this.sequence = -1;
    this.resets.notify();
  }
}
