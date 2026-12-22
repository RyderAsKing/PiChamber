import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';

import {
  DEEP_LOADED_BUILTIN_EXTENSIONS,
  getBuiltinExtensionFactories,
  getPiRuntimeExtensionFactories,
  LOADED_BUILTIN_EXTENSIONS,
} from './builtin-extensions.js';
import { createPiSessionRuntime } from './pi-session-runtime.js';
import { getPiSessionDirectory } from './session-jsonl.js';
import { createReadOnlyAuthModelRuntime, loadReadOnlyAuthStorage, withReadOnlyAuth } from './read-only-auth.js';

// What a new version of the installed Pi SDK must still do. Nothing here is
// mocked, and nothing reads a developer's own Pi folder.
describe('the installed Pi SDK', () => {
  let root;
  let cleanUp;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'pichamber-sdk-'));
    cleanUp = [() => rm(root, { recursive: true, force: true })];
  });
  afterEach(async () => {
    for (const step of cleanUp.reverse()) await step();
  });

  it('keeps the user\'s own models when the model catalog is refreshed, unchanged, or refused', async () => {
    const catalog = { status: 200, models: [], etags: [] };
    const server = createServer((request, response) => {
      catalog.etags.push(request.headers['if-none-match']);
      response.writeHead(catalog.status, { 'content-type': 'application/json', etag: '"new"', 'last-modified': 'Wed, 01 Jan 2031 00:00:00 GMT' });
      response.end(catalog.status === 200 ? JSON.stringify(catalog.models) : undefined);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanUp.push(() => new Promise((resolve) => server.close(resolve)));

    const options = {
      authPath: join(root, 'auth.json'),
      modelsPath: join(root, 'models.json'),
      modelsStorePath: join(root, 'models-store.json'),
      catalogBaseUrl: `http://127.0.0.1:${server.address().port}`,
      allowModelNetwork: false,
    };
    const [bundled] = (await ModelRuntime.create(options)).getModels('opencode');
    const variant = (id, fields = {}) => ({ ...bundled, id, name: id, ...fields });
    await writeFile(options.modelsStorePath, JSON.stringify({
      opencode: { models: [variant('cached')], checkedAt: Date.now(), lastModified: Date.UTC(2030, 0, 1), etag: '"old"' },
    }));
    const userModels = JSON.stringify({ providers: { opencode: {
      baseUrl: bundled.baseUrl,
      models: [{ id: 'mine', name: 'Mine', api: 'openai-completions', contextWindow: 8192, maxTokens: 1024 }],
      modelOverrides: { [bundled.id]: { name: 'Renamed' } },
    } } });
    await writeFile(options.modelsPath, userModels);

    const models = await ModelRuntime.create(options);
    await models.setRuntimeApiKey('opencode', 'pichamber-test-catalog-only');
    const names = (runtime = models) => ['cached', 'remote', 'picture', 'mine', bundled.id].map((id) => runtime.getModel('opencode', id)?.name);
    const refresh = async (status) => {
      catalog.status = status;
      const request = { providers: ['opencode'], allowNetwork: true, force: true, signal: AbortSignal.timeout(5000) };
      return (await models.refresh(request)).errors.has('opencode');
    };
    expect(names()).toEqual(['cached', undefined, undefined, 'Mine', 'Renamed']);
    expect(catalog.etags).toEqual([]);

    // Models that draw or classify are in the catalog but cannot hold a chat.
    catalog.models = [variant('remote'), variant('picture', { type: 'image' })];
    const refreshed = [undefined, 'remote', undefined, 'Mine', 'Renamed'];
    for (const [status, failed] of [[200, false], [304, false], [403, true]]) {
      expect(await refresh(status)).toBe(failed);
      expect(names()).toEqual(refreshed);
    }
    expect(catalog.etags).toEqual(['"old"', '"new"', '"new"']);
    expect(models.getAvailableSnapshot().map((model) => model.id)).not.toContain('picture');
    expect(models.getAllModels('opencode').map((model) => model.id)).toContain('picture');
    expect(await readFile(options.modelsPath, 'utf8')).toBe(userModels);
    expect(names(await ModelRuntime.create(options))).toEqual(refreshed);
  }, 30_000);

  it('opens a session and settings of an older version whose model is gone, and only adds to them', async () => {
    const [cwd, agentDir] = [join(root, 'project'), join(root, 'agent')];
    const sessionDir = getPiSessionDirectory({ cwd, agentDir });
    await Promise.all([cwd, sessionDir].map((folder) => mkdir(folder, { recursive: true })));
    const timestamp = '2026-08-07T12:00:00.000Z';
    const time = Date.parse(timestamp);
    const model = { provider: 'opencode', model: 'deepseek-v4-flash-free', api: 'openai-completions' };
    const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const answer = { role: 'assistant', content: [{ type: 'text', text: 'Existing answer' }], ...model, usage, stopReason: 'stop', timestamp: time };
    // Written out in the version 3 format, not by the SDK that must read it.
    const entries = [
      { type: 'model_change', provider: model.provider, modelId: model.model },
      { type: 'thinking_level_change', thinkingLevel: 'low' },
      { type: 'message', message: { role: 'user', content: 'Existing question', timestamp: time } },
      { type: 'message', message: answer },
      { type: 'custom', customType: 'upgrade-extension', data: { enabled: true } },
      { type: 'label', targetId: 'entry-2', label: 'Existing checkpoint' },
      { type: 'session_info', name: 'Existing chat' },
    ].map((entry, index) => ({ ...entry, id: `entry-${index}`, parentId: index ? `entry-${index - 1}` : null, timestamp }));
    const header = { type: 'session', version: 3, id: 'old-session', timestamp, cwd };
    // One older version left out the last line break.
    const original = [header, ...entries].map((entry) => JSON.stringify(entry)).join('\n');
    const sessionFile = join(sessionDir, '2026-08-07T12-00-00-000Z_old-session.jsonl');
    await writeFile(sessionFile, original);
    const settingsFile = join(agentDir, 'settings.json');
    const settings = JSON.stringify({ defaultProvider: model.provider, defaultModel: model.model, compaction: { enabled: false } });
    await writeFile(settingsFile, settings);

    const { session, dispose } = await createPiSessionRuntime({ cwd, agentDir, sessionFile })
      .then((runtime) => ({ session: runtime.session, dispose: () => runtime.dispose() }));
    expect(session.sessionId).toBe('old-session');
    expect(session.model?.id).not.toBe(model.model);
    expect(session.messages.map((message) => message.content)).toEqual(['Existing question', answer.content]);
    expect(session.sessionManager.getLabel('entry-2')).toBe('Existing checkpoint');
    session.sessionManager.appendSessionInfo('Renamed');
    await dispose();

    expect((await readFile(sessionFile, 'utf8')).startsWith(`${original}\n`)).toBe(true);
    const reopened = SessionManager.open(sessionFile, sessionDir, cwd);
    expect(reopened.getSessionName()).toBe('Renamed');
    expect(reopened.getEntries().slice(0, entries.length)).toEqual(entries);
    expect(await readFile(settingsFile, 'utf8')).toBe(settings);
  }, 30_000);

  // A sandboxed daemon loads Pi's unexported ReadOnlyAuthStorage by its path.
  it('reads a linked auth.json without a lock file beside it, and refuses to write it', async () => {
    const [realDir, agentDir] = [join(root, 'real'), join(root, 'shadow')];
    await Promise.all([realDir, agentDir].map((folder) => mkdir(folder)));
    await writeFile(join(realDir, 'auth.json'), JSON.stringify({ anthropic: { type: 'api_key', key: 'test-key' } }));
    await symlink(join(realDir, 'auth.json'), join(agentDir, 'auth.json'));

    const models = await createReadOnlyAuthModelRuntime({ agentDir });
    expect(await models.listCredentials()).toEqual([{ providerId: 'anthropic', type: 'api_key' }]);
    expect(models.hasConfiguredAuth('anthropic')).toBe(true);
    expect(await readdir(realDir)).toEqual(['auth.json']);

    const ReadOnlyAuthStorage = await loadReadOnlyAuthStorage();
    const storage = new ReadOnlyAuthStorage(join(agentDir, 'auth.json'));
    await expect(storage.modify('anthropic', () => undefined)).rejects.toThrow(/cannot modify auth\.json/);
    await expect(storage.delete('anthropic')).rejects.toThrow(/cannot modify auth\.json/);
    const received = await withReadOnlyAuth(async (options) => options)({ cwd: root, agentDir });
    expect(received.modelRuntime).toBeInstanceOf(ModelRuntime);
  });

  it('has no built-in extension the daemon does not load, each with the flags the Pi CLI gives it', async () => {
    // The CLI's own list is not exported, so it is read from the package.
    const sdkEntry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
    const { builtInExtensions } = await import(pathToFileURL(join(dirname(sdkEntry), 'extensions', 'index.js')).href);
    const flags = (extensions) => Object.fromEntries(extensions.map(({ name, builtin, replaceable }) => (
      [name, { builtin: builtin === true, replaceable: replaceable === true }]
    )));
    const factories = await getPiRuntimeExtensionFactories();
    expect(factories.length).toBeGreaterThan(0);
    expect(flags(factories)).toEqual(flags(builtInExtensions));
    expect(factories.map(({ name }) => name)).toEqual([...LOADED_BUILTIN_EXTENSIONS, ...DEEP_LOADED_BUILTIN_EXTENSIONS].map(({ name }) => name));
    // An SDK that lacks one is no error.
    expect(getBuiltinExtensionFactories({})).toEqual([]);
  });

  it('is told not to open a browser on the server for an MCP sign-in', () => {
    let options;
    getBuiltinExtensionFactories({ createMcpExtension: (given) => { options = given; } });
    expect(options.openUrl('https://auth.example/authorize')).toBeUndefined();
  });
});
