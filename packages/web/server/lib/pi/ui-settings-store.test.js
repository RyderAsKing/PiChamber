import { describe, expect, it } from 'vitest';
import { lstat, mkdir, mkdtemp, readFile, readlink, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDockerInitialLocalSettings, createPiUiSettingsStore } from './ui-settings-store.js';

const makeStore = async () => {
  const root = await mkdtemp(join(tmpdir(), 'pichamber-ui-settings-'));
  const file = join(root, 'settings.json');
  const runtimeFile = join(root, 'runtime-state.json');
  return { file, runtimeFile, store: createPiUiSettingsStore({ file, runtimeFile }) };
};

// What a fresh store decides for the auto-archive and auto-delete settings,
// and what an existing install with retention off maps to.
const NEW_INSTALL_RETENTION = { sessionAutoArchiveAfterDays: 7, sessionAutoDeleteAfterDays: 0 };
const RETENTION_OFF = { sessionAutoArchiveAfterDays: 0, sessionAutoDeleteAfterDays: 0 };

const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));

describe('Pi UI settings store', () => {
  it('distinguishes malformed persisted settings from a fresh store', async () => {
    const { file, store } = await makeStore();
    await expect(store.read()).resolves.toEqual(NEW_INSTALL_RETENTION);
    await writeFile(file, '{broken');
    await expect(store.read()).rejects.toThrow('UI_SETTINGS_INVALID');
  });

  it('neither stores nor returns a last directory that is not on this host', async () => {
    const { runtimeFile, store } = await makeStore();
    const here = await mkdtemp(join(tmpdir(), 'pichamber-ui-settings-dir-'));

    await expect(store.write({ lastDirectory: here })).resolves.toMatchObject({ lastDirectory: here });
    // Another machine's path leaves the stored one alone.
    const kept = await store.write({ lastDirectory: 'C:/Users/elsewhere', fontSize: 15 });
    expect(kept).toMatchObject({ lastDirectory: here, fontSize: 15 });

    // A value an older server already stored is hidden, then dropped on the next write.
    await writeFile(runtimeFile, JSON.stringify({ lastDirectory: 'C:/Users/elsewhere', homeDirectory: '/root' }));
    expect(await store.read()).not.toHaveProperty('lastDirectory');
    expect(await store.read()).toMatchObject({ homeDirectory: '/root' });
    await store.write({ fontSize: 16 });
    expect(await readJson(runtimeFile)).toEqual({ homeDirectory: '/root' });

    // A sandbox change is a settings write too: it must not save the path again.
    await writeFile(runtimeFile, JSON.stringify({ lastDirectory: 'C:/Users/elsewhere', homeDirectory: '/root' }));
    const afterSandbox = await store.setSandboxDefaults({ mode: 'off' });
    expect(afterSandbox).not.toHaveProperty('lastDirectory');
    expect(await readJson(runtimeFile)).not.toHaveProperty('lastDirectory');
  });

  it('builds Docker initial settings with a stable path-derived project id', async () => {
    const initialLocalSettings = createDockerInitialLocalSettings();
    expect(initialLocalSettings).toEqual({
      projects: [{
        id: 'path_L2hvbWUvcGljaGFtYmVyL3dvcmtzcGFjZXM',
        path: '/home/pichamber/workspaces',
        label: 'Workspaces',
      }],
      activeProjectId: 'path_L2hvbWUvcGljaGFtYmVyL3dvcmtzcGFjZXM',
    });

    const root = await mkdtemp(join(tmpdir(), 'pichamber-ui-settings-'));
    const store = createPiUiSettingsStore({
      file: join(root, 'settings.json'),
      runtimeFile: join(root, 'runtime-state.json'),
      initialLocalSettings,
    });
    await expect(store.read()).resolves.toMatchObject(initialLocalSettings);
  });

  it('seeds initial local settings only for a fresh store', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pichamber-ui-settings-'));
    const file = join(root, 'settings.json');
    const runtimeFile = join(root, 'runtime-state.json');
    const initialLocalSettings = {
      projects: [{ id: 'workspaces', path: '/home/pichamber/workspaces', label: 'Workspaces' }],
      activeProjectId: 'workspaces',
    };
    const store = createPiUiSettingsStore({ file, runtimeFile, initialLocalSettings });

    await expect(store.read()).resolves.toMatchObject(initialLocalSettings);
    await store.write({ projects: [], activeProjectId: null });
    await expect(store.read()).resolves.toMatchObject({ projects: [], activeProjectId: null });

    const existingRoot = await mkdtemp(join(tmpdir(), 'pichamber-ui-settings-'));
    const existingFile = join(existingRoot, 'settings.json');
    const existingRuntimeFile = join(existingRoot, 'runtime-state.json');
    await writeFile(existingFile, JSON.stringify({ themeId: 'nord' }));
    const existingStore = createPiUiSettingsStore({
      file: existingFile,
      runtimeFile: existingRuntimeFile,
      initialLocalSettings,
    });
    await expect(existingStore.read()).resolves.toEqual({ themeId: 'nord', ...RETENTION_OFF });
  });

  it('migrates a flat settings file into portable and local allowlists', async () => {
    const { file, runtimeFile, store } = await makeStore();
    await writeFile(file, JSON.stringify({
      themeId: 'nord',
      homeDirectory: '/old-home',
      projects: [{ id: 'old', path: '/old-home/project' }],
      desktopUiPassword: 'secret',
      unknownField: 'drop-me',
    }));

    await expect(store.read()).resolves.toMatchObject({
      themeId: 'nord',
      homeDirectory: '/old-home',
      projects: [{ id: 'old', path: '/old-home/project' }],
      desktopUiPassword: 'secret',
    });
    await expect(readJson(file)).resolves.toEqual({
      __pichamberSettingsScope: 'portable-v1',
      themeId: 'nord',
      ...RETENTION_OFF,
    });
    await expect(readJson(runtimeFile)).resolves.toEqual({
      homeDirectory: '/old-home',
      projects: [{ id: 'old', path: '/old-home/project' }],
      desktopUiPassword: 'secret',
    });
  });

  it('does not apply local fields copied in from another home', async () => {
    const source = await makeStore();
    await source.store.write({ themeId: 'nord', homeDirectory: '/mnt/data', projects: [{ id: 'one', path: '/mnt/data/project' }] });

    const target = await makeStore();
    await target.store.write({ homeDirectory: '/root', projects: [{ id: 'two', path: '/root/project' }] });
    await writeFile(target.file, await readFile(source.file));

    await expect(target.store.read()).resolves.toEqual({
      themeId: 'nord',
      ...NEW_INSTALL_RETENTION,
      homeDirectory: '/root',
      projects: [{ id: 'two', path: '/root/project' }],
    });
  });

  it('serializes scoped merge writes without dropping unrelated fields', async () => {
    const { file, runtimeFile, store } = await makeStore();
    await Promise.all([
      store.write({ themeId: 'dark' }),
      store.write({ projects: [{ id: 'one', path: '/one' }], desktopCloseToTrayEnabled: false }),
    ]);
    await expect(store.read()).resolves.toEqual({
      themeId: 'dark',
      ...NEW_INSTALL_RETENTION,
      projects: [{ id: 'one', path: '/one' }],
      desktopCloseToTrayEnabled: false,
    });
    await expect(readJson(file)).resolves.toEqual({
      __pichamberSettingsScope: 'portable-v1',
      themeId: 'dark',
      ...NEW_INSTALL_RETENTION,
    });
    await expect(readJson(runtimeFile)).resolves.toEqual({
      projects: [{ id: 'one', path: '/one' }],
      desktopCloseToTrayEnabled: false,
    });
  });

  it('persists desktop and server update subscriptions locally and rejects unknown channels', async () => {
    const { file, runtimeFile, store } = await makeStore();

    await expect(store.write({ themeId: 'dark', desktopUpdateChannel: 'rc', serverUpdateChannel: 'stable' })).resolves.toMatchObject({
      themeId: 'dark',
      desktopUpdateChannel: 'rc',
      serverUpdateChannel: 'stable',
    });
    await expect(readJson(file)).resolves.toEqual({
      __pichamberSettingsScope: 'portable-v1',
      themeId: 'dark',
      ...NEW_INSTALL_RETENTION,
    });
    await expect(readJson(runtimeFile)).resolves.toEqual({ desktopUpdateChannel: 'rc', serverUpdateChannel: 'stable' });
    await expect(store.write({ desktopUpdateChannel: 'beta' })).rejects.toThrow('UI_SETTINGS_INVALID');
    await expect(store.write({ serverUpdateChannel: 'nightly' })).rejects.toThrow('UI_SETTINGS_INVALID');
    await expect(store.read()).resolves.toMatchObject({ desktopUpdateChannel: 'rc', serverUpdateChannel: 'stable' });
  });

  it('keeps the default projects folder in host-local state and rejects anything but a path or null', async () => {
    const { file, runtimeFile, store } = await makeStore();

    // The folder does not have to exist: Add folder can create it.
    await expect(store.write({ defaultProjectsDir: '/not/there/yet' })).resolves.toMatchObject({ defaultProjectsDir: '/not/there/yet' });
    await expect(readJson(runtimeFile)).resolves.toEqual({ defaultProjectsDir: '/not/there/yet' });
    expect(await readJson(file)).not.toHaveProperty('defaultProjectsDir');

    for (const invalid of [7, '', '  ', 'code', './code', '~other', '/a\0b', `/${'x'.repeat(4096)}`, ['/work']]) {
      await expect(store.write({ defaultProjectsDir: invalid })).rejects.toThrow('UI_SETTINGS_INVALID');
    }
    await expect(store.read()).resolves.toMatchObject({ defaultProjectsDir: '/not/there/yet' });

    for (const valid of ['~', '~/code', 'C:\\source', 'D:/', '\\\\server\\share']) {
      await expect(store.write({ defaultProjectsDir: valid })).resolves.toMatchObject({ defaultProjectsDir: valid });
    }

    await expect(store.write({ defaultProjectsDir: null })).resolves.toMatchObject({ defaultProjectsDir: null });
  });

  it('rejects prototype-polluting keys', async () => {
    const { store } = await makeStore();
    const changes = JSON.parse('{"__proto__":{"polluted":true}}');
    await expect(store.write(changes)).rejects.toThrow('UI_SETTINGS_INVALID');
  });

  it('ignores retired preferences while preserving unrelated data', async () => {
    const { file, runtimeFile, store } = await makeStore();
    const retiredPortable = {
      showReasoningTraces: false,
      collapsibleThinkingBlocks: false,
      collapseThinkingByDefault: true,
      defaultFileViewerPreview: true,
      inputSpellcheckEnabled: true,
      showToolFileIcons: false,
      codeBlockLineWrap: false,
      showTurnChangedFiles: true,
      showExpandedBashTools: true,
      showExpandedEditTools: true,
      mermaidRenderingMode: 'ascii',
      userMessageRenderingMode: 'plain',
      collapsibleUserMessages: false,
      stickyUserHeader: true,
      promptNavigatorEnabled: false,
      wideChatLayoutEnabled: true,
      showSplitAssistantMessageActions: true,
      directoryShowHidden: false,
      gitmojiEnabled: true,
    };
    const retiredLocal = {
      desktopWindowControlsPosition: 'left',
      desktopWindowControlsStyle: 'traffic-lights',
    };

    // Writes accept unrelated fields and drop retired keys without failing.
    await expect(store.write({
      themeId: 'nord',
      diffLayoutPreference: 'side-by-side',
      draftStartersVisible: false,
      gitChangesViewMode: 'tree',
      autoCreateWorktree: true,
      ...retiredPortable,
      ...retiredLocal,
    })).resolves.toMatchObject({
      themeId: 'nord',
      diffLayoutPreference: 'side-by-side',
      draftStartersVisible: false,
      gitChangesViewMode: 'tree',
      autoCreateWorktree: true,
    });
    const readBack = await store.read();
    for (const key of [...Object.keys(retiredPortable), ...Object.keys(retiredLocal)]) {
      expect(readBack[key]).toBe(undefined);
    }
    expect(readBack.themeId).toBe('nord');
    expect(readBack.diffLayoutPreference).toBe('side-by-side');
    expect(readBack.draftStartersVisible).toBe(false);
    expect(readBack.gitChangesViewMode).toBe('tree');
    expect(readBack.autoCreateWorktree).toBe(true);
    // Retired keys never reach either backing file.
    const portable = await readJson(file);
    const runtime = await readJson(runtimeFile);
    for (const key of Object.keys(retiredPortable)) {
      expect(portable[key]).toBe(undefined);
    }
    for (const key of Object.keys(retiredLocal)) {
      expect(runtime[key]).toBe(undefined);
    }
    expect(portable.themeId).toBe('nord');

    // A legacy flat file carrying retired keys migrates only allowlisted data.
    const legacy = await makeStore();
    await writeFile(legacy.file, JSON.stringify({
      themeId: 'legacy',
      diffLayoutPreference: 'inline',
      ...retiredPortable,
      ...retiredLocal,
      unknownField: 'drop-me',
    }));
    await expect(legacy.store.read()).resolves.toMatchObject({
      themeId: 'legacy',
      diffLayoutPreference: 'inline',
    });
    const legacyRead = await legacy.store.read();
    for (const key of [...Object.keys(retiredPortable), ...Object.keys(retiredLocal)]) {
      expect(legacyRead[key]).toBe(undefined);
    }
  });

  it('persists sidebarViewMode in portable settings and drops unknown keys', async () => {
    const { file, runtimeFile, store } = await makeStore();

    const writeResult = await store.write({ sidebarViewMode: 'folder', unknownField: 'drop-me' });
    expect(writeResult).toEqual({ sidebarViewMode: 'folder', ...NEW_INSTALL_RETENTION });

    const readResult = await store.read();
    expect(readResult).toEqual({ sidebarViewMode: 'folder', ...NEW_INSTALL_RETENTION });

    const portable = await readJson(file);
    expect(portable).toEqual({
      __pichamberSettingsScope: 'portable-v1',
      sidebarViewMode: 'folder',
      ...NEW_INSTALL_RETENTION,
    });

    const runtime = await readJson(runtimeFile);
    expect(runtime).toEqual({});

    const updatedResult = await store.write({ sidebarViewMode: 'timeline' });
    expect(updatedResult).toEqual({ sidebarViewMode: 'timeline', ...NEW_INSTALL_RETENTION });
    expect(await store.read()).toEqual({ sidebarViewMode: 'timeline', ...NEW_INSTALL_RETENTION });
    expect(await readJson(file)).toEqual({
      __pichamberSettingsScope: 'portable-v1',
      sidebarViewMode: 'timeline',
      ...NEW_INSTALL_RETENTION,
    });
  });

  it('persists the input-needed notification toggle in portable settings', async () => {
    const { file, store } = await makeStore();

    await expect(store.write({ notifyOnInputNeeded: false })).resolves.toMatchObject({
      notifyOnInputNeeded: false,
    });
    expect(await readJson(file)).toEqual({
      __pichamberSettingsScope: 'portable-v1',
      notifyOnInputNeeded: false,
      ...NEW_INSTALL_RETENTION,
    });

    await expect(store.write({ notifyOnInputNeeded: true })).resolves.toMatchObject({
      notifyOnInputNeeded: true,
    });
    await expect(store.read()).resolves.toMatchObject({ notifyOnInputNeeded: true });
  });

  it('preserves failure behavior for malformed and oversized payloads', async () => {
    const { file, store } = await makeStore();
    await writeFile(file, '{broken');
    await expect(store.read()).rejects.toThrow('UI_SETTINGS_INVALID');
    const changes = JSON.parse('{"constructor":{"polluted":true}}');
    await expect(store.write(changes)).rejects.toThrow('UI_SETTINGS_INVALID');
  });

  describe('session retention starting values', () => {
    const seed = async (portable, runtime) => {
      const target = await makeStore();
      if (portable !== undefined) await writeFile(target.file, JSON.stringify(portable));
      if (runtime !== undefined) await writeFile(target.runtimeFile, JSON.stringify(runtime));
      return target;
    };

    it('starts a new install at auto-archive 7 and auto-delete 0, and writes it', async () => {
      for (const portable of [undefined, {}, { __pichamberSettingsScope: 'portable-v1' }]) {
        const { file, store } = await seed(portable);
        await expect(store.read()).resolves.toEqual({
          sessionAutoArchiveAfterDays: 7,
          sessionAutoDeleteAfterDays: 0,
        });
        expect(await readJson(file)).toEqual({
          __pichamberSettingsScope: 'portable-v1',
          sessionAutoArchiveAfterDays: 7,
          sessionAutoDeleteAfterDays: 0,
        });
      }
    });

    it('maps each old retention combination on an existing install', async () => {
      const cases = [
        [{ themeId: 'nord' }, 0, 0],
        [{ autoDeleteEnabled: false, sessionRetentionAction: 'delete', autoDeleteAfterDays: 10 }, 0, 0],
        [{ autoDeleteEnabled: true, sessionRetentionAction: 'archive', autoDeleteAfterDays: 14 }, 14, 0],
        [{ autoDeleteEnabled: true, sessionRetentionAction: 'delete', autoDeleteAfterDays: 21 }, 21, 30],
        [{ autoDeleteEnabled: true }, 30, 0],
        [{ autoDeleteEnabled: true, sessionRetentionAction: 'delete', autoDeleteAfterDays: 900 }, 365, 30],
      ];
      for (const [old, archive, del] of cases) {
        for (const marked of [false, true]) {
          const portable = marked ? { __pichamberSettingsScope: 'portable-v1', ...old } : old;
          const { file, store } = await seed(portable);
          const settings = await store.read();
          expect([settings.sessionAutoArchiveAfterDays, settings.sessionAutoDeleteAfterDays]).toEqual([archive, del]);
          const saved = await readJson(file);
          expect([saved.sessionAutoArchiveAfterDays, saved.sessionAutoDeleteAfterDays]).toEqual([archive, del]);
        }
      }
    });

    it('treats saved local state as an existing install', async () => {
      const { store } = await seed({ __pichamberSettingsScope: 'portable-v1' }, { projects: [{ id: 'one', path: '/one' }] });
      await expect(store.read()).resolves.toMatchObject({
        sessionAutoArchiveAfterDays: 0,
        sessionAutoDeleteAfterDays: 0,
      });
    });

    it('decides once and keeps later choices', async () => {
      const { store } = await seed({ autoDeleteEnabled: true, sessionRetentionAction: 'delete', autoDeleteAfterDays: 5 });
      await expect(store.read()).resolves.toMatchObject({ sessionAutoArchiveAfterDays: 5, sessionAutoDeleteAfterDays: 30 });
      await store.write({ sessionAutoArchiveAfterDays: 0, sessionAutoDeleteAfterDays: 0, autoDeleteAfterDays: 60 });
      await expect(store.read()).resolves.toMatchObject({
        sessionAutoArchiveAfterDays: 0,
        sessionAutoDeleteAfterDays: 0,
        autoDeleteEnabled: true,
        autoDeleteAfterDays: 60,
      });
    });

    it('decides before the first write', async () => {
      const { store } = await seed({ autoDeleteEnabled: true, sessionRetentionAction: 'archive', autoDeleteAfterDays: 9 });
      await expect(store.write({ themeId: 'dark' })).resolves.toMatchObject({
        themeId: 'dark',
        sessionAutoArchiveAfterDays: 9,
        sessionAutoDeleteAfterDays: 0,
      });
    });

    it('rejects values outside off or 1 to 365 days', async () => {
      const { store } = await makeStore();
      for (const value of [-1, 366, 1.5, '7', null]) {
        await expect(store.write({ sessionAutoArchiveAfterDays: value })).rejects.toThrow('UI_SETTINGS_INVALID');
        await expect(store.write({ sessionAutoDeleteAfterDays: value })).rejects.toThrow('UI_SETTINGS_INVALID');
      }
      await expect(store.write({ sessionAutoArchiveAfterDays: 365, sessionAutoDeleteAfterDays: 1 })).resolves.toMatchObject({
        sessionAutoArchiveAfterDays: 365,
        sessionAutoDeleteAfterDays: 1,
      });
    });
  });

  it('keeps a symlinked settings.json and writes through to its target', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pichamber-ui-settings-'));
    const dotfiles = join(root, 'dotfiles');
    const config = join(root, 'config');
    await mkdir(dotfiles);
    await mkdir(config);
    const target = join(dotfiles, 'settings.json');
    const file = join(config, 'settings.json');
    await writeFile(target, JSON.stringify({ __pichamberSettingsScope: 'portable-v1', themeId: 'old' }));
    await symlink('../dotfiles/settings.json', file);
    const store = createPiUiSettingsStore({ file, runtimeFile: join(config, 'runtime-state.json') });

    await store.write({ themeId: 'new' });

    expect((await lstat(file)).isSymbolicLink()).toBe(true);
    expect(await readlink(file)).toBe('../dotfiles/settings.json');
    expect(await readJson(target)).toMatchObject({ themeId: 'new' });
  });

  describe('project sandbox setting', () => {
    const nono = { mode: 'nono', allowHosts: ['registry.npmjs.org'], allowLocalPorts: [8080], extraFolders: [{ path: '/srv/docs', access: 'read' }] };

    it('stores the setting with the project in host-local state and survives a restart', async () => {
      const { file, runtimeFile, store } = await makeStore();
      await store.write({ projects: [{ id: 'one', path: '/work/one' }, { id: 'two', path: '/work/two' }] });

      await store.setProjectSandbox('one', nono);

      const restarted = createPiUiSettingsStore({ file, runtimeFile });
      await expect(restarted.read()).resolves.toMatchObject({
        projects: [{ id: 'one', path: '/work/one', sandbox: nono }, { id: 'two', path: '/work/two' }],
      });
      expect((await readJson(runtimeFile)).projects[0].sandbox).toEqual(nono);
      // The portable file, the one copied between machines, never holds it.
      expect(JSON.stringify(await readJson(file))).not.toContain('sandbox');
    });

    it('keeps the setting when a client rewrites the project list without it, and ignores one a client sends', async () => {
      const { store } = await makeStore();
      await store.write({ projects: [{ id: 'one', path: '/work/one' }, { id: 'two', path: '/work/two' }] });
      await store.setProjectSandbox('one', nono);

      // Clients send the whole list back (for example after a reorder) and
      // drop fields they do not know. Neither path may change the setting.
      await store.write({
        projects: [
          { id: 'two', path: '/work/two', sandbox: { mode: 'nono', allowHosts: [], allowLocalPorts: [], extraFolders: [] } },
          { id: 'one', path: '/work/one', label: 'One' },
        ],
      });

      await expect(store.read()).resolves.toMatchObject({
        projects: [{ id: 'two', path: '/work/two' }, { id: 'one', path: '/work/one', label: 'One', sandbox: nono }],
      });
      expect((await store.read()).projects[0].sandbox).toBeUndefined();
    });

    it('turns the setting off, and refuses an unknown project or an invalid setting', async () => {
      const { store } = await makeStore();
      await store.write({ projects: [{ id: 'one', path: '/work/one' }] });
      await store.setProjectSandbox('one', nono);
      await store.setProjectSandbox('one', { ...nono, mode: 'off' });
      await expect(store.read()).resolves.toMatchObject({ projects: [{ id: 'one', sandbox: { ...nono, mode: 'off' } }] });

      await expect(store.setProjectSandbox('missing', nono)).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND' });
      for (const [invalid, reason] of [
        [{ mode: 'docker' }, undefined],
        [{ mode: 'nono', allowHosts: ['https://x'] }, 'HOSTS'],
        [{ mode: 'nono', allowLocalPorts: [443] }, 'REFUSED_PORT'],
        [{ mode: 'nono', allowLocalPorts: [70000] }, 'PORTS'],
        [{ mode: 'nono', extraFolders: [{ path: 'relative', access: 'read' }] }, 'FOLDERS'],
        [{ mode: 'nono', extraFolders: [{ path: '/srv', access: 'write' }] }, 'FOLDERS'],
      ]) {
        const refused = await store.setProjectSandbox('one', invalid).catch((error) => error);
        expect(refused).toMatchObject({ code: 'INVALID_SANDBOX_SETTING' });
        expect(refused.reason).toBe(reason);
      }
    });

    it('merges the fields a project update names, so a stale copy cannot turn a sandbox off', async () => {
      const { store, runtimeFile } = await makeStore();
      await store.write({ projects: [{ id: 'one', path: '/work/one' }] });
      // A project with no setting starts from the default with empty lists.
      await store.setProjectSandbox('one', { allowHosts: ['github.com'] });
      await expect(store.read()).resolves.toMatchObject({
        projects: [{ id: 'one', sandbox: { mode: 'default', allowHosts: ['github.com'], allowLocalPorts: [], extraFolders: [] } }],
      });
      // One device turns it on; another, still showing Off, adds a port.
      await store.setProjectSandbox('one', { mode: 'nono' });
      await store.setProjectSandbox('one', { allowLocalPorts: [8080] });
      await expect(store.read()).resolves.toMatchObject({
        projects: [{ id: 'one', sandbox: { mode: 'nono', allowHosts: ['github.com'], allowLocalPorts: [8080], extraFolders: [] } }],
      });
      // No field at all is refused.
      await expect(store.setProjectSandbox('one', {})).rejects.toMatchObject({ code: 'INVALID_SANDBOX_SETTING' });

      // An unreadable stored setting runs sandboxed, so that is what a
      // partial update starts from.
      const state = JSON.parse(await readFile(runtimeFile, 'utf8'));
      state.projects[0].sandbox = { mode: 'sometimes' };
      await writeFile(runtimeFile, JSON.stringify(state));
      await store.setProjectSandbox('one', { allowHosts: ['npmjs.org'] });
      await expect(store.read()).resolves.toMatchObject({
        projects: [{ id: 'one', sandbox: { mode: 'nono', allowHosts: ['npmjs.org'], allowLocalPorts: [], extraFolders: [] } }],
      });
    });

    it('does not store the placeholder mode of an unreadable default: an update must name a mode', async () => {
      const { store, runtimeFile } = await makeStore();
      await store.write({ projects: [{ id: 'one', path: '/work/one' }] });
      const state = JSON.parse(await readFile(runtimeFile, 'utf8'));
      await writeFile(runtimeFile, JSON.stringify({ ...state, sandboxDefaults: { mode: 'sometimes' } }));
      for (const patch of [{ acceptedLimits: [] }, { allowHosts: ['github.com'] }]) {
        const refused = await store.setSandboxDefaults(patch).catch((error) => error);
        expect(refused).toMatchObject({ code: 'INVALID_SANDBOX_SETTING', reason: 'MODE' });
      }
      expect(JSON.parse(await readFile(runtimeFile, 'utf8')).sandboxDefaults).toEqual({ mode: 'sometimes' });
      await store.setSandboxDefaults({ mode: 'nono', allowHosts: ['github.com'] });
      expect((await store.read()).sandboxDefaults).toEqual({ mode: 'nono', allowHosts: ['github.com'], acceptedLimits: [] });
      // Readable again: a later update may leave the mode out.
      await store.setSandboxDefaults({ allowHosts: [] });
      expect((await store.read()).sandboxDefaults.mode).toBe('nono');
    });

    it('never takes a sandbox setting from a settings file copied from another machine', async () => {
      const root = await mkdtemp(join(tmpdir(), 'pichamber-ui-settings-'));
      const file = join(root, 'settings.json');
      const runtimeFile = join(root, 'runtime-state.json');
      // A legacy flat file still carries projects; its local fields migrate,
      // but a sandbox setting is only ever made on this host.
      await writeFile(file, JSON.stringify({ projects: [{ id: 'one', path: '/work/one', sandbox: nono }] }));
      const store = createPiUiSettingsStore({ file, runtimeFile });
      const read = await store.read();
      expect(read.projects).toEqual([{ id: 'one', path: '/work/one' }]);
    });
  });
});
