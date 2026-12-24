import { mount, setGlobal, settle } from '@/test-kit/page';
import { beforeEach, expect, mock, test } from 'bun:test';
import { FakeFiles } from '@/components/views/files/__tests__/fake-files';

let files: FakeFiles;
const toasts: string[] = [];
// Set first: the stores ask for the home folder as they load.
setGlobal('fetch', async () => Response.json({ home: '/home', pichamberDataDir: '/data' }));
mock.module('@/contexts/runtimeAPIRegistry', () => ({ getRegisteredRuntimeAPIs: () => ({ files }), registerRuntimeAPIs: () => undefined }));
const say = (text: string) => { toasts.push(text); };
mock.module('@/components/ui', () => ({ toast: Object.assign(say, { success: say, error: say }) }));
mock.module('@/components/sections/shared/SettingsModelPicker', () => ({ SettingsModelPicker: () => null }));
mock.module('./ProjectSandboxSection', () => ({ ProjectSandboxSection: () => null }));

const { ProjectSettingsPanel } = await import('./ProjectSettingsPanel');
const { changeProjectDraftStarters } = await import('@/lib/pichamberConfig');
const { createProjectIdFromPath } = await import('@/lib/projectId');
const { useProjectsStore } = await import('@/stores/useProjectsStore');
const { useConfigStore } = await import('@/stores/useConfigStore');

const project = { id: 'p', path: '/repo', label: 'Repo' };
const config = `/data/projects/${createProjectIdFromPath('/repo')}.json`;
const stored = () => JSON.parse(files.content(config)!);
const lint = { id: 'lint', name: 'Lint', command: 'bun run lint', icon: 'lint' };
let renamed: unknown[];

beforeEach(() => {
  files = new FakeFiles({ [config]: JSON.stringify({ projectActions: [lint], other: 'kept' }) });
  toasts.length = 0;
  renamed = [];
  useConfigStore.setState({ loadProviders: async () => undefined } as never);
  useProjectsStore.setState({ projects: [project], updateProjectMeta: (...change: unknown[]) => { renamed.push(change); } } as never);
});
const open = async () => {
  const page = await mount(<ProjectSettingsPanel project={project} />);
  await settle(5);
  return page;
};

test('actions save themselves once they are complete, next to the file’s other settings', async () => {
  const page = await open();
  await page.type('Command', 'bun run lint --fix');
  await settle(500);
  expect(stored()).toEqual({ projectActions: [{ ...lint, command: 'bun run lint --fix' }], other: 'kept', projectPath: '/repo' });

  await page.click('Add action');
  await page.type(page.all('Action name')[1], 'Test');
  await settle(500);
  expect([stored().projectActions.length, page.has('Enter a name and command to save this action.')]).toEqual([1, true]);
  await page.type(page.all('Command')[1], 'bun test');
  await settle(500);
  expect(stored().projectActions.map(({ name }: { name: string }) => name)).toEqual(['Lint', 'Test']);
  // One that loses its command is not taken for deleted.
  await page.type(page.all('Command')[0], '');
  await settle(500);
  expect(stored().projectActions).toHaveLength(2);
  await page.click('Delete Lint');
  await settle(500);
  expect(stored().projectActions.map(({ name }: { name: string }) => name)).toEqual(['Test']);
});

test('what was edited just before leaving is saved', async () => {
  const page = await open();
  await page.type('Command', 'make lint');
  await page.type('Project name', 'Renamed ');
  await page.unmount();
  await settle(5);
  expect([stored().projectActions[0].command, renamed]).toEqual(['make lint', [['p', { label: 'Renamed' }]]]);
});

test('a name changed on another device is taken over, not changed back', async () => {
  const Panel = () => <ProjectSettingsPanel project={useProjectsStore((state) => state.projects[0])} />;
  const page = await mount(<Panel />);
  await settle(5);
  useProjectsStore.setState({ projects: [{ ...project, label: 'Elsewhere' }] });
  await settle(500);
  expect([(page.find('Project name') as unknown as HTMLInputElement).value, renamed]).toEqual(['Elsewhere', []]);
});

test.each<[name: string, spoil: () => void, reason: string]>([
  ['cannot be read', () => { files.failing.readFile = 'Server is away'; }, 'Server is away'],
  ['is damaged', () => { files.put(config, '{"projectActions": ['); }, 'is damaged'],
])('a file that %s is never written over', async (_name, spoil, reason) => {
  const whole = files.content(config)!;
  spoil();
  const before = files.content(config);
  const page = await open();
  expect(page.text()).toContain(reason);
  expect((page.find('Add action') as unknown as HTMLButtonElement).disabled).toBe(true);
  await expect(changeProjectDraftStarters(project, () => [])).rejects.toThrow(reason);
  expect(files.content(config)).toBe(before);

  files.failing = {};
  files.put(config, whole);
  await page.click('Try again');
  await settle(5);
  expect(page.has('Delete Lint')).toBe(true);
});

test('changes made at once each keep the other', async () => {
  const pin = (name: string) => changeProjectDraftStarters(project, (starters) => [...starters, { type: 'prompt', name }]);
  await Promise.all([pin('a'), pin('b')]);
  expect(stored().draftStarters).toEqual([{ type: 'prompt', name: 'a' }, { type: 'prompt', name: 'b' }]);
});
