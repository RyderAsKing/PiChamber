import { afterAll, beforeEach, describe, expect, test } from 'bun:test';

import { resolveSessionSendConfig } from '@/hooks/useQueuedMessageAutoSend';
import { useConfigStore } from '@/stores/useConfigStore';

import {
  __clearSelectionDirtyForTests,
  LEGACY_CONTEXT_STORE_KEY,
  SELECTION_STORE_KEY,
  SELECTION_STORE_SESSION_CAP as CAP,
  SELECTION_STORE_VERSION,
  useSelectionStore,
} from './selection-store';

// The store remembers each session's model, agent and thinking variant on
// disk. It also imports them once from the older `context-store` key. The
// import counts as done only when both keys could be read in full; until then
// it runs again on every start.

const globals = globalThis as unknown as { window?: unknown };
const disk = new Map<string, string>();
/** Runs before the store's own key is read: hold it, or throw. */
let beforeRead: (() => Promise<void>) | null = null;
let legacyReadFails = false;

const storage = {
  getItem: (key: string) => {
    const read = () => JSON.parse(disk.get(key) ?? 'null');
    return beforeRead ? beforeRead().then(read) : read();
  },
  setItem: (key: string, value: unknown) => { disk.set(key, JSON.stringify(value)); },
  removeItem: (key: string) => { disk.delete(key); },
};
const noDisk = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };

const store = () => useSelectionStore.getState();
const load = () => useSelectionStore.persist.rehydrate();
/** What a new page starts with: nothing in memory, the disk as it was left. */
const newPage = () => {
  useSelectionStore.persist.setOptions({ storage: noDisk });
  __clearSelectionDirtyForTests();
  useSelectionStore.setState({ ...useSelectionStore.getInitialState(), hasHydrated: false }, true);
  useSelectionStore.persist.setOptions({ storage });
};
const reload = async () => {
  newPage();
  await load();
};

const model = (name: string) => ({ providerId: 'p', modelId: name });
const save = (state: Record<string, unknown>, version: number | undefined = SELECTION_STORE_VERSION) => {
  disk.set(SELECTION_STORE_KEY, JSON.stringify({ state, version }));
};
const saveLegacy = (state: unknown) => disk.set(LEGACY_CONTEXT_STORE_KEY, JSON.stringify({ state, version: 0 }));
const variantOf = (sessionId: string) => store().getAgentModelVariantForSession(sessionId, 'agent', 'p', 'm');
const setVariant = (sessionId: string, variant: string | undefined) => (
  store().saveAgentModelVariantForSession(sessionId, 'agent', 'p', 'm', variant)
);
const legacyVariant = [['s1', [['agent', [['p/m', 'legacy']]]]]];
const isImported = () => store().contextStoreMigrationVersion === 1;

beforeEach(() => {
  disk.clear();
  beforeRead = null;
  legacyReadFails = false;
  globals.window = {
    localStorage: {
      getItem: (key: string) => {
        if (legacyReadFails) throw new Error('storage failure');
        return disk.get(key) ?? null;
      },
    },
  };
  newPage();
});
afterAll(() => { delete globals.window; });

