import express from 'express';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test, vi } from 'vitest';

import { afterTest, request, serve } from '../http.test-kit.js';
import { measurePluginImpact } from './impact.js';
import { parsePluginPackage } from './manifest.js';
import { loadBundledPlugins } from './registry.js';
import { registerPluginRoutes } from './routes.js';
import { createPluginService } from './service.js';
import { createPluginStore, MAX_SESSIONS_PER_PLUGIN } from './store.js';

const tempFolder = async () => {
  const folder = await mkdtemp(join(tmpdir(), 'pichamber-plugins-'));
  afterTest(() => rm(folder, { recursive: true, force: true }));
  return folder;
};

const MODE = {
  type: 'enum',
  scope: 'project',
  default: 'a',
  label: 'Mode',
  options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }],
};
const CONTROL = { id: 'demo', kind: 'toggle', state: 'on', label: 'Demo', icon: 'artboard', description: 'Toggle it' };

/** `demo`: a composer toggle (`on`), a global value (`loud`), and a project value (`mode`). */
const demoPackage = (pichamber = {}, extra = {}) => ({
  name: 'demo-package',
  version: '1.2.3',
  pi: { extensions: ['./extension.js'] },
  ...extra,
  pichamber: {
    apiVersion: 1,
    id: 'demo',
    name: 'Demo',
    description: 'A demo plugin.',
    icon: 'artboard',
    state: {
      on: { type: 'boolean', scope: 'global', default: true, label: 'On' },
      loud: { type: 'boolean', scope: 'global', default: false, label: 'Loud' },
      mode: MODE,
    },
    contributes: { controls: [CONTROL], settings: ['mode'], ui: 'demo' },
    ...pichamber,
  },
});

const writePlugins = async (packages, listed = Object.keys(packages)) => {
  const root = await tempFolder();
  for (const [folder, packageJson] of Object.entries(packages)) {
    await mkdir(join(root, folder));
    await writeFile(join(root, folder, 'extension.js'), 'export default function () {}');
    await writeFile(join(root, folder, 'package.json'), JSON.stringify(packageJson));
  }
  await writeFile(join(root, 'registry.json'), JSON.stringify({ version: 1, plugins: listed }));
  return root;
};

/** The plugin routes on a temp settings file, with the `demo` plugin or the bundled ones. */
const startPlugins = async ({ bundled = false, stored } = {}) => {
  const file = join(await tempFolder(), 'pi', 'plugins.json');
  if (stored !== undefined) {
    await mkdir(dirname(file));
    await writeFile(file, typeof stored === 'string' ? stored : JSON.stringify({ version: 1, ...stored }));
  }
  const pluginsDir = bundled ? undefined : await writePlugins({ demo: demoPackage() });
  const service = createPluginService({
    store: createPluginStore({ file }),
    loadPlugins: () => loadBundledPlugins({ pluginsDir }),
  });
  const onChange = vi.fn();
  const app = express();
  app.use(express.json());
  registerPluginRoutes(app, { service, onChange });
  const base = `${await serve(app)}/api/pi/plugins`;
  const call = async (method, path, body) => {
    const { status, body: answer } = await request(`${base}${path}`, { method, body });
    return { status, body: answer };
  };
  return {
    file,
    service,
    onChange,
    put: (path, body) => call('PUT', path, body),
    get: (path = '') => call('GET', path),
    stateFor: async (directory) => (await call('GET', `?directory=${directory}`)).body.plugins[0].state,
    saved: async () => JSON.parse(await readFile(file, 'utf8')),
  };
};

const refused = (status, code) => ({ status, body: { error: { code } } });
const BAD_REQUEST = refused(400, 'INVALID_PLUGIN_REQUEST');

test('the bundled plugins are listed, off, with defaults and measured impact', async () => {
  const { get, service } = await startPlugins({ bundled: true });
  const { status, body } = await get();
  expect(status).toBe(200);
  const tool = (name) => ({ name, exposure: 'direct', tokens: expect.any(Number) });
  expect(body.plugins).toMatchObject([
    {
      id: 'visuals',
      bundled: true,
      enabled: false,
      state: { allowNetwork: false },
      contributes: { composerToggles: [], settings: ['allowNetwork'], ui: 'visuals' },
      impact: { tools: [tool('render_html'), tool('render_choices')], hooks: [], commands: [] },
    },
    {
      id: 'subagents',
      bundled: true,
      enabled: false,
      state: { on: true },
      contributes: { composerToggles: [{ id: 'subagents', state: 'on' }], settings: [], ui: 'subagents' },
      impact: { tools: [tool('subagent')], hooks: [], commands: [] },
    },
  ]);
  // Their descriptions are sent with every prompt, so they stay short.
  expect(body.plugins[0].impact.tools[0].tokens).toBeLessThan(330);
  expect(body.plugins[0].impact.tools[1].tokens).toBeLessThan(400);
  for (const hidden of ['entry', 'packageDir', 'impactError']) expect(body.plugins[0]).not.toHaveProperty(hidden);
  expect(await service.bundledPackageNames()).toEqual(['@pi-chamber/plugin-visuals', '@pi-chamber/plugin-subagents']);
});

