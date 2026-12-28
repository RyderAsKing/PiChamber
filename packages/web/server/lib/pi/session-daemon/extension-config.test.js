import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DefaultPackageManager, SettingsManager } from '@earendil-works/pi-coding-agent';

import { createExtensionConfig, displayPackageSource, sanitizeErrorMessage } from './extension-config.js';
import {
  BUILTIN_PATH_PREFIX,
  getProjectOverrideState,
  getResourceItemKey,
  setGlobalResourceEnabled,
  setProjectResourceOverride,
} from './extension-overrides.js';

// Expected settings follow Pi's documented filter rules (docs/settings.md
// "Resources", docs/packages.md) and its `pi config` screen
// (modes/interactive/components/config-selector.js in the SDK): a global
// toggle replaces every `!`/`+`/`-` entry for the resource with one `+`/`-`
// entry, a project override names an inherited file by absolute path, and a
// project's override of a package is an `autoload: false` entry.

const AGENT = '/agent';
const CWD = '/work';
const roots = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const makeRoot = async (files) => {
  const root = await mkdtemp(join(tmpdir(), 'pichamber-extension-config-'));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
};

const SETTERS = { extensions: 'ExtensionPaths', packages: 'Packages' };

/** Pi's settings manager over two plain objects. */
const fakeSettings = ({ global = {}, project = {} }) => {
  const state = structuredClone({ global, project });
  const settings = {
    state,
    getGlobalSettings: () => structuredClone(state.global),
    getProjectSettings: () => structuredClone(state.project),
  };
  for (const [key, name] of Object.entries(SETTERS)) {
    settings[`set${name}`] = (value) => { state.global[key] = structuredClone(value); };
    settings[`setProject${name}`] = (value) => { state.project[key] = structuredClone(value); };
  }
  return settings;
};

const extension = (path, metadata) => ({ path, enabled: true, resourceType: 'extensions', metadata: { scope: 'user', origin: 'top-level', ...metadata } });
const userFile = extension(`${AGENT}/extensions/foo.ts`, { source: 'auto', baseDir: AGENT });
const projectFile = extension(`${CWD}/.pi/extensions/bar.ts`, { source: 'auto', scope: 'project', baseDir: `${CWD}/.pi` });
const builtin = extension('builtin:mcp', { source: 'builtin' });
const packaged = (source, baseDir, scope = 'user') => extension(`${baseDir}/extensions/a.ts`, { source, scope, origin: 'package', baseDir, packageRoot: baseDir });
const userPackage = packaged('npm:foo', `${AGENT}/npm/node_modules/foo`);
const projectPackage = packaged('npm:baz', `${CWD}/.pi/npm/node_modules/baz`, 'project');