describe('importing the older key', () => {
  const good = { sessionModelSelections: [['old', model('old')]] };

  for (const [older, raw, imported, done] of [
    ['is missing', undefined, false, true],
    ['is empty', { state: {} }, false, true],
    ['is good', { state: good }, true, true],
    ['is not JSON', '{not-json', false, false],
    ['is a list', [], false, false],
    ['holds a list', { state: [] }, false, false],
    ['has one unreadable list', { state: { ...good, sessionAgentSelections: 'oops' } }, true, false],
    ['has one unreadable entry', { state: { ...good, sessionAgentSelections: [['s', 5]] } }, true, false],
    ['has one unreadable agent model', { state: { ...good, sessionAgentModelSelections: [['s', [['agent', {}]]]] } }, true, false],
    ['has one unreadable variant', { state: { ...good, sessionAgentModelVariantSelections: [['s', [['agent', 1]]]] } }, true, false],
  ] as const) {
    test(`that ${older} ${done ? 'finishes' : 'is tried again later'}`, async () => {
      save({ sessionModelSelections: [['kept', model('kept')]] });
      const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
      if (raw !== undefined) disk.set(LEGACY_CONTEXT_STORE_KEY, text);
      await load();
      expect(store().getSessionModelSelection('kept')).toEqual(model('kept'));
      expect(store().getSessionModelSelection('old')).toEqual(imported ? model('old') : null);
      expect(isImported()).toBe(done);
      expect(store().hasHydrated).toBe(true);
      // It stays as a backup, whatever happened.
      expect(disk.get(LEGACY_CONTEXT_STORE_KEY)).toBe(raw === undefined ? undefined : text);
    });
  }

  test('that cannot be read is not taken for a missing one', async () => {
    save({ sessionModelSelections: [['kept', model('kept')]] });
    saveLegacy(good);
    legacyReadFails = true;
    await load();
    expect(store().getSessionModelSelection('kept')).toEqual(model('kept'));
    expect(isImported()).toBe(false);
    legacyReadFails = false;
    await reload();
    expect(store().getSessionModelSelection('old')).toEqual(model('old'));
    expect(isImported()).toBe(true);
  });

  for (const [broken, state] of [
    ['model list', { sessionModelSelections: 'oops' }],
    ['agent', { sessionAgentSelections: [['s', 5]] }],
    ['last used model', { lastUsedProvider: { providerID: 5 } }],
    ['cleared variant', { clearedVariantKeys: [5] }],
  ] as const) {
    for (const version of [2, SELECTION_STORE_VERSION]) {
      test(`is not finished while the store's own version ${version} ${broken} is unreadable`, async () => {
        save(state, version);
        saveLegacy(good);
        await load();
        expect(store().getSessionModelSelection('old')).toEqual(model('old'));
        expect(isImported()).toBe(false);
        expect(store().hasHydrated).toBe(true);
      });
    }
  }

  test('fills gaps and never replaces the store\'s own choices', async () => {
    const choices = (name: string, sessions: string[]) => ({
      sessionModelSelections: sessions.map((id) => [id, model(name)]),
      sessionAgentSelections: sessions.map((id) => [id, name]),
      sessionAgentModelSelections: sessions.map((id) => [id, [['agent', model(name)]]]),
      sessionAgentModelVariantSelections: sessions.map((id) => [id, [['agent', [['p/m', name]]]]]),
    });
    save(choices('own', ['both']));
    saveLegacy({
      ...choices('older', ['both', 'gap']),
      // The agent last shown backs a session that never chose one.
      currentAgentContext: [['gap', 'shown'], ['shown-only', 'shown']],
    });
    await load();
    for (const [sessionId, name] of [['both', 'own'], ['gap', 'older']]) {
      expect(store().getSessionModelSelection(sessionId)).toEqual(model(name));
      expect(store().getSessionAgentSelection(sessionId)).toBe(name);
      expect(store().getAgentModelForSession(sessionId, 'agent')).toEqual(model(name));
      expect(variantOf(sessionId)).toBe(name);
    }
    expect(store().getSessionAgentSelection('shown-only')).toBe('shown');
  });

  test('keeps every session of a long list, on disk too', async () => {
    saveLegacy({ sessionModelSelections: Array.from({ length: 200 }, (_, index) => [`s${index}`, model(`m${index}`)]) });
    await load();
    store().saveSessionModelSelection('new', 'p', 'm');
    await reload();
    expect(store().sessionModelSelections.size).toBe(201);
    expect(store().getSessionModelSelection('s199')).toEqual(model('m199'));
  });

  for (const [situation, extra, done] of [
    ['finished', {}, true],
    ['unfinished', { sessionAgentSelections: 'oops' }, false],
  ] as const) {
    test(`does not bring back a variant cleared after an ${situation} import`, async () => {
      saveLegacy({ sessionAgentModelVariantSelections: legacyVariant, ...extra });
      await load();
      expect(variantOf('s1')).toBe('legacy');
      setVariant('s1', undefined);
      expect(variantOf('s1')).toBe(undefined);
      await reload();
      expect(variantOf('s1')).toBe(undefined);
      expect(isImported()).toBe(done);
    });
  }
});

