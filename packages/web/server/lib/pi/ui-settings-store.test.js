import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDockerInitialLocalSettings, createPiUiSettingsStore } from './ui-settings-store.js';

const MARKER = { __pichamberSettingsScope: 'portable-v1' };
const NEW_INSTALL = { sessionAutoArchiveAfterDays: 7, sessionAutoDeleteAfterDays: 0 };
const RETENTION_OFF = { sessionAutoArchiveAfterDays: 0, sessionAutoDeleteAfterDays: 0 };
const NONO = { mode: 'nono', allowHosts: ['registry.npmjs.org'], allowLocalPorts: [8080], extraFolders: [{ path: '/srv/docs', access: 'read' }] };

let root;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pichamber-ui-settings-')); });
afterEach(() => rm(root, { recursive: true, force: true }));

/** A store over the portable file (copied between machines) and this host's own. */
const createStore = async ({ portable, local, ...options } = {}) => {
  const file = join(root, 'settings.json');
  const runtimeFile = join(root, 'runtime-state.json');
  const save = (path, value) => writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
  const load = async (path) => JSON.parse(await readFile(path, 'utf8'));
  if (portable !== undefined) await save(file, portable);
  if (local !== undefined) await save(runtimeFile, local);
  return {
    store: createPiUiSettingsStore({ file, runtimeFile, ...options }),
    portable: () => load(file),
    local: () => load(runtimeFile),
    saveLocal: (value) => save(runtimeFile, value),
  };
};

describe('the two settings files', () => {
  it('get each setting where it belongs, from writes at the same time', async () => {
    const { store, portable, local } = await createStore();
    const here = { projects: [{ id: 'one', path: '/one' }], desktopUpdateChannel: 'rc', serverUpdateChannel: 'stable' };
    const everywhere = { themeId: 'nord', sidebarViewMode: 'folder', notifyOnInputNeeded: false };
    await Promise.all([store.write({ ...everywhere, unknownField: 'drop-me' }), store.write(here)]);
    expect(await store.read()).toEqual({ ...everywhere, ...here, ...NEW_INSTALL });
    expect(await portable()).toEqual({ ...MARKER, ...everywhere, ...NEW_INSTALL });
    expect(await local()).toEqual(here);
  });

  it('split an older single file, dropping retired and unknown settings', async () => {
    const here = { homeDirectory: '/old-home', projects: [{ id: 'old', path: '/old-home/project' }], desktopUiPassword: 'made-up' };
    const retired = { showReasoningTraces: false, gitmojiEnabled: true, desktopWindowControlsPosition: 'left' };
    const { store, portable, local } = await createStore({ portable: { themeId: 'nord', ...here, ...retired, unknownField: 'drop-me' } });
    expect(await store.read()).toEqual({ themeId: 'nord', ...here, ...RETENTION_OFF });
    expect(await portable()).toEqual({ ...MARKER, themeId: 'nord', ...RETENTION_OFF });
    expect(await local()).toEqual(here);
  });

  it('never take this host\'s settings from a portable file of another one', async () => {
    const copied = { ...MARKER, themeId: 'nord', ...NEW_INSTALL, homeDirectory: '/mnt/data', projects: [{ id: 'one', path: '/mnt/data/project' }] };
    const here = { homeDirectory: '/root', projects: [{ id: 'two', path: '/root/project' }] };
    const { store } = await createStore({ portable: copied, local: here });
    expect(await store.read()).toEqual({ themeId: 'nord', ...NEW_INSTALL, ...here });
  });

  it('start with the Docker workspace as a project, on a fresh host only', async () => {
    const initialLocalSettings = createDockerInitialLocalSettings();
    const id = 'path_L2hvbWUvcGljaGFtYmVyL3dvcmtzcGFjZXM';
    const fresh = await createStore({ initialLocalSettings });
    expect(await fresh.store.read())
      .toEqual({ ...NEW_INSTALL, projects: [{ id, path: '/home/pichamber/workspaces', label: 'Workspaces' }], activeProjectId: id });
    await fresh.store.write({ projects: [], activeProjectId: null });
    expect(await fresh.store.read()).toMatchObject({ projects: [], activeProjectId: null });
    const existing = await createStore({ portable: { themeId: 'nord' }, local: {}, initialLocalSettings });
    expect(await existing.store.read()).toEqual({ themeId: 'nord', ...RETENTION_OFF });
  });

  it('may be symlinks into a dotfiles folder', async () => {
    await mkdir(join(root, 'dotfiles'));
    await writeFile(join(root, 'dotfiles', 'settings.json'), JSON.stringify({ ...MARKER, themeId: 'old' }));
    await symlink('dotfiles/settings.json', join(root, 'settings.json'));
    const { store } = await createStore();
    await store.write({ themeId: 'new' });
    expect((await lstat(join(root, 'settings.json'))).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(join(root, 'dotfiles', 'settings.json'), 'utf8'))).toMatchObject({ themeId: 'new' });
  });

  it.each([['{broken'], ['[]'], ['{"themeId":{"__proto__":{}}}']])('are reported when they hold %s', async (portable) => {
    const { store } = await createStore({ portable });
    await expect(store.read()).rejects.toThrow('UI_SETTINGS_INVALID');
  });
});

