import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { afterTest } from '../http.test-kit.js';
import { createPiDaemonPool } from '../pi/session-daemon/daemon-pool.js';
import { subscribeSessionDaemon } from '../pi/session-daemon/ipc-client.js';
import { cleanUpPi, createPi, credential } from '../pi/session-daemon/pi-test-kit.js';
import { createPiNotificationWatcher } from './pi-notification-watcher.js';
import { createWebhookConfigStore, createWebhookStateStore } from './webhook-config-store.js';

let warn;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  afterTest(() => warn.mockRestore());
});

/** A session daemon: `send` reaches the newest open subscription, `drop` breaks it. */
const createDaemon = (streamEpoch) => {
  const daemon = {
    subscriptions: [],
    failNext: false,
    sequence: 0,
    request: async () => ({}),
    subscribe: async ({ onEvent, onError, ...cursor }) => {
      if (daemon.failNext) {
        daemon.failNext = false;
        throw new Error('unavailable');
      }
      const subscription = { cursor, onEvent, onError, open: true };
      daemon.subscriptions.push(subscription);
      return () => { subscription.open = false; };
    },
    openCount: () => daemon.subscriptions.filter(({ open }) => open).length,
    drop: () => daemon.subscriptions.at(-1).onError(new Error('disconnected')),
    send: (name, payload = {}, { sessionId = 'session-1', ...fields } = {}) => {
      daemon.sequence += 1;
      daemon.subscriptions.at(-1).onEvent({ name, payload, sequence: daemon.sequence, streamEpoch, sessionId, directory: '/repo', ...fields });
    },
  };
  return daemon;
};

const startWatcher = async ({ settings = {}, notify, request, titleTimeoutMs = 20 } = {}) => {
  const daemon = createDaemon('epoch-main');
  if (request) daemon.request = request;
  const pool = createPiDaemonPool({ getMainRuntime: () => daemon });
  const seen = [];
  const watcher = createPiNotificationWatcher({
    daemonPool: pool,
    uiSettingsStore: { read: async () => ({ nativeNotificationsEnabled: true, ...settings }) },
    notify: notify ?? (async (payload) => { seen.push(payload); }),
    retryMs: 1,
    notifyTimeoutMs: 20,
    titleTimeoutMs,
  });
  afterTest(() => watcher.stop());
  await watcher.start();
  /** What was shown, once everything sent so far has been handled. */
  const shown = async () => {
    await watcher.stop();
    return seen;
  };
  return { daemon, pool, watcher, shown };
};

const lifecycle = (state) => ['session.lifecycle', { state }];
const snapshot = (fields) => ['session.snapshot', { snapshot: fields }];
const busy = lifecycle('busy');
const idle = lifecycle('idle');

test('a finished turn is shown with its session, and a click opens it', async () => {
  const { daemon, shown } = await startWatcher();
  daemon.send(...snapshot({ title: ' Fix the login ', lifecycle: 'busy' }));
  daemon.send(...idle);
  expect(await shown()).toEqual([{
    title: 'Work completed',
    body: 'Fix the login',
    tag: 'pichamber:completion:session-1:2',
    data: { type: 'completion', sessionId: 'session-1', directory: '/repo', url: '/?session=session-1' },
    kind: 'completion',
    sessionId: 'session-1',
    directory: '/repo',
    requireHidden: true,
  }]);
});

test.each([
  ['once when it ends twice', [busy, ['assistant.message.start'], idle, idle], ['Work completed']],
  ['a turn first seen by its message', [['assistant.message.start'], idle], ['Work completed']],
  ['a turn that was retrying', [lifecycle('retry'), idle], ['Work completed']],
  ['a turn that was streaming when the watcher connected', [snapshot({ isStreaming: true }), idle], ['Work completed']],
  ['a turn that was retrying when the watcher connected', [snapshot({ lifecycle: 'retry' }), idle], ['Work completed']],
  ['once when it fails twice', [busy, ['session.error', { code: 'ASSISTANT_ERROR' }], lifecycle('error')], ['Work failed']],
  ['a failure told by its error alone', [busy, ['session.error', { code: 'ASSISTANT_ERROR' }]], ['Work failed']],
  ['a failed lifecycle', [busy, lifecycle('error')], ['Work failed']],
  ['no work', [snapshot({ lifecycle: 'idle' }), idle], []],
  ['work that a later snapshot says is over', [busy, snapshot({ lifecycle: 'idle' }), idle], []],
  ['a stopped turn', [busy, ['session.interrupted'], idle], []],
  ['a deleted session', [busy, ['session.deleted'], idle], []],
  ['a draft session\'s control commands', [[...busy, { draft: true }], [...idle, { draft: true }]], []],
])('shows %s', async (_case, events, titles) => {
  const { daemon, shown } = await startWatcher();
  for (const event of events) daemon.send(...event);
  expect((await shown()).map(({ title }) => title)).toEqual(titles);
});