describe('settings Pi reads back', () => {
  // [case, item, global settings before, settings once off, settings once on again]
  it.each([
    ['a file, replacing every entry for it', userFile,
      { extensions: ['!extensions/foo.ts', 'other.ts', '+extensions/foo.ts', 'extensions/foo.ts'] },
      { extensions: ['other.ts', '-extensions/foo.ts'] },
      { extensions: ['other.ts', '+extensions/foo.ts'] }],
    ['a listed file without a base folder', extension(`${AGENT}/tools/x.ts`, { source: 'local' }),
      {}, { extensions: ['-tools/x.ts'] }, { extensions: ['+tools/x.ts'] }],
    ['a built-in', builtin,
      { extensions: ['other.ts'] }, { extensions: ['other.ts', '-builtin:mcp'] }, { extensions: ['other.ts', '+builtin:mcp'] }],
    ['a package listed by name', userPackage,
      { packages: ['npm:other', 'npm:foo'] },
      { packages: ['npm:other', { source: 'npm:foo', extensions: ['-extensions/a.ts'] }] },
      { packages: ['npm:other', { source: 'npm:foo', extensions: ['+extensions/a.ts'] }] }],
    ['a package with other filters', userPackage,
      { packages: [{ source: 'npm:foo', skills: ['x'], extensions: ['!extensions/a.ts', 'extensions/b.ts'] }] },
      { packages: [{ source: 'npm:foo', skills: ['x'], extensions: ['extensions/b.ts', '-extensions/a.ts'] }] },
      { packages: [{ source: 'npm:foo', skills: ['x'], extensions: ['extensions/b.ts', '+extensions/a.ts'] }] }],
  ])('turns off and on again for everyone: %s', (_name, item, before, off, on) => {
    const settingsManager = fakeSettings({ global: before });
    const ctx = { settingsManager, cwd: CWD, agentDir: AGENT, inheritedEnabledByKey: new Map() };
    expect(setGlobalResourceEnabled(ctx, item, false)).toBe(true);
    expect(settingsManager.state).toEqual({ global: off, project: {} });
    setGlobalResourceEnabled(ctx, item, true);
    expect(settingsManager.state).toEqual({ global: on, project: {} });
  });

  it.each([['a package that is gone', userPackage], ['a project\'s own extension', projectFile]])('writes no global setting for %s', (_name, item) => {
    const settingsManager = fakeSettings({ global: { packages: [] } });
    expect(setGlobalResourceEnabled({ settingsManager, cwd: CWD, agentDir: AGENT }, item, false)).toBe(false);
    expect(settingsManager.state).toEqual({ global: { packages: [] }, project: {} });
  });

  // [case, item, project settings before, settings with an override of `sign`, settings after inherit, how those read]
  it.each([
    ['a user\'s file, by absolute path', userFile, { extensions: ['keep.ts'] },
      (sign) => ({ extensions: ['keep.ts', userFile.path, `${sign}${userFile.path}`] }), { extensions: ['keep.ts'] }],
    ['the project\'s own file, keeping its plain entry', projectFile, { extensions: ['extensions/bar.ts'] },
      (sign) => ({ extensions: ['extensions/bar.ts', `${sign}extensions/bar.ts`] }), { extensions: ['extensions/bar.ts'] }, 'load'],
    ['a built-in', builtin, {}, (sign) => ({ extensions: [`${sign}builtin:mcp`] }), { extensions: [] }],
    ['a user\'s package', userPackage, { packages: ['npm:keep'] },
      (sign) => ({ packages: ['npm:keep', { source: 'npm:foo', autoload: false, extensions: [`${sign}extensions/a.ts`] }] }), { packages: ['npm:keep'] }],
    ['a user\'s local package, relative to .pi', packaged('../pkgs/demo', '/pkgs/demo'), {},
      (sign) => ({ packages: [{ source: '../../pkgs/demo', autoload: false, extensions: [`${sign}extensions/a.ts`] }] }), { packages: [] }],
    ['the project\'s own package', projectPackage, { packages: ['npm:baz'] },
      (sign) => ({ packages: [{ source: 'npm:baz', extensions: [`${sign}extensions/a.ts`] }] }), { packages: ['npm:baz'] }],
  ])('overrides in one project, and inherits again: %s', (_name, item, before, overridden, after, readsAs = 'inherit') => {
    const settingsManager = fakeSettings({ project: before });
    const inheritedEnabledByKey = new Map(item.metadata.scope === 'user' ? [[getResourceItemKey(item), true]] : []);
    const ctx = { settingsManager, cwd: CWD, agentDir: AGENT, inheritedEnabledByKey };
    for (const [state, expected, reads] of [['unload', overridden('-'), 'unload'], ['load', overridden('+'), 'load'], ['inherit', after, readsAs]]) {
      setProjectResourceOverride(ctx, item, state);
      expect(settingsManager.state).toEqual({ global: {}, project: expected });
      expect(getProjectOverrideState(ctx, item)).toBe(reads);
    }
  });

  it('writes nothing when a package already inherits', () => {
    const settingsManager = fakeSettings({ project: { packages: ['npm:keep'] } });
    expect(setProjectResourceOverride({ settingsManager, cwd: CWD, agentDir: AGENT }, userPackage, 'inherit')).toBe(false);
    expect(settingsManager.state).toEqual({ global: {}, project: { packages: ['npm:keep'] } });
  });

  it.each([
    ['a pattern relative to the file\'s own folder', userFile, { extensions: ['!extensions/foo.ts'] }, 'unload'],
    ['the last of two entries', userFile, { extensions: [`-${userFile.path}`, `+${userFile.path}`] }, 'load'],
    ['entries for another file', userFile, { extensions: ['b.ts', '-b.ts'] }, 'inherit'],
    ['a package that loads none of its extensions', projectPackage, { packages: [{ source: 'npm:baz', extensions: [] }] }, 'unload'],
    ['an override entry with an empty filter', userPackage, { packages: [{ source: 'npm:foo', autoload: false, extensions: [] }] }, 'inherit'],
  ])('reads a hand-written project setting: %s', (_name, item, project, state) => {
    expect(getProjectOverrideState({ settingsManager: fakeSettings({ project }), cwd: CWD, agentDir: AGENT }, item)).toBe(state);
  });
});

