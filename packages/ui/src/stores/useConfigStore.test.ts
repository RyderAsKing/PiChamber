import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { holdWaitsFrom, pass } from '@/test-kit/clock';
import { deferred, setGlobal, settle } from '@/test-kit/page';
import { resetPiRuntimeHealthCache } from '@/lib/pi/transport';
import { resetSystemInfoCache } from '@/lib/system-info';
import { switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { resetModelMetadataForTests } from './config/modelMetadata';
import { useConfigStore } from './useConfigStore';
import { useDirectoryStore } from './useDirectoryStore';
import { useProjectsStore } from './useProjectsStore';

holdWaitsFrom(100);
switchRuntimeEndpoint({ apiBaseUrl: 'https://pi.test', runtimeKey: 'pi' });

const APP = '/work/app';
const SITE = '/work/site';
type Model = { id: string; levels?: string[] };
type Provider = { id: string; models: Model[]; authenticated?: boolean };

/** The server, as far as models and settings go. */
let server: {
  health: 'ready' | 'starting' | 'down';
  providers: Provider[] | 'down';
  /** Offered in this folder alone, by its own extension. */
  only?: { folder: string; provider: Provider };
  settings: Record<string, unknown>;
  pi?: Record<string, unknown>;
  modelsDev: unknown;
  offlineMode?: boolean | 'down';
  hold?: Promise<void>;
};
let asked: string[];
const count = (path: string) => asked.filter((entry) => entry === path).length;

setGlobal('fetch', async (input: string | URL) => {
  const url = new URL(String(input));
  const path = url.host === 'pi.test' ? url.pathname.replace('/api/pi/', '') : url.host;
  asked.push(path);
  if (path === '/api/system/info') {
    if (server.offlineMode === 'down') return new Response(null, { status: 503 });
    return Response.json({ pichamberVersion: '1.1.4', offlineMode: server.offlineMode === true });
  }
  if (path === 'runtime') {
    if (server.health === 'ready') return Response.json({ state: 'ready', protocolVersion: 1, capabilities: [] });
    return Response.json({ error: { code: server.health === 'starting' ? 'DAEMON_STARTING' : 'DAEMON_UNAVAILABLE' } }, { status: 503 });
  }
  if (path === 'providers') {
    await server.hold;
    if (server.providers === 'down') return Response.json({ error: { code: 'DAEMON_UNAVAILABLE' } }, { status: 503 });
    const { only } = server;
    const providers = only?.folder === url.searchParams.get('directory') ? [only.provider, ...server.providers] : server.providers;
    const [first] = providers;
    return Response.json({
      default: first && { providerId: first.id, modelId: first.models[0]?.id },
      providers: providers.map(({ id, models, authenticated = true }) => ({
        id, label: id.toUpperCase(), authenticated,
        models: models.map((model) => ({ id: model.id, providerId: id, supportsThinking: Boolean(model.levels), thinkingLevels: model.levels ?? [], contextWindow: 1000 })),
      })),
    });
  }
  if (path === 'settings') return Response.json({ pichamber: server.pi });
  if (path === 'ui-settings') return Response.json(server.settings);
  if (path === 'models.dev') return server.modelsDev ? Response.json(server.modelsDev) : new Response(null, { status: 500 });
  return Response.json({});
});

const acme: Provider = { id: 'acme', models: [{ id: 'fast' }, { id: 'deep', levels: ['off', 'low', 'high'] }] };
const zen: Provider = { id: 'zen', models: [{ id: 'small' }, { id: 'big-pickle' }] };
const store = () => useConfigStore.getState();
const selected = () => [store().currentProviderId, store().currentModelId, store().currentVariant];
const names = (providers = store().providers) => providers.map(({ id }) => id);
const saved = () => JSON.parse(localStorage.getItem('config-store')!).state;
const blank = {
  activeDirectoryKey: APP, directoryScoped: {}, providers: [], currentProviderId: '', currentModelId: '', currentVariant: undefined,
  selectedProviderId: '', isConnected: true, hasEverConnected: false, isInitialized: false, lastDisconnectReason: null,
  modelsMetadata: new Map(), settingsDefaultModel: undefined, settingsDefaultVariant: undefined,
};
const load = (directory?: string) => settle(() => store().loadProviders({ directory }));
/** Starts work that waits on the clock, then moves it on. */
const over = async <T,>(ms: number, work: () => Promise<T>) => {
  const running = work();
  await settle();
  await pass(ms);
  return running;
};

let visits = 0;
const { warn, error } = console;
beforeEach(() => {
  console.warn = console.error = () => undefined;
  server = { health: 'ready', providers: [acme], settings: { draftStartersScheduleTaskAdded: true }, modelsDev: null };
  asked = [];
  localStorage.clear();
  resetPiRuntimeHealthCache();
  resetSystemInfoCache();
  resetModelMetadataForTests();
  useProjectsStore.setState({ projects: [{ id: 'app', path: APP }, { id: 'site', path: SITE }], activeProjectId: 'app' });
  useDirectoryStore.setState({ currentDirectory: APP });
  useConfigStore.setState(blank);
});
afterEach(async () => {
  useConfigStore.setState({ isConnected: false });
  await pass(60_000);
  // The next test meets a server it has not read yet.
  await settle(() => switchRuntimeEndpoint({ apiBaseUrl: 'https://pi.test', runtimeKey: `pi-${(visits += 1)}` }));
  Object.assign(console, { warn, error });
});

describe('starting', () => {
  test('without a folder, models are still there', async () => {
    useProjectsStore.setState({ projects: [], activeProjectId: null });
    useDirectoryStore.setState({ currentDirectory: '' });
    await settle(() => store().initializeApp());
    expect([store().isInitialized, names(), selected()]).toEqual([true, ['acme'], ['acme', 'fast', undefined]]);
    expect(names(store().directoryScoped.__global__.providers)).toEqual(['acme']);
  });

  test('twice at once starts once, and asks only for the open folder', async () => {
    await settle(() => Promise.all([store().initializeApp(), store().initializeApp()]));
    await pass(5_000);
    expect(count('providers')).toBe(1);
  });

  test('in a folder that is no project opens the active project’s models', async () => {
    useDirectoryStore.setState({ currentDirectory: '/elsewhere' });
    await settle(() => store().initializeApp());
    expect([store().activeDirectoryKey, useDirectoryStore.getState().currentDirectory]).toEqual([APP, APP]);
  });

  test('reads the defaults for new sessions', async () => {
    server.settings.defaultVariant = 'high';
    server.pi = { defaultModel: { providerId: 'acme', modelId: 'deep' }, defaultThinking: 'low', defaultThinkingByModel: { 'acme/deep': 'high' } };
    await settle(() => store().initializeApp());
    expect(store()).toMatchObject({ settingsDefaultModel: 'acme/deep', settingsDefaultVariant: 'high', settingsDefaultThinking: 'low', settingsDefaultThinkingByModel: { 'acme/deep': 'high' } });
  });
});

describe('waiting for Pi', () => {
  test('on its first start it is waited for, without using up the attempts', async () => {
    server.health = 'starting';
    const connecting = over(30_000, () => store().checkConnection());
    await settle();
    await pass(20_000);
    expect(store()).toMatchObject({ isConnected: false, connectionPhase: 'connecting', lastDisconnectReason: 'daemon_starting' });
    server.health = 'ready';
    expect(await connecting).toBe(true);
    expect(store()).toMatchObject({ isConnected: true, hasEverConnected: true, connectionPhase: 'connected' });
  });

  test('a start that never ends is given up after two minutes', async () => {
    server.health = 'starting';
    expect(await over(130_000, () => store().checkConnection())).toBe(false);
  });

  test('a daemon that is down gets five attempts, spaced out', async () => {
    server.health = 'down';
    useConfigStore.setState({ hasEverConnected: true });
    const connecting = store().checkConnection();
    await settle();
    const attempts = [asked.length];
    for (const wait of [400, 800, 1_200, 1_600, 60_000]) {
      await pass(wait);
      attempts.push(asked.length);
    }
    expect(await connecting).toBe(false);
    expect(attempts).toEqual([1, 2, 3, 4, 5, 5]);
    expect(store()).toMatchObject({ isConnected: false, connectionPhase: 'reconnecting', lastDisconnectReason: 'health_check_unhealthy' });
  });
});

describe('loading models', () => {
  const pick = (currentModelId: string, currentVariant?: string, currentProviderId = 'acme') => ({ currentProviderId, currentModelId, currentVariant });

  test.each<[what: string, before: Partial<typeof blank> | object, after: unknown[]]>([
    ['keeps the chosen model and thinking level', pick('deep', 'low'), ['acme', 'deep', 'low']],
    ['drops a level the model does not have', pick('deep', 'xhigh'), ['acme', 'deep', undefined]],
    ['drops a level when the model has none', pick('fast', 'low'), ['acme', 'fast', undefined]],
    ['takes the default model when the chosen one is gone', { ...pick('gone'), settingsDefaultModel: 'acme/deep', settingsDefaultVariant: 'high' }, ['acme', 'deep', 'high']],
    ['takes the first model when the default is gone too', { ...pick('gone'), settingsDefaultModel: 'acme/lost' }, ['acme', 'fast', undefined]],
  ])('%s', async (_, before, after) => {
    server.providers = [{ id: 'locked', models: [{ id: 'x' }], authenticated: false }, { id: 'empty', models: [] }, acme];
    useConfigStore.setState(before);
    await load();
    expect([names(), selected()]).toEqual([['acme'], after]);
    expect(store().getCurrentModel()).toMatchObject({ id: after[1], providerID: 'acme', limit: { context: 1000 } });
  });

  test('the provider open in Settings stays open, also the form for a new one', async () => {
    server.providers = [acme, zen];
    for (const [open, after] of [['zen', 'zen'], ['__add_provider__', '__add_provider__'], ['gone', 'acme']]) {
      store().setSelectedProvider(open);
      await load();
      expect(store().selectedProviderId).toBe(after);
    }
    // The form itself is not something to come back to after a restart.
    store().setSelectedProvider('__add_provider__');
    await settle();
    expect([saved().selectedProviderId, saved().directoryScoped[APP].selectedProviderId]).toEqual(['', '']);
  });

  test('one request per folder at a time, and nothing for a folder that is no project', async () => {
    const gate = deferred();
    server.hold = gate.promise;
    const both = Promise.all([store().loadProviders(), store().loadProviders()]);
    await store().loadProviders({ directory: '/elsewhere' });
    await store().activateDirectory('/elsewhere');
    await settle(() => gate.resolve());
    await both;
    expect([count('providers'), store().activeDirectoryKey]).toEqual([1, APP]);
  });

  test('a request that keeps failing is given up, and the models known before stay', async () => {
    await load();
    store().selectModel('acme', 'deep');
    server.providers = 'down';
    await over(10_000, () => store().loadProviders());
    expect([count('providers'), names(), selected()]).toEqual([1 + 3 * 2, ['acme'], ['acme', 'deep', undefined]]);
    expect(names(store().directoryScoped[APP].providers)).toEqual(['acme']);
    // Without a chosen model, the default is taken from the ones known before.
    useConfigStore.setState({ ...pick('', undefined, ''), settingsDefaultModel: 'acme/deep', settingsDefaultVariant: 'low' });
    await over(10_000, () => store().loadProviders());
    expect(selected()).toEqual(['acme', 'deep', 'low']);
  });
});

describe('choosing', () => {
  test('a provider, model and thinking level', async () => {
    server.providers = [acme, zen];
    await load();
    store().selectModel('gone', 'small');
    expect(selected()).toEqual(['acme', 'fast', undefined]);
    store().selectModel('zen', 'small');
    expect(selected()).toEqual(['zen', 'small', undefined]);
    store().selectModel('acme', 'fast');
    expect(store().getCurrentModelVariants()).toEqual([]);
    store().selectModel('acme', 'deep');
    expect(store().getCurrentModelVariants()).toEqual(['off', 'low', 'high']);
    const cycled = Array.from({ length: 4 }, () => { store().cycleCurrentVariant(); return store().currentVariant; });
    expect(cycled).toEqual(['off', 'low', 'high', undefined]);
    store().setCurrentVariant('low');
    expect(store().directoryScoped[APP]).toMatchObject({ currentProviderId: 'acme', currentModelId: 'deep', currentVariant: 'low' });
  });

  test('each folder keeps its own choice, through a cleared cache and a reload', async () => {
    server.providers = [acme, zen];
    await load();
    store().selectModel('acme', 'deep');
    store().setCurrentVariant('low');
    await settle(() => useDirectoryStore.setState({ currentDirectory: SITE }));
    expect([store().activeDirectoryKey, selected()]).toEqual([SITE, ['acme', 'fast', undefined]]);
    store().selectModel('zen', 'small');

    asked = [];
    await settle(() => store().activateDirectory(APP));
    expect([selected(), count('providers')]).toEqual([['acme', 'deep', 'low'], 0]);
    // Half a minute later the models are looked up again, behind the ones shown.
    await pass(30_000);
    await settle(() => store().activateDirectory(SITE));
    expect([selected(), count('providers')]).toEqual([['zen', 'small', undefined], 1]);

    store().invalidateProviderCache();
    expect([names(), names(store().directoryScoped[APP].providers), selected()]).toEqual([[], [], ['zen', 'small', undefined]]);
    await settle(() => store().activateDirectory(APP));
    expect([names(), selected()]).toEqual([['acme', 'zen'], ['acme', 'deep', 'low']]);
  });

  test('a new chat in a project with a default model starts on it, when it is offered', async () => {
    server.providers = [acme, zen];
    // Before the models are known it is checked once they are.
    await settle(() => store().activateDirectory(APP, 'acme/deep'));
    expect(selected()).toEqual(['acme', 'deep', undefined]);
    store().setCurrentVariant('low');
    await settle(() => store().activateDirectory(APP, 'acme/deep'));
    expect(selected()).toEqual(['acme', 'deep', 'low']);
    store().selectModel('acme', 'fast');
    for (const [startModel, after] of [['acme/gone', 'fast'], [undefined, 'fast'], ['zen/small', 'small']] as const) {
      await settle(() => store().activateDirectory(APP, startModel));
      expect(store().currentModelId).toBe(after);
    }
    await settle(() => store().activateDirectory(SITE, 'acme/gone'));
    expect(selected()).toEqual(['acme', 'fast', undefined]);
  });

  test('a model one folder offers is not offered in the next', async () => {
    server.only = { folder: APP, provider: { id: 'own', models: [{ id: 'local' }] } };
    await load();
    store().selectModel('own', 'local');
    const gate = deferred();
    server.hold = gate.promise;
    const arrived = store().activateDirectory(SITE, 'acme/deep');
    // Until the folder answers, the models of the one just left.
    expect([names(), selected()]).toEqual([['own', 'acme'], ['acme', 'deep', undefined]]);
    await settle(() => gate.resolve());
    await arrived;
    expect([names(), selected()]).toEqual([['acme'], ['acme', 'deep', undefined]]);
    await settle(() => store().activateDirectory(APP));
    expect(selected()).toEqual(['own', 'local', undefined]);

    // The other way round, a project's default model its own extension adds.
    useConfigStore.setState({ ...blank, activeDirectoryKey: SITE });
    await load(SITE);
    await settle(() => store().activateDirectory(APP, 'own/local'));
    expect(selected()).toEqual(['own', 'local', undefined]);
  });

  test('offline, a folder shows what it had', async () => {
    await load();
    useConfigStore.setState({ isConnected: false });
    await store().activateDirectory(SITE);
    expect([names(), count('providers')]).toEqual([[], 1]);
    await store().activateDirectory(APP);
    expect([names(), count('providers')]).toEqual([['acme'], 1]);
  });
});

describe('after a restart', () => {
  const stored = (id: string) => ({ providers: [{ id, models: [{ id: `${id}-1` }] }], currentProviderId: id, currentModelId: `${id}-1`, currentVariant: 'low', selectedProviderId: id });
  // What older versions kept for agents, and other retired settings.
  const retired = { agents: [{ name: 'build' }], currentAgentName: 'build', agentModelSelections: {}, runtimeDefaultAgent: 'build', runtimeDefaultModel: 'a/b', defaultFileViewerPreview: true, selectionSource: 'manual', defaultProviders: {} };
  const restart = async (state: object) => {
    await settle();
    localStorage.setItem('config-store', JSON.stringify({ state, version: 0 }));
    return settle(() => useConfigStore.persist.rehydrate());
  };

  test('the last models show at once, then the current ones', async () => {
    const { currentProviderId, currentModelId, currentVariant, selectedProviderId } = stored('old');
    await restart({ activeDirectoryKey: APP, currentProviderId, currentModelId, currentVariant, selectedProviderId, ...retired, directoryScoped: { [APP]: { ...stored('old'), ...retired }, [SITE]: { ...stored('other'), ...retired } } });
    expect([names(), selected()]).toEqual([['old'], ['old', 'old-1', 'low']]);
    expect(names(store().directoryScoped[SITE].providers)).toEqual(['other']);
    for (const part of [store(), store().directoryScoped[APP], store().directoryScoped[SITE]]) {
      expect(Object.keys(retired).filter((key) => key in part)).toEqual([]);
    }
    await settle(() => store().initializeApp());
    expect([names(), selected()]).toEqual([['acme'], ['acme', 'fast', undefined]]);
  });

  test('a state saved without folders loads too', async () => {
    await restart({ ...stored('old'), ...retired, activeDirectoryKey: APP, directoryScoped: {} });
    expect([names(), selected(), 'agents' in store()]).toEqual([['old'], ['old', 'old-1', 'low'], false]);
  });
});

describe('model details from models.dev', () => {
  const details = {
    ACME: { models: { fast: { name: 'Fast', reasoning: true, modalities: { input: ['text'] }, limit: { context: 5 } }, odd: { modalities: { input: 'text' } } } },
    broken: 3,
  };

  test('are not part of the start: they wait for a quiet moment', async () => {
    server.modelsDev = details;
    await settle(() => store().initializeApp());
    expect(count('models.dev')).toBe(0);
    await pass(1_500);
    expect([count('models.dev'), [...store().modelsMetadata.keys()]]).toEqual([1, ['acme/fast']]);
    expect(store().getModelMetadata('Acme', 'fast')).toMatchObject({ id: 'fast', name: 'Fast', reasoning: true, limit: { context: 5 } });
  });

  test('load once when a model is looked at first; until then Pi’s own details show', async () => {
    server.modelsDev = details;
    await settle(() => store().initializeApp());
    expect(store().getModelMetadata('acme', 'fast')).toMatchObject({ id: 'fast', providerId: 'acme', limit: { context: 1000 } });
    expect(store().getModelMetadata('acme', 'gone')).toBeUndefined();
    await settle();
    expect(store().getModelMetadata('acme', 'fast')?.name).toBe('Fast');
    await pass(10_000);
    expect(count('models.dev')).toBe(1);
    store().invalidateModelMetadataCache();
    expect(store().modelsMetadata.size).toBe(0);
    await settle(() => store().ensureModelMetadata());
    expect(count('models.dev')).toBe(2);
  });

  test.each([['a failure', null], ['an empty answer', {}]])('are asked for again half a minute after %s, not before', async (_, answer) => {
    server.modelsDev = answer;
    const look = () => settle(() => { store().ensureModelMetadata(); });
    await look();
    await pass(29_999);
    await look();
    expect([count('models.dev'), store().modelsMetadata.size]).toEqual([1, 0]);
    server.modelsDev = details;
    await pass(1);
    await look();
    expect([count('models.dev'), store().modelsMetadata.size]).toEqual([2, 1]);
  });

  test('use the browser’s own quiet moment where there is one', async () => {
    let quiet = () => undefined as void;
    setGlobal('requestIdleCallback', (run: () => void) => { quiet = run; return 1; });
    server.modelsDev = details;
    await settle(() => store().initializeApp());
    await pass(10_000);
    expect(count('models.dev')).toBe(0);
    await settle(() => quiet());
    expect(count('models.dev')).toBe(1);
    setGlobal('requestIdleCallback', undefined);
  });

  test('are skipped in offline mode and recover cleanly when switching to an online runtime', async () => {
    server.modelsDev = details;
    server.offlineMode = true;
    await settle(() => store().initializeApp());
    await pass(5_000);
    expect(count('models.dev')).toBe(0);
    // Pi's own model limits still resolve without contacting models.dev.
    expect(store().getModelMetadata('acme', 'fast')).toMatchObject({ id: 'fast', providerId: 'acme', limit: { context: 1000 } });
    await settle(() => store().ensureModelMetadata());
    expect([count('models.dev'), store().modelsMetadata.size]).toEqual([0, 0]);

    // Switching to an online runtime resets offline state and lets models.dev load.
    server.offlineMode = false;
    await settle(() => switchRuntimeEndpoint({ apiBaseUrl: 'https://pi.test', runtimeKey: `online-${(visits += 1)}` }));
    store().invalidateModelMetadataCache();
    await settle(() => store().ensureModelMetadata());
    expect([count('models.dev'), store().modelsMetadata.size]).toEqual([1, 1]);
  });

  test('fail closed when system info is unreachable and recover once it succeeds', async () => {
    server.modelsDev = details;
    server.offlineMode = 'down';
    await settle(() => store().ensureModelMetadata());
    expect([count('models.dev'), store().modelsMetadata.size]).toEqual([0, 0]);

    // Recover once `/api/system/info` responds online after the short probe cooldown.
    server.offlineMode = false;
    await pass(5_000);
    await settle(() => store().ensureModelMetadata());
    expect([count('models.dev'), store().modelsMetadata.size]).toEqual([1, 1]);
  });
});