test('names the session by its latest title', async () => {
  const { daemon, shown } = await startWatcher();
  for (const event of [busy, idle, busy, ['session.updated', { title: 'Renamed' }], idle]) daemon.send(...event);
  expect((await shown()).map(({ body }) => body)).toEqual(['Open PiChamber to review the session.', 'Renamed']);
});

test.each([
  ['its name', async (command, { directory }) => (
    command === 'sessions.list' && directory === '/repo'
      ? { sessions: [{ session: { id: 'other', title: 'Other' } }, { session: { id: 'session-1', title: 'Named before' } }] }
      : {}
  ), 'Named before'],
  ['no name when the daemon fails', () => Promise.reject(new Error('gone')), 'Open PiChamber to review the session.'],
  ['no name when the daemon does not answer', () => new Promise(() => {}), 'Open PiChamber to review the session.'],
])('a session named before the watcher connected is shown with %s', async (_case, request, body) => {
  const seen = [];
  const { daemon } = await startWatcher({ request, notify: async (payload) => { seen.push(payload.body); } });
  daemon.send(...busy);
  daemon.send(...idle);
  await vi.waitFor(() => expect(seen).toEqual([body]));
});

test('titles of turns that end together are looked up together', async () => {
  const answers = [];
  const seen = [];
  const { daemon } = await startWatcher({
    request: () => new Promise((resolve) => { answers.push(resolve); }),
    notify: async ({ sessionId, body }) => { seen.push([sessionId, body]); },
    titleTimeoutMs: 5_000,
  });
  const ids = ['one', 'two', 'three'];
  for (const sessionId of ids) {
    daemon.send(...busy, { sessionId });
    daemon.send(...idle, { sessionId });
  }
  await vi.waitFor(() => expect(answers).toHaveLength(3));
  // Answered last first, still shown in the order they ended.
  for (const answer of answers.reverse()) answer({ sessions: ids.map((id) => ({ session: { id, title: `Title ${id}` } })) });
  await vi.waitFor(() => expect(seen).toEqual(ids.map((id) => [id, `Title ${id}`])));
});

describe('settings', () => {
  test.each([
    [{ nativeNotificationsEnabled: false }, []],
    [{ notifyOnCompletion: false }, [['error', true]]],
    [{ notifyOnError: false }, [['completion', true]]],
    [{ notificationMode: 'always' }, [['completion', false], ['error', false]]],
  ])('%j', async (settings, expected) => {
    const { daemon, shown } = await startWatcher({ settings });
    for (const event of [busy, idle, busy, lifecycle('error')]) daemon.send(...event);
    expect((await shown()).map(({ kind, requireHidden }) => [kind, requireHidden])).toEqual(expected);
  });
});

test('one that cannot be shown does not hold up the next', async () => {
  const answers = [() => Promise.reject(new Error('no desktop')), () => new Promise(() => {}), async () => 'shown'];
  const results = [];
  const { daemon, watcher } = await startWatcher({ notify: async () => { results.push(await answers.shift()()); } });
  for (let turn = 0; turn < 3; turn += 1) {
    daemon.send(...busy);
    daemon.send(...idle);
  }
  await watcher.stop();
  expect(results).toEqual(['shown']);
  expect(warn.mock.calls).toEqual([
    ['[Notifications] delivery failed: no desktop'],
    ['[Notifications] delivery failed: Notification delivery timed out'],
  ]);
});

