import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';

import { projectEventFrame, registerPiRuntimeRoutes } from './routes.js';

const listen = (app) => new Promise((resolve, reject) => {
  const server = app.listen(0, '127.0.0.1', () => resolve(server));
  const connections = new Set();
  server.on('connection', (socket) => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
  });
  server.__testConnections = connections;
  server.once('error', reject);
});

const close = (server) => new Promise((resolve, reject) => {
  if (!server) return resolve();
  // SSE deliberately keeps a response open. Destroy its test-only sockets
  // before closing the listener so teardown cannot hang forever.
  for (const socket of server.__testConnections ?? []) socket.destroy();
  server.close((error) => error && error.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve());
});

describe('Pi runtime route', () => {
  let server;

  it('projects Open requests with a delivery timestamp and drops invalid ones', () => {
    const frame = (payload) => ({
      protocolVersion: 1,
      kind: 'event',
      event: 'session.openUrl',
      sequence: 9,
      payload: { sessionId: 's-1', directory: '/workspace', ...payload },
    });
    const projected = projectEventFrame(frame({ id: 'open-1', url: 'http://localhost:4000/review', attributed: true, createdAt: 100 }));
    expect(projected).toMatchObject({
      name: 'session.openUrl',
      sessionId: 's-1',
      payload: { id: 'open-1', url: 'http://localhost:4000/review', attributed: true, createdAt: 100 },
    });
    expect(Number.isFinite(projected.payload.serverNow)).toBe(true);
    expect(projectEventFrame(frame({ id: 'open-2', url: 'javascript:alert(1)', attributed: true, createdAt: 1 }))).toBeNull();
    expect(projectEventFrame(frame({ id: 'open-3', url: 'http://x.test', attributed: 'yes', createdAt: 1 }))).toBeNull();
    expect(projectEventFrame(frame({ url: 'http://x.test', attributed: false, createdAt: 1 }))).toBeNull();
  });

  it('projects title-generation announcements and drops malformed ones', () => {
    const frame = (payload) => ({ protocolVersion: 1, kind: 'event', event: 'session.title', sequence: 4, payload: { sessionId: 's-1', directory: '/workspace', ...payload } });
    expect(projectEventFrame(frame({ generating: true }))).toEqual({
      protocolVersion: 1,
      kind: 'event',
      name: 'session.title',
      sequence: 4,
      sessionId: 's-1',
      directory: '/workspace',
      payload: { generating: true },
    });
    expect(projectEventFrame(frame({ generating: false })).payload).toEqual({ generating: false });
    // A non-boolean, a missing flag, and a string that looks like one are all
    // dropped rather than projected as a guess.
    expect(projectEventFrame(frame({ generating: 'yes' }))).toBeNull();
    expect(projectEventFrame(frame({}))).toBeNull();
    expect(projectEventFrame(frame({ generating: 1 }))).toBeNull();
  });

  it('projects archive changes and drops malformed ones', () => {
    const frame = (payload) => ({ protocolVersion: 1, kind: 'event', event: 'session.archive', sequence: 3, payload: { sessionId: 's-1', directory: '/workspace', ...payload } });
    expect(projectEventFrame(frame({ archived: true }))).toEqual({
      protocolVersion: 1, kind: 'event', name: 'session.archive', sequence: 3, sessionId: 's-1', directory: '/workspace', payload: { archived: true },
    });
    expect(projectEventFrame(frame({ archived: 'yes' }))).toBeNull();
  });

  it('keeps only the extension source on a session model event', () => {
    const model = (payload) => projectEventFrame({
      protocolVersion: 1,
      kind: 'event',
      event: 'session.model',
      sequence: 3,
      payload: { sessionId: 'pi-session-mode', directory: '/workspace', model: { providerId: 'p', modelId: 'm' }, ...payload },
    })?.payload;
    expect(model({ source: 'extension' })).toEqual({ model: { providerId: 'p', modelId: 'm' }, source: 'extension' });
    expect(model({ source: 'other' })).toEqual({ model: { providerId: 'p', modelId: 'm' } });
    expect(model({})).toEqual({ model: { providerId: 'p', modelId: 'm' } });
  });

  it('keeps the last extension model choice on a session snapshot', () => {
    const snapshot = (extensionModelSequence) => projectEventFrame({
      protocolVersion: 1,
      kind: 'event',
      event: 'session.snapshot',
      sequence: 8,
      payload: {
        sessionId: 'pi-session-mode',
        directory: '/workspace',
        isStreaming: false,
        lifecycle: 'idle',
        lastSequence: 8,
        extensionModelSequence,
      },
    })?.payload.snapshot;
    expect(snapshot(5)).toMatchObject({ extensionModelSequence: 5 });
    expect(snapshot('5')).not.toHaveProperty('extensionModelSequence');
  });

  it('projects prompt-time files on a live user message start', () => {
    expect(projectEventFrame({
      protocolVersion: 1,
      kind: 'event',
      event: 'assistant.message.start',
      sequence: 4,
      payload: {
        sessionId: 'pi-session-files',
        directory: '/workspace',
        messageId: 'user-1',
        role: 'user',
        text: 'look',
        startedAt: 2,
        files: [
          { type: 'file', id: 'user-1:file:0', index: 0, mime: 'image/png', filename: 'image.png' },
          { type: 'file', id: 'bad', index: 1, mime: `x/${'y'.repeat(300)}`, filename: 'bad.png', url: 'file:///private/path' },
        ],
      },
    })).toMatchObject({
      name: 'assistant.message.start',
      payload: {
        messageId: 'user-1',
        files: [
          { type: 'file', id: 'user-1:file:0', index: 0, mime: 'image/png', filename: 'image.png' },
          { type: 'file', id: 'bad', index: 1, filename: 'bad.png' },
        ],
      },
    });
  });

  it('projects explicit and legacy deletion frames as session.deleted', () => {
    const common = {
      protocolVersion: 1,
      kind: 'event',
      sequence: 9,
      payload: { sessionId: 'pi-session-deleted', directory: '/workspace' },
    };
    expect(projectEventFrame({ ...common, event: 'session.deleted' })).toMatchObject({
      name: 'session.deleted',
      sessionId: 'pi-session-deleted',
      directory: '/workspace',
      payload: {},
    });
    expect(projectEventFrame({
      ...common,
      event: 'session.lifecycle',
      payload: { ...common.payload, state: 'idle', deleted: true },
    })).toMatchObject({ name: 'session.deleted', payload: {} });
  });

  it('passes a draft session\'s mark through and drops any other value', () => {
    const base = {
      protocolVersion: 1,
      kind: 'event',
      event: 'session.deleted',
      sequence: 10,
      payload: { sessionId: 'pi-draft', directory: '/workspace' },
    };
    expect(projectEventFrame({ ...base, draft: true })).toMatchObject({ name: 'session.deleted', draft: true });
    expect(projectEventFrame({ ...base, draft: 'yes' })).not.toHaveProperty('draft');
    expect(projectEventFrame(base)).not.toHaveProperty('draft');
  });

  afterEach(async () => {
    await close(server);
    server = undefined;
  });

  it('discards a draft session through its own route', async () => {
    const calls = [];
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
      request: async (command, payload) => {
        calls.push({ command, payload });
        return { discarded: payload.sessionId === 'pi-draft', private: 'never-expose-this' };
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime, archiveStore: { read: async () => ({}) } });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi/sessions`;

    const discarded = await fetch(`${base}/pi-draft/discard-draft?directory=%2Fworkspace`, { method: 'POST' });
    expect(discarded.status).toBe(200);
    await expect(discarded.json()).resolves.toEqual({ discarded: true });
    const kept = await fetch(`${base}/pi-session/discard-draft`, { method: 'POST' });
    await expect(kept.json()).resolves.toEqual({ discarded: false });
    expect(calls).toEqual([
      { command: 'sessions.discardDraft', payload: { sessionId: 'pi-draft', directory: '/workspace' } },
      { command: 'sessions.discardDraft', payload: { sessionId: 'pi-session' } },
    ]);
  });

  it('returns only public daemon health fields and marks an unavailable daemon as a service failure', async () => {
    const runtime = {
      health: async () => ({
        state: 'ready',
        protocolVersion: 1,
        capabilities: ['sessions.prompt'],
        endpoint: '/private/socket',
        credential: 'never-expose-this',
        pid: 123,
      }),
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);

    const ready = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/runtime`);
    expect(ready.status).toBe(200);
    await expect(ready.json()).resolves.toEqual({
      state: 'ready',
      protocolVersion: 1,
      capabilities: ['sessions.prompt'],
    });

    runtime.health = async () => ({
      state: 'unavailable',
      protocolVersion: 1,
      error: { code: 'DAEMON_UNAVAILABLE' },
    });
    const unavailable = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/runtime`);
    expect(unavailable.status).toBe(503);
    await expect(unavailable.json()).resolves.toEqual({
      state: 'unavailable',
      protocolVersion: 1,
      error: { code: 'DAEMON_UNAVAILABLE' },
    });
  });

  it('asks the main daemon for a non-waiting health answer and maps DAEMON_STARTING to 503', async () => {
    const healthCalls = [];
    const runtime = {
      health: async (options) => {
        healthCalls.push(options);
        return { state: 'unavailable', protocolVersion: 1, error: { code: 'DAEMON_STARTING' } };
      },
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);

    const starting = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/runtime`);
    expect(starting.status).toBe(503);
    await expect(starting.json()).resolves.toEqual({
      state: 'unavailable',
      protocolVersion: 1,
      error: { code: 'DAEMON_STARTING' },
    });
    expect(healthCalls).toEqual([{ waitForStart: false }]);
  });

  it('serves PiChamber UI settings, session folders, custom themes, and update metadata without removed routes', async () => {
    let settings = { themeMode: 'dark', serverUpdateChannel: 'rc' };
    let sessionFolders = { exists: false };
    const updateChecker = vi.fn(async (options) => options.instanceMode === 'server'
      ? { available: true, currentVersion: '1.0.0', version: '1.1.0-rc.2', channel: 'rc' }
      : { available: false, currentVersion: '1.0.0', channel: options.channel });
    const updateLauncher = vi.fn(() => ({
      success: true,
      jobId: '10000000-0000-4000-8000-000000000001',
      state: 'queued',
    }));
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, {
      getPiSessionDaemonRuntime: () => null,
      uiSettingsStore: {
        read: async () => settings,
        write: async (changes) => (settings = { ...settings, ...changes }),
      },
      sessionFoldersStore: {
        read: async () => sessionFolders,
        write: async (snapshot) => (sessionFolders = { exists: true, ...snapshot }),
      },
      listCustomThemes: async () => [{ metadata: { id: 'custom' } }],
      updateChecker,
      updateCapabilityResolver: () => ({ supported: true, code: 'SUPPORTED', packageManager: 'npm' }),
      updateLauncher,
      updateJobReader: async (id) => ({ id, state: 'installing', startedAt: 1, updatedAt: 2 }),
    });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}`;

    await expect((await fetch(`${base}/api/pi/ui-settings`)).json()).resolves.toEqual({ themeMode: 'dark', serverUpdateChannel: 'rc' });
    await expect((await fetch(`${base}/api/pi/ui-settings`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ language: 'en' }),
    })).json()).resolves.toEqual({ themeMode: 'dark', serverUpdateChannel: 'rc', language: 'en' });
    await expect((await fetch(`${base}/api/pi/session-folders`)).json()).resolves.toEqual({ exists: false });
    await expect((await fetch(`${base}/api/pi/session-folders`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: 1, foldersMap: {}, collapsedFolderIds: [], updatedAt: 1 }),
    })).json()).resolves.toEqual({ exists: true, version: 1, foldersMap: {}, collapsedFolderIds: [], updatedAt: 1 });
    await expect((await fetch(`${base}/api/pi/themes`)).json()).resolves.toEqual({ themes: [{ metadata: { id: 'custom' } }] });
    await expect((await fetch(`${base}/api/pi/update-check?appType=web`)).json()).resolves.toEqual({ available: false, currentVersion: '1.0.0', channel: 'rc' });
    await expect((await fetch(`${base}/api/pi/update-check?appType=mobile-capacitor`)).json()).resolves.toEqual({ available: false, currentVersion: '1.0.0', channel: 'stable' });
    await expect((await fetch(`${base}/api/pi/update-check?appType=mobile-capacitor&channel=rc`)).json()).resolves.toEqual({ available: false, currentVersion: '1.0.0', channel: 'rc' });
    await expect((await fetch(`${base}/api/pi/update-check?appType=mobile-capacitor&channel=nightly`)).json()).resolves.toEqual({ available: false, currentVersion: '1.0.0', channel: 'stable' });
    await expect((await fetch(`${base}/api/pi/update-check?appType=desktop-electron&channel=rc`)).json()).resolves.toEqual({ available: false, currentVersion: '1.0.0', channel: 'stable' });
    const installResponse = await fetch(`${base}/api/pi/update-install`, { method: 'POST' });
    expect(installResponse.status).toBe(202);
    await expect(installResponse.json()).resolves.toEqual({
      success: true,
      autoRestart: true,
      jobId: '10000000-0000-4000-8000-000000000001',
      state: 'queued',
      channel: 'rc',
      targetVersion: '1.1.0-rc.2',
    });
    expect(updateChecker).toHaveBeenCalledWith(expect.objectContaining({ channel: 'rc', instanceMode: 'server' }));
    expect(updateLauncher).toHaveBeenCalledWith(expect.objectContaining({
      channel: 'rc',
      targetVersion: '1.1.0-rc.2',
    }));
    const statusResponse = await fetch(`${base}/api/pi/update-install/10000000-0000-4000-8000-000000000001`);
    expect(statusResponse.status).toBe(200);
    await expect(statusResponse.json()).resolves.toMatchObject({ state: 'installing' });
  });

  it('returns updater launch failures and missing job status explicitly', async () => {
    const app = express();
    registerPiRuntimeRoutes(app, {
      getPiSessionDaemonRuntime: () => null,
      updateCapabilityResolver: () => ({ supported: true, code: 'SUPPORTED', packageManager: 'npm' }),
      currentVersionReader: () => '1.0.0',
      uiSettingsStore: { read: async () => ({ serverUpdateChannel: 'stable' }), write: async () => ({}) },
      updateChecker: async () => ({ available: true, version: '2.0.0', currentVersion: '1.0.0', channel: 'stable' }),
      updateLauncher: async (options) => ({
        success: false,
        jobId: '10000000-0000-4000-8000-000000000001',
        error: `Could not start ${options.packageManager} updater for ${options.previousVersion}`,
      }),
      updateJobReader: async () => null,
    });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}`;

    const installResponse = await fetch(`${base}/api/pi/update-install`, { method: 'POST' });
    expect(installResponse.status).toBe(409);
    await expect(installResponse.json()).resolves.toMatchObject({
      success: false,
      jobId: '10000000-0000-4000-8000-000000000001',
      error: 'Could not start npm updater for 1.0.0',
    });

    const statusResponse = await fetch(`${base}/api/pi/update-install/10000000-0000-4000-8000-000000000001`);
    expect(statusResponse.status).toBe(404);
  });

  it('rejects web updates when the current install is not owned by a trusted package manager', async () => {
    const app = express();
    registerPiRuntimeRoutes(app, {
      getPiSessionDaemonRuntime: () => null,
      updateCapabilityResolver: () => ({
        supported: false,
        code: 'UNSUPPORTED_INSTALL',
        error: 'This PiChamber copy is not a supported global package-manager install.',
      }),
      updateLauncher: () => { throw new Error('must not run'); },
    });
    server = await listen(app);

    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/update-install`, { method: 'POST' });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      success: false,
      code: 'UNSUPPORTED_INSTALL',
      error: 'This PiChamber copy is not a supported global package-manager install.',
      commands: [],
    });
  });

  it('returns compose pull commands when the server is a Docker deployment', async () => {
    const app = express();
    registerPiRuntimeRoutes(app, {
      getPiSessionDaemonRuntime: () => null,
      updateCapabilityResolver: () => ({
        supported: false,
        code: 'DOCKER_DEPLOYMENT',
        error: 'Pull the newer image and recreate the container.',
        commands: ['docker compose pull', 'docker compose up -d'],
      }),
      updateLauncher: () => { throw new Error('must not run'); },
    });
    server = await listen(app);

    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/update-install`, { method: 'POST' });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      success: false,
      code: 'DOCKER_DEPLOYMENT',
      error: 'Pull the newer image and recreate the container.',
      commands: ['docker compose pull', 'docker compose up -d'],
    });
  });

  it('generates a task name with the configured small model without exposing model details', async () => {
    const calls = [];
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, {
      getPiSessionDaemonRuntime: () => null,
      settingsStore: {
        read: async () => ({ smallModel: { providerId: 'provider', modelId: 'small' } }),
      },
      smallModelGenerator: async (input) => {
        calls.push(input);
        return { text: 'fix-auth-timeout' };
      },
    });
    server = await listen(app);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/small-model/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ directory: '/repo', prompt: 'Fix the authentication timeout' }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ text: 'fix-auth-timeout' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      directory: '/repo',
      model: { providerId: 'provider', modelId: 'small' },
    });
    expect(calls[0].prompt).toContain('Fix the authentication timeout');
  });

  it('pushes the title settings after the session defaults change', async () => {
    const changes = [];
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, {
      getPiSessionDaemonRuntime: () => undefined,
      settingsStore: {
        read: async () => ({ version: 1 }),
        update: async (patch) => ({ version: 1, ...patch }),
      },
      onPiChamberSettingsChanged: () => changes.push('changed'),
    });
    server = await listen(app);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/settings/defaults`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoGenerateTitles: true }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ pichamber: { version: 1, autoGenerateTitles: true } });
    expect(changes).toEqual(['changed']);
  });

  it('lists and selects only daemon-owned projects', async () => {
    const calls = [];
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: ['projects.list', 'projects.select'] }),
      request: async (command, payload) => {
        calls.push({ command, payload });
        if (command === 'projects.list') return { projects: [{ directory: '/workspace', selected: true, cwd: '/private' }] };
        return { directory: '/workspace', endpoint: '/private/socket' };
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);

    const list = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/projects`);
    await expect(list.json()).resolves.toEqual({ projects: [{ directory: '/workspace', selected: true }] });
    const select = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/projects/select`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ directory: '/workspace' }),
    });
    await expect(select.json()).resolves.toEqual({ directory: '/workspace' });
    expect(calls).toEqual([
      { command: 'projects.list', payload: undefined },
      { command: 'projects.select', payload: { directory: '/workspace' } },
    ]);
  });

  it('projects Pi provider metadata without credentials or private model data', async () => {
    const runtime = {
      request: async (command) => {
        expect(command).toBe('providers.list');
        return { providers: [{ id: 'provider', label: 'Provider', authenticated: true, secret: 'never-public', models: [{ id: 'model', providerId: 'provider', label: 'Model', contextWindow: 100, supportsThinking: true, thinkingLevels: ['low', 'minimal', 'bad', 'max'] }] }] };
      },
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/providers`);
    await expect(response.json()).resolves.toEqual({ providers: [{ id: 'provider', label: 'Provider', authenticated: true, models: [{ id: 'model', providerId: 'provider', label: 'Model', contextWindow: 100, supportsThinking: true, thinkingLevels: ['low', 'minimal', 'max'] }] }] });
  });

  it('writes custom provider models through the daemon without projecting config credentials or headers', async () => {
    const calls = [];
    const runtime = {
      request: async (command, payload) => {
        calls.push({ command, payload });
        if (command === 'providers.config.get') return { config: null };
        if (command === 'providers.models.set') return { config: {
          providerId: 'custom', label: 'Custom', baseUrl: 'https://api.example.test/v1', api: 'openai-completions',
          apiKey: 'never-public', headers: { Authorization: 'never-public' },
          models: [{
            id: 'model', providerId: 'custom', label: 'Model', contextWindow: 100, maxTokens: 50,
            supportsThinking: true, input: ['text', 'image'], samplingParams: { temperature: 0.2 },
            compat: { supportsStrictMode: true }, headers: { 'X-Model': 'never-public' }, private: true,
          }],
        } };
        throw new Error(`Unexpected command ${command}`);
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi/providers/custom`;
    await expect((await fetch(`${base}/config`)).json()).resolves.toEqual({ config: null });
    const response = await fetch(`${base}/models`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Custom', baseUrl: 'https://api.example.test/v1', api: 'openai-completions', apiKeyReference: '{env:CUSTOM_KEY}', models: [{ id: 'model', providerId: 'custom', label: 'Model' }] }),
    });
    await expect(response.json()).resolves.toEqual({ config: {
      providerId: 'custom', label: 'Custom', baseUrl: 'https://api.example.test/v1', api: 'openai-completions',
      models: [{
        id: 'model', providerId: 'custom', label: 'Model', contextWindow: 100, maxTokens: 50,
        supportsThinking: true, input: ['text', 'image'],
      }],
    } });
    expect(calls).toEqual([
      { command: 'providers.config.get', payload: { providerId: 'custom' } },
      { command: 'providers.models.set', payload: { providerId: 'custom', label: 'Custom', baseUrl: 'https://api.example.test/v1', api: 'openai-completions', apiKeyReference: '{env:CUSTOM_KEY}', models: [{ id: 'model', providerId: 'custom', label: 'Model' }] } },
    ]);
  });

  it('adds a single provider model through the daemon without projecting credentials or headers', async () => {
    const calls = [];
    const runtime = {
      request: async (command, payload) => {
        calls.push({ command, payload });
        if (command === 'providers.models.add') {
          if (typeof payload?.model?.id !== 'string' || payload.model.id.trim().length === 0) {
            throw Object.assign(new Error('The provider model request is invalid.'), { code: 'INVALID_ARGUMENT' });
          }
          return { config: {
          providerId: 'custom', label: 'Custom', baseUrl: 'https://api.example.test/v1', api: 'openai-completions',
          apiKey: 'never-public', headers: { Authorization: 'never-public' },
          models: [
            { id: 'model-1', providerId: 'custom', label: 'Model 1' },
            { id: 'model-2', providerId: 'custom', label: 'Model 2', contextWindow: 32_000, supportsThinking: true, private: true },
          ],
        }, deferred: true };
        }
        throw new Error(`Unexpected command ${command}`);
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi/providers/custom/models`;
    const response = await fetch(base, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'model-2', name: 'Model 2', contextWindow: 32_000, reasoning: true }),
    });
    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ config: {
      providerId: 'custom', label: 'Custom', baseUrl: 'https://api.example.test/v1', api: 'openai-completions',
      models: [
        { id: 'model-1', providerId: 'custom', label: 'Model 1' },
        { id: 'model-2', providerId: 'custom', label: 'Model 2', contextWindow: 32_000, supportsThinking: true },
      ],
    }, deferred: true });
    expect(calls).toEqual([
      { command: 'providers.models.add', payload: { providerId: 'custom', model: { id: 'model-2', name: 'Model 2', contextWindow: 32_000, reasoning: true } } },
    ]);
    const invalid = await fetch(base, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: '   ', label: 'Bad' }),
    });
    expect(invalid.status).toBe(400);
  });

  it('forwards supported model fields while dropping unsupported and unknown keys', async () => {
    const calls = [];
    const runtime = {
      request: async (command, payload) => {
        calls.push({ command, payload });
        return { config: { providerId: 'custom', label: 'Custom', baseUrl: 'https://api.example.test/v1', api: 'openai-completions', models: [] } };
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi/providers/custom/models`;
    const advanced = {
      id: 'model-2', name: 'Model 2', api: 'openai-responses', baseUrl: 'https://override.example.test/v1',
      reasoning: true, thinkingLevelMap: { low: 'low-effort' }, input: ['text'], contextWindow: 64_000, maxTokens: 8_192,
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, samplingParams: { temperature: 0.7 },
      compat: { supportsStrictMode: true }, headers: { 'X-Model': 'secret' }, unknownField: 'dropped',
    };
    const response = await fetch(base, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(advanced),
    });
    expect(response.status).toBe(201);
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe('providers.models.add');
    expect(calls[0].payload.providerId).toBe('custom');
    expect(calls[0].payload.model).toEqual({
      id: 'model-2', name: 'Model 2', reasoning: true,
      thinkingLevelMap: { low: 'low-effort' }, input: ['text'], contextWindow: 64_000, maxTokens: 8_192,
    });
    // Light shape rejection stays at the route before reaching the daemon.
    const badShapes = [
      { id: 'm', contextWindow: 'large' },
      { id: 'm', input: {} },
      { id: 'm', thinkingLevelMap: [] },
    ];
    for (const body of badShapes) {
      const invalid = await fetch(base, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(invalid.status).toBe(400);
    }
    expect(calls).toHaveLength(1);
  });

  it('preserves deferred status for accepted Pi mutations', async () => {
    const runtime = {
      request: async (command) => {
        if (command === 'settings.set') return { global: {}, project: { trusted: false }, deferred: true };
        if (command === 'resources.update') return { skills: [], prompts: [], agents: [], deferred: true };
        if (command === 'providers.models.set') return {
          config: {
            providerId: 'custom',
            label: 'Custom',
            baseUrl: 'https://api.example.test/v1',
            api: 'openai-completions',
            models: [],
          },
          deferred: true,
        };
        throw new Error(`Unexpected command ${command}`);
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi`;

    await expect((await fetch(`${base}/settings/pi`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'global', defaultThinking: 'high' }),
    })).json()).resolves.toEqual({
      pi: { global: {}, project: { trusted: false } },
      deferred: true,
    });
    await expect((await fetch(`${base}/resources/resource-1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Updated' }),
    })).json()).resolves.toEqual({ skills: [], prompts: [], agents: [], deferred: true });
    await expect((await fetch(`${base}/providers/custom/models`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Custom', baseUrl: 'https://api.example.test/v1', models: [] }),
    })).json()).resolves.toEqual({
      config: {
        providerId: 'custom',
        label: 'Custom',
        baseUrl: 'https://api.example.test/v1',
        api: 'openai-completions',
        models: [],
      },
      deferred: true,
    });
  });

  it('forwards provider login without returning API keys and projects only interactive login state', async () => {
    const calls = [];
    const runtime = {
      request: async (command, payload) => {
        calls.push({ command, payload });
        if (command === 'providers.status') return { providerId: 'provider', authenticated: false, credential: 'never-public' };
        if (command === 'providers.login') return { login: {
          id: 'login-1', providerId: 'provider', state: 'pending',
          deviceCode: { userCode: 'ABCD', verificationUri: 'https://example.test/device', secret: 'never-public' },
        } };
        if (command === 'providers.login.respond') return { login: {
          id: 'login-1', providerId: 'provider', state: 'failed',
          error: { code: 'PROVIDER_AUTH_REQUIRED', message: 'OAuth state mismatch', stack: 'never-public' },
        } };
        if (command === 'providers.logout') return { providerId: 'provider', authenticated: false };
        throw new Error(`Unexpected command ${command}`);
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi/providers/provider`;

    await expect((await fetch(`${base}/status`)).json()).resolves.toEqual({ providerId: 'provider', authenticated: false });
    const login = await fetch(`${base}/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'api_key', apiKey: 'never-return-this' }) });
    expect(login.status).toBe(202);
    await expect(login.json()).resolves.toEqual({ login: { id: 'login-1', providerId: 'provider', state: 'pending', deviceCode: { userCode: 'ABCD', verificationUri: 'https://example.test/device' } } });
    await expect((await fetch(`${base}/login/login-1/respond`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: 'manual-code' }) })).json()).resolves.toEqual({
      login: { id: 'login-1', providerId: 'provider', state: 'failed', error: { code: 'PROVIDER_AUTH_REQUIRED', message: 'OAuth state mismatch' } },
    });
    await expect((await fetch(`${base}/logout`, { method: 'POST' })).json()).resolves.toEqual({ providerId: 'provider', authenticated: false });
    expect(calls).toEqual([
      { command: 'providers.status', payload: { providerId: 'provider' } },
      { command: 'providers.login', payload: { providerId: 'provider', type: 'api_key', apiKey: 'never-return-this' } },
      { command: 'providers.login.respond', payload: { providerId: 'provider', loginId: 'login-1', value: 'manual-code' } },
      { command: 'providers.logout', payload: { providerId: 'provider' } },
    ]);
  });

  it('forwards a choose answer with its note and refuses a note without a choice', async () => {
    const calls = [];
    const runtime = {
      request: async (command, payload) => {
        calls.push({ command, payload });
        return { resolved: payload.requestId !== 'gone' };
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const respond = (body) => fetch(`http://127.0.0.1:${server.address().port}/api/pi/extensions/respond`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });

    expect((await respond({ requestId: 'r1', value: 'b', note: 'darker header' })).status).toBe(204);
    expect((await respond({ requestId: 'r1', value: 'b' })).status).toBe(204);
    expect((await respond({ requestId: 'r1', note: 'no choice' })).status).toBe(400);
    expect((await respond({ requestId: 'r1', value: 'b', note: 7 })).status).toBe(400);
    expect((await respond({ requestId: 'r1', value: 'b', note: 'x'.repeat(2001) })).status).toBe(400);
    const gone = await respond({ requestId: 'gone', value: 'b' });
    expect(gone.status).toBe(404);
    await expect(gone.json()).resolves.toEqual({ error: { code: 'EXTENSION_DIALOG_NOT_PENDING' } });
    expect(calls).toEqual([
      { command: 'extensions.respond', payload: { requestId: 'r1', value: 'b', note: 'darker header' } },
      { command: 'extensions.respond', payload: { requestId: 'r1', value: 'b' } },
      { command: 'extensions.respond', payload: { requestId: 'gone', value: 'b' } },
    ]);
  });

  it('keeps Pi-owned settings and PiChamber defaults distinct', async () => {
    const settingsStore = {
      read: async () => ({ version: 1, defaultModel: { providerId: 'pichamber', modelId: 'default' } }),
      update: async (patch) => ({ version: 1, ...patch }),
    };
    const runtime = {
      request: async (command, payload) => {
        if (command === 'settings.get') return {
          global: { defaultProvider: 'pi', defaultModel: 'model', defaultThinking: 'medium' },
          project: { trusted: false },
        };
        expect(command).toBe('settings.set');
        expect(payload).toEqual({ scope: 'global', defaultThinking: 'high' });
        return { global: { defaultThinking: 'high' }, project: { trusted: false } };
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, {
      getPiSessionDaemonRuntime: () => runtime,
      settingsStore,
      uiSettingsStore: { read: async () => ({}), write: async () => ({}) },
    });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi/settings`;
    await expect((await fetch(base)).json()).resolves.toEqual({
      pi: { global: { defaultProvider: 'pi', defaultModel: 'model', defaultThinking: 'medium' }, project: { trusted: false } },
      pichamber: { version: 1, defaultModel: { providerId: 'pichamber', modelId: 'default' } },
    });
    await expect((await fetch(`${base}/pi`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope: 'global', defaultThinking: 'high' }) })).json()).resolves.toEqual({
      pi: { global: { defaultThinking: 'high' }, project: { trusted: false } },
    });
    await expect((await fetch(`${base}/defaults`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ defaultThinking: 'low' }) })).json()).resolves.toEqual({ pichamber: { version: 1, defaultThinking: 'low' } });
  });

  it('projects native resources without exposing daemon filesystem paths', async () => {
    const calls = [];
    const runtime = {
      request: async (command, payload) => {
        calls.push({ command, payload });
        return {
          skills: [{ id: 'skill-1', kind: 'skill', name: 'review', description: 'Review', location: 'global', filePath: '/private/skill/SKILL.md' }],
          prompts: [{ id: 'prompt-1', kind: 'prompt', name: 'review', location: 'project', content: 'Review it', editable: true, filePath: '/private/.pi/prompts/review.md' }],
          agents: [{ id: 'agents-1', kind: 'agents', name: 'AGENTS.md', location: 'global', content: 'Rules', editable: true, filePath: '/private/AGENTS.md' }],
        };
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi/resources`;
    const listed = await fetch(base);
    await expect(listed.json()).resolves.toEqual({
      skills: [{ id: 'skill-1', kind: 'skill', name: 'review', description: 'Review', location: 'global' }],
      prompts: [{ id: 'prompt-1', kind: 'prompt', name: 'review', location: 'project', content: 'Review it', editable: true }],
      agents: [{ id: 'agents-1', kind: 'agents', name: 'AGENTS.md', location: 'global', content: 'Rules', editable: true }],
    });
    const updated = await fetch(`${base}/agents-1`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'Updated rules' }) });
    expect(updated.status).toBe(200);
    expect(calls).toEqual([{ command: 'resources.list', payload: undefined }, { command: 'resources.update', payload: { resourceId: 'agents-1', content: 'Updated rules' } }]);
  });

  it('uploads opaque attachments and resolves them only across the private prompt adapter', async () => {
    const calls = [];
    const attachmentStore = {
      create: async (input) => ({ id: 'attachment-1', name: input.filename, mime: input.mime, size: 3, expiresAt: 3_600_000, path: '/never-public' }),
      resolve: async (ids) => {
        expect(ids).toEqual(['attachment-1']);
        return [{ id: 'attachment-1', name: 'note.txt', mime: 'text/plain', size: 3, path: '/private/upload' }];
      },
    };
    const runtime = {
      request: async (command, payload) => {
        calls.push({ command, payload });
        return command === 'sessions.prompt' ? { accepted: true, messageId: 'message-1' } : {};
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime, attachmentStore });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi`;

    const upload = await fetch(`${base}/attachments`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ filename: 'note.txt', mime: 'text/plain', base64: 'YWJj' }) });
    expect(upload.status).toBe(201);
    await expect(upload.json()).resolves.toEqual({ attachment: { id: 'attachment-1', name: 'note.txt', mime: 'text/plain', size: 3, expiresAt: 3_600_000 } });
    const prompt = await fetch(`${base}/sessions/session-1/prompt`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'read this', streamEpoch: 'epoch-routes', attachments: [{ id: 'attachment-1' }] }) });
    expect(prompt.status).toBe(202);
    expect(calls).toEqual([{ command: 'sessions.prompt', payload: { sessionId: 'session-1', text: 'read this', streamEpoch: 'epoch-routes', attachments: [{ id: 'attachment-1', name: 'note.txt', mime: 'text/plain', size: 3, path: '/private/upload' }] } }]);
  });

  it('forwards the send operation id and reports a deduplicated receipt with consumed attachments', async () => {
    const calls = [];
    const consumed = [];
    const attachmentStore = {
      resolve: async (ids) => ids.map((id) => ({ id, name: 'note.txt', mime: 'text/plain', size: 3, path: '/private/upload' })),
      consume: async (ids) => consumed.push(...ids),
    };
    const runtime = {
      request: async (command, payload) => {
        calls.push({ command, payload });
        // The daemon deduplicates: the second identical send returns the
        // original receipt with deduplicated: true and never executes.
        return { accepted: true, messageId: 'message-1', ...(calls.length > 1 ? { deduplicated: true } : {}) };
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime, attachmentStore });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi`;

    const send = () => fetch(`${base}/sessions/session-1/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'one intent', operationId: 'op-1', streamEpoch: 'epoch-routes', attachments: [{ id: 'attachment-1' }] }),
    });
    const first = await send();
    expect(first.status).toBe(202);
    await expect(first.json()).resolves.toEqual({ accepted: true, messageId: 'message-1' });
    const duplicate = await send();
    expect(duplicate.status).toBe(202);
    await expect(duplicate.json()).resolves.toEqual({ accepted: true, messageId: 'message-1', deduplicated: true });
    // Attachments resolve on both sends (retired entries resolve) and
    // consumption stays idempotent.
    expect(consumed).toEqual(['attachment-1', 'attachment-1']);
    expect(calls).toHaveLength(2);
    expect(calls[1].payload.operationId).toBe('op-1');
  });

  it('rejects invalid send ids and maps stale epoch/payload mismatch (409) and expiry (410)', async () => {
    const runtime = {
      request: async (_command, payload) => {
        if (payload.operationId === 'op-stale') {
          const error = new Error('stale');
          error.code = 'STALE_STREAM_EPOCH';
          throw error;
        }
        if (payload.operationId === 'op-mismatch') {
          const error = new Error('mismatch');
          error.code = 'OPERATION_PAYLOAD_MISMATCH';
          throw error;
        }
        if (payload.operationId === 'op-expired') {
          const error = new Error('expired');
          error.code = 'OPERATION_EXPIRED';
          throw error;
        }
        return { accepted: true, messageId: 'message-1' };
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi`;

    const invalid = await fetch(`${base}/sessions/session-1/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello', operationId: 'bad id with spaces', streamEpoch: 'epoch-routes' }),
    });
    expect(invalid.status).toBe(400);
    await expect(invalid.json()).resolves.toEqual({ error: { code: 'INVALID_ARGUMENT' } });

    const invalidMessage = await fetch(`${base}/sessions/session-1/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello', messageId: '' }),
    });
    expect(invalidMessage.status).toBe(400);
    await expect(invalidMessage.json()).resolves.toEqual({ error: { code: 'INVALID_ARGUMENT' } });

    const missingEpoch = await fetch(`${base}/sessions/session-1/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello', operationId: 'op-missing-epoch' }),
    });
    expect(missingEpoch.status).toBe(400);

    const stale = await fetch(`${base}/sessions/session-1/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello', operationId: 'op-stale', streamEpoch: 'epoch-retired' }),
    });
    expect(stale.status).toBe(409);
    await expect(stale.json()).resolves.toEqual({ error: { code: 'STALE_STREAM_EPOCH' } });

    const mismatch = await fetch(`${base}/sessions/session-1/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello', operationId: 'op-mismatch', streamEpoch: 'epoch-routes' }),
    });
    expect(mismatch.status).toBe(409);
    await expect(mismatch.json()).resolves.toEqual({ error: { code: 'OPERATION_PAYLOAD_MISMATCH' } });

    const expired = await fetch(`${base}/sessions/session-1/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello', operationId: 'op-expired', streamEpoch: 'epoch-routes' }),
    });
    expect(expired.status).toBe(410);
    await expect(expired.json()).resolves.toEqual({ error: { code: 'OPERATION_EXPIRED' } });
  });

  it('exposes an exact send-receipt lookup without invoking Pi', async () => {
    const calls = [];
    const runtime = {
      request: async (command, payload) => {
        calls.push({ command, payload });
        if (command === 'sessions.sendReceipt') {
          if (payload.operationId === 'op-accepted') {
            return { status: 'accepted', receipt: { accepted: true, messageId: 'message-1' } };
          }
          return { status: payload.operationId === 'op-pending' ? 'pending' : payload.operationId === 'op-expired' ? 'expired' : 'unknown' };
        }
        return { accepted: true, messageId: 'message-1' };
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi/sessions/session-1/send-receipt`;

    const accepted = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'prompt', operationId: 'op-accepted', streamEpoch: 'epoch-routes' }),
    });
    expect(accepted.status).toBe(200);
    await expect(accepted.json()).resolves.toEqual({ status: 'accepted', receipt: { accepted: true, messageId: 'message-1' } });

    const pending = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'steer', operationId: 'op-pending', streamEpoch: 'epoch-routes' }),
    });
    expect(pending.status).toBe(200);
    // Pending carries no receipt: the outcome is still being accepted.
    await expect(pending.json()).resolves.toEqual({ status: 'pending' });

    const expired = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'prompt', operationId: 'op-expired', streamEpoch: 'epoch-routes' }),
    });
    expect(expired.status).toBe(200);
    await expect(expired.json()).resolves.toEqual({ status: 'expired' });

    const unknown = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'followUp', operationId: 'op-unknown', streamEpoch: 'epoch-routes' }),
    });
    expect(unknown.status).toBe(200);
    await expect(unknown.json()).resolves.toEqual({ status: 'unknown' });

    const missingEpoch = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'followUp', operationId: 'op-no-epoch' }),
    });
    expect(missingEpoch.status).toBe(200);
    await expect(missingEpoch.json()).resolves.toEqual({ status: 'unknown' });

    expect(calls.filter((call) => call.command === 'sessions.sendReceipt')).toHaveLength(5);
    expect(calls[0].payload).toEqual({ kind: 'prompt', sessionId: 'session-1', operationId: 'op-accepted', streamEpoch: 'epoch-routes' });

    const invalidKind = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'promptx', operationId: 'op-accepted' }),
    });
    expect(invalidKind.status).toBe(400);

    const invalidId = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'prompt', operationId: 'bad id' }),
    });
    expect(invalidId.status).toBe(400);
  });

  it('streams binary attachments with bounded metadata and deletes unused uploads', async () => {
    const calls = [];
    const attachmentStore = {
      createFromStream: async ({ filename, mime, stream }) => {
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        calls.push({ filename, mime, body: Buffer.concat(chunks).toString('utf8') });
        return { id: 'binary-1', name: filename, mime, size: 5, expiresAt: 4_000 };
      },
      remove: async (id) => calls.push({ removed: id }),
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => null, attachmentStore });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi/attachments`;

    const upload = await fetch(base, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-PiChamber-Filename': encodeURIComponent('notes ü.txt'),
        'X-PiChamber-Mime': 'text/plain',
      },
      body: 'hello',
    });
    expect(upload.status).toBe(201);
    await expect(upload.json()).resolves.toEqual({
      attachment: { id: 'binary-1', name: 'notes ü.txt', mime: 'text/plain', size: 5, expiresAt: 4_000 },
    });
    expect((await fetch(`${base}/binary-1`, { method: 'DELETE' })).status).toBe(204);
    expect(calls).toEqual([
      { filename: 'notes ü.txt', mime: 'text/plain', body: 'hello' },
      { removed: 'binary-1' },
    ]);
  });

  it('proxies a cwd-scoped session collection without exposing private daemon details', async () => {
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: ['sessions.list'] }),
      request: async (command, payload) => {
        expect(command).toBe('sessions.list');
        expect(payload).toEqual({ directory: '/workspace' });
        return {
          sessions: [{
            session: {
              id: 'pi-session-1',
              directory: '/workspace',
              createdAt: 1,
              updatedAt: 2,
            },
            updatedAt: 2,
          }],
          endpoint: '/private/socket',
          credential: 'never-expose-this',
        };
      },
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);

    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/sessions?directory=%2Fworkspace`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      sessions: [{
        session: {
          id: 'pi-session-1',
          directory: '/workspace',
          createdAt: 1,
          updatedAt: 2,
        },
        updatedAt: 2,
      }],
    });
  });

  it('whitelists live list status and drops a malformed one without failing the row', async () => {
    const row = (id, live) => ({
      session: { id, directory: '/workspace', createdAt: 1, updatedAt: 2 },
      updatedAt: 2,
      ...(live !== undefined ? { live } : {}),
    });
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: ['sessions.list'] }),
      request: async () => ({
        streamEpoch: 'epoch-1',
        sessions: [
          row('busy', { lifecycle: 'busy', sequence: 7, runStartedAt: 100, serverNow: 200, cwd: '/private', pid: 42 }),
          row('retry', { lifecycle: 'retry', sequence: 8, retry: { attempt: 2, next: 300, message: 'rate limited', raw: { secret: 'x' } }, serverNow: 200 }),
          row('idle', { lifecycle: 'idle', sequence: 9, serverNow: 200 }),
          row('bad-state', { lifecycle: 'compacting', sequence: 1 }),
          row('bad-sequence', { lifecycle: 'busy', sequence: -1 }),
          row('bad-shape', 'busy'),
          row('none'),
        ],
      }),
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);

    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/sessions?directory=%2Fworkspace`);
    expect(response.status).toBe(200);
    const body = await response.json();
    const byId = new Map(body.sessions.map((item) => [item.session.id, item]));
    expect(body.sessions).toHaveLength(7);
    expect(byId.get('busy').live).toEqual({ lifecycle: 'busy', sequence: 7, runStartedAt: 100, serverNow: 200 });
    expect(byId.get('retry').live).toEqual({ lifecycle: 'retry', sequence: 8, retry: { attempt: 2, next: 300, message: 'rate limited' }, serverNow: 200 });
    expect(byId.get('idle').live).toEqual({ lifecycle: 'idle', sequence: 9, serverNow: 200 });
    for (const id of ['bad-state', 'bad-sequence', 'bad-shape', 'none']) {
      expect(byId.get(id).live).toBeUndefined();
    }
  });

  it('whitelists pending input state on list rows and drops malformed values', async () => {
    const row = (id, inputState) => ({
      session: { id, directory: '/workspace', createdAt: 1, updatedAt: 2 },
      updatedAt: 2,
      ...(inputState !== undefined ? { inputState } : {}),
    });
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: ['sessions.list'] }),
      request: async () => ({
        streamEpoch: 'epoch-1',
        sessions: [
          row('pending', { pending: { count: 2, kind: 'approval', since: 50, sessionId: 'sneaky' }, sequence: 7 }),
          row('none', { pending: null, sequence: 8 }),
          row('bad-pending', { pending: { count: 'many' }, sequence: 1 }),
          row('bad-sequence', { pending: { count: 1, kind: 'input', since: 5 }, sequence: -1 }),
          row('unknown'),
        ],
      }),
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);

    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/sessions?directory=%2Fworkspace`);
    expect(response.status).toBe(200);
    const body = await response.json();
    const byId = new Map(body.sessions.map((item) => [item.session.id, item]));
    expect(body.sessions).toHaveLength(5);
    expect(byId.get('pending').inputState).toEqual({ pending: { count: 2, kind: 'approval', since: 50 }, sequence: 7 });
    expect(byId.get('none').inputState).toEqual({ pending: null, sequence: 8 });
    for (const id of ['bad-pending', 'bad-sequence', 'unknown']) {
      expect(byId.get(id).inputState).toBeUndefined();
    }
  });

  it('projects pending input state on session details and omits malformed values', async () => {
    const detail = (inputState) => ({
      session: { id: 'pi-session-9', directory: '/workspace', createdAt: 1, updatedAt: 2 },
      messages: [],
      lastSequence: 4,
      isStreaming: false,
      lifecycle: 'idle',
      ...(inputState !== undefined ? { inputState } : {}),
    });
    const seen = [];
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
      request: async (command) => {
        seen.push(command);
        return detail(seen.length === 1
          ? { pending: { count: 1, kind: 'input', since: 9 } }
          : { pending: { count: 1, kind: 'input' } });
      },
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime, archiveStore: { read: async () => ({}) } });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi/sessions/pi-session-9`;

    const first = await fetch(base);
    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toMatchObject({ inputState: { pending: { count: 1, kind: 'input', since: 9 } } });

    const second = await fetch(base);
    expect(second.status).toBe(200);
    const secondBody = await second.json();
    expect(secondBody.inputState).toBeUndefined();
    expect(seen).toEqual(['sessions.open', 'sessions.open']);
  });

  it('serves sessions.pendingInput without capturing it as a session id', async () => {
    const calls = [];
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
      request: async (command, payload) => {
        calls.push({ command, payload });
        if (command === 'sessions.pendingInput') {
          return {
            sessions: [
              { sessionId: 's1', directory: '/workspace', pending: { count: 1, kind: 'input', since: 50 } },
              { sessionId: 's2', directory: '/workspace', pending: null },
              { sessionId: '', directory: '/workspace', pending: { count: 1, kind: 'input', since: 51 } },
              { sessionId: 's3', directory: '/workspace', pending: { count: 'many' } },
            ],
            sequence: 12,
            streamEpoch: 'epoch-pending',
            credential: 'never-expose-this',
          };
        }
        return {
          session: { id: 'pi-session-9', directory: '/workspace', createdAt: 1, updatedAt: 2 },
          messages: [],
          lastSequence: 1,
        };
      },
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime, archiveStore: { read: async () => ({}) } });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi/sessions`;

    const response = await fetch(`${base}/pending-input`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      sessions: [{ sessionId: 's1', directory: '/workspace', pending: { count: 1, kind: 'input', since: 50 } }],
      sequence: 12,
      streamEpoch: 'epoch-pending',
    });
    // The literal segment routes to the pending-input command, never to a
    // `:sessionId` detail read.
    expect(calls).toEqual([{ command: 'sessions.pendingInput', payload: undefined }]);

    const detail = await fetch(`${base}/other-session`);
    expect(detail.status).toBe(200);
    expect(calls.at(-1)).toEqual({ command: 'sessions.open', payload: { sessionId: 'other-session' } });
  });

  it('maps pending-input daemon errors instead of returning an empty list', async () => {
    const error = new Error('The Pi session does not exist.');
    error.code = 'INVALID_SESSION';
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
      request: async () => { throw error; },
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);

    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/sessions/pending-input`);
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: { code: 'INVALID_SESSION' } });
  });

  it('projects user shell events and drops malformed ones', () => {
    const frame = (event, payload) => ({
      protocolVersion: 1,
      kind: 'event',
      event,
      sequence: 3,
      payload: { sessionId: 'pi-session-bash', directory: '/workspace', ...payload },
    });
    expect(projectEventFrame(frame('session.bash', {
      bash: { id: 'bash-1', command: 'ls', phase: 'running', startedAt: 5, excludeFromContext: true, secret: 'x' },
    }))).toMatchObject({
      name: 'session.bash',
      sessionId: 'pi-session-bash',
      payload: { bash: { id: 'bash-1', command: 'ls', phase: 'running', startedAt: 5, excludeFromContext: true } },
    });
    expect(projectEventFrame(frame('session.bash', { bash: { id: 'bash-1', command: 'ls', phase: 'exploded', startedAt: 5 } }))).toBeNull();

    expect(projectEventFrame(frame('session.bash.output', { id: 'bash-1', delta: 'a\n' })).payload)
      .toEqual({ id: 'bash-1', delta: 'a\n' });
    expect(projectEventFrame(frame('session.bash.output', { id: 'bash-1', output: 'tail', reset: true })).payload)
      .toEqual({ id: 'bash-1', output: 'tail', reset: true });
    expect(projectEventFrame(frame('session.bash.output', { id: 'bash-1', delta: '' }))).toBeNull();

    expect(projectEventFrame(frame('session.bash.recorded', {
      id: 'bash-1',
      message: {
        id: 'entry-1',
        createdAt: 9,
        customType: 'pichamber.bash',
        details: { command: 'ls', output: 'a\n', exitCode: 0, fullOutputPath: '/tmp/out.log', extra: true },
      },
    })).payload).toEqual({
      id: 'bash-1',
      message: {
        id: 'entry-1',
        createdAt: 9,
        customType: 'pichamber.bash',
        details: { command: 'ls', output: 'a\n', exitCode: 0, fullOutputPath: '/tmp/out.log' },
      },
    });
    expect(projectEventFrame(frame('session.bash.recorded', {
      message: { id: 'entry-1', createdAt: 9, customType: 'other', details: { command: 'ls', output: '' } },
    }))).toBeNull();
  });

  it('starts and aborts user shell commands through the daemon and validates the body', async () => {
    const calls = [];
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: ['sessions.bash', 'sessions.abortBash'] }),
      request: async (command, payload) => {
        calls.push({ command, payload });
        if (command === 'sessions.bash') return { accepted: true, id: 'bash-1', internal: 'drop' };
        return {};
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi/sessions/pi-session-bash`;
    const post = (path, body) => fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const started = await post('/bash', { command: 'ls -la', excludeFromContext: true, sessionId: 'other' });
    expect(started.status).toBe(202);
    await expect(started.json()).resolves.toEqual({ accepted: true, id: 'bash-1' });
    expect(calls[0]).toEqual({
      command: 'sessions.bash',
      payload: { sessionId: 'pi-session-bash', command: 'ls -la', excludeFromContext: true },
    });

    // The tab that ran it is forwarded, so custom() surfaces it opens get that
    // tab's size; an invalid id is dropped, not rejected.
    expect((await post('/bash', { command: 'pwd', clientId: 'tab-1' })).status).toBe(202);
    expect((await post('/bash', { command: 'pwd', clientId: 'x'.repeat(129) })).status).toBe(202);
    expect(calls.splice(1).map((call) => call.payload)).toEqual([
      { sessionId: 'pi-session-bash', command: 'pwd', clientId: 'tab-1' },
      { sessionId: 'pi-session-bash', command: 'pwd' },
    ]);

    for (const body of [{ command: '  ' }, { command: 42 }, { command: 'ls', excludeFromContext: 'yes' }]) {
      const rejected = await post('/bash', body);
      expect(rejected.status).toBe(400);
      await expect(rejected.json()).resolves.toEqual({ error: { code: 'INVALID_ARGUMENT' } });
    }
    expect(calls).toHaveLength(1);

    const aborted = await post('/bash/abort', {});
    expect(aborted.status).toBe(204);
    expect(calls[1]).toEqual({ command: 'sessions.abortBash', payload: { sessionId: 'pi-session-bash' } });
  });

  it('resolves the extension palette through the daemon and whitelists it', async () => {
    const calls = [];
    let reply = {
      theme: 'dark', appearance: 'dark', background: '#21252c', internal: 'drop',
      colors: { accent: '#a798d7', border: 'url(x)', 'bad token': '#000000' },
    };
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: ['extensions.palette'] }),
      request: async (command, payload) => {
        calls.push({ command, payload });
        return reply;
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const post = (body) => fetch(`http://127.0.0.1:${server.address().port}/api/pi/extensions/palette`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const terminal = { background: '#ffffff', foreground: '#000000', palette: Array(16).fill('#123456') };

    const ok = await post({ terminal: { ...terminal, extra: true } });
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toEqual({ theme: 'dark', appearance: 'dark', background: '#21252c', colors: { accent: '#a798d7' } });
    expect(calls).toEqual([{ command: 'extensions.palette', payload: { terminal } }]);

    for (const body of [{}, { terminal: { ...terminal, background: 'white' } }, { terminal: { ...terminal, palette: ['#000000'] } }]) {
      const rejected = await post(body);
      expect(rejected.status).toBe(400);
      await expect(rejected.json()).resolves.toEqual({ error: { code: 'INVALID_ARGUMENT' } });
    }
    expect(calls).toHaveLength(1);

    reply = { theme: 'dark', appearance: 'dim', colors: {} };
    const malformed = await post({ terminal });
    expect(malformed.status).toBe(502);
    await expect(malformed.json()).resolves.toEqual({ error: { code: 'MALFORMED_DAEMON_RESPONSE' } });
  });

  it('projects live shell executions on session details', async () => {
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
      request: async () => ({
        session: { id: 'pi-session-bash', directory: '/workspace', createdAt: 1, updatedAt: 2 },
        messages: [],
        lastSequence: 4,
        bashExecutions: [
          { id: 'bash-1', command: 'make', phase: 'running', startedAt: 3, output: 'building' },
          { id: '', command: 'bad', phase: 'running', startedAt: 3 },
        ],
      }),
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime, archiveStore: { read: async () => ({}) } });
    server = await listen(app);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/sessions/pi-session-bash`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      bashExecutions: [{ id: 'bash-1', command: 'make', phase: 'running', startedAt: 3, output: 'building' }],
    });
  });

  it('renames a session through the daemon without accepting a body session identity', async () => {
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: ['sessions.rename'] }),
      request: async (command, payload) => {
        expect(command).toBe('sessions.rename');
        expect(payload).toEqual({ sessionId: 'pi-session-3', title: 'Renamed' });
        return {};
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);

    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/sessions/pi-session-3`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'other-session', title: 'Renamed' }),
    });
    expect(response.status).toBe(204);
  });

  it('creates a session through the daemon and whitelists the fresh-session response', async () => {
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: ['sessions.create'] }),
      request: async (command, payload) => {
        expect(command).toBe('sessions.create');
        expect(payload).toEqual({ cwd: '/workspace' });
        return {
          session: {
            id: 'pi-session-2',
            directory: '/workspace',
            createdAt: 1,
            updatedAt: 2,
            sessionFile: '/private/session.jsonl',
          },
          messages: [],
          lastSequence: 7,
          credential: 'never-expose-this',
        };
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);

    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd: '/workspace' }),
    });
    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      session: {
        id: 'pi-session-2',
        directory: '/workspace',
        createdAt: 1,
        updatedAt: 2,
      },
      messages: [],
      lastSequence: 7,
      isStreaming: false,
      lifecycle: 'idle',
    });
  });

  it('routes path-selected session operations and projects transcript fields only', async () => {
    const calls = [];
    const detail = {
      session: { id: 'pi-session-4', directory: '/workspace', createdAt: 1, updatedAt: 2, sessionFile: '/private/session.jsonl' },
      messages: [{
        message: { id: 'entry-1', sessionId: 'pi-session-4', directory: '/workspace', role: 'assistant', parentId: 'user-1', text: 'hello', thinking: '', createdAt: 2, error: { code: 'ASSISTANT_ERROR', message: 'provider request timed out' }, secret: 'never-expose' },
        parts: [{ type: 'text', id: 'entry-1:0', index: 0, text: 'hello', privatePath: '/private' }],
      }],
      lastSequence: 9,
      isStreaming: true,
      lifecycle: 'retry',
      retry: { attempt: 2, next: 5_000, message: 'provider request timed out' },
      extensionStatuses: [{ key: 'mode', text: 'mode:economy/xhigh' }],
    };
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
      request: async (command, payload) => {
        calls.push({ command, payload });
        if (command === 'sessions.open' || command === 'sessions.navigate') return detail;
        if (command === 'sessions.prompt') return { accepted: true, messageId: 'entry-2', credential: 'never-expose' };
        return {};
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime, archiveStore: { read: async () => ({}), set: async () => {} } });
    server = await listen(app);

    const detailResponse = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/sessions/pi-session-4`);
    expect(detailResponse.status).toBe(200);
    await expect(detailResponse.json()).resolves.toEqual({
      session: { id: 'pi-session-4', directory: '/workspace', createdAt: 1, updatedAt: 2 },
      messages: [{
        message: { id: 'entry-1', sessionId: 'pi-session-4', directory: '/workspace', role: 'assistant', parentId: 'user-1', text: 'hello', thinking: '', createdAt: 2, error: { code: 'ASSISTANT_ERROR', message: 'provider request timed out' } },
        parts: [{ type: 'text', id: 'entry-1:0', index: 0, text: 'hello' }],
      }],
      lastSequence: 9,
      isStreaming: true,
      lifecycle: 'retry',
      retry: { attempt: 2, next: 5_000, message: 'provider request timed out' },
      extensionStatuses: [{ key: 'mode', text: 'mode:economy/xhigh' }],
    });
    const promptResponse = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/sessions/pi-session-4/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 'other', text: 'hello', streamEpoch: 'epoch-routes' }),
    });
    expect(promptResponse.status).toBe(202);
    await expect(promptResponse.json()).resolves.toEqual({ accepted: true, messageId: 'entry-2' });
    expect(calls).toEqual([
      { command: 'sessions.open', payload: { sessionId: 'pi-session-4' } },
      { command: 'sessions.prompt', payload: { sessionId: 'pi-session-4', text: 'hello', streamEpoch: 'epoch-routes' } },
    ]);
  });

  it('maps malformed and oversized daemon responses to distinct gateway errors', async () => {
    for (const code of ['MALFORMED_DAEMON_RESPONSE', 'DAEMON_RESPONSE_TOO_LARGE']) {
      const runtime = {
        request: async () => {
          const error = new Error(code);
          error.code = code;
          throw error;
        },
      };
      const app = express();
      registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
      server = await listen(app);
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/sessions/session-1`);
      expect(response.status).toBe(502);
      await expect(response.json()).resolves.toEqual({ error: { code } });
      await close(server);
      server = undefined;
    }
  });

  it('projects engine sessions and filters incompleteEngines without touching Pi rows', async () => {
    const listResult = {
      streamEpoch: 'epoch-engines',
      sessions: [
        { session: { id: 'engine-session-1', directory: '/workspace', createdAt: 1, updatedAt: 2, engine: 'example-engine' }, updatedAt: 2 },
        { session: { id: 'pi-session-1', directory: '/workspace', createdAt: 1, updatedAt: 2 }, updatedAt: 2 },
        { session: { id: 'reserved', directory: '/workspace', createdAt: 1, updatedAt: 2, engine: 'pi' }, updatedAt: 2 },
        { session: { id: 'bad', directory: '/workspace', createdAt: 1, updatedAt: 2, engine: 'Bad Id' }, updatedAt: 2 },
        { session: { id: 'num', directory: '/workspace', createdAt: 1, updatedAt: 2, engine: 42 }, updatedAt: 2 },
      ],
      incompleteEngines: ['example-engine', 'pi', 'Bad Id', 42],
    };
    const detail = {
      session: { id: 'engine-session-1', directory: '/workspace', createdAt: 1, updatedAt: 2, engine: 'example-engine' },
      messages: [],
      lastSequence: 4,
      isStreaming: false,
      lifecycle: 'idle',
    };
    const runtime = {
      request: async (command) => (command === 'sessions.list' ? listResult : detail),
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime, archiveStore: { read: async () => ({}) } });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi`;
    const listed = await fetch(`${base}/sessions?directory=%2Fworkspace`);
    expect(listed.status).toBe(200);
    await expect(listed.json()).resolves.toEqual({
      streamEpoch: 'epoch-engines',
      incompleteEngines: ['example-engine'],
      sessions: [
        { session: { id: 'engine-session-1', directory: '/workspace', createdAt: 1, updatedAt: 2, engine: 'example-engine' }, updatedAt: 2 },
        { session: { id: 'pi-session-1', directory: '/workspace', createdAt: 1, updatedAt: 2 }, updatedAt: 2 },
        { session: { id: 'reserved', directory: '/workspace', createdAt: 1, updatedAt: 2 }, updatedAt: 2 },
        { session: { id: 'bad', directory: '/workspace', createdAt: 1, updatedAt: 2 }, updatedAt: 2 },
        { session: { id: 'num', directory: '/workspace', createdAt: 1, updatedAt: 2 }, updatedAt: 2 },
      ],
    });

    const read = await fetch(`${base}/sessions/engine-session-1`);
    expect(read.status).toBe(200);
    await expect(read.json()).resolves.toMatchObject({ session: { id: 'engine-session-1', engine: 'example-engine' } });
  });

  it('omits incompleteEngines when absent or invalid and maps engine errors to 409', async () => {
    const runtime = {
      request: async (command) => {
        if (command === 'sessions.list') return { sessions: [], incompleteEngines: ['pi', 42] };
        const error = new Error('ENGINE_UNSUPPORTED_OPERATION');
        error.code = 'ENGINE_UNSUPPORTED_OPERATION';
        throw error;
      },
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime, archiveStore: { read: async () => ({}) } });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi`;
    const listed = await fetch(`${base}/sessions?directory=%2Fworkspace`);
    expect(listed.status).toBe(200);
    await expect(listed.json()).resolves.toEqual({ sessions: [] });

    const unsupported = await fetch(`${base}/sessions/engine-session-9`);
    expect(unsupported.status).toBe(409);
    await expect(unsupported.json()).resolves.toEqual({ error: { code: 'ENGINE_UNSUPPORTED_OPERATION' } });
  });

  it('projects the engine collection through a whitelisting projector', async () => {
    const runtime = {
      request: async (command) => {
        expect(command).toBe('engines.list');
        return {
          engines: [
            { id: 'example-engine', label: 'Example', commands: ['sessions.open', 'sessions.create', 'bogus', 42] },
            { id: 'other', label: 'Other', commands: [] },
          ],
        };
      },
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/engines`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      engines: [
        { id: 'example-engine', label: 'Example', commands: ['sessions.open', 'sessions.create'] },
        { id: 'other', label: 'Other', commands: [] },
      ],
    });
  });

  it('maps engine listing failures instead of returning an empty list', async () => {
    const runtime = {
      request: async () => {
        const error = new Error('ENGINE_TIMEOUT');
        error.code = 'ENGINE_TIMEOUT';
        throw error;
      },
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/engines`);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: { code: 'ENGINE_TIMEOUT' } });
  });

  it('validates and forwards older transcript page requests', async () => {
    const calls = [];
    const detail = {
      session: { id: 'pi-session-pages', directory: '/workspace', createdAt: 1, updatedAt: 2 },
      messages: [],
      hasMoreBefore: false,
      lastSequence: 5,
      isStreaming: false,
      lifecycle: 'idle',
    };
    const runtime = {
      request: async (command, payload) => {
        calls.push({ command, payload });
        return detail;
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime, archiveStore: { read: async () => ({}) } });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi/sessions/pi-session-pages/messages`;

    const response = await fetch(`${base}?directory=${encodeURIComponent('/workspace')}&before=entry-5&limit=25`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ hasMoreBefore: false, messages: [] });
    expect(calls).toEqual([{
      command: 'sessions.messages',
      payload: { sessionId: 'pi-session-pages', directory: '/workspace', before: 'entry-5', limit: 25 },
    }]);
    expect((await fetch(`${base}?limit=0`)).status).toBe(400);
    expect((await fetch(`${base}?limit=101`)).status).toBe(400);
  });

  it('adapts every path-selected session operation and archives without selecting a Pi runtime', async () => {
    const calls = [];
    const detail = { session: { id: 'pi-session-7', directory: '/workspace', createdAt: 1, updatedAt: 2 }, messages: [], lastSequence: 5 };
    const archiveStore = { read: async () => ({ 'pi-session-7': 9 }), set: async (...args) => calls.push({ command: 'archive.set', payload: args }) };
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
      request: async (command, payload) => {
        calls.push({ command, payload });
        if (command === 'sessions.open' || command === 'sessions.navigate' || command === 'sessions.fork' || command === 'sessions.clone') return detail;
        if (command === 'sessions.tree') return { rootId: 'pi-session-7', nodes: [{ entryId: 'entry-7', updatedAt: 2, children: [], privatePath: '/private' }] };
        if (command === 'sessions.list') return { sessions: [{ session: detail.session, updatedAt: 2 }] };
        if (['sessions.prompt', 'sessions.steer', 'sessions.followUp'].includes(command)) return { accepted: true, messageId: 'message-1' };
        if (command === 'sessions.compact') return { accepted: true };
        return {};
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime, archiveStore });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi/sessions/pi-session-7`;

    await expect((await fetch(`${base}/snapshot`)).json()).resolves.toMatchObject({ session: { archived: true, timeArchived: 9 } });
    expect((await fetch(base, { method: 'DELETE' })).status).toBe(204);
    await expect((await fetch(`${base}/tree`)).json()).resolves.toEqual({ rootId: 'pi-session-7', nodes: [{ entryId: 'entry-7', updatedAt: 2, children: [] }] });
    expect((await fetch(`${base}/navigate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 'other', messageId: 'entry-1' }) })).status).toBe(200);
    expect((await fetch(`${base}/fork`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 'other', messageId: 'entry-1' }) })).status).toBe(201);
    expect((await fetch(`${base}/clone`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 'other' }) })).status).toBe(201);
    for (const suffix of ['prompt', 'steer', 'follow-up']) {
      expect((await fetch(`${base}/${suffix}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 'other', text: 'hello', streamEpoch: 'epoch-routes' }) })).status).toBe(202);
    }
    for (const [suffix, body] of [['abort', {}], ['model', { model: { providerId: 'test', modelId: 'model' } }], ['thinking', { thinking: 'high' }]]) {
      expect((await fetch(`${base}/${suffix}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 'other', ...body }) })).status).toBe(204);
    }
    expect((await fetch(`${base}/compact`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 'other', thinking: 'low' }) })).status).toBe(202);
    const callsBeforeArchive = calls.length;
    expect((await fetch(`${base}/archive`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ archived: false }) })).status).toBe(204);
    expect(calls).toContainEqual({ command: 'archive.set', payload: ['pi-session-7', false] });
    expect(calls.slice(callsBeforeArchive)).toContainEqual({ command: 'sessions.list', payload: undefined });
    expect(calls.slice(callsBeforeArchive)).not.toContainEqual({ command: 'sessions.open', payload: { sessionId: 'pi-session-7' } });
    for (const call of calls.filter((call) => call.command?.startsWith('sessions.') && call.command !== 'sessions.list')) {
      expect(call.payload.sessionId).toBe('pi-session-7');
    }
  });

  it('serves the session shelf, checks membership on writes, and clears it when the user sends', async () => {
    const calls = [];
    const session = { id: 'pi-session-7', directory: '/workspace', createdAt: 1, updatedAt: 2 };
    let shelf = { 'pi-session-7': { snoozedUntil: 9_000, snoozedAt: 3 } };
    const sessionShelfStore = {
      read: async () => shelf,
      update: async (sessionId, patch) => {
        calls.push({ command: 'shelf.update', payload: [sessionId, patch] });
        return { snoozedUntil: 12_000, snoozedAt: 4 };
      },
      clearForActivity: async (sessionId) => {
        calls.push({ command: 'shelf.clear', payload: sessionId });
        shelf = {};
        return null;
      },
      remove: async (sessionId) => calls.push({ command: 'shelf.remove', payload: sessionId }),
    };
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
      request: async (command, payload) => {
        calls.push({ command, payload });
        if (command === 'sessions.list') return { sessions: [{ session, updatedAt: 2 }] };
        if (command === 'sessions.prompt') return { accepted: true, messageId: 'message-1' };
        if (command === 'sessions.bash') return { accepted: true, id: 'bash-1' };
        return {};
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime, archiveStore: { read: async () => ({}) }, sessionShelfStore,
      onSessionDeleted: async (sessionId) => { calls.push({ command: 'onSessionDeleted', payload: sessionId }); },
    });
    server = await listen(app);
    const origin = `http://127.0.0.1:${server.address().port}`;
    const post = (path, body) => fetch(`${origin}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    await expect((await fetch(`${origin}/api/pi/session-shelf`)).json()).resolves.toEqual({ sessions: { 'pi-session-7': { snoozedUntil: 9_000, snoozedAt: 3 } } });

    const updated = await post('/api/pi/sessions/pi-session-7/shelf', { snoozedUntil: 12_000, directory: '/workspace' });
    expect(updated.status).toBe(200);
    await expect(updated.json()).resolves.toEqual({ entry: { snoozedUntil: 12_000, snoozedAt: 4 } });
    expect(calls).toContainEqual({ command: 'sessions.list', payload: { directory: '/workspace' } });
    expect(calls).toContainEqual({ command: 'shelf.update', payload: ['pi-session-7', { snoozedUntil: 12_000 }] });

    expect((await post('/api/pi/sessions/missing/shelf', { snoozedUntil: 12_000 })).status).toBe(404);
    expect((await post('/api/pi/sessions/pi-session-7/shelf', {})).status).toBe(400);
    expect((await post('/api/pi/sessions/pi-session-7/shelf', { settled: 'done' })).status).toBe(400);
    expect((await post('/api/pi/sessions/pi-session-7/shelf', { snoozedUntil: 'tomorrow' })).status).toBe(400);
    expect(calls.filter((call) => call.command === 'shelf.update')).toHaveLength(1);

    expect((await post('/api/pi/sessions/pi-session-7/prompt', { text: 'hello', streamEpoch: 'epoch-routes' })).status).toBe(202);
    expect((await post('/api/pi/sessions/pi-session-7/bash', { command: 'ls' })).status).toBe(202);
    expect(calls.filter((call) => call.command === 'shelf.clear')).toEqual([
      { command: 'shelf.clear', payload: 'pi-session-7' },
      { command: 'shelf.clear', payload: 'pi-session-7' },
    ]);
    expect((await fetch(`${origin}/api/pi/sessions/pi-session-7`, { method: 'DELETE' })).status).toBe(204);
    expect(calls).toContainEqual({ command: 'shelf.remove', payload: 'pi-session-7' });
    expect(calls).toContainEqual({ command: 'onSessionDeleted', payload: 'pi-session-7' });
  });

  it('maps a settled shelf write from an older client to an archive, and accepts active or null as no-ops', async () => {
    const session = { id: 'pi-session-7', directory: '/workspace', createdAt: 1, updatedAt: 2 };
    const archiveSets = [];
    const shelfUpdates = [];
    const sessionShelfStore = {
      read: async () => ({ 'pi-session-7': { snoozedUntil: 9_000, snoozedAt: 3 } }),
      update: async (sessionId, patch) => {
        shelfUpdates.push([sessionId, patch]);
        return null;
      },
    };
    const published = [];
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
      request: async (command, payload) => {
        if (command === 'archive.publish') published.push(payload);
        return command === 'sessions.list' ? { sessions: [{ session, updatedAt: 2 }] } : {};
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, {
      getPiSessionDaemonRuntime: () => runtime,
      archiveStore: { read: async () => ({}), set: async (...args) => archiveSets.push(args) },
      sessionShelfStore,
    });
    server = await listen(app);
    const origin = `http://127.0.0.1:${server.address().port}`;
    const post = (body) => fetch(`${origin}/api/pi/sessions/pi-session-7/shelf`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    const settled = await post({ settled: 'settled', directory: '/workspace' });
    expect(settled.status).toBe(200);
    await expect(settled.json()).resolves.toEqual({ entry: { snoozedUntil: 9_000, snoozedAt: 3 } });
    expect(archiveSets).toEqual([['pi-session-7', true]]);
    await vi.waitFor(() => expect(published).toEqual([{ sessionId: 'pi-session-7', archived: true, directory: '/workspace' }]));

    for (const value of ['active', null]) {
      const response = await post({ settled: value });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ entry: { snoozedUntil: 9_000, snoozedAt: 3 } });
    }
    expect(archiveSets).toHaveLength(1);
    expect(shelfUpdates).toEqual([]);

    // A snooze sent alongside a settled value still applies.
    expect((await post({ settled: null, snoozedUntil: 12_000 })).status).toBe(200);
    expect(shelfUpdates).toEqual([['pi-session-7', { snoozedUntil: 12_000 }]]);
    expect((await fetch(`${origin}/api/pi/sessions/missing/shelf`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settled: 'settled' }) })).status).toBe(404);
    expect(archiveSets).toHaveLength(1);
    expect(published).toHaveLength(1);
  });

  it('unarchives a session when a prompt, steer, follow-up, or shell command is accepted', async () => {
    const archive = { 'pi-session-7': 5, 'pi-session-8': 6 };
    const archiveSets = [];
    const archiveStore = {
      read: async () => ({ ...archive }),
      set: async (sessionId, archived) => {
        archiveSets.push([sessionId, archived]);
        if (archived) archive[sessionId] = 10;
        else delete archive[sessionId];
      },
    };
    let accept = true;
    const published = [];
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
      request: async (command, payload) => {
        if (command === 'archive.publish') {
          published.push(payload);
          return { published: true };
        }
        if (command === 'sessions.bash') return accept ? { accepted: true, id: 'bash-1' } : Promise.reject(Object.assign(new Error('nope'), { code: 'INVALID_SESSION' }));
        if (command === 'sessions.prompt' || command === 'sessions.steer' || command === 'sessions.followUp') {
          if (!accept) throw Object.assign(new Error('nope'), { code: 'INVALID_SESSION' });
          return { accepted: true, messageId: 'message-1' };
        }
        return {};
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime, archiveStore, sessionShelfStore: { clearForActivity: async () => null } });
    server = await listen(app);
    const origin = `http://127.0.0.1:${server.address().port}`;
    const post = (path, body) => fetch(`${origin}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    // A rejected send leaves the archive alone.
    accept = false;
    expect((await post('/api/pi/sessions/pi-session-7/prompt', { text: 'hello', streamEpoch: 'epoch-routes' })).status).not.toBe(202);
    expect((await post('/api/pi/sessions/pi-session-7/bash', { command: 'ls' })).status).not.toBe(202);
    expect(archiveSets).toEqual([]);
    expect(published).toEqual([]);
    accept = true;

    expect((await post('/api/pi/sessions/pi-session-7/prompt', { text: 'hello', streamEpoch: 'epoch-routes' })).status).toBe(202);
    expect(archive).toEqual({ 'pi-session-8': 6 });
    // The daemon resolves the folder from the resident session.
    await vi.waitFor(() => expect(published).toEqual([{ sessionId: 'pi-session-7', archived: false }]));
    // Not archived: no write and nothing to publish.
    expect((await post('/api/pi/sessions/pi-session-7/steer', { text: 'more', streamEpoch: 'epoch-routes' })).status).toBe(202);
    expect(archiveSets).toEqual([['pi-session-7', false]]);
    expect(published).toHaveLength(1);

    for (const [path, body] of [
      ['steer', { text: 'more', streamEpoch: 'epoch-routes' }],
      ['follow-up', { text: 'later', streamEpoch: 'epoch-routes' }],
      ['bash', { command: 'ls' }],
    ]) {
      archive['pi-session-7'] = 5;
      expect((await post(`/api/pi/sessions/pi-session-7/${path}`, body)).status).toBe(202);
      expect(archive).toEqual({ 'pi-session-8': 6 });
    }
    expect(archiveSets).toHaveLength(4);
  });

  it('keeps a send accepted when unarchiving fails', async () => {
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
      request: async (command) => (command === 'sessions.bash' ? { accepted: true, id: 'bash-1' } : { accepted: true, messageId: 'message-1' }),
    };
    const archiveStore = {
      read: async () => ({ 'pi-session-7': 5 }),
      set: async () => { throw Object.assign(new Error('bad'), { code: 'EIO' }); },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime, archiveStore, sessionShelfStore: { clearForActivity: async () => null } });
    server = await listen(app);
    const origin = `http://127.0.0.1:${server.address().port}`;
    const prompt = await fetch(`${origin}/api/pi/sessions/pi-session-7/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'hello', streamEpoch: 'epoch-routes' }),
    });
    expect(prompt.status).toBe(202);
    const bash = await fetch(`${origin}/api/pi/sessions/pi-session-7/bash`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command: 'ls' }),
    });
    expect(bash.status).toBe(202);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('keeps an archive change when the daemon cannot publish it', async () => {
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
      request: async (command) => {
        if (command === 'sessions.list') return { sessions: [{ session: { id: 'pi-session-7', directory: '/workspace', createdAt: 1, updatedAt: 2 }, updatedAt: 2 }] };
        if (command === 'archive.publish') throw Object.assign(new Error('old daemon'), { code: 'UNKNOWN_COMMAND' });
        return {};
      },
    };
    const archiveSets = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime, archiveStore: { read: async () => ({}), set: async (...args) => archiveSets.push(args) } });
    server = await listen(app);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/sessions/pi-session-7/archive`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ archived: true }),
    });
    expect(response.status).toBe(204);
    expect(archiveSets).toEqual([['pi-session-7', true]]);
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    warn.mockRestore();
  });

  it('keeps a send accepted when clearing the shelf fails', async () => {
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
      request: async (command) => (command === 'sessions.prompt' ? { accepted: true, messageId: 'message-1' } : {}),
    };
    const sessionShelfStore = { clearForActivity: async () => { throw Object.assign(new Error('bad'), { code: 'SESSION_SHELF_INVALID' }); } };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime, archiveStore: { read: async () => ({}) }, sessionShelfStore });
    server = await listen(app);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/sessions/pi-session-7/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'hello', streamEpoch: 'epoch-routes' }),
    });
    expect(response.status).toBe(202);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('creates a session and projects the created detail like a session read', async () => {
    const calls = [];
    let created;
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
      request: async (command, payload) => {
        calls.push({ command, payload });
        return created;
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const url = `http://127.0.0.1:${server.address().port}/api/pi/sessions`;
    const create = (body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const session = { id: 'pi-session-new', directory: '/workspace', createdAt: 1, updatedAt: 1, messageCount: 0, privatePath: '/private' };

    created = { session, messages: [], lastSequence: 3, isStreaming: false, lifecycle: 'idle', streamEpoch: 'epoch-create', serverNow: 10 };
    const empty = await create({ directory: '/workspace', title: 'New' });
    expect(empty.status).toBe(201);
    await expect(empty.json()).resolves.toEqual({
      session: { id: 'pi-session-new', directory: '/workspace', createdAt: 1, updatedAt: 1, messageCount: 0 },
      messages: [],
      lastSequence: 3,
      isStreaming: false,
      lifecycle: 'idle',
      streamEpoch: 'epoch-create',
      serverNow: 10,
    });
    expect(calls).toEqual([{ command: 'sessions.create', payload: { directory: '/workspace', title: 'New', cwd: '/workspace' } }]);

    // Extensions such as Plannotator append entries or messages from
    // `session_start`, so a brand-new session can carry extension items and
    // extension UI state.
    created = {
      session: { ...session, messageCount: 2 },
      messages: [
        { message: { id: 'entry-1', sessionId: 'pi-session-new', directory: '/workspace', role: 'extension', customType: 'plannotator', createdAt: 2, data: { mode: 'plan' } }, parts: [] },
        { message: { id: 'entry-2', sessionId: 'pi-session-new', directory: '/workspace', role: 'extension', customType: 'plannotator', text: 'Plan mode ready', createdAt: 3, details: { step: 1 } }, parts: [] },
      ],
      lastSequence: 4,
      isStreaming: false,
      lifecycle: 'idle',
      streamEpoch: 'epoch-create',
      extensionStatuses: [{ key: 'plannotator', text: 'planning' }],
    };
    const withExtension = await create({ cwd: '/workspace' });
    expect(withExtension.status).toBe(201);
    await expect(withExtension.json()).resolves.toMatchObject({
      session: { id: 'pi-session-new', messageCount: 2 },
      messages: [
        { message: { id: 'entry-1', role: 'extension', customType: 'plannotator', data: { mode: 'plan' } }, parts: [] },
        { message: { id: 'entry-2', role: 'extension', customType: 'plannotator', text: 'Plan mode ready', details: { step: 1 } }, parts: [] },
      ],
      lastSequence: 4,
      lifecycle: 'idle',
      streamEpoch: 'epoch-create',
      extensionStatuses: [{ key: 'plannotator', text: 'planning' }],
    });

    for (const malformed of [
      { session, messages: [{ message: { id: 'entry-1', sessionId: 'pi-session-new', directory: '/workspace', role: 'system', createdAt: 2 }, parts: [] }], lastSequence: 4 },
      { session, messages: [{ message: { id: 'entry-1', sessionId: 'pi-session-new', directory: '/workspace', role: 'extension', createdAt: 2 } }], lastSequence: 4 },
      { session, messages: [], lastSequence: 'x' },
      { session, lastSequence: 4 },
      { session: { id: '' }, messages: [], lastSequence: 4 },
      null,
    ]) {
      created = malformed;
      const response = await create({ cwd: '/workspace' });
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({ error: { code: 'DAEMON_PROTOCOL_MISMATCH' } });
    }

    const callsBeforeInvalid = calls.length;
    expect((await create({})).status).toBe(400);
    expect(calls).toHaveLength(callsBeforeInvalid);
  });

  it('verifies archive membership against the owning directory', async () => {
    const calls = [];
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
      request: async (command, payload) => {
        calls.push({ command, payload });
        if (command === 'sessions.list') {
          if (payload?.directory === '/other') {
            return { sessions: [{ session: { id: 'foreign-1', directory: '/other', createdAt: 1, updatedAt: 2 }, updatedAt: 2 }] };
          }
          return { sessions: [{ session: { id: 'focused-1', directory: '/focused', createdAt: 1, updatedAt: 2 }, updatedAt: 2 }] };
        }
        return {};
      },
    };
    const archiveSets = [];
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, {
      getPiSessionDaemonRuntime: () => runtime,
      archiveStore: { read: async () => ({}), set: async (...args) => archiveSets.push(args) },
    });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi/sessions/foreign-1/archive`;

    // Owning directory succeeds and forwards that directory to the daemon list.
    expect((await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ archived: true, directory: '/other' }) })).status).toBe(204);
    expect(archiveSets).toEqual([['foreign-1', true]]);
    expect(calls).toContainEqual({ command: 'sessions.list', payload: { directory: '/other' } });
    // Every device hears about it, on the session's own folder.
    await vi.waitFor(() => expect(calls).toContainEqual({ command: 'archive.publish', payload: { sessionId: 'foreign-1', archived: true, directory: '/other' } }));

    // Wrong directory fails membership without writing the sidecar.
    calls.length = 0;
    archiveSets.length = 0;
    const wrong = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ archived: true, directory: '/focused' }) });
    expect(wrong.status).not.toBe(204);
    expect(archiveSets).toEqual([]);
    expect(calls).toContainEqual({ command: 'sessions.list', payload: { directory: '/focused' } });
    expect(calls.some((call) => call.command === 'archive.publish')).toBe(false);
  });

  it('projects daemon file parts for image and attachment history instead of failing the session open', async () => {
    const detail = {
      session: { id: 'pi-session-files', directory: '/workspace', createdAt: 1, updatedAt: 2 },
      messages: [{
        message: { id: 'entry-1', sessionId: 'pi-session-files', directory: '/workspace', role: 'user', text: 'look', createdAt: 2 },
        parts: [
          { type: 'file', id: 'entry-1:image:1', index: 1, mime: 'image/png', url: 'data:image/png;base64,AAA', filename: 'image.png' },
          { type: 'file', id: 'entry-1:attachment:0', index: 0, filename: 'notes.zip' },
          // Degraded, never fatal: oversized/non-data URLs and oversized mime are stripped.
          { type: 'file', id: 'entry-1:image:9', index: 9, mime: 'image/png', url: `data:image/png;base64,${'A'.repeat(9000000)}`, filename: 'huge.png' },
          { type: 'file', id: 'entry-1:image:10', index: 10, mime: 'image/png', url: 'https://example.test/image.png', filename: 'remote.png' },
          { type: 'file', id: 'entry-1:image:11', index: 11, mime: `x/${'y'.repeat(300)}`, filename: 'bad-mime.png' },
        ],
      }],
      lastSequence: 3,
      isStreaming: false,
      lifecycle: 'idle',
    };
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
      request: async (command) => {
        if (command === 'sessions.open') return detail;
        return {};
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime, archiveStore: { read: async () => ({}) } });
    server = await listen(app);

    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/sessions/pi-session-files`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      session: { id: 'pi-session-files', directory: '/workspace', createdAt: 1, updatedAt: 2 },
      messages: [{
        message: { id: 'entry-1', sessionId: 'pi-session-files', directory: '/workspace', role: 'user', text: 'look', createdAt: 2 },
        parts: [
          { type: 'file', id: 'entry-1:image:1', index: 1, mime: 'image/png', url: 'data:image/png;base64,AAA', filename: 'image.png' },
          { type: 'file', id: 'entry-1:attachment:0', index: 0, filename: 'notes.zip' },
          { type: 'file', id: 'entry-1:image:9', index: 9, mime: 'image/png', filename: 'huge.png' },
          { type: 'file', id: 'entry-1:image:10', index: 10, mime: 'image/png', filename: 'remote.png' },
          { type: 'file', id: 'entry-1:image:11', index: 11, filename: 'bad-mime.png' },
        ],
      }],
      lastSequence: 3,
      isStreaming: false,
      lifecycle: 'idle',
    });
  });

  it('rejects unauthenticated requests before the Pi adapters run', async () => {
    let invoked = false;
    const app = express();
    app.use('/api', (_req, res) => res.status(401).json({ error: { code: 'UNAUTHORIZED' } }));
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => { invoked = true; return undefined; } });
    server = await listen(app);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/sessions`);
    expect(response.status).toBe(401);
    expect(invoked).toBe(false);
  });

  it('streams sequenced projected snapshots without exposing private transport fields', async () => {
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
      subscribe: async ({ onEvent }) => {
        onEvent({ protocolVersion: 1, kind: 'event', event: 'session.snapshot', sequence: 4, payload: { sessionId: 'pi-session-5', directory: '/workspace', isStreaming: true, lifecycle: 'retry', retry: { attempt: 1, next: 4_000, message: 'provider request timed out' }, compaction: { phase: 'running', reason: 'overflow', startedAt: 3_000 }, queue: { steering: 0, followUp: 0 }, lastSequence: 4, endpoint: '/private/socket' } });
        onEvent({ protocolVersion: 1, kind: 'event', event: 'assistant.message.start', sequence: 5, payload: { sessionId: 'pi-session-5', directory: '/workspace', messageId: 'assistant-1', parentId: 'user-1', role: 'assistant', startedAt: 1 } });
        onEvent({ protocolVersion: 1, kind: 'event', event: 'assistant.message.end', sequence: 6, payload: { sessionId: 'pi-session-5', directory: '/workspace', messageId: 'assistant-1', durationMs: 42, continuing: true, error: { code: 'ASSISTANT_ERROR', message: 'provider request timed out' } } });
        onEvent({ protocolVersion: 1, kind: 'event', event: 'session.lifecycle', sequence: 7, payload: { sessionId: 'pi-session-5', directory: '/workspace', state: 'retry', attempt: 2, next: 8_000, message: 'provider request timed out' } });
        onEvent({ protocolVersion: 1, kind: 'event', event: 'session.error', sequence: 8, payload: { sessionId: 'pi-session-5', directory: '/workspace', code: 'ASSISTANT_ERROR', message: 'provider request timed out' } });
        onEvent({ protocolVersion: 1, kind: 'event', event: 'session.tool.start', sequence: 9, payload: { sessionId: 'pi-session-5', directory: '/workspace', toolCallId: 'skill-read', partId: 'assistant-1:tool:skill-read', messageId: 'assistant-1', name: 'read', state: 'running', metadata: { pichamber: { skill: { name: 'review' } } }, startedAt: 2_000, serverNow: 3_000, privatePath: '/private/skill/SKILL.md' } });
        onEvent({ protocolVersion: 1, kind: 'event', event: 'session.compaction', sequence: 10, payload: { sessionId: 'pi-session-5', directory: '/workspace', phase: 'completed', reason: 'overflow', startedAt: 3_000, completedAt: 9_000, tokensBefore: 120_000, estimatedTokensAfter: 24_000, willRetry: true, privateResult: 'hidden' } });
        return () => {};
      },
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/events?sessionId=pi-session-5&fromSequence=3&capabilities=events.streamEpoch&streamEpoch=epoch-test`);
    const reader = response.body.getReader();
    const first = await reader.read();
    let text = new TextDecoder().decode(first.value);
    while (!text.includes('"phase":"completed"')) {
      const next = await reader.read();
      if (next.done) break;
      text += new TextDecoder().decode(next.value);
    }
    await reader.cancel();
    expect(text).toContain('"name":"session.snapshot"');
    expect(text).toContain('"lastSequence":4');
    expect(text).toContain('"retry":{"attempt":1,"next":4000,"message":"provider request timed out"}');
    expect(text).toContain('"compaction":{"phase":"running","reason":"overflow","startedAt":3000}');
    expect(text).toContain('"parentId":"user-1"');
    expect(text).toContain('"durationMs":42');
    expect(text).toContain('"continuing":true');
    expect(text).toContain('"state":"retry","attempt":2,"next":8000,"message":"provider request timed out"');
    expect(text).toContain('"message":"provider request timed out"');
    expect(text).toContain('"metadata":{"pichamber":{"skill":{"name":"review"}}}');
    expect(text).toContain('"startedAt":2000,"serverNow":3000');
    expect(text).toContain('"phase":"completed","reason":"overflow","startedAt":3000,"completedAt":9000,"tokensBefore":120000,"estimatedTokensAfter":24000,"willRetry":true');
    expect(text).not.toContain('privatePath');
    expect(text).not.toContain('privateResult');
    expect(text).not.toContain('/private/socket');
  });

  it('sends named SSE heartbeats that native EventSource clients can observe', async () => {
    const runtime = {
      subscribe: async () => () => {},
    };
    const app = express();
    registerPiRuntimeRoutes(app, {
      getPiSessionDaemonRuntime: () => runtime,
      eventHeartbeatMs: 5,
    });
    server = await listen(app);

    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/events`);
    const reader = response.body.getReader();
    let text = '';
    while (!text.includes('event: heartbeat')) {
      const next = await reader.read();
      if (next.done) break;
      text += new TextDecoder().decode(next.value);
    }
    await reader.cancel();

    expect(text).toContain('event: heartbeat\ndata: {}\n\n');
  });

  it('carries the streamEpoch subscribe marker end-to-end and rejects malformed values', async () => {
    const seen = [];
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: ['events.streamEpoch'] }),
      subscribe: async (options) => {
        seen.push({ streamEpoch: options.streamEpoch, fromSequence: options.fromSequence });
        return () => {};
      },
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);

    const base = `http://127.0.0.1:${server.address().port}/api/pi/events`;
    const ok = await fetch(`${base}?sessionId=pi-session-5&fromSequence=7&streamEpoch=epoch-abc123&capabilities=events.streamEpoch`);
    await ok.body.cancel();
    expect(ok.status).toBe(200);
    expect(seen[0]).toEqual({ streamEpoch: 'epoch-abc123', fromSequence: 7 });

    const malformed = await fetch(`${base}?streamEpoch=${'x'.repeat(129)}`);
    expect(malformed.status).toBe(400);
    expect((await malformed.json()).error?.code).toBe('INVALID_ARGUMENT');
  });

  it('projects session.updated titles onto the public event stream', async () => {
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
      subscribe: async ({ onEvent }) => {
        onEvent({
          protocolVersion: 1,
          kind: 'event',
          event: 'session.updated',
          sequence: 8,
          payload: { sessionId: 'pi-session-5', directory: '/workspace', title: '  Fix the parser  ', endpoint: '/private/socket' },
        });
        return () => {};
      },
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/events?sessionId=pi-session-5&fromSequence=7&capabilities=events.streamEpoch&streamEpoch=epoch-test`);
    const reader = response.body.getReader();
    const first = await reader.read();
    let text = new TextDecoder().decode(first.value);
    while (!text.includes('"session.updated"')) {
      const next = await reader.read();
      if (next.done) break;
      text += new TextDecoder().decode(next.value);
    }
    await reader.cancel();
    expect(text).toContain('"name":"session.updated"');
    expect(text).toContain('"title":"Fix the parser"');
    expect(text).not.toContain('/private/socket');
  });

  it('projects Pi usage through the public session and event envelopes', async () => {
    const sampleUsage = {
      input: 120, output: 80, cacheRead: 30, cacheWrite: 5, totalTokens: 235,
      cost: { input: 0.0012, output: 0.0024, cacheRead: 0.0003, cacheWrite: 0.0005, total: 0.0044 },
    };
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
      request: async (command) => {
        if (command === 'sessions.open') {
          return {
            session: { id: 'pi-session-usage', directory: '/workspace', createdAt: 0, updatedAt: 0 },
            lastSequence: 1,
            messages: [{
              message: {
                id: 'assistant-usage', sessionId: 'pi-session-usage', directory: '/workspace', role: 'assistant',
                createdAt: 1, text: 'ok', thinking: '',
                model: { providerId: 'test', modelId: 'model' },
                usage: sampleUsage,
              },
              parts: [],
            }],
          };
        }
        throw new Error(`unexpected command: ${command}`);
      },
      subscribe: async ({ onEvent }) => {
        onEvent({ protocolVersion: 1, kind: 'event', event: 'assistant.message.end', sequence: 1, payload: {
          sessionId: 'pi-session-usage', directory: '/workspace', messageId: 'assistant-usage',
          text: 'ok', durationMs: 100, usage: sampleUsage,
        } });
        return () => {};
      },
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);

    const detail = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/sessions/pi-session-usage`);
    expect(detail.status).toBe(200);
    const detailBody = await detail.json();
    expect(detailBody.messages[0].message.usage).toEqual(sampleUsage);

    const events = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/events?sessionId=pi-session-usage&fromSequence=0&capabilities=events.streamEpoch&streamEpoch=epoch-test`);
    const reader = events.body.getReader();
    const first = await reader.read();
    const text = new TextDecoder().decode(first.value);
    await reader.cancel();
    expect(text).toContain('"usage"');
    expect(text).toContain('"totalTokens":235');
    expect(text).toContain('"cacheRead":30');
  });

  it('omits Pi usage when the message payload carries a malformed or missing usage record', async () => {
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
      request: async (command) => {
        if (command === 'sessions.open') {
          return {
            session: { id: 'pi-session-usage-malformed', directory: '/workspace', createdAt: 0, updatedAt: 0 },
            lastSequence: 1,
            messages: [{
              message: {
                id: 'assistant-no-usage', sessionId: 'pi-session-usage-malformed', directory: '/workspace', role: 'assistant',
                createdAt: 1, text: 'ok', thinking: '',
                model: { providerId: 'test', modelId: 'model' },
              },
              parts: [],
            }, {
              message: {
                id: 'assistant-bad-usage', sessionId: 'pi-session-usage-malformed', directory: '/workspace', role: 'assistant',
                createdAt: 2, text: 'partial', thinking: '',
                model: { providerId: 'test', modelId: 'model' },
                usage: { input: 'not-a-number', output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: null },
              },
              parts: [],
            }],
          };
        }
        throw new Error(`unexpected command: ${command}`);
      },
      subscribe: async ({ onEvent }) => {
        onEvent({ protocolVersion: 1, kind: 'event', event: 'assistant.message.end', sequence: 1, payload: {
          sessionId: 'pi-session-usage-malformed', directory: '/workspace', messageId: 'assistant-no-usage',
          text: 'ok', durationMs: 100,
        } });
        onEvent({ protocolVersion: 1, kind: 'event', event: 'assistant.message.end', sequence: 2, payload: {
          sessionId: 'pi-session-usage-malformed', directory: '/workspace', messageId: 'assistant-bad-usage',
          text: 'partial', durationMs: 100,
          usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 10, cost: { input: 'x', output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        } });
        return () => {};
      },
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);

    const detail = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/sessions/pi-session-usage-malformed`);
    expect(detail.status).toBe(200);
    const detailBody = await detail.json();
    expect(detailBody.messages[0].message.usage).toBeUndefined();
    expect(detailBody.messages[1].message.usage).toBeUndefined();

    const events = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/events?sessionId=pi-session-usage-malformed&fromSequence=0&capabilities=events.streamEpoch&streamEpoch=epoch-test`);
    const reader = events.body.getReader();
    const first = await reader.read();
    const text = new TextDecoder().decode(first.value);
    await reader.cancel();
    expect(text).not.toContain('"usage"');
  });

  it('returns an explicit failure when the daemon session collection is unavailable or malformed', async () => {
    const runtime = {
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: ['sessions.list'] }),
      request: async () => {
        const error = new Error('unavailable');
        error.code = 'MALFORMED_SESSION_JSONL';
        throw error;
      },
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);

    const unavailable = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/sessions`);
    expect(unavailable.status).toBe(503);
    await expect(unavailable.json()).resolves.toEqual({ error: { code: 'MALFORMED_SESSION_JSONL' } });

    runtime.request = async () => ({ sessions: null });
    const malformed = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/sessions`);
    expect(malformed.status).toBe(503);
    await expect(malformed.json()).resolves.toEqual({ error: { code: 'DAEMON_PROTOCOL_MISMATCH' } });
  });

  it('treats a daemon that never becomes ready as a service failure, not a bad request', async () => {
    const runtime = {
      request: async () => {
        const error = new Error('timeout');
        error.code = 'DAEMON_START_TIMEOUT';
        throw error;
      },
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);

    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/providers`);
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: { code: 'DAEMON_START_TIMEOUT' } });
  });

  it('treats a daemon lock failure as a service failure', async () => {
    const runtime = {
      request: async () => {
        const error = new Error('lock');
        error.code = 'DAEMON_LOCK_UNAVAILABLE';
        throw error;
      },
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);

    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/resources`);
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: { code: 'DAEMON_LOCK_UNAVAILABLE' } });
  });

  it('lists Pi prompt templates and extension commands as native slash commands', async () => {
    const calls = [];
    const runtime = {
      request: async (command, payload) => {
        calls.push({ command, payload });
        if (command === 'resources.list') {
          return {
            skills: [],
            prompts: [{ id: 'prompt-1', kind: 'prompt', name: 'review', description: 'Review', location: 'project', content: 'Review', filePath: '/private/review.md' }],
            agents: [],
          };
        }
        return {
          directory: '/workspace',
          extensions: [{ id: 'a1b2c3d4e5f60718', name: 'ext' }],
          commands: [{ name: 'hello', description: 'Say hello', source: 'extension' }],
        };
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/commands?directory=/workspace`);
    expect(response.status).toBe(200);
    // Order mirrors Pi SDK getCommands(): extensions, prompts, skills.
    await expect(response.json()).resolves.toEqual({
      directory: '/workspace',
      commands: [
        { name: 'hello', description: 'Say hello', source: 'extension' },
        { name: 'review', description: 'Review', source: 'prompt', scope: 'project' },
      ],
    });
    expect(calls).toEqual([
      { command: 'resources.list', payload: { directory: '/workspace' } },
      { command: 'extensions.list', payload: { directory: '/workspace' } },
    ]);
  });

  it('exposes Pi skills as /skill:name commands (never bare /name)', async () => {
    const runtime = {
      request: async (command) => {
        if (command === 'resources.list') {
          return {
            skills: [{ id: 'skill-1', kind: 'skill', name: 'code-review', description: 'Review', location: 'global' }],
            prompts: [{ id: 'prompt-1', kind: 'prompt', name: 'review', description: 'Review', location: 'global' }],
            agents: [],
          };
        }
        return { directory: '/work', extensions: [], commands: [] };
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pi/commands?directory=/work`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      directory: '/work',
      commands: [
        { name: 'review', description: 'Review', source: 'prompt', scope: 'global' },
        { name: 'skill:code-review', description: 'Review', source: 'skill', scope: 'global' },
      ],
    });
  });

  it('stores PiChamber snippets independently of Pi prompt templates', async () => {
    const snippets = [];
    const snippetsStore = {
      list: async (directory) => snippets.filter((snippet) => snippet.scope === 'global' || snippet.directory === directory),
      create: async (input) => {
        const snippet = { id: 'snippet-1', aliases: [], ...input };
        snippets.push(snippet);
        return snippets;
      },
      update: async (id, input) => {
        const snippet = snippets.find((entry) => entry.id === id);
        Object.assign(snippet, input);
        return snippets;
      },
      remove: async (id) => {
        const index = snippets.findIndex((entry) => entry.id === id);
        snippets.splice(index, 1);
        return snippets;
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => ({}), snippetsStore });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi/snippets`;
    await expect((await fetch(base)).json()).resolves.toEqual({ snippets: [] });
    const created = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'note', content: 'Content', scope: 'global' }),
    });
    expect(created.status).toBe(201);
    await expect(created.json()).resolves.toEqual({
      snippets: [{ id: 'snippet-1', aliases: [], name: 'note', content: 'Content', scope: 'global' }],
    });
    const invalid = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'bad name!', content: 'x', scope: 'global' }),
    });
    expect(invalid.status).toBe(400);
  });

  it('reports where snippets are stored', async () => {
    const snippetsStore = {
      file: '/data/pi/snippets.json',
      list: async () => [{ id: 's1', aliases: [], name: 'note', content: 'Content', scope: 'global' }],
    };
    const app = express();
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => ({}), snippetsStore });
    server = await listen(app);
    await expect((await fetch(`http://127.0.0.1:${server.address().port}/api/pi/snippets`)).json()).resolves.toEqual({
      snippets: [{ id: 's1', aliases: [], name: 'note', content: 'Content', scope: 'global' }],
      file: '/data/pi/snippets.json',
    });
  });

  it('renames snippets and moves scopes by opaque id', async () => {
    const calls = [];
    const snippetsStore = {
      list: async () => [],
      create: async () => [],
      update: async (id, input, directory) => {
        calls.push({ id, input, directory });
        return [];
      },
      remove: async () => [],
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => ({}), snippetsStore });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi/snippets/s1?directory=/work`;
    const renamed = await fetch(base, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'renamed', scope: 'project', directory: '/work', aliases: ['r'] }),
    });
    expect(renamed.status).toBe(200);
    expect(calls[0]).toMatchObject({ id: 's1', directory: '/work' });
    expect(calls[0].input).toMatchObject({ name: 'renamed', scope: 'project' });
    const bad = await fetch(base, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'bad name!' }),
    });
    expect(bad.status).toBe(400);
    const oversized = await fetch(base, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'x'.repeat(200_001) }),
    });
    expect([400, 413]).toContain(oversized.status);
    const invalidAliases = await fetch(base, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ aliases: ['valid', 'bad alias'] }),
    });
    expect(invalidAliases.status).toBe(400);
    expect(calls).toHaveLength(1);
  });

  it('carries explicit directories for prompt create, update, and delete', async () => {
    const calls = [];
    const runtime = {
      request: async (command, payload) => {
        calls.push({ command, payload });
        return { skills: [], prompts: [], agents: [] };
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}/api/pi/resources/prompts`;
    const created = await fetch(`${base}?directory=/work`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'review', description: 'Review', content: 'Do $1', location: 'global' }),
    });
    expect(created.status).toBe(201);
    const updated = await fetch(`${base}/prompt-1?directory=/work`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'review2', description: 'Updated' }),
    });
    expect(updated.status).toBe(200);
    const deleted = await fetch(`${base}/prompt-1?directory=/work`, { method: 'DELETE' });
    expect(deleted.status).toBe(200);
    expect(calls).toEqual([
      { command: 'resources.prompts.create', payload: { name: 'review', description: 'Review', content: 'Do $1', location: 'global', directory: '/work' } },
      { command: 'resources.prompts.update', payload: { resourceId: 'prompt-1', directory: '/work', name: 'review2', description: 'Updated' } },
      { command: 'resources.prompts.delete', payload: { resourceId: 'prompt-1', directory: '/work' } },
    ]);
  });

  it('refreshes /commands after prompt mutations without stale entries', async () => {
    let prompts = [{ id: 'prompt-1', kind: 'prompt', name: 'review', description: 'Review', location: 'global', content: 'Do $1', editable: true }];
    const runtime = {
      request: async (command, payload) => {
        if (command === 'resources.list') {
          return { skills: [], prompts: [...prompts], agents: [] };
        }
        if (command === 'resources.prompts.create') {
          prompts.push({ id: 'prompt-2', kind: 'prompt', name: payload.name, description: payload.description, location: payload.location, content: payload.content, editable: true });
          return { skills: [], prompts: [...prompts], agents: [] };
        }
        if (command === 'resources.prompts.update') {
          prompts = prompts.map((p) => p.id === payload.resourceId ? { ...p, ...(payload.name ? { name: payload.name } : {}) } : p);
          return { skills: [], prompts: [...prompts], agents: [] };
        }
        if (command === 'resources.prompts.delete') {
          prompts = prompts.filter((p) => p.id !== payload.resourceId);
          return { skills: [], prompts: [...prompts], agents: [] };
        }
        if (command === 'extensions.list') {
          return { directory: '/work', extensions: [], commands: [] };
        }
        return { skills: [], prompts: [...prompts], agents: [] };
      },
    };
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: () => runtime });
    server = await listen(app);
    const api = `http://127.0.0.1:${server.address().port}/api/pi`;
    const commandsBefore = await (await fetch(`${api}/commands?directory=/work`)).json();
    expect(commandsBefore.commands.map((c) => c.name)).toContain('review');
    await fetch(`${api}/resources/prompts?directory=/work`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'second', description: 'Second', content: 'Body', location: 'global' }),
    });
    const commandsAfterCreate = await (await fetch(`${api}/commands?directory=/work`)).json();
    expect(commandsAfterCreate.commands.map((c) => c.name).sort()).toEqual(['review', 'second']);
    await fetch(`${api}/resources/prompts/prompt-1?directory=/work`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'renamed' }),
    });
    const commandsAfterRename = await (await fetch(`${api}/commands?directory=/work`)).json();
    expect(commandsAfterRename.commands.map((c) => c.name)).toContain('renamed');
    expect(commandsAfterRename.commands.map((c) => c.name)).not.toContain('review');
    await fetch(`${api}/resources/prompts/prompt-2?directory=/work`, { method: 'DELETE' });
    const commandsAfterDelete = await (await fetch(`${api}/commands?directory=/work`)).json();
    expect(commandsAfterDelete.commands.map((c) => c.name)).not.toContain('second');
  });
});

