import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import type { PiSessionStore } from '@/apps/pi-session-store';
import { getRuntimeKey, switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { useConfigStore } from '@/stores/useConfigStore';

import { FakePi, settle } from './__tests__/fake-pi';

// A component subscribes to one topic, so a streaming reply repaints its own
// chat and not the sidebar or the other sessions. Each case counts the
// notifications every topic got.

const globals = globalThis as unknown as { window?: EventTarget };
let pi: FakePi;
let store: PiSessionStore;

/** `a` is selected and `b` was opened before it, so both are resident. */
beforeEach(async () => {
  pi = new FakePi();
  pi.add('a', { messages: [{ id: 'a1', role: 'user', text: 'hello' }] });
  pi.add('b', { messages: [{ id: 'b1', role: 'user', text: 'hello' }] });
  store = await pi.attach('/repo', 'b');
  await store.select('a');
  await settle();
});
afterEach(() => {
  pi.dispose();
  delete globals.window;
});

/** How often each topic was notified while `action` ran. */
const notified = async (action: () => void | Promise<unknown>): Promise<Record<string, number>> => {
  const counts: Record<string, number> = { a: 0, b: 0, catalog: 0, chrome: 0, all: 0 };
  const stop = [
    store.subscribe(() => { counts.a += 1; }, 'session:a'),
    store.subscribe(() => { counts.b += 1; }, 'session:b'),
    store.subscribe(() => { counts.catalog += 1; }, 'catalog'),
    store.subscribe(() => { counts.chrome += 1; }, 'chrome'),
    store.subscribe(() => { counts.all += 1; }),
  ];
  await action();
  await settle();
  for (const unsubscribe of stop) unsubscribe();
  return counts;
};

const startReply = (sessionId: string) => (
  pi.emit('assistant.message.start', sessionId, { messageId: 'reply', role: 'assistant', startedAt: 1_000 })
);
const addText = (sessionId: string, delta: string) => (
  pi.emit('assistant.message.delta', sessionId, { messageId: 'reply', contentIndex: 0, delta })
);

describe('topic notifications', () => {
  for (const [change, run, expected] of [
    ['a reply starting in b', () => startReply('b'),
      { a: 0, b: 1, catalog: 1, chrome: 0, all: 1 }],
    ['b turning busy', () => pi.emit('session.lifecycle', 'b', { state: 'busy' }),
      { a: 0, b: 1, catalog: 1, chrome: 0, all: 1 }],
    ['a reply in a session not listed yet', () => startReply('new'),
      { a: 0, b: 0, catalog: 1, chrome: 0, all: 1 }],
    ['an event that was already applied', () => pi.emit('session.lifecycle', 'b', { state: 'busy' }, { sequence: 0 }),
      { a: 0, b: 0, catalog: 0, chrome: 0, all: 0 }],
    ['renaming b', () => store.rename('b', 'A new title'),
      { a: 0, b: 0, catalog: 1, chrome: 1, all: 1 }],
    ['archiving b', () => store.archive('b', true),
      { a: 0, b: 0, catalog: 1, chrome: 1, all: 1 }],
    ['removing b', () => store.remove('b'),
      { a: 0, b: 1, catalog: 1, chrome: 1, all: 1 }],
  ] as const) {
    test(change, async () => {
      expect(await notified(run)).toEqual(expected);
    });
  }

  test('more reply text leaves the sidebar and the other session as they were', async () => {
    await startReply('b');
    const before = store.getState();
    const counts = await notified(async () => {
      await addText('b', 'hel');
      await addText('b', 'lo');
    });
    expect(counts).toEqual({ a: 0, b: 2, catalog: 0, chrome: 0, all: 2 });
    const { reducer, catalog } = store.getState();
    expect(reducer.bySession.get('a')).toBe(before.reducer.bySession.get('a'));
    expect(reducer.bySession.get('b')).not.toBe(before.reducer.bySession.get('b'));
    expect(catalog).toBe(before.catalog);
  });

  test('text held for a frame and the end of its turn arrive as one change', async () => {
    await pi.emit('session.lifecycle', 'b', { state: 'busy' });
    await startReply('b');
    const { requestAnimationFrame } = globalThis;
    globalThis.requestAnimationFrame = () => 1;
    try {
      const counts = await notified(async () => {
        await addText('b', 'hel');
        await addText('b', 'lo');
        await pi.emit('session.lifecycle', 'b', { state: 'idle' });
      });
      expect(counts).toEqual({ a: 0, b: 1, catalog: 1, chrome: 0, all: 1 });
    } finally {
      globalThis.requestAnimationFrame = requestAnimationFrame;
    }
  });

  test('sending to b tells its chat, the sidebar and the page, not a', async () => {
    const counts = await notified(() => store.prompt('b', 'continue', 'prompt'));
    expect(counts.b).toBeGreaterThanOrEqual(1);
    expect(counts).toMatchObject({ a: 0, catalog: 1, chrome: 1 });
  });

  test('opening an unopened session tells its chat, the sidebar and the page, not a', async () => {
    pi.add('c');
    await store.refreshDirectoryCatalog('/repo');
    let chat = 0;
    store.subscribe(() => { chat += 1; }, 'session:c');
    const counts = await notified(() => store.select('c'));
    expect(chat).toBeGreaterThanOrEqual(1);
    expect(counts.catalog).toBeGreaterThanOrEqual(1);
    expect(counts.chrome).toBeGreaterThanOrEqual(1);
    expect(counts).toMatchObject({ a: 0, b: 0 });
  });

  test('changing folder lists it in the sidebar and leaves the chats alone', async () => {
    pi.add('c', { directory: '/other' });
    const counts = await notified(() => store.focusProject('/other', null));
    expect(counts.catalog).toBeGreaterThanOrEqual(1);
    expect(counts.chrome).toBeGreaterThanOrEqual(1);
    expect(counts).toMatchObject({ a: 0, b: 0 });
  });

  test('a listener on two topics runs once per change', async () => {
    let calls = 0;
    const listener = () => { calls += 1; };
    store.subscribe(listener, 'session:b');
    store.subscribe(listener, 'catalog');
    await pi.emit('session.lifecycle', 'b', { state: 'busy' });
    expect(calls).toBe(1);
  });

  test('switching to another server tells every topic', async () => {
    const runtimeKey = getRuntimeKey();
    // The switch is announced on `window`, which a new store listens to.
    globals.window = new EventTarget();
    try {
      store = await pi.attach('/repo', 'a');
      const counts = await notified(() => switchRuntimeEndpoint({ apiBaseUrl: 'http://other.test' }));
      for (const topic of Object.keys(counts)) expect(counts[topic]).toBeGreaterThanOrEqual(1);
      expect(store.getState().reducer.bySession.size).toBe(0);
    } finally {
      switchRuntimeEndpoint({ apiBaseUrl: 'http://localhost:0', runtimeKey });
    }
  });
});

describe('extension events', () => {
  const { loadProviders } = useConfigStore.getState();
  afterEach(() => { useConfigStore.setState({ loadProviders }); });

  test('a provider change reloads providers, and once more when another arrives meanwhile', async () => {
    const calls: unknown[] = [];
    const answers: Array<() => void> = [];
    useConfigStore.setState({
      loadProviders: async (options) => {
        calls.push(options);
        await new Promise<void>((resolve) => { answers.push(resolve); });
      },
    });
    const change = () => pi.emit('extension.catalog', 'a', { providers: true });
    const reload = { directory: '/repo', source: 'extension.catalog' };
    await change();
    await change();
    await change();
    expect(calls).toEqual([reload]);
    answers[0]();
    await settle();
    expect(calls).toEqual([reload, reload]);
    answers[1]();
    await settle();
    expect(calls).toHaveLength(2);
  });

  test('an editor replacement is used once, so a remount cannot replay it', async () => {
    const editor = () => store.getState().reducer.bySession.get('a')?.extensionEditor;
    await pi.emit('extension.editor', 'a', { text: 'extension draft' });
    const { sequence } = editor()!;
    expect(editor()).toEqual({ text: 'extension draft', mode: 'set', sequence });
    await pi.emit('extension.editor', 'a', { text: 'newer' });
    store.consumeExtensionEditor('a', sequence);
    expect(editor()?.text).toBe('newer');
    store.consumeExtensionEditor('a', editor()!.sequence);
    expect(editor()).toBe(undefined);
  });
});