test('follows every daemon as it comes and goes, each from where it left off', async () => {
  const { daemon: main, pool, shown } = await startWatcher();
  const sandbox = createDaemon('epoch-box');
  sandbox.failNext = true;
  pool.register('project-a', { runtime: sandbox, directories: ['/work/a'] });
  await vi.waitFor(() => expect(sandbox.subscriptions).toHaveLength(1));
  expect(sandbox.subscriptions[0].cursor).toEqual({});
  main.send(...busy);
  sandbox.send(...busy, { sessionId: 'boxed' });

  sandbox.drop();
  await vi.waitFor(() => expect(sandbox.subscriptions).toHaveLength(2));
  expect(sandbox.subscriptions[1].cursor).toEqual({ fromSequence: 1, streamEpoch: 'epoch-box' });
  expect([sandbox.openCount(), main.openCount(), main.subscriptions.length]).toEqual([1, 1, 1]);
  sandbox.send(...idle, { sessionId: 'boxed' });

  // Removed right after it dropped: nothing reconnects to it.
  sandbox.drop();
  pool.unregister('project-a');
  main.send(...idle);
  main.drop();
  await vi.waitFor(() => expect(main.subscriptions).toHaveLength(2));
  expect(sandbox.subscriptions).toHaveLength(2);
  expect((await shown()).map(({ sessionId }) => sessionId)).toEqual(['boxed', 'session-1']);
  expect([sandbox.openCount(), main.openCount()]).toEqual([0, 0]);
});

const makeTempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pichamber-watcher-webhook-'));
  afterTest(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

const defaultWebhookConfig = (overrides = {}) => ({
  enabled: true,
  preset: 'generic',
  url: 'https://hooks.example/pichamber',
  authToken: '',
  events: { completion: true, error: true, inputNeeded: true, ...overrides.events },
  includeSessionDetails: false,
  ...overrides,
  ...(overrides.events ? { events: { completion: true, error: true, inputNeeded: true, ...overrides.events } } : {}),
});

describe('webhooks and session.input', () => {
  test('opens zero daemon subscriptions on web/CLI servers while disabled, then toggles dynamically via reconcile', async () => {
    const daemon = createDaemon('epoch-web');
    const pool = createPiDaemonPool({ getMainRuntime: () => daemon });
    let config = defaultWebhookConfig({ enabled: false, url: '' });
    const delivered = [];
    const watcher = createPiNotificationWatcher({
      daemonPool: pool,
      webhookConfigStore: { read: async () => config },
      deliverWebhook: async (call) => { delivered.push(call); },
      publicUrl: 'https://pi.example',
      retryMs: 1,
      webhookTimeoutMs: 20,
    });
    afterTest(() => watcher.stop());

    await watcher.reconcile(); // No-op before start().
    expect(daemon.subscriptions).toHaveLength(0);

    await watcher.start();
    await watcher.start(); // Idempotent second start().
    expect(daemon.subscriptions).toHaveLength(0);

    // Enable webhooks -> subscribes dynamically and delivers completion.
    config = defaultWebhookConfig({ enabled: true });
    await watcher.reconcile();
    expect(daemon.openCount()).toBe(1);
    daemon.send(...busy);
    daemon.send(...idle);
    await vi.waitFor(() => expect(delivered).toHaveLength(1));

    // Start another turn, then disable webhooks -> closes subscriptions, unsubscribes from pool, and drops active-turn state.
    daemon.send(...busy);
    config = defaultWebhookConfig({ enabled: false });
    await watcher.reconcile();
    expect(daemon.openCount()).toBe(0);
    const addedWhileOff = createDaemon('epoch-off');
    pool.register('added-off', { runtime: addedWhileOff, directories: ['/off'] });
    expect(addedWhileOff.subscriptions).toHaveLength(0);
    pool.unregister('added-off');

    // Re-enable -> subscribes again cleanly without server restart, and stray idle from pre-disable turn does not fire.
    config = defaultWebhookConfig({ enabled: true });
    await watcher.reconcile();
    expect(daemon.openCount()).toBe(1);
    daemon.send(...idle);
    daemon.send(...busy);
    daemon.send(...lifecycle('error'));
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    await watcher.stop();
    const addedAfterStop = createDaemon('epoch-stopped');
    pool.register('added-stopped', { runtime: addedAfterStop, directories: ['/stopped'] });
    expect(addedAfterStop.subscriptions).toHaveLength(0);

    expect(delivered.map(({ alert, publicUrl }) => [alert.event, publicUrl])).toEqual([
      ['completion', 'https://pi.example'],
      ['error', 'https://pi.example'],
    ]);
  });

  test('stays idle when neither desktop nor valid webhook sink is configured', async () => {
    const daemon = createDaemon('epoch-none');
    const pool = createPiDaemonPool({ getMainRuntime: () => daemon });
    const noSink = createPiNotificationWatcher({ daemonPool: pool });
    afterTest(() => noSink.stop());
    await noSink.start();
    expect(daemon.subscriptions).toHaveLength(0);

    const brokenStore = createPiNotificationWatcher({
      daemonPool: pool,
      webhookConfigStore: { read: async () => { throw new Error('corrupt'); } },
    });
    afterTest(() => brokenStore.stop());
    await brokenStore.start();
    expect(daemon.subscriptions).toHaveLength(0);
  });

  test('stop() while reconcile() is awaiting config read leaves zero active subscriptions', async () => {
    const daemon = createDaemon('epoch-race');
    const pool = createPiDaemonPool({ getMainRuntime: () => daemon });
    let releaseRead;
    const watcher = createPiNotificationWatcher({
      daemonPool: pool,
      webhookConfigStore: {
        read: () => new Promise((resolve) => { releaseRead = () => resolve(defaultWebhookConfig()); }),
      },
      deliverWebhook: async () => {},
    });

    const starting = watcher.start();
    await vi.waitFor(() => expect(releaseRead).toBeTypeOf('function'));
    const stopping = watcher.stop();
    releaseRead();
    await Promise.all([starting, stopping]);
    expect(daemon.subscriptions).toHaveLength(0);
  });

  test('keeps desktop and webhook queues and toggles completely independent', async () => {
    const daemon = createDaemon('epoch-indep');
    const pool = createPiDaemonPool({ getMainRuntime: () => daemon });
    const desktopSeen = [];
    const webhookSeen = [];
    let releaseWebhook;
    const webhookBlocked = new Promise((resolve) => { releaseWebhook = resolve; });

    const watcher = createPiNotificationWatcher({
      daemonPool: pool,
      uiSettingsStore: { read: async () => ({ nativeNotificationsEnabled: true }) },
      notify: async (payload) => { desktopSeen.push(payload.kind); },
      webhookConfigStore: { read: async () => defaultWebhookConfig({ events: { completion: true, error: false, inputNeeded: true } }) },
      deliverWebhook: async ({ alert }) => {
        webhookSeen.push(alert.event);
        if (alert.event === 'completion') await webhookBlocked;
      },
      webhookTimeoutMs: 200,
    });
    afterTest(() => watcher.stop());
    await watcher.start();

    daemon.send(...busy);
    daemon.send(...idle);
    daemon.send(...busy);
    daemon.send(...lifecycle('error'));

    // Desktop completes both notifications even while webhook #1 is still blocked.
    await vi.waitFor(() => expect(desktopSeen).toEqual(['completion', 'error']));
    releaseWebhook();
    await watcher.stop();
    // Webhook error toggle was off, so only completion was delivered.
    expect(webhookSeen).toEqual(['completion']);
  });

  test('delivers webhooks even when desktop nativeNotificationsEnabled is false, and gates each webhook event independently', async () => {
    const runCase = async (events) => {
      const daemon = createDaemon('epoch-gate');
      const pool = createPiDaemonPool({ getMainRuntime: () => daemon });
      const desktopSeen = [];
      const webhookSeen = [];
      const watcher = createPiNotificationWatcher({
        daemonPool: pool,
        uiSettingsStore: { read: async () => ({ nativeNotificationsEnabled: false }) },
        notify: async (payload) => { desktopSeen.push(payload); },
        webhookConfigStore: { read: async () => defaultWebhookConfig({ events }) },
        deliverWebhook: async ({ alert }) => { webhookSeen.push(alert.event); },
      });
      afterTest(() => watcher.stop());
      await watcher.start();

      daemon.send(...busy);
      daemon.send(...idle);
      daemon.send(...busy);
      daemon.send(...lifecycle('error'));
      daemon.send('session.input', { pending: { count: 1, kind: 'input', since: 100 } });
      await vi.waitFor(() => expect(webhookSeen).toHaveLength(1));
      await watcher.stop();
      expect(desktopSeen).toEqual([]);
      return webhookSeen;
    };

    expect(await runCase({ completion: true, error: false, inputNeeded: false })).toEqual(['completion']);
    expect(await runCase({ completion: false, error: true, inputNeeded: false })).toEqual(['error']);
    expect(await runCase({ completion: false, error: false, inputNeeded: true })).toEqual(['input_needed']);
  });

  test('routes session.input to webhook only and deduplicates per since across count bumps, reconnects, and server restarts', async () => {
    const dir = await makeTempDir();
    const stateStore = createWebhookStateStore({ file: join(dir, 'notifications', 'webhook-state.json') });
    const daemon = createDaemon('epoch-input');
    const pool = createPiDaemonPool({ getMainRuntime: () => daemon });
    const desktopSeen = [];
    const webhookSeen = [];
    let config = defaultWebhookConfig({ events: { completion: true, error: true, inputNeeded: false } });

    const createWatcher = () => createPiNotificationWatcher({
      daemonPool: pool,
      uiSettingsStore: { read: async () => ({ nativeNotificationsEnabled: true }) },
      notify: async (payload) => { desktopSeen.push(payload); },
      webhookConfigStore: { read: async () => config },
      webhookStateStore: stateStore,
      deliverWebhook: async ({ alert }) => { webhookSeen.push([alert.sessionId, alert.inputKind, alert.since]); },
      retryMs: 1,
    });

    const first = createWatcher();
    afterTest(() => first.stop());
    await first.start();

    // While inputNeeded is off, nothing fires and `since` is NOT consumed.
    daemon.send('session.input', { pending: { count: 1, kind: 'approval', since: 500 } });
    // Now turn inputNeeded on: same wait alerts once; count bump, malformed, null, draft, and reconnect replay do not.
    config = defaultWebhookConfig({ events: { completion: true, error: true, inputNeeded: true } });
    daemon.send('session.input', { pending: { count: 1, kind: 'approval', since: 500 } });
    daemon.send('session.input', { pending: { count: 2, kind: 'approval', since: 500 } });
    daemon.send('session.input', { pending: null });
    daemon.send('session.input', { pending: { count: 0, kind: 'input', since: 600 } });
    daemon.send('session.input', { pending: { count: 1, kind: 'input', since: 0 } });
    daemon.send('session.input', { pending: { count: 1, kind: 'input', since: Number.NaN } });
    daemon.send('session.input', { pending: { count: 1, kind: 'input', since: 'bad' } });
    daemon.send('session.input', { pending: { count: 1, kind: 'input', since: 700 } }, { draft: true });
    daemon.subscriptions.at(-1).onEvent(null);
    daemon.subscriptions.at(-1).onEvent({ name: 'session.input', payload: { pending: { count: 1, kind: 'input', since: 800 } } });
    daemon.drop();
    await vi.waitFor(() => expect(daemon.subscriptions).toHaveLength(2));
    daemon.send('session.input', { pending: { count: 1, kind: 'approval', since: 500 } });
    await vi.waitFor(() => expect(webhookSeen).toEqual([['session-1', 'approval', 500]]));
    await first.stop();

    // Simulate a full server restart: brand-new watcher reads persisted state file.
    const second = createWatcher();
    afterTest(() => second.stop());
    await second.start();
    daemon.send('session.updated', { title: 'Temporary title' });
    daemon.send('session.input', { pending: { count: 1, kind: 'approval', since: 500 } });
    // Backward clock step (distinct smaller `since`) still alerts and replaces persisted wait id.
    daemon.send('session.input', { pending: { count: 1, kind: 'input', since: 250 } });
    daemon.send('session.input', { pending: { count: 2, kind: 'input', since: 250 } });
    daemon.send('session.input', { pending: { count: 1, kind: 'input', since: 900 } });
    daemon.send('session.deleted');
    // After session.deleted, cached title is cleared too.
    daemon.send(...busy);
    daemon.send(...idle);
    await vi.waitFor(() => expect(webhookSeen).toHaveLength(4));
    await second.stop();

    expect(desktopSeen).toEqual([
      expect.objectContaining({ body: 'Open PiChamber to review the session.' }),
    ]);
    expect(webhookSeen).toEqual([
      ['session-1', 'approval', 500],
      ['session-1', 'input', 250],
      ['session-1', 'input', 900],
      ['session-1', undefined, undefined],
    ]);
    expect((await stateStore.read()).has('session-1')).toBe(false);
  });

  test('bounds webhook queue and drops excess alerts when a webhook hangs', async () => {
    const daemon = createDaemon('epoch-bound');
    const pool = createPiDaemonPool({ getMainRuntime: () => daemon });
    let releaseFirst;
    const delivered = [];
    const watcher = createPiNotificationWatcher({
      daemonPool: pool,
      webhookConfigStore: { read: async () => defaultWebhookConfig() },
      deliverWebhook: async ({ alert }) => {
        delivered.push(alert.tag);
        if (delivered.length === 1) await new Promise((resolve) => { releaseFirst = resolve; });
      },
      webhookTimeoutMs: 500,
    });
    afterTest(() => watcher.stop());
    await watcher.start();

    for (let index = 0; index < 70; index += 1) {
      daemon.send(...busy);
      daemon.send(...idle);
    }
    await vi.waitFor(() => expect(releaseFirst).toBeTypeOf('function'));
    releaseFirst();
    await vi.waitFor(() => expect(delivered.length).toBe(64));

    // Queue counter releases cleanly after draining, so subsequent alerts still deliver.
    daemon.send(...busy);
    daemon.send(...idle);
    await vi.waitFor(() => expect(delivered.length).toBe(65));
    await watcher.stop();

    expect(delivered.length).toBe(65);
    expect(warn.mock.calls.some(([msg]) => msg.includes('webhook queue is full'))).toBe(true);
  });

  test('stop() discards unstarted queued webhook alerts and aborts the active request immediately', async () => {
    const daemon = createDaemon('epoch-stop');
    const pool = createPiDaemonPool({ getMainRuntime: () => daemon });
    let startedCount = 0;
    let aborted = false;
    const watcher = createPiNotificationWatcher({
      daemonPool: pool,
      webhookConfigStore: { read: async () => defaultWebhookConfig() },
      deliverWebhook: async ({ signal }) => {
        startedCount += 1;
        await new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('cancelled'));
          }, { once: true });
        });
      },
      webhookTimeoutMs: 5_000,
    });
    await watcher.start();

    for (let index = 0; index < 10; index += 1) {
      daemon.send(...busy);
      daemon.send(...idle);
    }
    await vi.waitFor(() => expect(startedCount).toBe(1));

    const startedStop = Date.now();
    await watcher.stop();
    expect(Date.now() - startedStop).toBeLessThan(500);
    expect(aborted).toBe(true);
    expect(startedCount).toBe(1);
    expect(warn).not.toHaveBeenCalled();
  });

  test('a recovery that hangs holds up neither saving nor stopping, and does not bring back an older wait', async () => {
    const daemon = createDaemon('epoch-slow-recovery');
    let answer;
    daemon.request = () => new Promise((resolve) => { answer = resolve; });
    const delivered = [];
    const watcher = createPiNotificationWatcher({
      daemonPool: createPiDaemonPool({ getMainRuntime: () => daemon }),
      webhookConfigStore: { read: async () => defaultWebhookConfig() },
      deliverWebhook: async ({ alert }) => { delivered.push([alert.sessionId, alert.since]); },
    });
    afterTest(() => watcher.stop());
    await watcher.start();
    daemon.send('session.input', { pending: null }, { sessionId: 'answered' });
    daemon.send('session.input', { pending: { count: 1, kind: 'input', since: 200 } }, { sessionId: 'asked-again' });
    answer({
      sessions: ['answered', 'asked-again', 'still-waiting']
        .map((sessionId) => ({ sessionId, directory: '/repo', pending: { count: 1, kind: 'input', since: 100 } })),
    });
    await vi.waitFor(() => expect(delivered).toEqual([['asked-again', 200], ['still-waiting', 100]]));

    await watcher.reconcile();
    await watcher.stop();
  });

  test.each([
    ['web', undefined],
    ['desktop', async () => {}],
  ])('recovers existing pending input waits when webhooks are turned on (%s) without duplicating recorded waits', async (_runtime, notify) => {
    const dir = await makeTempDir();
    const stateStore = createWebhookStateStore({ file: join(dir, 'notifications', 'webhook-state.json') });
    await stateStore.recordInputNotified('already-alerted', 100);

    const daemon = createDaemon('epoch-pending-attach');
    daemon.request = async (method) => {
      if (method === 'sessions.pendingInput') {
        return {
          sessions: [
            { sessionId: 'already-alerted', directory: '/repo', pending: { count: 1, kind: 'input', since: 100 } },
            { sessionId: 'waiting-before-enable', directory: '/repo', pending: { count: 1, kind: 'approval', since: 200 } },
          ],
        };
      }
      return {};
    };
    const pool = createPiDaemonPool({ getMainRuntime: () => daemon });
    let config = defaultWebhookConfig({ enabled: false, url: '' });
    const delivered = [];
    const watcher = createPiNotificationWatcher({
      daemonPool: pool,
      notify,
      uiSettingsStore: { read: async () => ({}) },
      webhookConfigStore: { read: async () => config },
      webhookStateStore: stateStore,
      deliverWebhook: async ({ alert }) => { delivered.push([alert.sessionId, alert.inputKind, alert.since]); },
    });
    afterTest(() => watcher.stop());
    await watcher.start();
    // Let what was asked on attach run out while webhooks are still off.
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect(delivered).toEqual([]);

    // Enabling webhooks attaches to the daemon and recovers only the unalerted wait.
    config = defaultWebhookConfig({ enabled: true });
    await watcher.reconcile();
    await vi.waitFor(() => expect(delivered).toEqual([['waiting-before-enable', 'approval', 200]]));
    await watcher.stop();
  });

  test('receives real raw daemon frames end-to-end and delivers HTTP webhooks for completion and input_needed', async () => {
    const dir = await makeTempDir();
    const received = [];
    const receiver = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        received.push({ headers: req.headers, payload: JSON.parse(body) });
        res.writeHead(200);
        res.end();
      });
    });
    await new Promise((resolve, reject) => {
      receiver.once('error', reject);
      receiver.listen(0, '127.0.0.1', resolve);
    });
    afterTest(() => new Promise((resolve) => {
      receiver.closeAllConnections();
      receiver.close(resolve);
    }));
    const webhookUrl = `http://127.0.0.1:${receiver.address().port}/hook`;

    const pi = await createPi();
    afterTest(cleanUpPi);
    await pi.addSession('real-1', { entries: [] });
    const { endpoint, request } = await pi.start();

    const configStore = createWebhookConfigStore({ file: join(dir, 'notifications', 'webhook.json') });
    const stateStore = createWebhookStateStore({ file: join(dir, 'notifications', 'webhook-state.json') });
    await configStore.write({
      enabled: true,
      preset: 'generic',
      url: webhookUrl,
      authToken: 'e2e-token',
      includeSessionDetails: true,
    });

    const runtime = {
      request,
      subscribe: async (opts) => subscribeSessionDaemon({ endpoint, credential, ...opts }),
    };
    const pool = createPiDaemonPool({ getMainRuntime: () => runtime });
    const watcher = createPiNotificationWatcher({
      daemonPool: pool,
      webhookConfigStore: configStore,
      webhookStateStore: stateStore,
      publicUrl: 'https://pichamber.example',
      retryMs: 10,
      webhookTimeoutMs: 2_000,
    });
    afterTest(() => watcher.stop());
    // Named before the watcher subscribes, as after a server restart.
    const sessionId = 'real-1';
    await request('sessions.open', { sessionId, directory: pi.project });
    await request('sessions.rename', { sessionId, directory: pi.project, title: 'Real Daemon Turn' });
    await watcher.start();

    const { session } = pi;
    session.turn = async () => {
      session.isStreaming = true;
      session.emit('agent_start');
      const answerPromise = session.bindings.uiContext.confirm('Approve?', 'Proceed with deploy');
      await vi.waitFor(() => expect(received.some((item) => item.payload.event === 'input_needed')).toBe(true));
      const detail = await request('sessions.open', { sessionId, directory: pi.project });
      await request('extensions.respond', {
        requestId: detail.extensionDialogs[0].requestId,
        confirmed: true,
      });
      await answerPromise;
      session.isStreaming = false;
      session.emit('agent_end', { messages: [] });
    };

    await request('sessions.prompt', { sessionId, directory: pi.project, text: 'Ship it' });
    await vi.waitFor(() => expect(received.map((item) => item.payload.event)).toEqual(['input_needed', 'completion']));
    expect(received[0].headers.authorization).toBe('Bearer e2e-token');
    expect(received[0].payload).toMatchObject({
      source: 'pichamber',
      event: 'input_needed',
      inputKind: 'input',
      sessionId,
      sessionTitle: 'Real Daemon Turn',
      directory: pi.project,
      url: `https://pichamber.example/?session=${encodeURIComponent(sessionId)}`,
    });
    expect(received[1].payload).toMatchObject({
      source: 'pichamber',
      event: 'completion',
      sessionId,
      sessionTitle: 'Real Daemon Turn',
      directory: pi.project,
      url: `https://pichamber.example/?session=${encodeURIComponent(sessionId)}`,
    });
  });
});