describe('what leaves the server', () => {
  it.each([
    ['https://user:tok3n@github.com/acme/tool.git', 'https://github.com/acme/tool.git'],
    ['git:https://x-access-token:abc@example.com/a/b@v1', 'git:https://example.com/a/b@v1'],
    ['git:git@github.com:acme/tool', 'git:git@github.com:acme/tool'],
    ['npm:pi-btw@0.8.1', 'npm:pi-btw@0.8.1'],
    ['../pkgs/demo-pkg/', 'demo-pkg'],
    ['/home/someone/code/thing', 'thing'],
  ])('shows the package %s as %s', (source, shown) => {
    expect(displayPackageSource(source, AGENT)).toBe(shown);
  });

  it('removes paths and credentials from error text and caps it', () => {
    const message = sanitizeErrorMessage(
      'npm ERR! enoent /srv/agent/npm/package.json while fetching https://u:p@registry.example.com/x (C:\\Users\\me\\npm)',
      // A server may run in the root folder, or without a home folder.
      ['/srv/agent', '/', ''],
    );
    for (const secret of ['/srv', 'u:p@', 'Users']) expect(message).not.toContain(secret);
    expect(message).toContain('https://registry.example.com/x');
    expect(sanitizeErrorMessage('x'.repeat(1000)).length).toBeLessThanOrEqual(300);
  });
});

