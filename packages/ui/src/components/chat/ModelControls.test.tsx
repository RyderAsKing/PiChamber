import { mount, settle, wholePage } from '@/test-kit/page';
import { FakePi } from '@/sync/__tests__/fake-pi';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { useState } from 'react';

import type { MobileControlsPanel } from './ModelControls';

const device = await import('@/lib/device');
mock.module('@/lib/device', () => ({ ...device, useTabletLayout: () => ({ enabled: false, roomyForPanels: false }) }));
mock.module('@/hooks/useProviderLogo', () => ({ useProviderLogo: () => ({ src: null, onError: () => {}, hasLogo: false }) }));

const { ModelControls } = await import('./ModelControls');
const { getPiSessionStore } = await import('@/apps/pi-session-store');
const { useSessionUIStore } = await import('@/sync/session-ui-store');
const { useSelectionStore } = await import('@/sync/selection-store');
const { useModelPickerSectionsStore } = await import('@/stores/useModelPickerSectionsStore');
const { useConfigStore } = await import('@/stores/useConfigStore');
const { useUIStore } = await import('@/stores/useUIStore');

const thinkingLevels = ['off', 'low', 'high'];
const providers = [
  { id: 'acme', name: 'Acme', models: [
    { id: 'large', name: 'Large', thinkingLevels, limit: { context: 200_000, output: 8_000 } },
    { id: 'small', name: 'Small' },
    { id: 'max', name: 'Maxi', thinkingLevels: ['off', 'high'] },
  ] },
  { id: 'zen', name: 'Zen AI', models: [{ id: 'gpt-5-mini', name: 'GPT 5 mini', thinkingLevels }] },
];
const metadata = new Map([['acme/large', {
  id: 'large', name: 'Large', tool_call: true, reasoning: true, knowledge: '2026-01', release_date: '2026-02-03',
  modalities: { input: ['text', 'image'], output: ['text'] }, cost: { input: 3, output: 15 },
}]]);

const config = () => useConfigStore.getState();
const ui = () => useUIStore.getState();
const chosen = () => [`${config().currentProviderId}/${config().currentModelId}`, config().currentVariant ?? 'default'].join(' ');
/** `acme/large high` */
const choose = (choice: string) => {
  const [model, level] = choice.split(' ');
  const [currentProviderId, currentModelId] = model!.split('/');
  useConfigStore.setState({ currentProviderId, currentModelId, currentVariant: level });
};
const model = (choice: string) => ({ providerId: choice.split('/')[0]!, modelId: choice.split('/')[1]! });

const Composer = () => {
  const [panel, setPanel] = useState<MobileControlsPanel>(null);
  return <ModelControls mobilePanel={panel} onMobilePanelChange={setPanel} />;
};

let pi: FakePi;
let page: Awaited<ReturnType<typeof mount>>;
const open = async (sessionId: string | null = null) => {
  if (sessionId) {
    useSessionUIStore.getState().setCurrentSession(sessionId, '/repo');
    await getPiSessionStore().start({ directory: '/repo', sessionId });
  } else useSessionUIStore.setState({ currentSessionId: null });
  page = await mount(<Composer />);
  await settle();
};
const picker = async () => { await page.click(page.select('.model-controls__model-trigger')[0]!); await settle(); };
const rows = () => wholePage.select('[role=option]');
const row = (name: string) => rows().find((element) => element.textContent.includes(name))!;
const search = async (query: string) => { await wholePage.type(ui().isMobile ? 'Search providers or models' : 'Search models', query); await settle(); };
const key = async (name: string) => { await wholePage.press('Search models', name); await settle(); };

beforeEach(async () => {
  pi = new FakePi();
  localStorage.clear();
  getPiSessionStore().clear();
  useSelectionStore.setState({ hasHydrated: true, sessionModelSelections: new Map() });
  useModelPickerSectionsStore.setState({ collapsedSections: {} });
  useConfigStore.setState({
    providers: providers as never, isInitialized: true, modelsMetadata: metadata as never,
    settingsDefaultThinking: undefined, settingsDefaultThinkingByModel: {}, ensureModelMetadata: () => {},
  });
  choose('acme/large');
  useUIStore.setState({ isMobile: false, isModelSelectorOpen: false, favoriteModels: [], recentModels: [], hiddenModels: [], isSettingsDialogOpen: false });
});
afterEach(async () => {
  await page.unmount();
  await settle();
  getPiSessionStore().clear();
  pi.dispose();
});