it.each([
  '{"__proto__":{"polluted":true}}',
  '{"themeId":[{"constructor":{}}]}',
  '[]',
  '{"desktopUpdateChannel":"beta"}',
  '{"serverUpdateChannel":"nightly"}',
  ...[7, '', '  ', 'code', './code', '~other', '/a\0b', `/${'x'.repeat(4096)}`, ['/work']].map((folder) => JSON.stringify({ defaultProjectsDir: folder })),
  ...[-1, 366, 1.5, '"7"', null].flatMap((days) => [`{"sessionAutoArchiveAfterDays":${days}}`, `{"sessionAutoDeleteAfterDays":${days}}`]),
])('refuses to write %s', async (changes) => {
  const { store } = await createStore();
  await expect(store.write(JSON.parse(changes))).rejects.toThrow('UI_SETTINGS_INVALID');
  expect(await store.read()).toEqual(NEW_INSTALL);
});

it('keeps pausing animations while unfocused with the settings that travel between machines', async () => {
  const { store, portable, local } = await createStore();
  expect(await store.write({ pauseAnimationsWhenUnfocused: true })).toMatchObject({ pauseAnimationsWhenUnfocused: true });
  expect(await store.read()).toMatchObject({ pauseAnimationsWhenUnfocused: true });
  expect(await portable()).toMatchObject({ pauseAnimationsWhenUnfocused: true });
  expect(await local()).not.toHaveProperty('pauseAnimationsWhenUnfocused');
});

it('keeps the default projects folder with this host, also one that does not exist yet', async () => {
  const { store, local, portable } = await createStore();
  for (const folder of ['/not/there/yet', '~', '~/code', 'C:\\source', 'D:/', '\\\\server\\share', null]) {
    expect(await store.write({ defaultProjectsDir: folder })).toMatchObject({ defaultProjectsDir: folder });
    expect(await local()).toMatchObject({ defaultProjectsDir: folder });
  }
  expect(await portable()).not.toHaveProperty('defaultProjectsDir');
});

it('never keeps a last folder this host does not have, as a client from another machine sends', async () => {
  const { store, local, saveLocal } = await createStore();
  expect(await store.write({ lastDirectory: root })).toMatchObject({ lastDirectory: root });
  expect(await store.write({ lastDirectory: 'C:/Users/elsewhere', fontSize: 15 })).toMatchObject({ lastDirectory: root, fontSize: 15 });
  // One an older server stored is hidden, then dropped by any write.
  const stale = { lastDirectory: 'C:/Users/elsewhere', homeDirectory: '/root' };
  for (const change of [() => store.write({ fontSize: 16 }), () => store.setSandboxDefaults({ mode: 'off' })]) {
    await saveLocal(stale);
    expect(await store.read()).not.toHaveProperty('lastDirectory');
    expect(await change()).not.toHaveProperty('lastDirectory');
    expect(await local()).toMatchObject({ homeDirectory: '/root' });
    expect(await local()).not.toHaveProperty('lastDirectory');
  }
});

describe('auto-archive and auto-delete', () => {
  const old = (action, days) => ({ autoDeleteEnabled: true, sessionRetentionAction: action, autoDeleteAfterDays: days });

  it.each([
    ['a new install', undefined, 7, 0],
    ['an empty file', {}, 7, 0],
    ['an install without the old settings', { themeId: 'nord' }, 0, 0],
    ['one that had them off', { ...old('delete', 10), autoDeleteEnabled: false }, 0, 0],
    ['one that archived', old('archive', 14), 14, 0],
    ['one that deleted', old('delete', 21), 21, 30],
    ['one that never picked the days', { autoDeleteEnabled: true }, 30, 0],
    ['one with too many days', old('delete', 900), 365, 30],
  ])('start for %s as it was', async (_case, portable, archive, remove) => {
    for (const marker of [{}, MARKER]) {
      const { store, portable: saved } = await createStore({ portable: portable && { ...marker, ...portable } });
      const decided = { sessionAutoArchiveAfterDays: archive, sessionAutoDeleteAfterDays: remove };
      expect(await store.read()).toMatchObject(decided);
      expect(await saved()).toMatchObject(decided);
    }
  });

  it('count a host with projects as an existing install', async () => {
    const { store } = await createStore({ portable: MARKER, local: { projects: [{ id: 'one', path: '/one' }] } });
    expect(await store.read()).toMatchObject(RETENTION_OFF);
  });

  it('are decided once, before the first write, and then the user\'s', async () => {
    const { store } = await createStore({ portable: old('delete', 5) });
    expect(await store.write({ themeId: 'dark' })).toMatchObject({ themeId: 'dark', sessionAutoArchiveAfterDays: 5, sessionAutoDeleteAfterDays: 30 });
    await store.write({ sessionAutoArchiveAfterDays: 365, sessionAutoDeleteAfterDays: 1 });
    expect(await store.read()).toMatchObject({ sessionAutoArchiveAfterDays: 365, sessionAutoDeleteAfterDays: 1 });
    await store.write({ ...RETENTION_OFF, autoDeleteAfterDays: 60 });
    expect(await store.read()).toMatchObject({ ...RETENTION_OFF, autoDeleteEnabled: true, autoDeleteAfterDays: 60 });
  });
});