describe('with the Pi SDK', () => {
  const setup = async ({ packages = [], projectSettings } = {}) => {
    const source = 'export default function () {}\n';
    const root = await makeRoot({
      'agent/extensions/foo.ts': source,
      'agent/extensions/tidy/index.ts': source,
      // `false` as npm makes any npm call fail locally; nothing reaches a registry.
      'agent/settings.json': { npmCommand: ['false'], packages },
      'project/.pi/extensions/bar.ts': source,
      ...(projectSettings && { 'project/.pi/settings.json': projectSettings }),
      'pkgs/demo-pkg/package.json': { name: 'demo-pkg', version: '1.0.0', pi: { extensions: ['./extensions'] } },
      'pkgs/demo-pkg/extensions/alpha.ts': source,
      'pkgs/demo-pkg/extensions/beta.ts': source,
    });
    const [agentDir, cwd] = [join(root, 'agent'), join(root, 'project')];
    const service = createExtensionConfig({ agentDir });
    const [everywhere, inProject] = [{ cwd, trusted: false }, { cwd, directory: cwd, trusted: true }];
    const named = async (target) => Object.fromEntries((await service.list(target)).extensions.map((entry) => [entry.name, entry]));
    const ids = Object.fromEntries(Object.entries(await named(inProject)).map(([name, { id }]) => [name, id]));
    const readSettings = async (folder) => JSON.parse(await readFile(join(folder, 'settings.json'), 'utf8'));
    return { root, agentDir, cwd, service, everywhere, inProject, named, ids, readSettings };
  };

  it('uses the built-in path prefix Pi resolves', async () => {
    const { agentDir, cwd } = await setup();
    const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
    const resolved = await new DefaultPackageManager({ cwd, agentDir, settingsManager, builtinExtensions: ['mcp'] }).resolve(async () => 'skip');
    expect(resolved.extensions.find((entry) => entry.metadata.source === 'builtin')?.path).toBe(`${BUILTIN_PATH_PREFIX}mcp`);
  });

  it('lists everything without installing, showing a path, or showing a credential', async () => {
    const { agentDir, root, service, everywhere } = await setup({
      packages: ['npm:pi-not-installed@1.0.0', 'https://user:s3cret@github.com/acme/tool.git', '../pkgs/demo-pkg'],
    });
    const install = vi.spyOn(DefaultPackageManager.prototype, 'installParsedSource');
    const list = await service.list(everywhere);
    expect(install).not.toHaveBeenCalled();
    expect(existsSync(join(agentDir, 'npm', 'node_modules', 'pi-not-installed'))).toBe(false);
    expect(existsSync(join(agentDir, 'git'))).toBe(false);

    const id = expect.stringMatching(/^[A-Za-z0-9_-]{43}$/);
    const shared = { id, scope: 'user', filtered: false };
    expect(list.project).toEqual({ available: false, trusted: false });
    expect(list.directory).toBeUndefined();
    expect(list.packages).toMatchObject([
      { ...shared, source: 'demo-pkg', kind: 'local', installed: true },
      { ...shared, source: 'https://github.com/acme/tool.git', kind: 'git', installed: false },
      { ...shared, source: 'npm:pi-not-installed@1.0.0', kind: 'npm', installed: false },
    ]);
    expect(list.extensions.map(({ name, group, scope, global, packageId }) => [name, group, scope, global, packageId])).toEqual([
      ['alpha.ts', 'package', 'user', true, list.packages[0].id],
      ['beta.ts', 'package', 'user', true, list.packages[0].id],
      ['foo.ts', 'auto', 'user', true, undefined],
      ['tidy/index.ts', 'auto', 'user', true, undefined],
      ['codemode', 'builtin', 'user', true, undefined],
      ['llama.cpp', 'builtin', 'user', true, undefined],
      ['mcp', 'builtin', 'user', true, undefined],
      ['tool-search', 'builtin', 'user', true, undefined],
    ]);
    expect(list.extensions.map((entry) => entry.id)).toEqual(list.extensions.map(() => id));
    for (const secret of [root, 's3cret']) expect(JSON.stringify(list)).not.toContain(secret);
  });

  it('names what replaced a plugin or a built-in by its row, without its path', async () => {
    const { agentDir, root, service, everywhere, ids } = await setup();
    expect((await service.list(everywhere)).replaced).toBeUndefined();
    const foo = { path: join(agentDir, 'extensions', 'foo.ts'), name: 'foo' };
    const [subagent, page, mcp] = [{ kind: 'tool', name: 'subagent' }, { kind: 'tool', name: 'render_html' }, { kind: 'command', name: 'mcp' }];
    const list = await service.list(everywhere, {
      plugins: [
        { id: 'subagents', registers: subagent, by: foo },
        { id: 'visuals', registers: page, by: { path: join(root, 'elsewhere', 'taker.ts'), name: 'taker' } },
        { id: 'bare' },
      ],
      builtins: [{ path: 'builtin:mcp', registers: mcp, by: foo }, { path: 'builtin:tool-search' }, { path: 'builtin:unlisted' }],
    });
    const by = { id: ids['foo.ts'], name: 'foo.ts' };
    expect(list.replaced).toEqual([
      { kind: 'plugin', id: 'subagents', registers: subagent, by },
      { kind: 'plugin', id: 'visuals', registers: page, by: { name: 'taker' } },
      { kind: 'plugin', id: 'bare' },
      { kind: 'builtin', id: ids.mcp, registers: mcp, by },
      { kind: 'builtin', id: ids['tool-search'] },
    ]);
    expect(JSON.stringify(list)).not.toContain(root);
    expect((await service.list(everywhere, { plugins: [], builtins: [] })).replaced).toEqual([]);
  });

  it('reads a project\'s settings only once it is trusted, keeping one id per extension', async () => {
    const { cwd, service, inProject, named } = await setup({ projectSettings: { extensions: ['-builtin:mcp'] } });
    const untrusted = await service.list({ ...inProject, trusted: false });
    expect(untrusted).toMatchObject({ directory: cwd, project: { available: true, trusted: false } });
    expect(untrusted.extensions.some((entry) => entry.project || entry.name === 'bar.ts')).toBe(false);
    const trusted = await named(inProject);
    for (const { id, name } of untrusted.extensions) {
      const own = name === 'mcp' ? { state: 'unload', enabled: false } : { state: 'inherit', enabled: true };
      expect(trusted[name]).toMatchObject({ id, global: true, project: { ...own, inherited: true } });
    }
    expect(trusted['bar.ts']).toMatchObject({ group: 'auto', scope: 'project', project: { state: 'inherit', inherited: true, enabled: true } });
    expect(trusted['bar.ts'].global).toBeUndefined();
  });

  it('turns extensions off and on for everyone', async () => {
    const { agentDir, service, everywhere, named, ids, readSettings } = await setup({ packages: ['../pkgs/demo-pkg'] });
    for (const name of ['foo.ts', 'mcp', 'alpha.ts']) await service.set(everywhere, { id: ids[name], scope: 'global', enabled: false });
    expect(await readSettings(agentDir)).toMatchObject({
      extensions: ['-extensions/foo.ts', '-builtin:mcp'],
      packages: [{ source: '../pkgs/demo-pkg', extensions: ['-extensions/alpha.ts'] }],
    });
    expect(await named(everywhere)).toMatchObject({ 'foo.ts': { global: false }, mcp: { global: false }, 'alpha.ts': { global: false }, 'beta.ts': { global: true } });
    expect((await service.list(everywhere)).packages[0].filtered).toBe(true);
    await service.set(everywhere, { id: ids['foo.ts'], scope: 'global', enabled: true });
    expect((await named(everywhere))['foo.ts'].global).toBe(true);
  });

  it('overrides extensions in one project, leaving everyone else\'s settings alone', async () => {
    const { agentDir, cwd, service, inProject, named, ids, readSettings } = await setup({ packages: ['../pkgs/demo-pkg'] });
    const before = await readSettings(agentDir);
    const overridden = ['foo.ts', 'tool-search', 'beta.ts', 'bar.ts'];
    const setAll = async (state) => {
      for (const name of overridden) await service.set(inProject, { id: ids[name], scope: 'project', state });
      const list = await named(inProject);
      return overridden.map((name) => list[name].project);
    };
    expect(await setAll('unload')).toEqual(overridden.map(() => ({ state: 'unload', inherited: true, enabled: false })));
    expect(await readSettings(agentDir)).toEqual(before);
    // The project's `autoload: false` entry records its overrides. It is not a
    // second package, and the extensions stay under the user's.
    const { packages } = await service.list(inProject);
    expect(packages.map((pkg) => [pkg.source, pkg.scope])).toEqual([['demo-pkg', 'user']]);
    const list = await named(inProject);
    expect(list['alpha.ts']).toMatchObject({ packageId: packages[0].id, project: { state: 'inherit', enabled: true } });
    expect(list['beta.ts'].packageId).toBe(packages[0].id);

    expect(await setAll('inherit')).toEqual(overridden.map(() => ({ state: 'inherit', inherited: true, enabled: true })));
    expect(await readSettings(join(cwd, '.pi'))).toEqual({ packages: [], extensions: [] });
  });

  it('records an on/off choice in a project only when it differs from what the project gets anyway', async () => {
    const { service, everywhere, inProject, named, ids } = await setup();
    const choose = async (name, enabled) => {
      await service.set(inProject, { id: ids[name], scope: 'project', enabled });
      return (await named(inProject))[name].project;
    };
    // An extension the project declares is on unless the project says otherwise.
    for (const name of ['foo.ts', 'bar.ts']) {
      expect(await choose(name, false)).toEqual({ state: 'unload', inherited: true, enabled: false });
      expect(await choose(name, true)).toEqual({ state: 'inherit', inherited: true, enabled: true });
    }
    // The global value moves, so the same request is now the project's own choice.
    await service.set(everywhere, { id: ids['foo.ts'], scope: 'global', enabled: false });
    expect(await choose('foo.ts', true)).toEqual({ state: 'load', inherited: false, enabled: true });
    expect(await choose('foo.ts', false)).toEqual({ state: 'inherit', inherited: false, enabled: false });
  });

  it('refuses malformed, unknown, misplaced and untrusted changes', async () => {
    const { agentDir, service, everywhere, inProject, ids, readSettings } = await setup();
    const before = await readSettings(agentDir);
    const id = ids['foo.ts'];
    for (const [target, request, code] of [
      [everywhere, { id, scope: 'global' }, 'INVALID_ARGUMENT'],
      [everywhere, { id, scope: 'global', enabled: 'no' }, 'INVALID_ARGUMENT'],
      [everywhere, { id: '../x', scope: 'global', enabled: true }, 'INVALID_ARGUMENT'],
      [everywhere, { id: 'A'.repeat(43), scope: 'global', enabled: true }, 'RESOURCE_NOT_FOUND'],
      [everywhere, { id, scope: 'project', state: 'load' }, 'INVALID_ARGUMENT'],
      [inProject, { id, scope: 'project', state: 'off' }, 'INVALID_ARGUMENT'],
      [inProject, { id, scope: 'project', enabled: 'yes' }, 'INVALID_ARGUMENT'],
      [inProject, { id, scope: 'project', enabled: true, state: 'load' }, 'INVALID_ARGUMENT'],
      [inProject, { id: ids['bar.ts'], scope: 'global', enabled: false }, 'INVALID_ARGUMENT'],
      [{ ...inProject, trusted: false }, { id, scope: 'project', state: 'load' }, 'PROJECT_UNTRUSTED'],
    ]) await expect(service.set(target, request), JSON.stringify(request)).rejects.toMatchObject({ code });
    expect(await readSettings(agentDir)).toEqual(before);
  });

  it('removes a local package from settings without deleting its folder', async () => {
    const { root, agentDir, cwd, service, readSettings } = await setup({ packages: ['../pkgs/demo-pkg', 'npm:keep@1.0.0'] });
    // `../pkgs/demo-pkg` names another place from here than from the agent
    // directory. Settings paths are relative to their own folder, while Pi's
    // removal reads a relative source against cwd.
    const target = { cwd: join(cwd, '.pi', 'extensions'), trusted: false };
    const [{ id }] = (await service.list(target)).packages;
    await service.removePackage(target, { id });
    expect((await readSettings(agentDir)).packages).toEqual(['npm:keep@1.0.0']);
    expect(existsSync(join(root, 'pkgs/demo-pkg/extensions/alpha.ts'))).toBe(true);
    await expect(service.removePackage(target, { id })).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
  });
});

