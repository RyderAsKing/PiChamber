import { settle, wholePage, mount } from '@/test-kit/page';
import { FakePi } from '@/sync/__tests__/fake-pi';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

mock.module('@/components/icons/FileTypeIcon', () => ({ FileTypeIcon: () => null }));

/** The files the server finds for any text. */
let found: string[];
const fsApi = await import('@/lib/fsApi');
mock.module('@/lib/fsApi', () => ({
  ...fsApi,
  searchFiles: async (_query: string, { directory }: { directory: string }) =>
    found.map((relativePath) => ({ name: relativePath.split('/').pop(), path: `${directory}/${relativePath}`, relativePath })),
}));

const { CommandPalette } = await import('./CommandPalette');
const { SessionSwitcherDropdown } = await import('@/components/session/SessionSwitcherDropdown');
const { RuntimeAPIContext } = await import('@/contexts/runtimeAPIContext');
const { getPiSessionStore } = await import('@/apps/pi-session-store');
const { useDirectoryStore } = await import('@/stores/useDirectoryStore');
const { useFileSearchStore } = await import('@/stores/useFileSearchStore');
const { useFilesViewTabsStore } = await import('@/stores/useFilesViewTabsStore');
const { useGitStore } = await import('@/stores/useGitStore');
const { useProjectsStore } = await import('@/stores/useProjectsStore');
const { useUIStore } = await import('@/stores/useUIStore');
const { useWorktreeStore } = await import('@/stores/useWorktreeStore');
const { useSessionUIStore } = await import('@/sync/session-ui-store');

let pi: FakePi;
let statusReads: string[];
const git = {
  checkIsGitRepository: async () => true,
  listGitWorktrees: async () => [{ path: '/elsewhere/fix', branch: 'fix-login', name: 'fix', head: 'abc' }],
  getGitStatus: async (directory: string) => {
    statusReads.push(directory);
    return { current: directory === '/work/alpha' ? 'main' : 'fix-login', isClean: true, files: [], ahead: 0, behind: 0, tracking: null };
  },
};

beforeEach(async () => {
  pi = new FakePi();
  found = [];
  statusReads = [];
  localStorage.clear();
  getPiSessionStore().clear();
  useFileSearchStore.getState().invalidateDirectory();
  useFilesViewTabsStore.setState({ byRoot: {} });
  useGitStore.setState({ directories: new Map() });
  useDirectoryStore.setState({ currentDirectory: '/work/alpha', homeDirectory: '/home/me' });
  useProjectsStore.setState({ projects: [{ id: 'a', path: '/work/alpha' }, { id: 'b', path: '/work/beta' }], activeProjectId: 'a' });
  await useWorktreeStore.getState().refreshProject('/work/alpha', git as never, { force: true });
  useSessionUIStore.setState({ currentSessionId: null, newSessionDraft: { open: false, id: null } } as never);
  useUIStore.setState({ isMobile: false, isCommandPaletteOpen: true, isSessionDropdownOpen: true, isSettingsDialogOpen: false, shortcutOverrides: {} });
  ['Billing totals', 'Login redirect', 'Old one', 'Older one', 'Oldest one', 'Ancient one'].forEach((title, index) => {
    pi.add(`s${index}`, { title, directory: index === 1 ? '/elsewhere/fix' : '/work/alpha', updatedAt: 1_000_000 - index * 1000 });
  });
  await getPiSessionStore().start({ directory: '/work/alpha' });
  await getPiSessionStore().refreshAllDirectoryCatalogs(['/work/alpha', '/elsewhere/fix']);
});
afterEach(() => pi.dispose());

const files = { statFile: async (path: string) => ({ path, isFile: true, size: 10 }), readFile: async (path: string) => ({ path, content: 'text' }) };
const open = async (content = <CommandPalette />) => {
  await mount(<RuntimeAPIContext value={{ git, files } as never}>{content}</RuntimeAPIContext>);
  await settle(20);
};
const search = async (text: string) => {
  await wholePage.type('Search files, sessions, commands...', text);
  await settle(200);
};
/** Each group with its rows, top to bottom. */
const listed = () => wholePage.select('[cmdk-group]').map((group) =>
  [...group.descendants()].filter((element) => element.matches('[cmdk-group-heading],[cmdk-item]')).map((element) => element.textContent));

test('with nothing typed it offers the commands and the five newest sessions', async () => {
  await open();
  const [commands, sessions] = listed();
  expect(commands.map((row) => row.replace(/(Ctrl|⌘).*/, ''))).toEqual(
    ['Commands', 'New session', 'Add folder', 'Toggle sidebar', 'Toggle terminal', 'Show context usage', 'Open settings…']);
  expect(sessions).toEqual(['Sessions', 'Billing totalsAlpha', 'Login redirectAlphafix-login', 'Old oneAlpha', 'Older oneAlpha', 'Oldest oneAlpha']);
  // One read per folder on screen.
  expect(new Set(statusReads)).toEqual(new Set(['/work/alpha', '/elsewhere/fix']));
});

test('typed text searches everything, the best match first', async () => {
  found = ['src/billing.ts', 'billing/readme.md', 'src/b-i-l-l.ts'];
  await open();
  await search('billing');
  expect(listed()).toEqual([
    ['Sessions', 'Billing totalsAlpha'],
    ['Files', 'billing.tssrc', 'readme.mdbilling', 'b-i-l-l.tssrc'],
  ]);
  found = [];
  await search('zzzzz');
  expect(listed()).toEqual([]);
  expect(wholePage.text()).toContain('No results found.');
  await search('beta');
  expect(listed()).toEqual([['Projects', 'BBeta/work/…beta']]);
  await search('corner radius');
  expect(listed()).toEqual([['Settings', 'Appearance']]);
});

test.each<[string, string, () => unknown, unknown]>([
  ['redirect', 'Login redirect', () => useSessionUIStore.getState().currentSessionId, 's1'],
  ['beta', 'Beta', () => useSessionUIStore.getState().newSessionDraft?.selectedProjectId, 'b'],
  ['corner radius', 'Appearance', () => [useUIStore.getState().isSettingsDialogOpen, useUIStore.getState().settingsPage], [true, 'appearance']],
  ['dates', 'dates.ts', () => useFilesViewTabsStore.getState().byRoot['/work/alpha']?.selectedPath, '/work/alpha/src/dates.ts'],
])('typing "%s" and picking %s opens it and closes the palette', async (text, title, result, expected) => {
  found = ['src/dates.ts'];
  await open();
  await search(text);
  const row = wholePage.select('[cmdk-item]').find((element) => element.textContent.includes(title))!;
  await wholePage.fire(row, 'click');
  await settle(20);
  expect(result()).toEqual(expected);
  expect(useUIStore.getState().isCommandPaletteOpen).toBe(false);
});

test('the session switcher names the folder of a worktree kept elsewhere', async () => {
  await open(<SessionSwitcherDropdown><button>Sessions</button></SessionSwitcherDropdown>);
  expect(wholePage.text()).toContain('Login redirect');
  expect(wholePage.text()).toContain('fix-login');
  expect(wholePage.text().match(/Alpha/g)).toHaveLength(6);
});
