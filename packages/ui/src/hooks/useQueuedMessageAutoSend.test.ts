import { beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mountHook, settle } from '@/test-kit/page';
import { pass, pendingWaits } from '@/test-kit/clock';

import { getPiSessionStore, type PiSessionStoreState } from '@/apps/pi-session-store';
import { piClient, PiRequestError, PiSendUnconfirmedError } from '@/lib/pi/client';
import type { PiSessionEvent } from '@/lib/pi/protocol';
import { observePiStreamEpoch } from '@/lib/pi/transport';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { getMessageQueueKey, useMessageQueueStore, type MessageQueueTarget, type QueuedMessage } from '@/stores/messageQueueStore';
import { resetCommandCatalogForRuntimeSwitch, useCommandCatalog } from '@/stores/useCommandCatalogStore';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { connectStore, insideStore } from '@/sync/__tests__/store-inside';
import { withoutSession } from '@/sync/pi-session/core';

// Pi's side: what it was sent, how it answers, and the session details it was asked for.
let sent: unknown[][];
let answer: (text: string) => void | Promise<void>;
let asked: string[];
let detail: (sessionId: string) => unknown;
let model: { currentProviderId?: string; currentModelId?: string };

mock.module('@/sync/session-ui-store', () => ({
  useSessionUIStore: {
    getState: () => ({
      sendMessage: async (...args: unknown[]) => { sent.push(args); await answer(args[0] as string); },
    }),
  },
}));
mock.module('@/stores/useConfigStore', () => ({ useConfigStore: { getState: () => ({ ...model, isInitialized: true }) } }));
const { useQueuedMessageAutoSend } = await import('./useQueuedMessageAutoSend');

// The real session store, already connected to `/repo`; `live` puts a session on it as Pi reports it.
const store = getPiSessionStore();
const { core, events } = insideStore(store);
let sequence: number;
const event = (sessionId: string, name: string, payload: object, directory = '/repo') =>
  events.commit([{ protocolVersion: 1, kind: 'event', name, sequence: ++sequence, sessionId, directory, payload } as PiSessionEvent]);
/** A session known from the list: its state is only what was last heard. */
const cold = (sessionId: string, state = 'idle', directory = '/repo') => event(sessionId, 'session.lifecycle', { state }, directory);
/** A session whose state was read from Pi. */
const live = async (sessionId: string, state = 'idle', directory = '/repo') => {
  cold(sessionId, 'idle', directory);
  await store.ensureHydrated(sessionId);
  asked = [];
  if (state !== 'idle') cold(sessionId, state, directory);
};
const patch = (change: Partial<PiSessionStoreState>) => core.commit(change);
const row = (sessionId: string, change: object) => {
  const { catalog } = store.getState();
  patch({ catalog: { ...catalog, byId: new Map(catalog.byId).set(sessionId, { ...catalog.byId.get(sessionId)!, ...change }) } });
};
/** Drops what was read from Pi, as eviction and a daemon restart do. */
const forget = (sessionId: string) => {
  patch({ reducer: withoutSession(store.getState().reducer, sessionId), hydratedSessionIds: new Set() });
};

const queues = () => useMessageQueueStore.getState();
const target = (sessionId = 's1', directory = '/repo', runtimeKey = getRuntimeKey()): MessageQueueTarget => ({ runtimeKey, directory, sessionId });
const queued = (at = target()) => queues().queuedMessages[getMessageQueueKey(at)] ?? [];
const waiting = (at = target()) => queued(at).map((message) => message.content);
const queue = (content = 'hello', at = target(), extra: Partial<QueuedMessage> = {}) => {
  queues().addToQueue(at, { content, ...extra });
  return queued(at).at(-1)!;
};
console.warn = () => {};
const texts = () => sent.map(([text]) => text);
const start = (enabled = true) => mountHook(useQueuedMessageAutoSend, enabled as Parameters<typeof useQueuedMessageAutoSend>[0]);

piClient.getSession = (async (sessionId: string) => { asked.push(sessionId); return detail(sessionId); }) as never;

beforeEach(() => {
  sent = [];
  answer = () => {};
  asked = [];
  detail = (id) => ({ session: { id, directory: '/repo', createdAt: 0, updatedAt: 0 }, lastSequence: sequence, messages: [] });
  model = { currentProviderId: 'cfg-provider', currentModelId: 'cfg-model' };
  sequence = 100;
  observePiStreamEpoch(getRuntimeKey(), 'epoch-1');
  store.clear();
  connectStore(store, '/repo');
  useMessageQueueStore.setState({ queuedMessages: {}, sendingIds: {} });
  useDirectoryStore.setState({ currentDirectory: '/repo' });
  resetCommandCatalogForRuntimeSwitch();
});