describe('packages', () => {
  const user = { cwd: CWD, trusted: false };
  const project = { cwd: CWD, directory: CWD, trusted: true };
  const revoked = { ...project, trusted: false };
  const UNKNOWN = 'B'.repeat(43);
  const CONFIGURED = [
    { source: 'npm:pi-btw', scope: 'user' },
    { source: 'npm:pinned@1.2.3', scope: 'user' },
    { source: 'https://tok@github.com/acme/tool', scope: 'user' },
    { source: '../pkgs/local-one', scope: 'user' },
    { source: 'npm:proj-pkg', scope: 'project' },
  ];

  /** Pi's package manager without npm. `run` stands in for the npm or git command, `flushErrors` for a settings write. */
  const createPackages = async ({ configured = CONFIGURED, run = async () => {}, flushErrors = [] } = {}) => {
    const ran = [];
    const packages = configured.map((pkg) => ({ filtered: false, ...pkg }));
    const command = (name) => async (source, options) => {
      ran.push([name, source, ...(options ? [options.local] : [])]);
      return run();
    };
    const service = createExtensionConfig({
      agentDir: AGENT,
      createSettingsManager: () => {
        let flushed = false;
        return {
          flush: async () => { flushed = true; },
          drainErrors: () => (flushed ? flushErrors : []),
          getGlobalSettings: () => ({}),
          getProjectSettings: () => ({}),
        };
      },
      createPackageManager: () => ({
        resolve: async () => ({ extensions: [], skills: [], prompts: [], themes: [], installFailures: [] }),
        listConfiguredPackages: () => packages,
        install: command('install'),
        update: command('update'),
        removeAndPersist: async (...args) => (await command('remove')(...args)) ?? true,
        addSourceToSettings: (source, { local }) => {
          packages.push({ source, scope: local ? 'project' : 'user', filtered: false });
          return true;
        },
      }),
    });
    const listed = (await service.list(project)).packages;
    return { service, ran, packages, idOf: (source) => listed.find((pkg) => pkg.source === source).id };
  };

  it.each([
    ['npm:pi-btw', ['npm:pi-btw', false]],
    ['https://github.com/acme/tool', ['https://tok@github.com/acme/tool', false]],
    // A local source goes in as the absolute path it names from the agent directory.
    ['local-one', ['/pkgs/local-one', false]],
    ['npm:proj-pkg', ['npm:proj-pkg', true]],
  ])('removes %s', async (shown, args) => {
    const { service, ran, idOf } = await createPackages();
    await service.removePackage(project, { id: idOf(shown) });
    expect(ran).toEqual([['remove', ...args]]);
  });

  it.each([['npm:pi-btw', 'npm:pi-btw'], ['https://github.com/acme/tool', 'https://tok@github.com/acme/tool']])('updates %s in the install queue', async (shown, source) => {
    const { service, ran, idOf } = await createPackages();
    const serializeInstall = async (operation) => {
      ran.push(['queued']);
      return operation();
    };
    await service.updatePackage(user, { id: idOf(shown) }, { serializeInstall });
    expect(ran).toEqual([['queued'], ['update', source]]);
  });

  it('installs in the queue, then records the package under the write lock', async () => {
    const { service, ran, packages } = await createPackages({ configured: [] });
    const configuredAt = {};
    const { installedId } = await service.installPackage(project, { name: '@acme/pi-btw', scope: 'project' }, {
      serializeInstall: async (operation) => {
        await operation();
        configuredAt.installed = packages.length;
      },
      withWriteLock: async (write) => {
        await write(project);
        configuredAt.written = packages.length;
      },
    });
    expect(ran).toEqual([['install', 'npm:@acme/pi-btw', true]]);
    expect(configuredAt).toEqual({ installed: 0, written: 1 });
    expect((await service.list(project)).packages).toMatchObject([{ id: installedId, source: 'npm:@acme/pi-btw', scope: 'project', kind: 'npm' }]);
  });

  it('records nothing when another writer added the package during the install', async () => {
    const { service, packages } = await createPackages({ configured: [] });
    await expect(service.installPackage(user, { name: 'pi-btw', scope: 'user' }, {
      withWriteLock: async (write) => {
        packages.push({ source: 'npm:pi-btw', scope: 'user' });
        return write(user);
      },
    })).rejects.toMatchObject({ code: 'PACKAGE_ALREADY_INSTALLED' });
    expect(packages).toHaveLength(1);
  });

  it('installs only a plain npm name, once per scope, into a trusted project or for the user', async () => {
    const { service, ran } = await createPackages();
    const refuse = async (target, request, code) => {
      await expect(service.installPackage(target, request), JSON.stringify(request)).rejects.toMatchObject({ code });
    };
    for (const name of [
      'npm:pi-new', 'https://github.com/acme/tool', 'git:github.com/acme/tool', '../x', 'pi-new@1.0.0',
      'Pi-New', '.hidden', '_private', 'a'.repeat(215), '', 7,
    ]) await refuse(user, { name, scope: 'user' }, 'INVALID_ARGUMENT');
    await refuse(user, { name: 'x', scope: 'project' }, 'INVALID_ARGUMENT');
    await refuse(user, { name: 'x', scope: 'global' }, 'INVALID_ARGUMENT');
    await refuse(revoked, { name: 'x', scope: 'project' }, 'PROJECT_UNTRUSTED');
    await refuse(user, { name: 'pinned', scope: 'user' }, 'PACKAGE_ALREADY_INSTALLED');
    expect(ran).toEqual([]);
    await service.installPackage(project, { name: 'pinned', scope: 'project' });
    expect(ran).toEqual([['install', 'npm:pinned', true]]);
  });

  it('refuses to update or remove what it cannot', async () => {
    const { service, ran, idOf } = await createPackages();
    const pins = (await service.list(user)).packages.filter((pkg) => pkg.pinned).map((pkg) => pkg.source);
    expect(pins).toEqual(['npm:pinned@1.2.3']);
    for (const [method, target, id, code] of [
      ['updatePackage', user, idOf('npm:pinned@1.2.3'), 'PACKAGE_PINNED'],
      ['updatePackage', user, idOf('local-one'), 'INVALID_ARGUMENT'],
      ...['updatePackage', 'removePackage'].flatMap((name) => [
        [name, user, UNKNOWN, 'RESOURCE_NOT_FOUND'],
        [name, user, 7, 'INVALID_ARGUMENT'],
        [name, revoked, idOf('npm:proj-pkg'), 'PROJECT_UNTRUSTED'],
      ]),
    ]) await expect(service[method](target, { id }), `${method} ${code}`).rejects.toMatchObject({ code });
    expect(ran).toEqual([]);
  });

  it('reads trust again when its turn in the queue comes', async () => {
    const { service, ran, idOf } = await createPackages();
    const hooks = { resolveTarget: async () => revoked };
    await expect(service.installPackage(project, { name: 'pi-new', scope: 'project' }, hooks)).rejects.toMatchObject({ code: 'PROJECT_UNTRUSTED' });
    await expect(service.updatePackage(project, { id: idOf('npm:proj-pkg') }, hooks)).rejects.toMatchObject({ code: 'PROJECT_UNTRUSTED' });
    expect(ran).toEqual([]);
  });

  it('refuses npm package installs and updates in offline mode while allowing git updates and removals', async () => {
    const { service, ran, idOf } = await createPackages();
    await expect(service.installPackage(user, { name: 'pi-new', scope: 'user', offline: true })).rejects.toMatchObject({ code: 'OFFLINE_MODE' });
    await expect(service.updatePackage(user, { id: idOf('npm:pi-btw'), offline: true })).rejects.toMatchObject({ code: 'OFFLINE_MODE' });
    expect(ran).toEqual([]);

    // Git updates and package removals are not blocked by the npm offline guard.
    await service.updatePackage(user, { id: idOf('https://github.com/acme/tool'), offline: true });
    await service.removePackage(user, { id: idOf('npm:pi-btw') });
    expect(ran).toEqual([
      ['update', 'https://tok@github.com/acme/tool'],
      ['remove', 'npm:pi-btw', false],
    ]);
  });

  describe.each([
    ['install', 'PACKAGE_INSTALL_FAILED', ({ service }) => service.installPackage(user, { name: 'pi-new', scope: 'user' })],
    ['update', 'PACKAGE_UPDATE_FAILED', ({ service, idOf }) => service.updatePackage(user, { id: idOf('npm:pi-btw') })],
    ['removal', 'PACKAGE_REMOVE_FAILED', ({ service, idOf }) => service.removePackage(user, { id: idOf('npm:pi-btw') })],
  ])('a failed %s', (_name, failed, act) => {
    // A server without npm or git (the Docker image before it shipped npm) is
    // its own code, not a network failure. Other ENOENTs and spawn errors are not.
    it.each([
      ['a command that fails', { message: 'npm failed: EACCES /agent/npm/node_modules' }, failed],
      ['a missing command', { message: 'Executable not found in $PATH: "npm"', code: 'ENOENT', syscall: 'spawn npm', path: 'npm' }, 'PACKAGE_COMMAND_MISSING'],
      ['a missing file', { message: 'ENOENT: no such file', code: 'ENOENT', syscall: 'open' }, failed],
      ['a command it may not run', { message: 'spawn npm EACCES', code: 'EACCES', syscall: 'spawn npm' }, failed],
    ])('reports %s without paths, and records nothing', async (_case, error, code) => {
      const packages = await createPackages({ run: async () => { throw Object.assign(new Error(error.message), error); } });
      const failure = await act(packages).catch((caught) => caught);
      expect(failure.code).toBe(code);
      expect(failure.message).not.toContain('/agent');
      expect(packages.packages).toHaveLength(CONFIGURED.length);
    });
  });

  it('reports settings that could not be written, and a package that was not in them', async () => {
    const unwritable = await createPackages({ flushErrors: [{ scope: 'global', error: new Error('EACCES') }] });
    await expect(unwritable.service.installPackage(user, { name: 'pi-new', scope: 'user' })).rejects.toMatchObject({ code: 'PI_SETTINGS_INVALID' });
    await expect(unwritable.service.removePackage(user, { id: unwritable.idOf('npm:pi-btw') })).rejects.toMatchObject({ code: 'PI_SETTINGS_INVALID' });
    const absent = await createPackages({ run: async () => false });
    await expect(absent.service.removePackage(user, { id: absent.idOf('npm:pi-btw') })).rejects.toMatchObject({ code: 'PACKAGE_NOT_CONFIGURED' });
  });

  it('shows what an installed package.json says, and nothing from a broken one', async () => {
    const root = await makeRoot({
      'good/package.json': { name: '@acme/pi-btw', version: '0.8.1', pichamber: { apiVersion: 1 } },
      'broken/package.json': '{ not json',
      'odd/package.json': { name: 'Bad Name', version: 'x'.repeat(65), pichamber: { apiVersion: '1' } },
    });
    const names = ['good', 'broken', 'odd', 'missing'];
    const { service } = await createPackages({ configured: names.map((name) => ({ source: `npm:${name}`, scope: 'user', installedPath: join(root, name) })) });
    const { packages } = await service.list(user);
    const bySource = Object.fromEntries(packages.map((pkg) => [pkg.source.slice(4), pkg]));
    expect(bySource.good).toMatchObject({ name: '@acme/pi-btw', version: '0.8.1', pichamber: true, installed: true });
    for (const name of names.slice(1)) {
      expect(Object.keys(bySource[name]).sort()).toEqual(['filtered', 'id', 'installed', 'kind', 'scope', 'source']);
    }
    expect(JSON.stringify(packages)).not.toContain(root);
  });
});
