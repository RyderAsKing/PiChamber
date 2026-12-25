import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';

import { afterTest } from '../http.test-kit.js';
import { createPiSessionDaemonSupervisor } from '../pi/session-daemon/supervisor.js';
import { combineDaemonReadyHooks, createPluginDaemonSync } from './daemon-sync.js';

/** A sync, and the pushes each made-up daemon process received. */
const startSync = (options = {}) => {
  const pushes = [];
  const logger = { warn: vi.fn() };
  const state = { config: 'first', now: 0, failure: null, hold: null, pushing: false };
  const sync = createPluginDaemonSync({
    buildConfig: async (scope) => ({ config: state.config, ...scope }),
    logger,
    now: () => state.now,
    ...options,
  });
  /** What the supervisor does before each request to the daemon process `streamEpoch`. */
  const ready = (streamEpoch, hook = sync.onDaemonReady) => hook({
    health: { streamEpoch },
    request: async (command, payload) => {
      state.pushing = true;
      await state.hold;
      if (state.failure) throw state.failure;
      pushes.push([streamEpoch, command, payload]);
    },
  });
  return { sync, ready, pushes, logger, state };
};
const push = (epoch, config, scope) => [epoch, 'plugins.configure', { config, ...scope }];

test('each daemon process is configured once, and again after a change', async () => {
  const { sync, ready, pushes, state } = startSync();
  await ready('a');
  await ready('a');
  await ready('b');
  expect(pushes).toEqual([push('a', 'first'), push('b', 'first')]);

  state.config = 'second';
  sync.changed();
  await ready('a');
  await ready('a');
  await ready('b');
  expect(pushes.slice(2)).toEqual([push('a', 'second'), push('b', 'second')]);
});

test('a sandboxed daemon\'s config is built for its own folders, and other config can use its own command', async () => {
  const roots = { roots: ['/work/night'] };
  const plugins = startSync();
  await plugins.ready('sandbox', plugins.sync.onDaemonReadyFor(roots));
  expect(plugins.pushes).toEqual([push('sandbox', 'first', roots)]);
  const titles = startSync({ command: 'titles.configure' });
  await titles.ready('a');
  expect(titles.pushes).toEqual([['a', 'titles.configure', { config: 'first' }]]);
});

test('requests at the same time share a push, and a change made meanwhile lands last', async () => {
  const { sync, ready, pushes, state } = startSync();
  let release;
  state.hold = new Promise((resolve) => { release = resolve; });
  const waiting = [ready('a'), ready('a')];
  await vi.waitFor(() => expect(state.pushing).toBe(true));
  state.config = 'second';
  sync.changed();
  waiting.push(ready('a'));
  release();
  await Promise.all(waiting);
  expect(pushes).toEqual([push('a', 'first'), push('a', 'second')]);
});

test.each([
  ['the daemon refuses it', (failure) => ({ failure })],
  ['the config cannot be built', (failure) => ({ get config() { throw failure; } })],
])('a push that fails because %s is logged and tried again two seconds later', async (_case, broken) => {
  const { ready, pushes, logger, state } = startSync();
  const failure = Object.assign(new Error('down'), { code: 'DAEMON_UNAVAILABLE' });
  Object.defineProperties(state, Object.getOwnPropertyDescriptors(broken(failure)));
  await ready('a');
  state.now = 1_999;
  await ready('a');
  expect(logger.warn.mock.calls).toEqual([['[plugins] could not configure the session daemon: DAEMON_UNAVAILABLE']]);

  state.now = 2_000;
  Object.defineProperties(state, { failure: { value: null }, config: { value: 'first' } });
  await ready('a');
  await ready('a');
  expect(pushes).toEqual([push('a', 'first')]);
});

test('every combined hook runs, even after one throws', async () => {
  const ran = [];
  const hook = combineDaemonReadyHooks(
    async () => { throw new Error('boom'); },
    undefined,
    async ({ health }) => { ran.push(health.streamEpoch); },
  );
  await hook({ health: { streamEpoch: 'a' } });
  expect(ran).toEqual(['a']);
});

test('a real daemon is configured before its first request, after a change, and after a restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pichamber-plugin-sync-'));
  afterTest(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const cwd = join(root, 'project');
  const agentDir = join(root, 'agent');
  await Promise.all([mkdir(cwd), mkdir(agentDir)]);
  const buildConfig = vi.fn(async () => ({ plugins: [] }));
  const sync = createPluginDaemonSync({ buildConfig, refresh: () => supervisor.health(), logger: { warn: vi.fn() } });
  const epochs = [];
  const supervisor = createPiSessionDaemonSupervisor({
    cwd,
    env: {
      ...process.env,
      PI_OFFLINE: '1',
      PICHAMBER_DATA_DIR: join(root, 'data'),
      PICHAMBER_PI_AGENT_DIR: agentDir,
      XDG_RUNTIME_DIR: join(root, 'runtime'),
    },
    // A hook that throws never fails the request it runs before.
    onDaemonReady: async (context) => {
      await sync.onDaemonReady(context);
      epochs.push(context.health.streamEpoch);
      throw new Error('hook failed');
    },
  });
  afterTest(() => supervisor.stop());
  const listSessions = async () => expect(await supervisor.request('sessions.list')).toMatchObject({ sessions: [] });

  await supervisor.start();
  await listSessions();
  await listSessions();
  expect(buildConfig).toHaveBeenCalledTimes(1);

  sync.changed();
  await vi.waitFor(() => expect(buildConfig).toHaveBeenCalledTimes(2));

  const { pid } = JSON.parse(await readFile(supervisor.paths.stateFile, 'utf8'));
  process.kill(pid, 'SIGKILL');
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/), { timeout: 10_000 });
  await listSessions();
  expect(buildConfig).toHaveBeenCalledTimes(3);
  expect(new Set(epochs).size).toBe(2);
}, 30_000);