test('an idle session is sent its queue in order, one at a time, as it was written', async () => {
  await live('s1');
  await start();
  let release = () => {};
  answer = () => new Promise<void>((resolve) => { release = resolve; });
  const file = { id: 'f', filename: 'notes.txt' } as never;
  const at = target();
  let first!: QueuedMessage;
  await settle(() => {
    first = queue('', at, { attachments: [file], sendConfig: { providerID: 'p', modelID: 'm', variant: 'high' } });
    queue('@Builder second');
  });
  const args = (text: string, sendConfig: unknown[], files: unknown[], operationId: string) => [
    text, { providerID: sendConfig[0], modelID: sendConfig[1], variant: sendConfig[2] },
    { attachments: files, target: at, delivery: 'followUp', operationId, streamEpoch: 'epoch-1' },
  ];
  expect(sent).toEqual([args('', ['p', 'm', 'high'], [file], first.id)]);
  expect(waiting()).toEqual(['', '@Builder second']);
  expect(Object.values(queues().sendingIds)).toEqual([[first.id]]);

  const second = queued()[1]!;
  await settle(() => release());
  expect(sent[1]).toEqual(args('@Builder second', ['cfg-provider', 'cfg-model', undefined], [], second.id));
  await settle(() => release());
  expect(waiting()).toEqual([]);
  expect(queues().sendingIds).toEqual({});
});

test('snippets are written out, and /compact is run here instead of reaching the model', async () => {
  await live('s1');
  // As after a reload: nothing has asked for the folder's snippets yet.
  const list = spyOn(piClient, 'listSnippets').mockImplementation(async () => ({ snippets: [{ id: 'sig', name: 'sig', content: 'Best, R', scope: 'global' }] }) as never);
  const compacted: unknown[][] = [];
  const compact = spyOn(store, 'compact').mockImplementation(async (...args) => { compacted.push(args); });
  await start();
  await settle(() => { queue('/compact keep names'); queue('bye #sig'); });
  await settle();
  expect([compacted, texts(), waiting()]).toEqual([[['s1', 'keep names']], ['bye Best, R'], []]);

  // One that Pi refuses keeps its instructions, and lets later messages go.
  compact.mockImplementation(async () => { throw new Error('Nothing to compact.'); });
  await settle(() => { queue('/compact keep dates'); queue('next'); });
  await settle();
  compact.mockRestore();
  list.mockRestore();
  expect([texts(), waiting(), marks()]).toEqual([['bye Best, R', 'next'], ['/compact keep dates'], [true, undefined]]);
  expect(queues().sendingIds).toEqual({});
});

/** What the next message's row says about its last try. */
const marks = () => [queued()[0]!.sendFailed, queued()[0]!.deliveryAttempt?.streamEpoch];
const attempt = () => queues().markDeliveryAttempt(target(), queued()[0]!.id, 'followUp');
test.each<[string, () => unknown, (() => unknown)?]>([
  ['the session is working', () => live('s1', 'busy'), () => cold('s1', 'idle')],
  ['the session is retrying', () => live('s1', 'retry'), () => cold('s1', 'error')],
  ...(['loading', 'error', 'unavailable'] as const).map((connection): [string, () => unknown, () => unknown] =>
    [`the connection is ${connection}`, async () => { await live('s1'); patch({ connection }); }, () => patch({ connection: 'ready' })]),
  ['another folder is open', async () => { await live('s1'); useDirectoryStore.setState({ currentDirectory: '/other' }); },
    () => useDirectoryStore.setState({ currentDirectory: '/repo' })],
  ['no model is known yet', async () => { await live('s1'); model = {}; }, () => { model = { currentProviderId: 'p', currentModelId: 'm' }; return pass(2000); }],
  ['the session is unknown', () => {}],
  ['the session is archived', () => { cold('s1'); row('s1', { archived: true }); }],
  ['an archived session was read', async () => { await live('s1'); row('s1', { archived: true }); }],
  ['the session belongs to another folder', () => cold('s1', 'idle', '/other')],
  ['a session of another folder was read', () => { cold('s1', 'idle', '/other'); patch({ hydratedSessionIds: new Set(['s1']) }); }],
  ['the session was deleted', async () => { await live('s1'); event('s1', 'session.deleted', {}); }],
])('nothing is sent while %s', async (...[, arrange, release]) => {
  await arrange();
  await start();
  await settle(() => queue());
  await settle(() => {
    event('other', 'assistant.message.delta', { messageId: 'm', contentIndex: 0, delta: 'x' });
    event('other', 'session.lifecycle', { state: 'idle' });
  });
  expect([sent, asked, waiting()]).toEqual([[], [], ['hello']]);
  if (!release) return;
  await settle(release);
  expect([texts(), waiting()]).toEqual([['hello'], []]);
});

test('nothing is sent when switched off, for another runtime, or when an earlier try may have arrived', async () => {
  await live('s1');
  const off = await start(false);
  await settle(() => { queue(); });
  expect(sent).toEqual([]);
  await off.unmount();

  await settle(() => { attempt(); queue('later'); queue('elsewhere', target('s1', '/repo', 'other-runtime')); });
  await start();
  await settle();
  observePiStreamEpoch(getRuntimeKey(), 'epoch-2');
  await settle(() => cold('s1'));
  expect([sent, waiting()]).toEqual([[], ['hello', 'later']]);
  expect(queued()[0]!.deliveryAttempt).toMatchObject({ kind: 'followUp', streamEpoch: 'epoch-1' });
});

