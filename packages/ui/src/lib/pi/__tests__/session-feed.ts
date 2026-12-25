import {
  applyPiEvent,
  createReducerState,
  hydrateSessionFromDetail,
  projectSession,
  type PiReducerState,
} from '../event-reducer';
import { isPiEvent, type PiSessionEvent } from '../protocol';

type Detail = Parameters<typeof hydrateSessionFromDetail>[0];
type DetailMessage = NonNullable<Detail['messages']>[number];

/**
 * The events one daemon sends about session `s1`, applied as they arrive.
 * `send` numbers them; a case then looks at what the session became.
 */
export class SessionFeed {
  state: PiReducerState;

  constructor(detail?: Partial<Detail>) {
    this.state = createReducerState();
    if (!detail) return;
    const session = hydrateSessionFromDetail(detailOf(detail));
    this.state.bySession.set('s1', session);
    this.state.lastSequence.set('s1', session.lastSequence);
  }

  send<Name extends PiSessionEvent['name']>(
    name: Name,
    payload: Extract<PiSessionEvent, { name: Name }>['payload'],
    { sessionId = 's1', sequence = (this.state.lastSequence.get(sessionId) ?? 0) + 1 } = {},
  ): boolean {
    const event: unknown = { protocolVersion: 1, kind: 'event', name, sequence, sessionId, directory: '/work', payload };
    // The stream drops events this guard refuses, so none may reach a reducer only in tests.
    if (!isPiEvent(event)) throw new Error(`The event stream would drop ${name}`);
    const result = applyPiEvent(this.state, event);
    this.state = result.state;
    return result.didApply;
  }

  /** The snapshot a daemon sends when a client attaches. */
  snapshot(fields: Record<string, unknown> = {}): void {
    const lastSequence = (this.state.lastSequence.get('s1') ?? 0) + 1;
    this.send('session.snapshot', {
      snapshot: {
        sessionId: 's1', directory: '/work', lastSequence, isStreaming: false, lifecycle: 'idle',
        queue: { steering: 0, followUp: 0 }, ...fields,
      },
    } as never);
  }

  /** Start message `id`; an assistant one answers `u1`. */
  start(id: string, role: 'user' | 'assistant' = 'assistant', fields: Record<string, unknown> = {}): void {
    this.send('assistant.message.start', {
      messageId: id, role, startedAt: 1_000, ...(role === 'assistant' ? { parentId: 'u1' } : { text: id }), ...fields,
    });
  }

  text(id: string, delta: string, fields: Record<string, unknown> = {}): void {
    this.send('assistant.message.delta', { messageId: id, contentIndex: 0, delta, ...fields });
  }

  tool(phase: 'start' | 'update' | 'end', fields: Record<string, unknown> = {}): void {
    this.send(`session.tool.${phase}`, {
      toolCallId: 't1', partId: 'tool', messageId: 'a1', name: 'bash', state: 'running', ...fields,
    } as never);
  }

  get session() {
    return this.state.bySession.get('s1')!;
  }

  message(id: string) {
    return this.session.messages.get(id);
  }

  part(id: string) {
    return this.session.parts.get(id);
  }

  /** The messages the chat shows. */
  get shown() {
    return projectSession(this.session).messages;
  }
}

const detailOf = (fields: Partial<Detail>): Detail => ({
  session: { id: 's1', directory: '/work' }, lastSequence: 0, messages: [], ...fields,
});

/** A session as `getSession` returns it. */
export const readSession = (fields: Partial<Detail> = {}) => hydrateSessionFromDetail(detailOf(fields));

/** A stored message; its text is its first part. */
export const stored = (
  id: string,
  role: 'user' | 'assistant' | 'extension',
  fields: Record<string, unknown> = {},
  parts: Array<Record<string, unknown>> = role === 'assistant' ? [{ type: 'text', text: fields.text ?? id }] : [],
): DetailMessage => ({
  message: { id, sessionId: 's1', directory: '/work', role, text: id, createdAt: 1_000, ...fields },
  parts: parts.map((part, index) => ({ id: `${id}:${String(part.type)}:${index}`, index, ...part })),
}) as unknown as DetailMessage;
