import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { getRuntimeKey } from '@/lib/runtime-switch';
import { PiRequestError } from './client';
import { reconnectPiSession, type PiReconnectOptions } from './reconnect';

const realFetch = globalThis.fetch;
const health = { state: 'ready', protocolVersion: 1, capabilities: ['events.streamEpoch'], streamEpoch: 'epoch-a' };
const detail = { session: { id: 's1', directory: '/work' }, messages: [], lastSequence: 12, streamEpoch: 'epoch-a' };

let answer: () => Response;
let healthAnswer: () => Response;
/** What each new stream asked the server for. */
let attached: Array<Record<string, string>>;
beforeEach(() => {
  attached = [];
  answer = () => Response.json(detail);
  healthAnswer = () => Response.json(health);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), 'http://localhost');
    if (url.pathname.endsWith('/runtime')) return healthAnswer();
    if (!url.pathname.endsWith('/events')) return answer();
    attached.push(Object.fromEntries(url.searchParams));
    return new Response(new ReadableStream());
  }) as unknown as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

const reconnect = async (options: Partial<PiReconnectOptions> = {}) => {
  const result = await reconnectPiSession({
    directory: '/work', sessionId: 's1', runtimeKey: getRuntimeKey(), handlers: { onEvent: () => undefined }, ...options,
  });
  result.stream.dispose();
  return result;
};

describe('reconnecting a session', () => {
  const box = { ...detail, lastSequence: 900, streamEpoch: 'epoch-box', stream: 'box-stream' };
  const onDisk = { ...detail, lastSequence: -1, streamEpoch: undefined, stream: 'box-stream', readOnly: true };
  // The session's own number is the daemon's newest event, for any session.
  // Resuming there would skip what the other sessions did during the gap.
  for (const [situation, known, stored, from] of [
    ['the last event this client got', { streamEpoch: 'epoch-a', lastKnownSequence: 5 }, detail, 5],
    ['the last event this client got, though the session was read earlier', { streamEpoch: 'epoch-a', lastKnownSequence: 40 }, detail, 40],
    ['the session when this client has no events yet', { streamEpoch: 'epoch-a' }, detail, 12],
    ['the newer of the two when the client\'s epoch is unknown', { lastKnownSequence: 5 }, detail, 12],
    ['the newer of the two when the client\'s epoch is unknown and it is ahead', { lastKnownSequence: 40 }, detail, 40],
    ['the session after a daemon restart, however high the old number', { streamEpoch: 'epoch-old', lastKnownSequence: 40 }, detail, 12],
    ['the last main event for a sandboxed project\'s session', { streamEpoch: 'epoch-a', lastKnownSequence: 5 }, box, 5],
    ['nothing for a sandboxed project\'s session after a restart', { streamEpoch: 'epoch-old', lastKnownSequence: 5 }, box, 0],
    ['the last main event for a session that can only be read', { streamEpoch: 'epoch-a', lastKnownSequence: 5 }, onDisk, 5],
    ['nothing for a session that can only be read after a restart', { streamEpoch: 'epoch-old', lastKnownSequence: 5 }, onDisk, 0],
  ] as const) {
    test(`resumes from ${situation}`, async () => {
      answer = () => Response.json(stored);
      const result = await reconnect({ ...known, cursor: 'cursor-7' });
      expect(result.epoch).toBe('epoch-a');
      expect(result.detail as unknown).toEqual(stored);
      expect(attached).toMatchObject([{ fromSequence: String(from), streamEpoch: 'epoch-a', cursor: 'cursor-7' }]);
    });
  }

  for (const [situation, live, respond, code] of [
    ['the daemon is down', { ...health, state: 'unavailable', error: { code: 'DAEMON_STARTING' } }, undefined, 'DAEMON_STARTING'],
    ['the server is too old to number its restarts', { state: 'ready', protocolVersion: 1, capabilities: [] }, undefined, 'DAEMON_PROTOCOL_MISMATCH'],
    ['the server says it does but gives no epoch', { ...health, streamEpoch: undefined }, undefined, 'DAEMON_PROTOCOL_MISMATCH'],
    ['the session is gone', health, () => Response.json({ error: { code: 'INVALID_SESSION' } }, { status: 404 }), 'INVALID_SESSION'],
    ['the session was read by the daemon before', health, () => Response.json({ ...detail, streamEpoch: 'epoch-old' }), 'DAEMON_REQUEST_FAILED'],
    ['the session came without an epoch', health, () => Response.json({ ...detail, streamEpoch: undefined }), 'DAEMON_PROTOCOL_MISMATCH'],
  ] as const) {
    test(`opens no stream when ${situation}`, async () => {
      if (respond) answer = respond;
      healthAnswer = () => Response.json(live);
      const failure = await reconnect().catch((error: unknown) => error);
      expect(failure).toMatchObject({ code });
      expect(failure).toBeInstanceOf(PiRequestError);
      expect(attached).toEqual([]);
    });
  }
});