test('settings are saved, resolved per project, and announced after each change', async () => {
  const { put, get, stateFor, saved, onChange } = await startPlugins();
  expect((await get()).body.plugins[0]).toMatchObject({ enabled: false, state: { on: true, loud: false, mode: 'a' } });

  expect(await put('/demo', { enabled: true })).toMatchObject({ status: 200, body: { id: 'demo', enabled: true } });
  expect(await put('/demo/state', { key: 'loud', value: true })).toMatchObject({ status: 200, body: { state: { loud: true } } });
  expect(await put('/demo/state', { key: 'mode', value: 'b', directory: '/work/project/' }))
    .toMatchObject({ status: 200, body: { state: { mode: 'b' } } });
  expect(onChange).toHaveBeenCalledTimes(3);

  expect(await stateFor('/work/project')).toEqual({ on: true, loud: true, mode: 'b' });
  expect(await stateFor('/work/other')).toEqual({ on: true, loud: true, mode: 'a' });
  expect(await stateFor('')).toEqual({ on: true, loud: true, mode: 'a' });
  expect(await saved()).toEqual({
    version: 1,
    enabled: { demo: true },
    state: { demo: { global: { loud: true }, projects: { '/work/project': { mode: 'b' } }, sessions: {} } },
  });
});

test('a composer switch belongs to one session and leaves the settings alone', async () => {
  const { put, get, service, onChange } = await startPlugins();
  const overrides = async (session) => (await get(`/sessions/${session}`)).body.overrides;
  expect(await get('/sessions/s-1')).toEqual({ status: 200, body: { sessionId: 's-1', overrides: {} } });
  expect(await put('/demo/sessions/s-1', { key: 'on', value: false }))
    .toEqual({ status: 200, body: { id: 'demo', sessionId: 's-1', overrides: { on: false } } });
  await put('/demo/sessions/s-2', { key: 'on', value: false });
  expect([await overrides('s-1'), await overrides('s-3')]).toEqual([{ demo: { on: false } }, {}]);
  expect((await get()).body.plugins[0].state.on).toBe(true);

  // `null` follows the settings again; a deleted session is forgotten.
  expect(await put('/demo/sessions/s-1', { key: 'on', value: null })).toMatchObject({ status: 200, body: { overrides: {} } });
  expect(await overrides('s-1')).toEqual({});
  expect(onChange).toHaveBeenCalledTimes(3);
  expect([await service.forgetSession('s-2'), await service.forgetSession('s-2')]).toEqual([true, false]);
  expect(await overrides('s-2')).toEqual({});
});

test.each([
  ['an unknown plugin', '/missing', { enabled: true }, refused(404, 'PLUGIN_NOT_FOUND')],
  ['an unknown plugin for a session', '/missing/sessions/s-1', { key: 'on', value: false }, refused(404, 'PLUGIN_NOT_FOUND')],
  ['enabled as text', '/demo', { enabled: 'yes' }],
  ['a value of another type', '/demo/state', { key: 'loud', value: 'true' }],
  ['a value that is no switch or choice', '/demo/state', { key: 'loud', value: 1 }],
  ['an unknown key', '/demo/state', { key: 'missing', value: true }],
  ['an unknown choice', '/demo/state', { key: 'mode', value: 'z', directory: '/p' }],
  ['a project value without a project', '/demo/state', { key: 'mode', value: 'b' }],
  ['a relative project', '/demo/state', { key: 'mode', value: 'b', directory: 'relative' }],
  ['a composer switch set for every session', '/demo/state', { key: 'on', value: false }],
  ['a session value no composer switch sets', '/demo/sessions/s-1', { key: 'loud', value: true }],
  ['a session value of another type', '/demo/sessions/s-1', { key: 'on', value: 'yes' }],
  ['a session change without a value', '/demo/sessions/s-1', { key: 'on' }],
  ['a session id with a space', '/demo/sessions/a%20b', { key: 'on', value: false }],
  ['a session id with a path', '/demo/sessions/..%2Fx', { key: 'on', value: false }],
  ['a session id that is an object member', '/demo/sessions/constructor', { key: 'on', value: false }],
  ['a session id that is too long', `/demo/sessions/${'x'.repeat(257)}`, { key: 'on', value: false }],
])('a change is refused for %s', async (_case, path, body, answer = BAD_REQUEST) => {
  const { put, saved, onChange } = await startPlugins();
  expect(await put(path, body)).toEqual(answer);
  expect(onChange).not.toHaveBeenCalled();
  await expect(saved()).rejects.toMatchObject({ code: 'ENOENT' });
});