describe('a project\'s sandbox setting', () => {
  const one = { id: 'one', path: '/work/one' };
  const two = { id: 'two', path: '/work/two' };
  const start = async () => {
    const files = await createStore();
    await files.store.write({ projects: [one, two] });
    return { ...files, projects: async () => (await files.store.read()).projects };
  };

  it('stays on this host, and out of reach of clients that rewrite the project list', async () => {
    const { store, projects, portable, local } = await start();
    await store.setProjectSandbox('one', NONO);
    expect((await local()).projects).toEqual([{ ...one, sandbox: NONO }, two]);
    expect(JSON.stringify(await portable())).not.toContain('sandbox');
    // Clients send the whole list, without fields they do not know.
    await store.write({ projects: [{ ...two, sandbox: NONO }, { ...one, label: 'One' }], sandboxDefaults: { mode: 'off' } });
    expect(await projects()).toEqual([two, { ...one, label: 'One', sandbox: NONO }]);
    expect(await store.read()).not.toHaveProperty('sandboxDefaults');
    await store.setProjectSandbox('one', { ...NONO, mode: 'off' });
    expect((await projects())[1].sandbox).toEqual({ ...NONO, mode: 'off' });
  });

  it('is not taken from an older single file, which may be another machine\'s', async () => {
    const { store } = await createStore({ portable: { projects: [{ ...one, sandbox: NONO }], sandboxDefaults: { mode: 'off' } } });
    const read = await store.read();
    expect(read.projects).toEqual([one]);
    expect(read).not.toHaveProperty('sandboxDefaults');
  });

  it('changes only in the fields named, so a stale copy cannot turn it off', async () => {
    const { store, projects, saveLocal } = await start();
    const empty = { allowHosts: [], allowLocalPorts: [], extraFolders: [] };
    await store.setProjectSandbox('one', { allowHosts: ['github.com'] });
    expect((await projects())[0].sandbox).toEqual({ ...empty, mode: 'default', allowHosts: ['github.com'] });
    // One device turns it on; another, still showing Off, adds a port.
    await store.setProjectSandbox('one', { mode: 'nono' });
    await store.setProjectSandbox('one', { allowLocalPorts: [8080] });
    expect((await projects())[0].sandbox).toEqual({ ...empty, mode: 'nono', allowHosts: ['github.com'], allowLocalPorts: [8080] });
    // One that cannot be read runs sandboxed, so a change starts from that.
    await saveLocal({ projects: [{ ...one, sandbox: { mode: 'sometimes' } }] });
    await store.setProjectSandbox('one', { allowHosts: ['npmjs.org'] });
    expect((await projects())[0].sandbox).toEqual({ ...empty, mode: 'nono', allowHosts: ['npmjs.org'] });
  });

  it.each([
    [{}, undefined],
    [{ mode: 'docker' }, undefined],
    [{ mode: 'nono', allowHosts: ['https://x'] }, 'HOSTS'],
    [{ mode: 'nono', allowLocalPorts: [443] }, 'REFUSED_PORT'],
    [{ mode: 'nono', allowLocalPorts: [70000] }, 'PORTS'],
    [{ mode: 'nono', extraFolders: [{ path: 'relative', access: 'read' }] }, 'FOLDERS'],
    [{ mode: 'nono', extraFolders: [{ path: '/srv', access: 'write' }] }, 'FOLDERS'],
  ])('refuses %j', async (invalid, reason) => {
    const { store, projects } = await start();
    const refused = await store.setProjectSandbox('one', invalid).catch((error) => error);
    expect([refused.code, refused.reason]).toEqual(['INVALID_SANDBOX_SETTING', reason]);
    expect(await projects()).toEqual([one, two]);
    await expect(store.setProjectSandbox('missing', NONO)).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND' });
  });

  // The mode read from an unreadable default is only a placeholder, off.
  it('needs a mode to replace a host default that cannot be read', async () => {
    const { store, local, saveLocal } = await start();
    await saveLocal({ projects: [one], sandboxDefaults: { mode: 'sometimes' } });
    for (const patch of [{ acceptedLimits: [] }, { allowHosts: ['github.com'] }]) {
      await expect(store.setSandboxDefaults(patch)).rejects.toMatchObject({ code: 'INVALID_SANDBOX_SETTING', reason: 'MODE' });
    }
    expect((await local()).sandboxDefaults).toEqual({ mode: 'sometimes' });
    await store.setSandboxDefaults({ mode: 'nono', allowHosts: ['github.com'] });
    expect((await store.read()).sandboxDefaults).toEqual({ mode: 'nono', allowHosts: ['github.com'], acceptedLimits: [] });
    await store.setSandboxDefaults({ allowHosts: [] });
    expect((await store.read()).sandboxDefaults).toEqual({ mode: 'nono', allowHosts: [], acceptedLimits: [] });
  });
});
