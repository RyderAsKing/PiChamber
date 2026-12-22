import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createPluginHost } from './plugin-host.js';

const INVALID = { code: 'INVALID_ARGUMENT' };
let root;
let warnings;
let host;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pc-plugins-'));
  warnings = [];
  host = createPluginHost({ pluginsRoot: join(root, 'plugins'), logger: { warn: (text) => warnings.push(text) } });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  delete globalThis.pluginHostTest;
});

/** Write a plugin's module and give its entry in a configuration. */
const plugin = async (id, { source = 'export default () => {};', folder = 'plugins', state = {}, ...fields } = {}) => {
  const entry = join(root, folder, id, 'extension.js');
  await mkdir(join(root, folder, id), { recursive: true });
  await writeFile(entry, source);
  return { id, entry, state, ...fields };
};

/** A plugin that hands its Pi and its handle to the test. */
const OPEN_PLUGIN = 'export default (pi, handle) => globalThis.pluginHostTest(pi, handle);';

/** What Pi gives an extension, with every registration written down. */
const fakePi = () => {
  const calls = [];
  const shutdown = [];
  return {
    calls,
    on: (event, handler) => { if (event === 'session_shutdown') shutdown.push(handler); },
    registerTool: (tool) => { calls.push(['tool', tool.name]); return 'registered'; },
    registerCommand: (name) => calls.push(['command', name]),
    registerFlag: (name) => calls.push(['flag', name]),
    shutDown: () => shutdown.forEach((handler) => handler()),
  };
};

/** Start every plugin in a new Pi, as opening a session does. */
const startPi = async () => {
  const pi = fakePi();
  const given = {};
  globalThis.pluginHostTest = (api, handle) => Object.assign(given, { api, handle });
  for (const { factory } of host.extensionFactories()) await factory(pi);
  return { ...pi, ...given };
};

describe('the daemon\'s plugins', () => {
  it('are none until the server configures them, and restart Pi only when the set changes', async () => {
    expect(host.extensionFactories()).toEqual([]);
    const [a, b] = [await plugin('a', { replaceable: true }), await plugin('b')];
    const steps = [[[], false], [[a], true], [[{ ...a, state: { global: { on: false } } }], false], [[a, b], true], [[b], true], [[], true]];
    for (const [plugins, enabledChanged] of steps) {
      expect(await host.configure({ plugins })).toEqual({ enabledChanged, plugins: plugins.map(({ id }) => ({ id, loaded: true })) });
      expect(host.extensionFactories().map(({ name, replaceable }) => [name, replaceable])).toEqual(plugins.map(({ id }) => [`pichamber:${id}`, id === 'a']));
      expect(host.configuredIds()).toEqual(plugins.map(({ id }) => id));
    }
  });

  it('read their state per session, then project, then globally, and hear when it changes', async () => {
    const state = { global: { on: true, mode: 'a' }, projects: { '/repo': { mode: 'b' } }, sessions: { chat: { on: false } } };
    const demo = await plugin('demo', { source: OPEN_PLUGIN, state });
    await host.configure({ plugins: [demo] });
    const { handle, shutDown } = await startPi();
    expect(handle.id).toBe('demo');
    expect(handle.state()).toEqual({ on: true, mode: 'a' });
    expect(handle.state('/repo/')).toEqual({ on: true, mode: 'b' });
    expect(handle.state('/repo', 'chat')).toEqual({ on: false, mode: 'b' });
    expect(handle.state('/other', 'chat')).toEqual({ on: false, mode: 'a' });

    const heard = [];
    handle.onStateChange(() => { throw new Error('a broken listener'); });
    handle.onStateChange(() => heard.push(handle.state(undefined, 'chat').on));
    const change = (sessions) => host.configure({ plugins: [{ ...demo, state: { ...state, sessions } }] });
    await change(state.sessions);
    expect(heard).toEqual([]);
    await change({ chat: { on: true } });
    expect(heard).toEqual([true]);
    shutDown();
    await change({});
    expect(heard).toEqual([true]);
  });

  it('are known by what they register, until they are taken out', async () => {
    const demo = await plugin('demo', { source: OPEN_PLUGIN });
    const quiet = await plugin('quiet');
    await host.configure({ plugins: [demo, quiet] });
    const { api, calls } = await startPi();
    expect(api.registerTool({ name: 'draw' })).toBe('registered');
    api.registerCommand('draw-again', {});
    api.registerFlag('draw-flag', {});
    expect(calls).toEqual([['tool', 'draw'], ['command', 'draw-again'], ['flag', 'draw-flag']]);
    expect([...host.registeredNames()]).toEqual([['demo', ['tool:draw', 'command:draw-again', 'flag:draw-flag']]]);
    await host.configure({ plugins: [quiet] });
    expect(host.registeredNames().size).toBe(0);
  });

  it('load only from the plugins folder, and one that fails leaves the others alone', async () => {
    const plugins = [
      await plugin('broken', { source: 'export default (' }),
      await plugin('no-default', { source: 'export const x = 1;' }),
      await plugin('outside', { folder: 'elsewhere' }),
      await plugin('good'),
    ];
    const failed = { loaded: false, error: 'The plugin could not be loaded.' };
    expect((await host.configure({ plugins })).plugins).toEqual([
      { id: 'broken', ...failed }, { id: 'no-default', ...failed }, { id: 'outside', ...failed }, { id: 'good', loaded: true },
    ]);
    expect(host.configuredIds()).toEqual(['good']);
    expect(warnings).toHaveLength(3);
  });

  it.each([
    undefined,
    {},
    { plugins: [{ id: 'Bad', entry: '/x.js' }] },
    { plugins: [{ id: 'a', entry: 'relative.js' }] },
    { plugins: [{ id: 'a', entry: '/x.js' }, { id: 'a', entry: '/y.js' }] },
    { plugins: [{ id: 'a', entry: '/x.js', replaceable: 'yes' }] },
    ...[
      { global: { on: 1 } },
      { projects: { relative: {} } },
      { sessions: { chat: { on: 1 } } },
      { sessions: { ['x'.repeat(257)]: {} } },
      { global: JSON.parse('{ "__proto__": "x" }') },
    ].map((state) => ({ plugins: [{ id: 'a', entry: '/x.js', state }] })),
  ])('refuse a malformed configuration (%#)', async (payload) => {
    await expect(host.configure(payload)).rejects.toMatchObject(INVALID);
  });
});