test('a model is picked by mouse or keyboard, and the picker closes', async () => {
  await open();
  expect(page.text()).toBe('LargeDefault');
  await picker();
  expect(rows().map((element) => element.textContent)).toEqual(['Large200KThinking: Default', 'Small', 'Maxi', 'GPT 5 mini']);
  await wholePage.click(row('GPT'));
  await settle();
  expect([chosen(), ui().isModelSelectorOpen, ui().recentModels.map(({ modelID }) => modelID)]).toEqual(['zen/gpt-5-mini default', false, ['gpt-5-mini']]);

  await picker();
  for (const name of ['ArrowDown', 'ArrowDown', 'Enter']) await key(name);
  expect([chosen(), ui().isModelSelectorOpen]).toEqual(['acme/small default', false]);
  expect(page.has('Thinking: Default')).toBe(false);
  await picker();
  await key('Escape');
  expect([chosen(), ui().isModelSelectorOpen]).toEqual(['acme/small default', false]);
});

test.each<[query: string, listed: string[]]>([
  ['maxi', ['Maxi']],
  ['zen', ['GPT 5 mini']],
  ['gpt5', ['GPT 5 mini']],
  ['mini zen', ['GPT 5 mini']],
  ['nothing', []],
])('searching for %j lists %j', async (query, listed) => {
  await open();
  await picker();
  await search(query);
  expect(rows().map((element) => element.textContent.replace('Thinking: Default', ''))).toEqual(listed);
  expect(wholePage.has('No models found')).toBe(listed.length === 0);
});

test('favorites, recent and hidden models, and sections that stay closed', async () => {
  useUIStore.setState({
    favoriteModels: [{ providerID: 'acme', modelID: 'small' }],
    recentModels: [{ providerID: 'acme', modelID: 'max' }, { providerID: 'acme', modelID: 'small' }],
    hiddenModels: [{ providerID: 'zen', modelID: 'gpt-5-mini' }],
  });
  await open();
  await picker();
  expect(wholePage.select('button[aria-expanded]').filter((element) => !element.matches('[aria-haspopup]')).map((element) => element.textContent)).toEqual(['Favorites', 'Recent', 'Acme']);
  expect(rows().map((element) => element.textContent.replace(/200K.*/, ''))).toEqual(['Small', 'Maxi', 'Large', 'Small', 'Maxi']);
  await wholePage.click(wholePage.find('Unfavorite'));
  expect(ui().favoriteModels).toEqual([]);
  await wholePage.click('Acme');
  await settle();
  expect(useModelPickerSectionsStore.getState().collapsedSections).toEqual({ 'provider:acme': true });
});

test('left and right choose a thinking level for the row, kept only if the row is picked', async () => {
  await open();
  await picker();
  await key('ArrowRight');
  await key('ArrowRight');
  expect(row('Large').textContent).toContain('Thinking: Low');
  await key('Escape');
  await picker();
  expect(row('Large').textContent).toContain('Thinking: Default');
  await search('gpt');
  await key('ArrowLeft');
  await key('Enter');
  expect(chosen()).toBe('zen/gpt-5-mini high');
});

test('"Add new provider" opens the provider settings', async () => {
  await open();
  await picker();
  await wholePage.click('Add new provider');
  await settle();
  expect([ui().isModelSelectorOpen, ui().isSettingsDialogOpen, ui().settingsPage, config().selectedProviderId]).toEqual([false, true, 'providers', '__add_provider__']);
});

test.each<[string, before: string, pick: string, after: string, defaults?: { settingsDefaultThinking?: string; settingsDefaultThinkingByModel?: Record<string, string> }]>([
  ['keeps the level', 'acme/large high', 'GPT', 'zen/gpt-5-mini high'],
  ['takes the nearest level the model has', 'acme/large low', 'Maxi', 'acme/max high'],
  ['drops the level of a model that has none', 'acme/large low', 'Small', 'acme/small default'],
  ['uses the model\'s own default', 'acme/large low', 'GPT', 'zen/gpt-5-mini high', { settingsDefaultThinkingByModel: { 'zen/gpt-5-mini': 'high' } }],
  ['uses the general default when there was none', 'acme/small', 'Large', 'acme/large low', { settingsDefaultThinking: 'low' }],
])('another model %s', async (_, before, pick, after, defaults = {}) => {
  useConfigStore.setState(defaults);
  choose(before);
  await open();
  await picker();
  await wholePage.click(row(pick));
  await settle();
  expect(chosen()).toBe(after);
});