describe('Pi extension config routes', () => {
  let server;
  afterEach(async () => {
    await close(server);
    server = undefined;
  });

  const ID = 'a'.repeat(43);
  const PKG = 'b'.repeat(43);
  const daemonList = (extra = {}) => ({
    directory: '/work',
    project: { available: true, trusted: true, extra: 'dropped' },
    packages: [{ id: PKG, source: 'npm:pi-btw@0.8.1', scope: 'user', kind: 'npm', installed: true, filtered: false, installedPath: '/agent/npm/x' }],
    extensions: [{
      id: ID, name: 'tidy/index.ts', group: 'package', packageId: PKG, scope: 'user', global: true,
      project: { state: 'unload', inherited: true, enabled: false, path: '/x' }, path: '/agent/x.ts',
    }],
    installFailures: [{ source: 'npm:gone', message: 'not found', scope: 'user' }],
    ...extra,
  });

  const start = async (request) => {
    const calls = [];
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, {
      getPiSessionDaemonRuntime: () => ({
        request: async (command, payload, options) => {
          calls.push(options === undefined ? { command, payload } : { command, payload, options });
          return request(command, payload);
        },
      }),
    });
    server = await listen(app);
    return { calls, api: `http://127.0.0.1:${server.address().port}/api/pi/extensions` };
  };

  it('lists through a whitelist and passes the directory', async () => {
    const { calls, api } = await start(async () => daemonList());
    const response = await fetch(`${api}/config?directory=${encodeURIComponent('/work')}`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      directory: '/work',
      project: { available: true, trusted: true },
      packages: [{ id: PKG, source: 'npm:pi-btw@0.8.1', scope: 'user', kind: 'npm', installed: true, filtered: false }],
      extensions: [{
        id: ID, name: 'tidy/index.ts', group: 'package', packageId: PKG, scope: 'user', global: true,
        project: { state: 'unload', inherited: true, enabled: false },
      }],
      installFailures: [{ source: 'npm:gone', message: 'not found' }],
    });
    expect(calls).toEqual([{ command: 'extensions.config.list', payload: { directory: '/work' } }]);
    await fetch(`${api}/config`);
    expect(calls[1]).toEqual({ command: 'extensions.config.list', payload: {} });
  });

  it('passes a valid replaced list and drops malformed entries and unknown keys', async () => {
    const replaced = [
      { kind: 'plugin', id: 'subagents', registers: { kind: 'tool', name: 'subagent' }, by: { id: ID, name: 'subagent/index.ts' }, path: '/agent/x.ts' },
      { kind: 'builtin', id: PKG, registers: { kind: 'command', name: 'mcp' }, by: { name: 'mcp-pro' } },
      { kind: 'plugin', id: 'visuals' },
      { kind: 'plugin', id: 'visuals2', registers: { kind: 'event', name: 'x' }, by: { name: '/agent/ext.ts' } },
      { kind: 'plugin', id: 'Bad Id' },
      { kind: 'builtin', id: 'short' },
      { kind: 'other', id: 'subagents' },
      { kind: 'plugin', id: 'flagged', registers: { kind: 'flag', name: '--oops' }, by: { id: 'nope', name: 'ok' } },
      null,
      'text',
    ];
    let answer = daemonList({ replaced });
    const { calls, api } = await start(async () => answer);
    const body = await (await fetch(`${api}/config`)).json();
    expect(body.replaced).toEqual([
      { kind: 'plugin', id: 'subagents', registers: { kind: 'tool', name: 'subagent' }, by: { id: ID, name: 'subagent/index.ts' } },
      { kind: 'builtin', id: PKG, registers: { kind: 'command', name: 'mcp' }, by: { name: 'mcp-pro' } },
      { kind: 'plugin', id: 'visuals' },
      { kind: 'plugin', id: 'visuals2' },
      { kind: 'plugin', id: 'flagged', by: { name: 'ok' } },
    ]);
    expect(JSON.stringify(body)).not.toContain('/agent');
    expect(calls).toHaveLength(1);

    // An empty list stays present; a missing or non-array field stays absent.
    answer = daemonList({ replaced: [] });
    expect((await (await fetch(`${api}/config`)).json()).replaced).toEqual([]);
    answer = daemonList();
    expect('replaced' in await (await fetch(`${api}/config`)).json()).toBe(false);
    answer = daemonList({ replaced: 'yes' });
    expect('replaced' in await (await fetch(`${api}/config`)).json()).toBe(false);
  });

  it('rejects daemon answers that carry paths or unknown shapes', async () => {
    const bad = [
      daemonList({ extensions: [{ id: ID, name: '/agent/extensions/x.ts', group: 'auto', scope: 'user', global: true }] }),
      daemonList({ packages: [{ id: PKG, source: '/home/me/pkg', scope: 'user', kind: 'local', installed: true, filtered: false }] }),
      daemonList({ packages: [{ id: PKG, source: 'code/pkg', scope: 'user', kind: 'local', installed: true, filtered: false }] }),
      daemonList({ extensions: [{ id: 'short', name: 'x', group: 'auto', scope: 'user' }] }),
      daemonList({ project: { available: true, trusted: false } }),
    ];
    let index = 0;
    const { api } = await start(async () => bad[index++]);
    for (let i = 0; i < bad.length; i += 1) {
      const response = await fetch(`${api}/config`);
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({ error: { code: 'DAEMON_PROTOCOL_MISMATCH' } });
    }
  });

  it('validates toggle bodies strictly and forwards global and project writes', async () => {
    const { calls, api } = await start(async () => daemonList({ deferred: true }));
    const put = (id, body) => fetch(`${api}/config/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    for (const [id, body] of [
      [ID, { scope: 'global' }],
      [ID, { scope: 'global', enabled: 'yes' }],
      [ID, { scope: 'global', enabled: true, state: 'load' }],
      [ID, { scope: 'project', state: 'load' }],
      [ID, { scope: 'project', state: 'on', directory: '/work' }],
      [ID, { scope: 'project', state: 'load', directory: '/work', enabled: true }],
      [ID, { scope: 'other', enabled: true }],
      ['not-an-id', { scope: 'global', enabled: true }],
    ]) {
      expect((await put(id, body)).status).toBe(400);
    }
    expect(calls).toEqual([]);
    const global = await put(ID, { scope: 'global', enabled: false });
    expect(global.status).toBe(200);
    expect((await global.json()).deferred).toBe(true);
    await put(ID, { scope: 'project', state: 'inherit', directory: '/work' });
    expect(calls).toEqual([
      { command: 'extensions.config.set', payload: { id: ID, scope: 'global', enabled: false } },
      { command: 'extensions.config.set', payload: { id: ID, scope: 'project', state: 'inherit', directory: '/work' } },
    ]);
  });

  it('projects package.json fields and drops bad values', async () => {
    const packages = [
      { id: PKG, source: 'npm:pi-btw@0.8.1', scope: 'user', kind: 'npm', installed: true, filtered: false, name: '@acme/pi-btw', version: '0.8.1', pichamber: true, pinned: true },
      { id: ID, source: 'https://github.com/acme/tool', scope: 'user', kind: 'git', installed: true, filtered: false, name: 'Bad Name', version: '1.0.0 && rm', pichamber: 'yes', pinned: true },
    ];
    const { api } = await start(async () => daemonList({ packages, extensions: [] }));
    const body = await (await fetch(`${api}/config`)).json();
    expect(body.packages).toEqual([
      { id: PKG, source: 'npm:pi-btw@0.8.1', scope: 'user', kind: 'npm', installed: true, filtered: false, name: '@acme/pi-btw', version: '0.8.1', pichamber: true, pinned: true },
      { id: ID, source: 'https://github.com/acme/tool', scope: 'user', kind: 'git', installed: true, filtered: false },
    ]);
  });

  it('validates install bodies strictly and forwards with a long timeout', async () => {
    let fail = null;
    const { calls, api } = await start(async () => {
      if (fail) {
        const error = new Error('x');
        error.code = fail;
        throw error;
      }
      return { ...daemonList(), installedId: PKG };
    });
    const post = (body) => fetch(`${api}/packages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    for (const body of [
      { name: 'pi-btw' },
      { name: 'pi-btw', scope: 'global' },
      { name: 'pi-btw', scope: 'project' },
      { name: 'pi-btw', scope: 'user', extra: 1 },
      { name: 'npm:pi-btw', scope: 'user' },
      { name: 'pi-btw@1.0.0', scope: 'user' },
      { name: '../x', scope: 'user' },
      { name: 'https://github.com/acme/tool', scope: 'user' },
      { name: 'Pi-Btw', scope: 'user' },
      { name: '.hidden', scope: 'user' },
      { name: 'a'.repeat(215), scope: 'user' },
      [],
    ]) {
      expect((await post(body)).status).toBe(400);
    }
    expect(calls).toEqual([]);
    const installed = await post({ name: '@acme/pi-btw', scope: 'project', directory: '/work' });
    expect(installed.status).toBe(200);
    expect((await installed.json()).installedId).toBe(PKG);
    expect(calls).toEqual([{
      command: 'extensions.packages.install',
      payload: { name: '@acme/pi-btw', scope: 'project', directory: '/work' },
      options: { timeoutMs: 600_000 },
    }]);
    for (const [code, status] of [
      ['PACKAGE_ALREADY_INSTALLED', 409],
      ['PACKAGE_INSTALL_FAILED', 502],
      ['PACKAGE_COMMAND_MISSING', 502],
      ['PROJECT_UNTRUSTED', 400],
      ['PI_SETTINGS_INVALID', 400],
    ]) {
      fail = code;
      const response = await post({ name: 'pi-btw', scope: 'user' });
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual({ error: { code } });
    }
  });

  it('updates a package by id and maps daemon errors', async () => {
    let fail = null;
    const { calls, api } = await start(async () => {
      if (fail) {
        const error = new Error('x');
        error.code = fail;
        throw error;
      }
      return daemonList({ installedId: PKG });
    });
    expect((await fetch(`${api}/packages/nope/update`, { method: 'POST' })).status).toBe(400);
    const updated = await fetch(`${api}/packages/${PKG}/update?directory=${encodeURIComponent('/work')}`, { method: 'POST' });
    expect(updated.status).toBe(200);
    expect('installedId' in await updated.json()).toBe(false);
    expect(calls).toEqual([{ command: 'extensions.packages.update', payload: { id: PKG, directory: '/work' }, options: { timeoutMs: 600_000 } }]);
    for (const [code, status] of [['PACKAGE_PINNED', 409], ['PACKAGE_UPDATE_FAILED', 502], ['RESOURCE_NOT_FOUND', 400], ['INVALID_ARGUMENT', 400]]) {
      fail = code;
      const response = await fetch(`${api}/packages/${PKG}/update`, { method: 'POST' });
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual({ error: { code } });
    }
  });

  it('removes a package by id and maps daemon errors', async () => {
    let fail = null;
    const { calls, api } = await start(async () => {
      if (fail) {
        const error = new Error('x');
        error.code = fail;
        throw error;
      }
      return daemonList();
    });
    expect((await fetch(`${api}/packages/nope`, { method: 'DELETE' })).status).toBe(400);
    const removed = await fetch(`${api}/packages/${PKG}?directory=${encodeURIComponent('/work')}`, { method: 'DELETE' });
    expect(removed.status).toBe(200);
    expect(calls).toEqual([{ command: 'extensions.packages.remove', payload: { id: PKG, directory: '/work' } }]);
    for (const code of ['RESOURCE_NOT_FOUND', 'PROJECT_UNTRUSTED', 'PACKAGE_REMOVE_FAILED', 'PACKAGE_NOT_CONFIGURED', 'PI_SETTINGS_INVALID']) {
      fail = code;
      const response = await fetch(`${api}/packages/${PKG}`, { method: 'DELETE' });
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: { code } });
    }
  });
});
