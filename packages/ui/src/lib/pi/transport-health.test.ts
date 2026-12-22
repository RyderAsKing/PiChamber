import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { switchRuntimeEndpoint } from '@/lib/runtime-switch';

import { FakeClock, settle } from './__tests__/fake-clock';
import { fetchPiRuntimeHealth, resetPiRuntimeHealthCache } from './transport';

const realFetch = globalThis.fetch;
let clock: FakeClock;
let requests: number;
let answer: () => Response | Promise<Response>;

const ready = (streamEpoch: string) => () => Response.json({ state: 'ready', protocolVersion: 1, capabilities: ['events.streamEpoch'], streamEpoch });
const recovering = () => fetchPiRuntimeHealth(undefined, undefined, { fresh: true });

beforeEach(() => {
  clock = new FakeClock();
  clock.install();
  requests = 0;
  answer = ready('epoch-1');
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    // Pointing the app at a server also makes it ask for other things.
    if (!String(url).includes('/api/pi/runtime')) return Promise.resolve(new Response('', { status: 404 }));
    requests += 1;
    return Promise.race([answer(), new Promise((_, reject) => {
      const abort = () => reject(new DOMException('Aborted', 'AbortError'));
      if (init?.signal?.aborted) abort();
      init?.signal?.addEventListener('abort', abort, { once: true });
    })]);
  }) as unknown as typeof fetch;
  switchRuntimeEndpoint({ apiBaseUrl: 'http://localhost', runtimeKey: 'runtime-a' });
  resetPiRuntimeHealthCache();
});

afterEach(() => {
  clock.uninstall();
  globalThis.fetch = realFetch;
});

describe('checking the daemon', () => {
  test('is one request for everyone who asks while the app starts', async () => {
    const all = await Promise.all([fetchPiRuntimeHealth(), fetchPiRuntimeHealth(), fetchPiRuntimeHealth()]);
    all.push(await fetchPiRuntimeHealth());
    for (const health of all) {
      expect(health).toEqual({ state: 'ready', protocolVersion: 1, capabilities: ['events.streamEpoch'], streamEpoch: 'epoch-1' });
    }
    expect(requests).toBe(1);
    await clock.advance(3_000);
    await fetchPiRuntimeHealth();
    expect(requests).toBe(2);
  });

  test('to recover always asks the daemon, and leaves the shared answer alone', async () => {
    await fetchPiRuntimeHealth();
    answer = ready('epoch-2');
    expect((await recovering()).streamEpoch).toBe('epoch-2');
    expect((await fetchPiRuntimeHealth()).streamEpoch).toBe('epoch-1');
    expect(requests).toBe(2);
  });

  test('after a switch of server never answers for the one before', async () => {
    await fetchPiRuntimeHealth();
    switchRuntimeEndpoint({ apiBaseUrl: 'http://other', runtimeKey: 'runtime-b' });
    answer = ready('epoch-other');
    expect((await fetchPiRuntimeHealth()).streamEpoch).toBe('epoch-other');
    resetPiRuntimeHealthCache();
    let reply: (response: Response) => void = () => undefined;
    answer = () => new Promise((resolve) => { reply = resolve; });
    const asked = fetchPiRuntimeHealth();
    await settle();
    switchRuntimeEndpoint({ apiBaseUrl: 'http://localhost', runtimeKey: 'runtime-a' });
    reply(ready('epoch-late')());
    expect(await asked).toMatchObject({ state: 'unavailable', error: { code: 'DAEMON_UNAVAILABLE' } });
  });

  const failure = (status: number, code: string) => () => Response.json({ state: 'unavailable', error: { code } }, { status });
  for (const [situation, respond, code] of [
    ['a refused login', failure(401, 'UNAUTHORIZED'), 'DAEMON_AUTH_FAILED'],
    ['a forbidden login', failure(403, 'FORBIDDEN'), 'DAEMON_AUTH_FAILED'],
    ['a daemon on its first start', failure(503, 'DAEMON_STARTING'), 'DAEMON_STARTING'],
    ['a daemon that did not start', failure(503, 'DAEMON_START_TIMEOUT'), 'DAEMON_UNAVAILABLE'],
    ['a proxy that repeats the starting code', failure(502, 'DAEMON_STARTING'), 'DAEMON_UNAVAILABLE'],
    ['a 503 page', () => new Response('not json', { status: 503 }), 'DAEMON_UNAVAILABLE'],
    ['a page where the answer should be', () => new Response('not json'), 'DAEMON_PROTOCOL_MISMATCH'],
    ['a network that is down', () => Promise.reject(new TypeError('Failed to fetch')), 'DAEMON_UNAVAILABLE'],
  ] as const) {
    test(`reports ${situation} as ${code}, and does not keep that answer`, async () => {
      answer = respond;
      expect(await fetchPiRuntimeHealth()).toMatchObject({ state: 'unavailable', capabilities: [], error: { code } });
      answer = ready('epoch-2');
      expect((await fetchPiRuntimeHealth()).streamEpoch).toBe('epoch-2');
    });
  }

  for (const [situation, respond] of [
    ['never answers', () => new Promise<Response>(() => undefined)],
    ['answers without ever finishing', () => Object.assign(new Response('{}'), { json: () => new Promise(() => undefined) })],
  ] as const) {
    test(`gives up after ten seconds, or when told to, on a server that ${situation}`, async () => {
      answer = respond;
      const asked = fetchPiRuntimeHealth();
      await clock.advance(10_000);
      expect(await asked).toMatchObject({ state: 'unavailable', error: { code: 'DAEMON_TIMEOUT' } });
      const caller = new AbortController();
      const cancelled = fetchPiRuntimeHealth(caller.signal);
      await settle();
      caller.abort();
      expect(await cancelled).toMatchObject({ error: { code: 'DAEMON_TIMEOUT' } });
      expect(clock.pending).toBe(0);
    });
  }
});