describe('saving and loading', () => {
  test('every choice survives a reload', async () => {
    await load();
    store().saveSessionModelSelection('s1', 'p', 'm');
    store().saveSessionAgentSelection('s1', 'agent');
    store().saveAgentModelForSession('s1', 'agent', 'p', 'm2');
    setVariant('s1', 'high');
    await reload();
    expect(store().getSessionModelSelection('s1')).toEqual(model('m'));
    expect(store().getSessionAgentSelection('s1')).toBe('agent');
    expect(store().getAgentModelForSession('s1', 'agent')).toEqual(model('m2'));
    expect(variantOf('s1')).toBe('high');
    expect(store().lastUsedProvider).toEqual({ providerID: 'p', modelID: 'm' });
  });

  test('choices made while the disk is still being read win, clears included', async () => {
    save({
      sessionModelSelections: [['s1', model('saved')], ['s2', model('saved')]],
      sessionAgentSelections: [['s1', 'saved']],
      sessionAgentModelSelections: [['s1', [['agent', model('saved')]]]],
      sessionAgentModelVariantSelections: [['s1', [['agent', [['p/m', 'saved']]]]], ['s2', [['agent', [['p/m', 'saved']]]]]],
      lastUsedProvider: { providerID: 'p', modelID: 'saved' },
    });
    saveLegacy({ sessionModelSelections: [['old', model('old')]] });
    let deliver!: () => void;
    beforeRead = () => new Promise((resolve) => { deliver = resolve; });
    // The writes below reach the disk too; the read has the content from before.
    const saved = disk.get(SELECTION_STORE_KEY)!;
    const loading = load();
    store().saveSessionModelSelection('s1', 'p', 'live');
    store().saveSessionAgentSelection('s1', 'live');
    store().saveAgentModelForSession('s1', 'agent', 'p', 'live');
    setVariant('s1', undefined);
    setVariant('s2', 'live');
    disk.set(SELECTION_STORE_KEY, saved);
    deliver();
    await loading;
    expect(store().getSessionModelSelection('s1')).toEqual(model('live'));
    expect(store().getSessionAgentSelection('s1')).toBe('live');
    expect(store().getAgentModelForSession('s1', 'agent')).toEqual(model('live'));
    expect(variantOf('s1')).toBe(undefined);
    expect(variantOf('s2')).toBe('live');
    expect(store().lastUsedProvider).toEqual({ providerID: 'p', modelID: 'live' });
    expect(store().getSessionModelSelection('s2')).toEqual(model('saved'));
    expect(store().getSessionModelSelection('old')).toEqual(model('old'));
  });

  test('loading again takes what another page saved, not this page\'s older copy', async () => {
    save({ sessionModelSelections: [['s1', model('first')]] });
    await load();
    save({ sessionModelSelections: [['s1', model('second')]] });
    await load();
    expect(store().getSessionModelSelection('s1')).toEqual(model('second'));
  });

  test('a failed read stays unloaded and keeps the choices made meanwhile for the next one', async () => {
    store().saveSessionModelSelection('live', 'p', 'live');
    save({ sessionModelSelections: [['saved', model('saved')]] });
    beforeRead = () => Promise.reject(new Error('read failed'));
    await load();
    expect(store().hasHydrated).toBe(false);
    expect(isImported()).toBe(false);
    expect(store().getSessionModelSelection('live')).toEqual(model('live'));
    beforeRead = null;
    await load();
    expect(store().hasHydrated).toBe(true);
    expect(store().getSessionModelSelection('live')).toEqual(model('live'));
    expect(store().getSessionModelSelection('saved')).toEqual(model('saved'));
  });
});

test('a queued message uses the agent\'s model, then the session\'s, then the current one, then the last used one', () => {
  const initial = useConfigStore.getState();
  try {
    store().saveSessionModelSelection('other', 'p', 'last');
    const last = { providerID: 'p', modelID: 'last', agent: undefined, variant: undefined };
    // The composer has no model selected, or only half of one.
    useConfigStore.setState({ currentProviderId: '', currentModelId: '' });
    expect(resolveSessionSendConfig('s1')).toEqual(last);
    useConfigStore.setState({ currentProviderId: 'q', currentModelId: '' });
    expect(resolveSessionSendConfig('s1')).toEqual(last);
    useConfigStore.setState({ currentProviderId: 'p', currentModelId: 'current' });
    expect(resolveSessionSendConfig('s1')).toEqual({ providerID: 'p', modelID: 'current', agent: undefined, variant: undefined });
    store().saveSessionModelSelection('s1', 'p', 'session');
    store().saveSessionAgentSelection('s1', 'agent');
    expect(resolveSessionSendConfig('s1')).toEqual({ providerID: 'p', modelID: 'session', agent: 'agent', variant: undefined });
    store().saveAgentModelForSession('s1', 'agent', 'p', 'm');
    setVariant('s1', 'high');
    expect(resolveSessionSendConfig('s1')).toEqual({ providerID: 'p', modelID: 'm', agent: 'agent', variant: 'high' });
  } finally {
    useConfigStore.setState(initial, true);
  }
});

