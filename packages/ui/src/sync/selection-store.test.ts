import { beforeEach, expect, test } from 'bun:test';

import { SELECTION_STORE_KEY, SELECTION_STORE_SESSION_CAP as CAP, useSelectionStore } from './selection-store';

const disk = new Map<string, string>();
const storage = {
  getItem: (key: string) => JSON.parse(disk.get(key) ?? 'null'),
  setItem: (key: string, value: unknown) => { disk.set(key, JSON.stringify(value)); },
  removeItem: (key: string) => { disk.delete(key); },
};
const store = () => useSelectionStore.getState();
const load = () => useSelectionStore.persist.rehydrate();
const choose = (sessionId: string, modelId: string) => store().saveSessionModelSelection(sessionId, 'p', modelId);
const model = (modelId: string) => ({ providerId: 'p', modelId });
const chosen = () => Object.fromEntries([...store().sessionModelSelections].map(([id, choice]) => [id, choice.modelId]));
const save = (state: unknown, version = 4) => disk.set(SELECTION_STORE_KEY, JSON.stringify({ state, version }));
/** What a new page starts with: nothing in memory, the disk as it was left. */
const newPage = () => {
  useSelectionStore.persist.setOptions({ storage: { ...storage, setItem: () => {} } });
  useSelectionStore.setState({ ...useSelectionStore.getInitialState(), hasHydrated: false }, true);
  useSelectionStore.persist.setOptions({ storage });
};

beforeEach(() => {
  disk.clear();
  newPage();
});

test('a session keeps its model, and the last one picked, over a reload', async () => {
  choose('s1', 'one');
  choose('s2', 'two');
  newPage();
  await load();
  expect(store().getSessionModelSelection('s1')).toEqual(model('one'));
  expect(store().getSessionModelSelection('missing')).toBeNull();
  expect(store().lastUsedProvider).toEqual({ providerID: 'p', modelID: 'two' });
  expect(store().hasHydrated).toBe(true);
});

test.each<[string, unknown, number, Record<string, string>]>([
  ['an earlier version', { sessionModelSelections: [['s1', model('m')]], sessionAgentSelections: [['s1', 'build']] }, 3, { s1: 'm' }],
  ['one damaged entry', { sessionModelSelections: [['bad', 5], 'worse', ['s1', model('m')]], lastUsedProvider: 5 }, 4, { s1: 'm' }],
  ['nothing readable', 'oops', 4, {}],
])('%s on disk still gives what can be read', async (_, state, version, expected) => {
  save(state, version);
  await load();
  expect([chosen(), store().lastUsedProvider, store().hasHydrated]).toEqual([expected, null, true]);
});

test('a model picked before the stored ones were read wins', async () => {
  save({ sessionModelSelections: [['s1', model('saved')], ['s2', model('saved')]], lastUsedProvider: { providerID: 'p', modelID: 'saved' } });
  const stored = disk.get(SELECTION_STORE_KEY)!;
  choose('s1', 'live');
  disk.set(SELECTION_STORE_KEY, stored);
  await load();
  expect(chosen()).toEqual({ s1: 'live', s2: 'saved' });
  expect(store().lastUsedProvider).toEqual({ providerID: 'p', modelID: 'live' });
});

test('past the limit the session chosen longest ago goes; a deleted one goes at once', () => {
  choose('again', 'm');
  choose('oldest', 'm');
  choose('again', 'm2');
  for (let index = 0; index < CAP - 1; index += 1) choose(`s${index}`, 'm');
  expect([store().sessionModelSelections.size, 'oldest' in chosen(), 'again' in chosen()]).toEqual([CAP, false, true]);
  store().forgetSession('again');
  expect(disk.get(SELECTION_STORE_KEY)).not.toContain('again');
  const before = store();
  store().forgetSession('missing');
  expect(store()).toBe(before);
});