test.each(['?directory=relative', '?directory=/a&directory=/b', '/sessions/a%20b'])('reading %s is refused', async (path) => {
  const { get } = await startPlugins();
  expect(await get(path)).toEqual(BAD_REQUEST);
});

test.each([
  '{not json',
  '[]',
  '{"version":2}',
  '{"version":1,"enabled":{"demo":"yes"}}',
  '{"version":1,"state":{"demo":{"global":{"on":1}}}}',
  '{"version":1,"state":{"demo":{"sessions":{"../x":{"on":true}}}}}',
])('an unreadable settings file is reported and never overwritten: %s', async (stored) => {
  const { put, get, file, onChange } = await startPlugins({ stored });
  expect(await get()).toEqual(refused(500, 'PLUGINS_UNREADABLE'));
  expect(await put('/demo', { enabled: true })).toEqual(refused(500, 'PLUGINS_UNREADABLE'));
  expect(await readFile(file, 'utf8')).toBe(stored);
  expect(onChange).not.toHaveBeenCalled();
});

test('stored values the plugin no longer accepts are ignored, and unknown plugins keep theirs', async () => {
  const { put, get, stateFor, saved } = await startPlugins({
    stored: {
      enabled: { retired: true },
      // Wrong type, wrong scope, a removed choice, and a composer switch an older build stored for every session.
      state: {
        demo: {
          global: { loud: 'maybe', mode: 'b', on: false },
          projects: { '/p': { mode: 'gone', loud: true, on: false } },
          sessions: { s: { on: 'maybe', mode: 'b' } },
        },
      },
    },
  });
  expect(await stateFor('/p')).toEqual({ on: true, loud: false, mode: 'a' });
  expect((await get('/sessions/s')).body.overrides).toEqual({});
  await put('/demo/state', { key: 'loud', value: true });
  expect((await saved()).enabled.retired).toBe(true);
});

test('two servers sharing the settings file never drop each other\'s change', async () => {
  const { file, service, saved } = await startPlugins();
  const pluginsDir = await writePlugins({ demo: demoPackage() });
  const other = createPluginService({ store: createPluginStore({ file }), loadPlugins: () => loadBundledPlugins({ pluginsDir }) });
  await Promise.all([
    service.setEnabled('demo', true),
    other.setState('demo', { key: 'loud', value: true }),
    service.setState('demo', { key: 'mode', value: 'b', directory: '/a' }),
    other.setState('demo', { key: 'mode', value: 'b', directory: '/b' }),
  ]);
  expect(await saved()).toMatchObject({
    enabled: { demo: true },
    state: { demo: { global: { loud: true }, projects: { '/a': { mode: 'b' }, '/b': { mode: 'b' } } } },
  });
});

test('past the cap the least recently set sessions are forgotten', async () => {
  const sessions = Object.fromEntries(Array.from({ length: MAX_SESSIONS_PER_PLUGIN }, (_, index) => [`s${index}`, { on: false }]));
  const { put, saved } = await startPlugins({ stored: { state: { demo: { sessions } } } });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  afterTest(() => warn.mockRestore());
  // Setting s0 again makes s1 the oldest.
  await put('/demo/sessions/s0', { key: 'on', value: true });
  await put('/demo/sessions/new', { key: 'on', value: false });
  const ids = Object.keys((await saved()).state.demo.sessions);
  expect(ids).toHaveLength(MAX_SESSIONS_PER_PLUGIN);
  expect(ids).not.toContain('s1');
  expect(ids.slice(-2)).toEqual(['s0', 'new']);
  expect(warn).toHaveBeenCalledTimes(1);
});