describe('forgetting sessions', () => {
  /** Every choice a session can hold, a cleared variant included. */
  const chooseAll = (sessionId: string) => {
    store().saveSessionModelSelection(sessionId, 'p', 'm');
    store().saveSessionAgentSelection(sessionId, 'agent');
    store().saveAgentModelForSession(sessionId, 'agent', 'p', 'm');
    setVariant(sessionId, 'high');
    store().saveAgentModelVariantForSession(sessionId, 'agent', 'p', 'cleared', undefined);
  };
  /** Whether any part of the saved state still names the session. */
  const isRemembered = (sessionId: string) => disk.get(SELECTION_STORE_KEY)!.includes(`${sessionId}\\"`)
    || disk.get(SELECTION_STORE_KEY)!.includes(`"${sessionId}"`);

  test('past the limit drops the session used longest ago, entirely', () => {
    chooseAll('used-again');
    chooseAll('oldest');
    // Any choice counts as use, not only a model.
    store().saveSessionAgentSelection('used-again', 'agent2');
    for (let index = 0; index < CAP - 2; index += 1) store().saveSessionAgentSelection(`s${index}`, 'agent');
    expect(isRemembered('oldest')).toBe(true);
    store().saveSessionAgentSelection('newest', 'agent');
    expect(isRemembered('oldest')).toBe(false);
    expect(store().getSessionModelSelection('used-again')).toEqual(model('m'));
    expect(store().sessionAgentSelections.size).toBe(CAP);
    expect(store().lastUsedProvider).toEqual({ providerID: 'p', modelID: 'm' });
  });

  for (const version of [2, undefined]) {
    test(`keeps the newest when loading too many from version ${version ?? 'none'}`, async () => {
      const name = (index: number) => `s${String(index).padStart(4, '0')}`;
      const sessions = Array.from({ length: CAP + 3 }, (_, index) => name(index));
      disk.set(SELECTION_STORE_KEY, JSON.stringify({
        state: {
          sessionModelSelections: sessions.map((id) => [id, model('m')]),
          sessionAgentSelections: sessions.map((id) => [id, 'agent']),
        },
        version,
      }));
      await load();
      expect([...store().sessionModelSelections.keys()]).toEqual(sessions.slice(3));
      expect([...store().sessionAgentSelections.keys()]).toEqual(sessions.slice(3));
      expect(store().sessionRecency).toEqual(sessions.slice(3));
    });
  }

  test('on deletion drops that session entirely, also from a later load', async () => {
    chooseAll('deleted');
    chooseAll('kept');
    store().forgetSession('deleted');
    expect(isRemembered('deleted')).toBe(false);
    expect(isRemembered('kept')).toBe(true);
    expect(store().lastUsedProvider).toEqual({ providerID: 'p', modelID: 'm' });
    await load();
    expect(isRemembered('deleted')).toBe(false);
    expect(variantOf('kept')).toBe('high');
  });

  test('of an unknown session changes nothing and notifies nobody', () => {
    store().saveSessionModelSelection('s1', 'p', 'm');
    const before = store();
    let notified = 0;
    const unsubscribe = useSelectionStore.subscribe(() => { notified += 1; });
    store().forgetSession('missing');
    unsubscribe();
    expect(store()).toBe(before);
    expect(notified).toBe(0);
  });

  test('is not needed below the limit, so untouched maps keep their identity', () => {
    store().saveSessionAgentSelection('s1', 'agent');
    const before = store();
    store().saveSessionModelSelection('s2', 'p', 'm');
    expect(store().sessionAgentSelections).toBe(before.sessionAgentSelections);
    expect(store().sessionAgentModelSelections).toBe(before.sessionAgentModelSelections);
    expect(store().sessionAgentModelVariantSelections).toBe(before.sessionAgentModelVariantSelections);
  });
});