test('a new chat starts with the default level, and a level the model lacks is corrected', async () => {
  useConfigStore.setState({ settingsDefaultThinking: 'low' });
  await open();
  expect(chosen()).toBe('acme/large low');
  // Default is a choice too, and the shortcut that steps through the levels gets past it.
  const levels = [];
  for (let step = 0; step < 4; step += 1) {
    await settle(() => config().cycleCurrentVariant());
    levels.push(config().currentVariant);
  }
  expect(levels).toEqual(['high', undefined, 'off', 'low']);
  await settle(() => choose('acme/max low'));
  expect(chosen()).toBe('acme/max high');
  await settle(() => choose('acme/small low'));
  expect(chosen()).toBe('acme/small default');
});

test('a chat opens with its own model, and follows changes made elsewhere', async () => {
  pi.add('s1', { model: model('zen/gpt-5-mini'), thinking: 'low' });
  pi.add('s2', {});
  useSelectionStore.getState().saveSessionModelSelection('s2', 'acme', 'max');
  await open('s1');
  expect(chosen()).toBe('zen/gpt-5-mini low');
  await settle(() => pi.emit('session.model', 's1', { model: model('acme/large') } as never));
  expect(chosen()).toBe('acme/large low');
  await settle(() => pi.emit('session.thinking', 's1', { thinking: 'high' } as never));
  expect(chosen()).toBe('acme/large high');

  // An unsent pick stays through news of the model the chat is on...
  await settle(() => choose('acme/max off'));
  await settle(() => pi.emit('session.thinking', 's1', { thinking: 'low' } as never));
  expect(chosen()).toBe('acme/max off');
  // ...but not through a command of an extension that chooses that model.
  await settle(() => pi.emit('session.model', 's1', { model: model('acme/large'), source: 'extension' } as never));
  expect(chosen()).toBe('acme/large low');

  // A chat Pi names no model for has the one last picked in it.
  await settle(() => useSessionUIStore.getState().setCurrentSession('s2', '/repo'));
  await settle();
  await settle();
  expect(chosen()).toBe('acme/max default');
});

test('a chat whose provider is still loading gets its model once it is there', async () => {
  pi.add('s1', { model: model('zen/gpt-5-mini'), thinking: 'high' });
  useConfigStore.setState({ providers: providers.slice(0, 1) as never });
  await open('s1');
  expect(chosen()).toBe('acme/large high');
  await settle(() => useConfigStore.setState({ providers: providers as never }));
  expect(chosen()).toBe('zen/gpt-5-mini high');
});

test.each([[false, 'Loading...'], [true, 'Unavailable']])('before the models are there', async (failed, says) => {
  useConfigStore.setState({ providers: [], isInitialized: false, lastDisconnectReason: failed ? 'init_error' : null });
  await open();
  expect(page.text()).toBe(says);
  await picker();
  expect(wholePage.has('Search models')).toBe(false);
});

test('on a phone, models and thinking levels are chosen in sheets', async () => {
  useUIStore.setState({ isMobile: true });
  await open();
  await picker();
  expect(wholePage.has('GPT 5 mini')).toBe(false);
  await wholePage.click('Zen AI');
  await wholePage.click(wholePage.all('Show thinking levels').at(-1)!);
  await wholePage.press(wholePage.select('[role=slider]')[0]!, 'End');
  await wholePage.click('GPT 5 mini');
  await settle();
  expect([chosen(), wholePage.has('Select model'), ui().recentModels.length]).toEqual(['zen/gpt-5-mini high', false, 1]);

  await picker();
  await search('5mini');
  expect([wholePage.has('GPT 5 mini'), wholePage.has('Large')]).toEqual([true, false]);
  await search('zzz');
  expect(wholePage.text()).toContain('No providers or models match your search.');
  await wholePage.click('Clear search');
  await wholePage.click('Close');
  await settle();

  await page.click('Thinking: High');
  await wholePage.press(wholePage.select('[role=slider]')[0]!, 'ArrowLeft');
  await settle();
  expect(chosen()).toBe('zen/gpt-5-mini low');
});