test('the daemon gets enabled plugins only, and a sandboxed one no other project\'s folder', async () => {
  const { service } = await startPlugins();
  await service.setSessionState('demo', 's-1', { key: 'on', value: false });
  for (const directory of ['/work/night', '/work/night/app', '/work/nightly', '/work/other', '/data/worktree/abc/feature']) {
    await service.setState('demo', { key: 'mode', value: 'b', directory });
  }
  await service.setState('demo', { key: 'mode', value: 'a', directory: '/work/default' });
  expect(await service.daemonConfig()).toEqual({ plugins: [] });

  await service.setEnabled('demo', true);
  const projects = (...folders) => Object.fromEntries(folders.map((folder) => [folder, { mode: 'b' }]));
  expect(await service.daemonConfig({ roots: ['/work/night', '/data/worktree/abc'] })).toEqual({
    plugins: [{
      id: 'demo',
      entry: expect.stringMatching(/demo[\\/]extension\.js$/),
      replaceable: false,
      state: {
        global: { on: true, loud: false, mode: 'a' },
        projects: projects('/work/night', '/work/night/app', '/data/worktree/abc/feature'),
        sessions: { 's-1': { on: false } },
      },
    }],
  });
  const foldersFor = async (scope) => (await service.daemonConfig(scope)).plugins[0].state.projects;
  expect(await foldersFor({ roots: [] })).toEqual({});
  expect(await foldersFor())
    .toEqual(projects('/work/night', '/work/night/app', '/work/nightly', '/work/other', '/data/worktree/abc/feature'));
});

test('an invalid bundled plugin is skipped without blocking the others', async () => {
  const pluginsDir = await writePlugins({
    demo: demoPackage(),
    'on-by-default': demoPackage({ id: 'on-by-default', defaultEnabled: true }),
    mismatch: demoPackage({ id: 'other' }),
    linked: demoPackage({ id: 'linked' }),
  }, ['demo', 'on-by-default', 'mismatch', 'missing', '../escape', 'outside', 'linked', 'demo']);
  // A folder and an entry that leave the plugins folder through a link.
  const outside = await writePlugins({ outside: demoPackage({ id: 'outside' }) });
  await symlink(join(outside, 'outside'), join(pluginsDir, 'outside'));
  await rm(join(pluginsDir, 'linked', 'extension.js'));
  await symlink(join(outside, 'outside', 'extension.js'), join(pluginsDir, 'linked', 'extension.js'));

  const logger = { warn: vi.fn() };
  expect([...(await loadBundledPlugins({ pluginsDir, logger })).keys()]).toEqual(['demo']);
  expect(logger.warn.mock.calls.map(([line]) => line.replace(/^\[plugins\] skipped bundled plugin /, ''))).toEqual([
    'on-by-default: a bundled plugin must ship disabled',
    'mismatch: pichamber.id does not match its registry entry',
    expect.stringMatching(/^missing: ENOENT/),
    '../escape: listed id is invalid',
    'outside: plugin folder leaves the plugins folder',
    'linked: pi.extensions[0] leaves the package',
    'demo: listed twice',
  ]);
});

test.each(['{', '{"version":2,"plugins":[]}', '{"version":1}'])('a broken plugin list is an error, not "no plugins": %s', async (list) => {
  const pluginsDir = await tempFolder();
  await writeFile(join(pluginsDir, 'registry.json'), list);
  await expect(loadBundledPlugins({ pluginsDir })).rejects.toMatchObject({ code: 'PLUGINS_UNREADABLE' });
});

const packageDir = '/plugins/demo';

test('a plugin package is normalized', () => {
  const packageJson = demoPackage({ replaceable: true, defaultEnabled: true }, {
    keywords: ['pi-package', 'PiChamber', 'Chart', 'chart', '', 7, 'x'.repeat(41), 'diagram'],
  });
  expect(parsePluginPackage(packageJson, { packageDir })).toMatchObject({
    id: 'demo',
    name: 'Demo',
    version: '1.2.3',
    packageName: 'demo-package',
    keywords: ['chart', 'diagram'],
    bundled: false,
    defaultEnabled: true,
    replaceable: true,
    entry: '/plugins/demo/extension.js',
    contributes: {
      composerToggles: [{ id: 'demo', state: 'on', label: 'Demo', icon: 'artboard', description: 'Toggle it' }],
      settings: ['mode'],
      ui: 'demo',
    },
  });
});

const withState = (field) => demoPackage({ state: { value: field }, contributes: undefined });
const switchField = { type: 'boolean', scope: 'global', default: true, label: 'x' };
const withControls = (...controls) => demoPackage({ contributes: { controls } });

