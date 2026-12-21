import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { reconnectPiSession, type PiReconnectOptions } from './reconnect';

type Dependencies = NonNullable<Parameters<typeof reconnectPiSession>[1]>;
type Health = Awaited<ReturnType<Dependencies['fetchHealth']>>;

const realFetch = globalThis.fetch;
const health: Health = { state: 'ready', protocolVersion: 1, capabilities: ['events.streamEpoch'], streamEpoch: 'epoch-a' };
const detail = { session: { id: 's1', directory: '/work' }, messages: [], lastSequence: 12, streamEpoch: 'epoch-a' };

let answer: () => Response;
beforeEach(() => {
  answer = () => Response.json(detail);
  globalThis.fetch = (async () => answer()) as unknown as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

/** Reconnect `s1`; `attached` is what the new stream was asked for. */
const reconnect = async (options: Partial<PiReconnectOptions> = {}, live: Health = health) => {
  const attached: Array<Parameters<Dependencies['createStream']>[1]> = [];
  const result = await reconnectPiSession({ directory: '/work', sessionId: 's1', onEvent: () => undefined, ...options }, {
    fetchHealth: async () => live,
    createStream: (_handlers, streamOptions) => {
      attached.push(streamOptions);
      return { dispose: () => undefined, reconnect: () => undefined, eventsUrl: '' };
    },
  });
  return { result, attached };
};

describe('reconnecting a session', () => {
  const box = { ...detail, lastSequence: 900, streamEpoch: 'epoch-box', stream: 'box-stream' };
  const onDisk = { ...detail, lastSequence: -1, streamEpoch: undefined, stream: 'box-stream', readOnly: true };
  // The session's own number is the daemon's newest event, for any session.
  // Resuming there would skip what the other sessions did during the gap.
  for (const [situation, known, stored, from, epochChanged] of [
    ['the last event this client got', { streamEpoch: 'epoch-a', lastKnownSequence: 5 }, detail, 5, undefined],
    ['the last event this client got, though the session was read earlier', { streamEpoch: 'epoch-a', lastKnownSequence: 40 }, detail, 40, undefined],
    ['the session when this client has no events yet', { streamEpoch: 'epoch-a' }, detail, 12, undefined],
    ['the newer of the two when the client\'s epoch is unknown', { lastKnownSequence: 5 }, detail, 12, undefined],
    ['the newer of the two when the client\'s epoch is unknown and it is ahead', { lastKnownSequence: 40 }, detail, 40, undefined],
    ['the session after a daemon restart, however high the old number', { streamEpoch: 'epoch-old', lastKnownSequence: 40 }, detail, 12, true],
    ['the last main event for a sandboxed project\'s session', { streamEpoch: 'epoch-a', lastKnownSequence: 5 }, box, 5, undefined],
    ['nothing for a sandboxed project\'s session after a restart', { streamEpoch: 'epoch-old', lastKnownSequence: 5 }, box, -1, true],
    ['the last main event for a session that can only be read', { streamEpoch: 'epoch-a', lastKnownSequence: 5 }, onDisk, 5, undefined],
    ['nothing for a session that can only be read after a restart', { streamEpoch: 'epoch-old', lastKnownSequence: 5 }, onDisk, -1, true],
  ] as const) {
    test(`resumes from ${situation}`, async () => {
      answer = () => Response.json(stored);
      const { result, attached } = await reconnect({ ...known, cursor: 'cursor-7', runtimeKey: undefined });
      expect(result).toMatchObject({ phase: 'ready', epoch: 'epoch-a', lastSequence: from });
      expect(result.epochChanged).toBe(epochChanged);
      expect(attached).toEqual([{ fromSequence: from, streamEpoch: 'epoch-a', cursor: 'cursor-7', signal: undefined }]);
      expect(result.reducerState.bySession.get('s1')?.lastSequence).toBe(stored.lastSequence);
      expect(result.sessionStream).toEqual(stored === box ? { stream: 'box-stream', epoch: 'epoch-box' } : undefined);
      expect(result.readOnlyDetail).toBe(stored === onDisk ? true : undefined);
    });
  }

  test('brings back a turn that is still running, with its clock', async () => {
    answer = () => Response.json({
      ...detail,
      messages: [{
        message: { id: 'm1', sessionId: 's1', directory: '/work', role: 'assistant', text: '', thinking: '', createdAt: 1 },
        parts: [{ id: 'p1', index: 0, type: 'tool', toolCallId: 't1', name: 'bash', state: 'running' }],
      }],
      isStreaming: true, lifecycle: 'busy', runStartedAt: 1_000, serverNow: 2_000,
    });
    const { result } = await reconnect();
    expect(result).toMatchObject({ runStartedAt: 1_000, serverNow: 2_000 });
    expect(result.snapshotState.bySession.get('s1')).toMatchObject({ isStreaming: true, lifecycle: 'busy' });
    const session = result.reducerState.bySession.get('s1')!;
    expect(session.lifecycle).toBe('busy');
    expect([...session.streamingMessages]).toEqual(['m1']);
    expect(session.parts.get('p1')?.tool?.state).toBe('running');
  });

  for (const [situation, live, respond, phase, code] of [
    ['the daemon is down', { state: 'unavailable', protocolVersion: 1, capabilities: [], error: { code: 'DAEMON_STARTING' } }, undefined, 'unavailable', 'DAEMON_STARTING'],
    ['the server is too old to number its restarts', { state: 'ready', protocolVersion: 1, capabilities: [] }, undefined, 'failed', 'DAEMON_PROTOCOL_MISMATCH'],
    ['the server says it does but gives no epoch', { ...health, streamEpoch: undefined }, undefined, 'failed', 'DAEMON_PROTOCOL_MISMATCH'],
    ['the session is gone', health, () => Response.json({ error: { code: 'INVALID_SESSION' } }, { status: 404 }), 'failed', 'INVALID_SESSION'],
    ['the session was read by the daemon before', health, () => Response.json({ ...detail, streamEpoch: 'epoch-old' }), 'failed', 'DAEMON_REQUEST_FAILED'],
    ['the session came without an epoch', health, () => Response.json({ ...detail, streamEpoch: undefined }), 'failed', 'DAEMON_PROTOCOL_MISMATCH'],
  ] as const) {
    test(`opens no stream when ${situation}`, async () => {
      if (respond) answer = respond;
      const { result, attached } = await reconnect({}, live as unknown as Health);
      expect(result).toMatchObject({ phase, stream: null, error: { code } });
      expect(attached).toEqual([]);
      expect(result.reducerState.bySession.size).toBe(0);
    });
  }
});
