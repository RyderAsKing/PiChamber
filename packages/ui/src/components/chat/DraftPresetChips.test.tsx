import { act, deferred, mount, setGlobal, settle, wholePage } from '@/test-kit/page';
import { beforeEach, expect, mock, test } from 'bun:test';
import { FakeFiles } from '@/components/views/files/__tests__/fake-files';

let files: FakeFiles;
let prompts: Array<{ name: string; location: string; editable: boolean }> | null;
const toasts: string[] = [];
// Set first: the stores ask for the home folder as they load.
setGlobal('fetch', async () => Response.json({ home: '/home', pichamberDataDir: '/data' }));
mock.module('@/contexts/runtimeAPIRegistry', () => ({ getRegisteredRuntimeAPIs: () => ({ files }), registerRuntimeAPIs: () => undefined }));
const say = (text: string) => { toasts.push(text); };
mock.module('@/components/ui', () => ({ toast: Object.assign(say, { success: say, error: say }) }));
mock.module('@/hooks/useEffectiveDirectory', () => ({ useEffectiveDirectory: () => '/repo' }));
mock.module('@/lib/persistence', () => ({ updateDesktopSettings: async () => undefined }));

const { DraftPresetChips } = await import('./DraftPresetChips');
const { DEFAULT_GLOBAL_STARTERS } = await import('@/lib/draftStarters');
const { movePinnedPrompt } = await import('@/lib/pinnedStarters');
const { createProjectIdFromPath } = await import('@/lib/projectId');
const { useProjectsStore } = await import('@/stores/useProjectsStore');
const { usePromptTemplatesStore } = await import('@/stores/usePromptTemplatesStore');
const { useUIStore } = await import('@/stores/useUIStore');
const { promptTemplatesCacheKey } = await import('@/stores/usePromptTemplatesStore');
const { getRuntimeKey } = await import('@/lib/runtime-switch');

const project = { id: 'p', path: '/repo' };
const config = `/data/projects/${createProjectIdFromPath('/repo')}.json`;
const prompt = (name: string) => ({ type: 'prompt' as const, name });
const ownStarters = () => JSON.parse(files.content(config)!).draftStarters.map(({ name }: { name: string }) => name);
const globalStarters = () => useUIStore.getState().globalDraftStarters;

beforeEach(() => {
  files = new FakeFiles({ [config]: JSON.stringify({ draftStarters: [prompt('ship-it'), prompt('review')] }) });
  prompts = [
    { name: 'ship-it', location: 'project', editable: true },
    { name: 'review', location: 'global', editable: true },
    { name: 'review', location: 'project', editable: true },
    { name: 'tidy', location: 'global', editable: true },
    { name: 'packaged', location: 'package', editable: false },
  ];
  toasts.length = 0;
  useProjectsStore.setState({ projects: [project], activeProjectId: 'p' } as never);
  useUIStore.setState({ draftStartersVisible: true, globalDraftStarters: [{ type: 'text', key: 'plan' }, prompt('review'), prompt('gone')] });
  usePromptTemplatesStore.setState({
    loadPrompts: async () => {
      if (prompts) usePromptTemplatesStore.setState({ prompts: prompts as never, activeCacheKey: promptTemplatesCacheKey(getRuntimeKey(), '/repo') });
      return prompts !== null;
    },
    prompts: [],
  });
});
const open = async () => {
  const inserted: string[] = [];
  const page = await mount(<DraftPresetChips onInsert={(text) => inserted.push(text)} />);
  await settle(5);
  const chips = () => page.select('button').map((button) => button.textContent).filter(Boolean);
  return { ...page, chips, inserted };
};

test('shows each pinned starter once, the project’s last, and puts its text in the composer', async () => {
  const page = await open();
  // "review" runs the project's own prompt, so only the project's chip is shown.
  expect(page.chips()).toEqual(['Plan the work', 'Ship it', 'Review']);
  await page.click('Ship it');
  expect(page.inserted).toEqual(['/ship-it ']);
});

test('a prompt list that did not load hides no starter', async () => {
  prompts = null;
  expect((await open()).chips()).toEqual(['Plan the work', 'Gone', 'Ship it', 'Review']);
});

test('pins a prompt to the list it belongs to, and removes one', async () => {
  const page = await open();
  await page.click('Add a starter');
  await settle(5);
  expect(wholePage.select('[role=option]').map((option) => option.textContent)).toEqual(['Tidy']);
  await wholePage.click('Tidy');
  await settle(5);
  expect(page.chips()).toEqual(['Plan the work', 'Tidy', 'Ship it', 'Review']);
  await page.click('Remove Ship it');
  await settle(5);
  expect([page.chips(), ownStarters()]).toEqual([['Plan the work', 'Tidy', 'Review'], ['review']]);
});

test('a change that was not saved is undone and says so', async () => {
  const page = await open();
  files.failing.writeFile = 'Disk is full';
  await page.click('Remove Ship it');
  await settle(5);
  expect([page.chips().includes('Ship it'), toasts]).toEqual([true, ['Could not save the starters']]);
});

test('a change still being saved does not bring its starters into the project opened meanwhile', async () => {
  const page = await open();
  const held = deferred();
  const write = files.writeFile;
  files.writeFile = async (...args) => {
    await held.promise;
    return write(...args);
  };
  await page.click('Remove Review');
  await act(async () => useProjectsStore.setState({ projects: [project, { id: 'q', path: '/other' }], activeProjectId: 'q' } as never));
  held.resolve();
  await settle(5);
  expect([page.chips(), ownStarters()]).toEqual([['Plan the work', 'Review'], ['ship-it']]);
});

test('a pinned prompt keeps its place when renamed, and stays pinned when moved', async () => {
  await movePinnedPrompt({ name: 'ship-it', scope: 'project' }, { name: 'release', scope: 'project' }, project);
  expect(ownStarters()).toEqual(['release', 'review']);

  useUIStore.setState({ globalDraftStarters: null });
  await movePinnedPrompt({ name: 'release', scope: 'project' }, { name: 'release', scope: 'global' }, project);
  expect([ownStarters(), globalStarters()]).toEqual([['review'], [...DEFAULT_GLOBAL_STARTERS, prompt('release')]]);

  await movePinnedPrompt({ name: 'not-pinned', scope: 'project' }, { name: 'x', scope: 'global' }, project);
  expect(globalStarters()).toHaveLength(DEFAULT_GLOBAL_STARTERS.length + 1);
});