test.each([
  ['pichamber block is missing', { version: '1.0.0' }],
  ['pichamber.apiVersion is unsupported', demoPackage({ apiVersion: 2 })],
  ['pichamber.id is invalid', demoPackage({ id: 'Bad_Id' })],
  ['pichamber.id is invalid', demoPackage({ id: 'a'.repeat(41) })],
  ['pichamber.icon is invalid', demoPackage({ icon: 'not an icon' })],
  ['pichamber.name is invalid', demoPackage({ name: '' })],
  ['pichamber.description is invalid', demoPackage({ description: 'x'.repeat(241) })],
  ['pichamber.defaultEnabled is invalid', demoPackage({ defaultEnabled: 'yes' })],
  ['pichamber.replaceable is invalid', demoPackage({ replaceable: 'yes' })],
  ['version is invalid', demoPackage({}, { version: 'latest' })],
  ['state.value.type is invalid', withState({ ...switchField, type: 'number' })],
  ['state.value.scope is invalid', withState({ ...switchField, scope: 'session' })],
  ['state.value.default is invalid', withState({ ...switchField, default: 'yes' })],
  ['state.value.options is only for enum values', withState({ ...switchField, options: MODE.options })],
  ['state.value.default is invalid', withState({ ...MODE, default: 'z' })],
  ['state.value.options is invalid', withState({ ...MODE, options: [] })],
  ['state.value.options repeats a', withState({ ...MODE, options: [MODE.options[0], MODE.options[0]] })],
  ['state key constructor is invalid', demoPackage({ state: { constructor: switchField } })],
  ['contributes.controls[0].state must name a boolean state value', withControls({ ...CONTROL, state: 'mode' })],
  ['contributes.controls[0].kind must be toggle', withControls({ ...CONTROL, kind: undefined })],
  ['contributes.controls[1].id repeats', withControls(CONTROL, CONTROL)],
  ['contributes.settings names an unknown state value', demoPackage({ contributes: { settings: ['missing'] } })],
  ['contributes.settings repeats mode', demoPackage({ contributes: { settings: ['mode', 'mode'] } })],
  ['contributes.settings lists on, which a composer control sets', demoPackage({ contributes: { controls: [CONTROL], settings: ['on'] } })],
  ['pi.extensions is missing', demoPackage({}, { pi: {} })],
  ['pi.extensions[0] leaves the package', demoPackage({}, { pi: { extensions: ['../other/extension.js'] } })],
  ['pi.extensions[0] is invalid', demoPackage({}, { pi: { extensions: ['/abs/extension.js'] } })],
  ['pi.extensions[0] must be a JavaScript module', demoPackage({}, { pi: { extensions: ['./extension.ts'] } })],
])('a plugin package is rejected: %s', (reason, packageJson) => {
  expect(() => parsePluginPackage(packageJson, { packageDir })).toThrow(expect.objectContaining({ code: 'INVALID_PLUGIN_MANIFEST', message: reason }));
});

const measure = async (source, options) => {
  const entry = join(await tempFolder(), 'extension.js');
  await writeFile(entry, source);
  return measurePluginImpact({ ...parsePluginPackage(demoPackage(), { packageDir }), entry }, options);
};

test('impact counts tools, prompt-affecting hooks and commands', async () => {
  const { impact } = await measure(`
    export default function (pi, pichamber) {
      if (pichamber.state().on !== true) throw new Error('defaults missing');
      pi.registerTool({ name: 'direct', description: 'Does a.', parameters: { type: 'object' } });
      pi.registerTool({ name: 'later', description: 'Does b.', parameters: { type: 'object' }, exposure: 'deferred' });
      pi.on('context', () => {});
      pi.on('before_agent_start', () => {});
      pi.on('session_start', () => {});
      pi.registerCommand('demo', { handler: () => {} });
      pi.registerMessageRenderer('x', () => null);
      pi.getActiveTools().includes('direct');
    }
  `);
  expect(impact).toEqual({
    // A quarter of the declaration's 72 and 71 characters of JSON.
    tools: [{ name: 'direct', exposure: 'direct', tokens: 18 }, { name: 'later', exposure: 'deferred', tokens: 18 }],
    hooks: ['before_agent_start', 'context'],
    commands: ['demo'],
  });
});

test.each([
  ['throws', 'export default function () { throw new Error("boom"); }', 'boom'],
  ['has nothing to run', 'export const x = 1;', 'the agent half has no default export'],
  ['never finishes loading', 'export default function () { return new Promise(() => {}); }', 'measurement timed out'],
])('impact is unknown for a plugin that %s', async (_case, source, impactError) => {
  expect(await measure(source, { timeoutMs: 100 })).toEqual({ impact: null, impactError });
});
