import type { PiSessionEvent } from './protocol';

type PiDeltaEvent = Extract<PiSessionEvent, { name: 'assistant.message.delta' | 'assistant.thinking.delta' }>;

const isDelta = (event: PiSessionEvent): event is PiDeltaEvent => (
  event.name === 'assistant.message.delta' || event.name === 'assistant.thinking.delta'
);

/** The one event that two adjacent stream frames amount to, or null when both must be seen. */
const foldPair = (left: PiSessionEvent, right: PiSessionEvent): PiSessionEvent | null => {
  if (left.sessionId !== right.sessionId) return null;
  if (isDelta(left) && isDelta(right)) {
    const isSamePart = left.name === right.name
      && left.payload.messageId === right.payload.messageId
      && left.payload.contentIndex === right.payload.contentIndex
      && (left.payload.partId ?? '') === (right.payload.partId ?? '');
    return isSamePart
      ? { ...right, payload: { ...right.payload, delta: left.payload.delta + right.payload.delta } }
      : null;
  }
  if (left.name === 'session.tool.update' && right.name === 'session.tool.update') {
    const isSameTool = left.payload.toolCallId === right.payload.toolCallId
      && left.payload.partId === right.payload.partId
      && left.payload.messageId === right.payload.messageId;
    // Tool updates carry everything so far, so the newest replaces the one before.
    return isSameTool ? right : null;
  }
  return null;
};

/** Fold adjacent frames of one part or tool; frames of others in between keep their place. */
const foldFrames = (events: readonly PiSessionEvent[]): PiSessionEvent[] => {
  const folded: PiSessionEvent[] = [];
  for (const event of events) {
    const previous = folded[folded.length - 1];
    const pair = previous && foldPair(previous, event);
    if (pair) folded[folded.length - 1] = pair;
    else folded.push(event);
  }
  return folded;
};

/**
 * Token deltas and live tool output flush once per
 * animation frame. Boundary events (start/end/lifecycle) flush any pending
 * stream frames first, then publish immediately so ordering and terminal
 * events stay intact.
 */
export class PiStreamCadence {
  private buffer: PiSessionEvent[] = [];
  /** Tells a flush whose events were taken before it ran that it has nothing to do. */
  private generation = 0;
  private rafId = 0;

  constructor(private readonly publish: (events: readonly PiSessionEvent[]) => void) {}

  push(event: PiSessionEvent): void {
    if (!isDelta(event) && event.name !== 'session.tool.update') {
      this.publish(foldFrames([...this.takeBuffer(), event]));
      return;
    }
    this.buffer.push(event);
    if (this.buffer.length === 1) this.schedule();
  }

  flush(): void {
    const pending = this.takeBuffer();
    if (pending.length > 0) this.publish(foldFrames(pending));
  }

  /** Forget what waits: it belongs to a connection that is gone. */
  drop(): void {
    this.takeBuffer();
  }

  private takeBuffer(): PiSessionEvent[] {
    this.generation += 1;
    if (this.rafId) globalThis.cancelAnimationFrame?.(this.rafId);
    this.rafId = 0;
    const events = this.buffer;
    this.buffer = [];
    return events;
  }

  private schedule(): void {
    const { generation } = this;
    const flush = () => {
      if (generation === this.generation) this.flush();
    };
    if (typeof globalThis.requestAnimationFrame === 'function') this.rafId = globalThis.requestAnimationFrame(flush);
    else queueMicrotask(flush);
  }
}
