import { beforeEach, describe, expect, test, vi } from 'vitest';

import { afterTest } from '../http.test-kit.js';
import { createPiDaemonPool } from '../pi/session-daemon/daemon-pool.js';
import { createPiNotificationWatcher } from './pi-notification-watcher.js';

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

const startWatcher = async ({ settings = {}, notify } = {}) => {
  const daemon = createDaemon('epoch-main');
  const pool = createPiDaemonPool({ getMainRuntime: () => daemon });
  const seen = [];
  const watcher = createPiNotificationWatcher({
    daemonPool: pool,
    uiSettingsStore: { read: async () => ({ nativeNotificationsEnabled: true, ...settings }) },
    notify: notify ?? (async (payload) => { seen.push(payload); }),
    retryMs: 1,
    notifyTimeoutMs: 20,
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