test('a session known only from the list is read once first, and again after it is dropped', async () => {
  cold('s1');
  let release = () => {};
  const usual = detail;
  detail = (id) => new Promise((resolve) => { release = () => resolve(usual(id)); });
  await start();
  await settle(() => queue());
  await settle(() => cold('other'));
  expect([texts(), asked]).toEqual([[], ['s1']]);
  await settle(() => release());
  await settle();
  expect([texts(), asked, waiting()]).toEqual([['hello'], ['s1'], []]);

  detail = usual;
  await settle(() => forget('s1'));
  await settle(() => queue('again'));
  await settle();
  expect([texts(), asked]).toEqual([['hello', 'again'], ['s1', 's1']]);
});

test('a read that fails is tried again after 2, 4, then 8 seconds', async () => {
  cold('s1');
  const usual = detail;
  detail = () => { throw new Error('no answer'); };
  await start();
  await settle(() => queue());
  const reconnect = () => settle(() => patch({ connection: 'ready', error: null }));
  await reconnect();
  for (const [wait, times] of [[2000, 2], [4000, 3]] as const) {
    await pass(wait - 1);
    await settle(() => cold('other'));
    expect(asked).toHaveLength(times - 1);
    await pass(1);
    expect(asked).toHaveLength(times);
    await reconnect();
  }
  detail = usual;
  await pass(7999);
  expect(texts()).toEqual([]);
  await pass(1);
  await settle();
  expect([texts(), waiting()]).toEqual([['hello'], []]);
});

test('an answer from before the runtime reset is not trusted', async () => {
  cold('s1');
  let release = () => {};
  const usual = detail;
  detail = (id) => new Promise((resolve) => { release = () => resolve(usual(id)); });
  await start();
  await settle(() => queue());
  await settle(() => { core.runtimeGeneration += 1; forget('s1'); });
  await settle(() => release());
  expect([texts(), asked, waiting()]).toEqual([[], ['s1'], ['hello']]);
  detail = usual;
  await pass(2000);
  await settle();
  expect([texts(), asked]).toEqual([['hello'], ['s1', 's1']]);
});

test('a session Pi no longer has loses its queue; the others go on', async () => {
  await live('ok');
  cold('s1');
  detail = () => { throw new PiRequestError('INVALID_SESSION', 'session not found'); };
  await start();
  await settle(() => { queue('lost'); queue('hello', target('ok')); });
  await pass(60_000);
  await settle(() => cold('other'));
  expect([texts(), asked, waiting(), store.isDeleted('s1')]).toEqual([['hello'], ['s1'], [], true]);
});

test.each<[string, Error, string[], unknown[]]>([
  ['refused: it is marked, and later ones still go', new Error('no'), ['first', 'second'], [true, undefined]],
  ['unconfirmed: it may have arrived, so the queue waits for it', new PiSendUnconfirmedError('DAEMON_TIMEOUT', 'lost'), ['first'],
    [undefined, 'epoch-1']],
])('a send that is %s; it is never repeated by itself', async (_, error, tried, left) => {
  await live('s1');
  await live('s2');
  answer = (text) => { if (text === 'first') throw error; };
  await start();
  await settle(() => { queue('first'); queue('second'); queue('elsewhere', target('s2')); });
  await pass(60_000);
  await settle();
  expect(texts().filter((text) => text !== 'elsewhere')).toEqual(tried);
  expect(waiting(target('s2'))).toEqual([]);
  expect(waiting()[0]).toBe('first');
  expect(marks()).toEqual(left);
  expect(queues().sendingIds).toEqual({});
});

test('a session that is switching sandboxes takes the message later, with longer waits', async () => {
  await live('s1');
  answer = () => { throw new PiRequestError('SESSION_IN_USE', 'Session is busy', 409, 'SESSION_SWITCHING'); };
  const page = await start();
  await settle(() => queue());
  expect(marks()).toEqual([undefined, undefined]);
  await pass(2000);
  await pass(3999);
  await settle(() => cold('s1'));
  expect(sent).toHaveLength(2);
  answer = () => {};
  await pass(1);
  expect([sent.length, waiting()]).toEqual([3, []]);

  answer = () => { throw new PiRequestError('SESSION_IN_USE', 'Session is busy', 409, 'SESSION_SWITCHING'); };
  await settle(() => queue('last'));
  expect(pendingWaits()).toBe(1);
  await page.unmount();
  expect(pendingWaits()).toBe(0);
});

test('a queued registered extension command drains without a model while normal messages still wait', async () => {
  await live('s1');
  model = { currentProviderId: '', currentModelId: '' };
  piClient.listCommands = (async () => ({ commands: [{ name: 'capture', source: 'extension' }] })) as never;
  const loader = await mountHook(useCommandCatalog, '/repo');
  await settle();
  await loader.unmount();

  await start();
  await settle(() => {
    queue('/capture now');
    queue('hello');
  });
  expect([texts(), waiting()]).toEqual([['/capture now'], ['hello']]);
});
