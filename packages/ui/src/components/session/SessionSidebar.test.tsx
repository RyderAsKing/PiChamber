import { act, mount, settle, wholePage } from '@/test-kit/page';
import { FakePi, type FakeSession } from '@/sync/__tests__/fake-pi';
import { afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import { getDefaultTheme } from '@/lib/theme/themes';
import { switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useUIStore } from '@/stores/useUIStore';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useSessionMultiSelectStore } from '@/stores/useSessionMultiSelectStore';
import { useSessionPinnedStore } from '@/stores/useSessionPinnedStore';
import { useSessionShelfStore } from '@/stores/useSessionShelfStore';
import { useSidebarSpaceStore } from '@/stores/useSidebarSpaceStore';
import { useWorktreeStore } from '@/stores/useWorktreeStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { cycleSidebarSession, listVisibleSidebarSessions } from '@/lib/sessionCycle';
import { COLLAPSED_FOLDERS_STORAGE_KEY, writeStored } from './sidebar/sidebarStorage';
import type { SidebarViewMode } from '@/lib/sidebarViewMode';

let toasts: Array<{ title: string; action?: { label: string; onClick: () => void } }> = [];
let copied: string[] = [];
let saved: Array<{ filename: string; data: string }> = [];
const say = (title: string, options?: { action?: { label: string; onClick: () => void } }) => { toasts.push({ title, action: options?.action }); };
const toast = { success: say, error: say, info: say, warning: say };
mock.module('@/components/ui', () => ({ toast }));
mock.module('@/components/ui/toast', () => ({ toast }));
const theme = { currentTheme: getDefaultTheme(false) };
mock.module('@/contexts/useThemeSystem', () => ({ useThemeSystem: () => theme, useOptionalThemeSystem: () => null }));

mock.module('@/hooks/useProviderLogo', () => ({ useProviderLogo: () => ({ src: null, onError: () => {}, hasLogo: false }) }));

mock.module('@/lib/clipboard', () => ({ copyTextToClipboard: async (text: string) => { copied.push(text); return { ok: true }; } }));
mock.module('@/lib/nativeFileSave', () => ({ saveOrShareFile: async (file: (typeof saved)[number]) => { saved.push(file); } }));

const { SessionSidebar } = await import('./SessionSidebar');
const { ArchiveView } = await import('@/components/views/ArchiveView');
const { RuntimeAPIContext } = await import('@/contexts/runtimeAPIContext');
const { getPiSessionStore } = await import('@/apps/pi-session-store');

const HOUR = 3_600_000;
const NOW = new Date(2026, 9, 16, 14, 0).getTime(); // a Friday
let pi: FakePi;
let page: Awaited<ReturnType<typeof mount>>;
const git = {
  checkIsGitRepository: async () => false,
  getGitBranches: async () => null,
  getGitStatus: async () => ({ isClean: true }),
};

beforeEach(() => {
  setSystemTime(NOW);
  pi = new FakePi();
  toasts = [];
  copied = [];
  saved = [];
  localStorage.clear();
  getPiSessionStore().clear();
  useSessionMultiSelectStore.getState().disable();
  useSessionPinnedStore.setState({ ids: new Set() });
  useSessionShelfStore.setState({ entries: {}, status: 'idle' });
  useSidebarSpaceStore.getState().clearSpaceSelection();
  useWorktreeStore.setState({ projects: new Map() });
  useDirectoryStore.setState({ homeDirectory: '/home/me' });
  useProjectsStore.setState({
    projects: [{ id: 'a', path: '/work/alpha' }, { id: 'b', path: '/work/beta' }], activeProjectId: 'a',
  });
  useUIStore.setState({ showDeletionDialog: true });
  useSessionUIStore.setState({ currentSessionId: null });
  add('alpha-now', 1);
  add('alpha-old', 90 * 24);
  add('beta-yesterday', 24, { directory: '/work/beta' });
  add('home-now', 2, { directory: '/home/me' });
  add('beta-gone', 40, { directory: '/work/beta', archived: true, timeArchived: NOW - HOUR });
});
afterEach(async () => { setSystemTime(); await page.unmount(); pi.dispose(); });

const add = (id: string, hoursAgo: number, fields: Partial<FakeSession> = {}) =>
  pi.add(id, { directory: '/work/alpha', createdAt: NOW - hoursAgo * HOUR, updatedAt: NOW - hoursAgo * HOUR, ...fields });

const open = async (view: SidebarViewMode = 'threads', props = {}) => {
  useUIStore.setState({ sidebarViewMode: view });
  await getPiSessionStore().start({ directory: '/work/alpha' });
  await getPiSessionStore().refreshAllDirectoryCatalogs(['/work/alpha', '/work/beta', '/home/me']);
  page = await mount(<RuntimeAPIContext value={{ git } as never}><SessionSidebar {...props} /></RuntimeAPIContext>);
  await settle(20);
};
const row = (id: string) => page.select(`[data-session-row="${id}"]`)[0];
/** The sessions listed, top to bottom. */
const rows = () => page.select('[data-session-row]').map((element) => element.getAttribute('data-session-row'));
/** The button that opens a session. */
const title = (id: string) => row(id).descendants().find((element) => element.matches('button'))!;
const inRow = (id: string, label: string) => row(id).descendants().find((element) => element.getAttribute('aria-label') === label)!;
const choose = async (id: string, item: string) => {
  await page.fire(title(id), 'contextmenu', { button: 2, clientX: 5, clientY: 5 });
  await settle(20);
  await wholePage.click(item);
  await settle(20);
};
const sent = (name: string) => (pi.inputs.get(name) ?? []).map(([input]) => input);
const undo = () => settle(() => toasts.at(-1)!.action!.onClick());

const CHROME = ['New session', 'Sessions', 'Folders', 'Settings'];
/** What the list says without its header, footer and times. */
const said = () => page.lines().filter((line) => !CHROME.includes(line) && !/^\d+(h|mo|d ago|d)$/.test(line));

const card = (id: string, folder: string) => [id, ...(folder === 'No folder' ? [] : [folder[0]]), folder];
const everything = [...card('alpha-now', 'Alpha'), ...card('home-now', 'No folder'), ...card('beta-yesterday', 'Beta'), ...card('alpha-old', 'Alpha')];
test.each<[SidebarViewMode, unknown[]]>([
  ['threads', [...everything, 'Archived', '1']],
  ['folder', ['A', 'Alpha', 'alpha-now', 'alpha-old', 'B', 'Beta', 'beta-yesterday', 'No folder', 'home-now', 'Add folder', 'Archived', '1']],
  ['timeline', ['Today', ...everything.slice(0, 5), 'Yesterday', ...card('beta-yesterday', 'Beta'),
    'This week', ...card('beta-gone', 'Beta'), 'Older', ...card('alpha-old', 'Alpha')]],
  ['workspace', ['All sessions', 'A', 'Alpha', 'B', 'Beta', 'Add folder', ...everything, 'Archived', '1']],
])('the %s view', async (view, expected) => {
  await open(view);
  expect(said()).toEqual(expected);
});

const only = (...ids: string[]) => { for (const id of [...pi.sessions.keys()]) if (!ids.includes(id)) pi.sessions.delete(id); };
const NO_SESSIONS = ['No sessions yet', 'Send a message to start one. It will be listed above.'];
test.each<[string, () => void, unknown[][]]>([
  ['only archived sessions', () => only('beta-gone'), [
    ['No recent sessions', 'Your earlier ones are in Archived, below.', 'Archived', '1'],
    ['A', 'Alpha', 'B', 'Beta', 'Add folder', 'Archived', '1'],
    ['This week', ...card('beta-gone', 'Beta')],
    ['All sessions', 'A', 'Alpha', 'B', 'Beta', 'Add folder', 'No recent sessions', 'Your earlier ones are in Archived, below.', 'Archived', '1'],
  ]],
  ['no folders', () => { only(); useProjectsStore.setState({ projects: [] }); }, Array(4).fill(['Add your first folder', 'Open a project to work on. Its sessions will be listed above.', 'Add folder'])],
  ['folders without sessions', () => only(), [
    NO_SESSIONS,
    ['A', 'Alpha', 'B', 'Beta', 'Add folder'],
    NO_SESSIONS,
    ['All sessions', 'A', 'Alpha', 'B', 'Beta', 'Add folder', ...NO_SESSIONS],
  ]],
])('every view with %s', async (_, prepare, expected) => {
  prepare();
  const shown = [];
  for (const view of ['threads', 'folder', 'timeline', 'workspace'] as const) {
    await open(view);
    shown.push(said());
    await page.unmount();
  }
  expect(shown).toEqual(expected);
});

test.each<[string, () => void, unknown[]]>([
  ['a folder still loading', () => useProjectsStore.setState({ projects: [{ id: 'c', path: '/work/unlisted' }] }), []],
  ['a folder that could not be listed', () => pi.fail('listSessions:/work/beta', new Error('unreadable')), ['New session']],
  ['a closed folder that could not be listed', () => {
    pi.fail('listSessions:/work/beta', new Error('unreadable'));
    useProjectsStore.setState({ projects: [{ id: 'a', path: '/work/alpha' }] });
  }, NO_SESSIONS],
])('the list is called empty only when its folders were listed: %s', async (_, prepare, expected) => {
  for (const archived of [false, true]) {
    only();
    if (archived) add('old', 40, { archived: true, timeArchived: NOW - HOUR, directory: '/home/me' });
    prepare();
    for (const view of ['threads', 'workspace'] as const) {
      await open(view);
      const list = said().filter((line) => !['All sessions', 'A', 'Alpha', 'U', 'Unlisted', 'B', 'Beta', 'Add folder', 'Archived', '1'].includes(line as string));
      const plain = page.lines().filter((line) => line === 'New session').length;
      expect([view, list, plain]).toEqual([
        view,
        expected === NO_SESSIONS && archived ? ['No recent sessions', 'Your earlier ones are in Archived, below.'] : expected.filter((line) => line !== 'New session'),
        expected.includes('New session') ? 2 : 1,
      ]);
      await page.unmount();
    }
  }
});

test('a list narrowed to one folder waits for that folder alone', async () => {
  only();
  pi.fail('listSessions:/work/beta', new Error('unreadable'));
  const list = () => said().filter((line) => NO_SESSIONS.includes(line as string));
  const plain = () => page.lines().filter((line) => line === 'New session').length;
  for (const view of ['threads', 'workspace'] as const) {
    for (const [projectId, expected, buttons] of [['a', NO_SESSIONS, 1], ['b', [], 2]] as const) {
      await open(view, { projectId });
      expect([view, projectId, list(), plain()]).toEqual([view, projectId, [...expected], buttons]);
      await page.unmount();
    }
  }
  const worktree = { head: '', name: 'wt', branch: 'wt', path: '/work/alpha-wt', isPrimary: false, detached: false, locked: false, prunable: false };
  useWorktreeStore.setState({ projects: new Map([['/work/alpha', { worktrees: [worktree], status: 'ready' as const, error: null, fetchedAt: NOW }]]) });
  // Alpha's worktree is part of it; its own checkout is not part of the worktree.
  for (const [path, expected] of [[null, NO_SESSIONS], ['/work/alpha-wt', []]] as const) {
    useSidebarSpaceStore.getState().selectWorktree('a', path);
    await open('workspace');
    expect([path, list()]).toEqual([path, [...expected]]);
    await page.unmount();
  }
  await open('threads', { projectId: 'a' });
  expect(list()).toEqual([]);
});

test('a session opens from its row, and says so to a drawer', async () => {
  const selected: string[] = [];
  await open('threads', { mobileVariant: true, onSessionSelected: (id: string) => selected.push(id) });
  await page.click(title('beta-yesterday'));
  expect(useSessionUIStore.getState().currentSessionId).toBe('beta-yesterday');
  expect(selected).toEqual(['beta-yesterday']);
  // Nothing more to say about the open session, unless the drawer asked for it.
  await page.click(title('beta-yesterday'));
  expect(selected).toHaveLength(1);
});

test('a session is renamed from its row or its menu', async () => {
  await open('folder');
  await page.fire(title('alpha-now'), 'dblclick');
  await page.type('Rename', 'First');
  await page.press('Rename', 'Enter');
  await page.fire(page.select('form')[0], 'submit');
  await settle(20);
  expect(row('alpha-now').textContent).toContain('First');

  await choose('alpha-old', 'Rename');
  await page.type('Rename', 'Second');
  await act(async () => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
  await settle(20);
  expect(row('alpha-old').textContent).toContain('Second');

  await choose('home-now', 'Rename');
  await page.type('Rename', 'Never mind');
  // Safari ends the word first; the key code still says the input method took the key.
  await page.press('Rename', 'Escape', { keyCode: 229 });
  expect(page.has('Rename')).toBe(true);
  await page.press('Rename', 'Escape');
  expect(page.has('Rename')).toBe(false);
  expect(sent('renameSession')).toMatchObject([{ sessionId: 'alpha-now', title: 'First' }, { sessionId: 'alpha-old', title: 'Second' }]);
});

test('pinned sessions lead every view until they are unpinned', async () => {
  for (const view of ['threads', 'folder', 'timeline'] as const) {
    await open(view);
    await choose('alpha-old', 'Pin session');
    expect([said()[0], rows()[0]]).toEqual(['Pinned', 'alpha-old']);
    await choose('alpha-old', 'Unpin session');
    expect(page.has('Pinned')).toBe(false);
    await page.unmount();
  }
});

test('Archive takes a session and its forks away at once, and Undo brings them back pinned', async () => {
  add('fork', 1, { parentId: 'alpha-now' });
  await open();
  await choose('alpha-now', 'Pin session');
  await page.click(inRow('alpha-now', 'Archive'));
  await settle(20);
  expect(rows()).toEqual(['home-now', 'beta-yesterday', 'alpha-old']);
  expect(said().slice(-2)).toEqual(['Archived', '3']);
  expect(toasts.map((entry) => entry.title)).toEqual(['Archived “alpha-now”']);
  await undo();
  expect(rows()).toHaveLength(5);
  expect(said()[0]).toBe('Pinned');
});

test('Delete asks first, counting forks, until it is told not to', async () => {
  add('fork', 1, { parentId: 'alpha-now' });
  await open('folder');
  await choose('alpha-now', 'Delete');
  expect(wholePage.text()).toContain('"alpha-now" and its 1 sub-task will be permanently deleted.');
  await wholePage.click('Cancel');
  expect(pi.sessions.size).toBe(6);
  await choose('alpha-now', 'Delete');
  await wholePage.click('Never ask');
  await wholePage.click('Delete');
  await settle(20);
  expect([...pi.sessions.keys()]).toEqual(['alpha-old', 'beta-yesterday', 'home-now', 'beta-gone']);
  await choose('home-now', 'Delete');
  await page.fire(inRow('alpha-old', 'Archive'), 'click', { shiftKey: true });
  await settle(20);
  expect([...pi.sessions.keys()]).toEqual(['beta-yesterday', 'beta-gone']);
  expect(toasts.map((entry) => entry.title)).toEqual(['Deleted 2 sessions', 'Deleted 1 session', 'Deleted 1 session']);
});

test('an archived session is brought back from its shelf', async () => {
  await open();
  await page.click('Archived');
  await choose('beta-gone', 'Unarchive');
  await page.click(title('beta-gone'));
  expect(useSessionUIStore.getState().currentSessionId).toBe('beta-gone'); // the click after a menu counts
  expect(pi.sessions.get('beta-gone')!.archived).toBe(false);
  expect(toasts.at(-1)!.title).toBe('Session unarchived');
  expect(page.has('Archived')).toBe(false);
});

test('the Archive page restores, deletes one, or deletes a folder of them', async () => {
  for (const id of ['old1', 'old2', 'old3']) add(id, 50, { directory: '/work/beta', archived: true, timeArchived: NOW });
  await open();
  await page.unmount();
  useUIStore.setState({ isArchivePageOpen: true });
  page = await mount(<ArchiveView />);
  await settle(20);
  await wholePage.click('Restore old1');
  await settle(20);
  await wholePage.click('Delete old2');
  expect(wholePage.text()).toContain('"old2" will be permanently deleted.');
  await wholePage.click('Delete');
  await settle(20);
  await wholePage.click('Delete all archived sessions in beta');
  expect(wholePage.text()).toContain('2 sessions archived in beta will be permanently deleted.');
  await wholePage.click('Delete');
  await settle(20);
  expect([...pi.sessions.keys()]).toEqual(['alpha-now', 'alpha-old', 'beta-yesterday', 'home-now', 'old1']);
  expect(toasts.map((entry) => entry.title)).toEqual(['Session restored', 'Deleted 1 session', 'Deleted 2 sessions']);
  expect(wholePage.has('No archived sessions')).toBe(true);
  await act(async () => useUIStore.setState({ isArchivePageOpen: false }));
});

test('a snoozed session waits on its shelf until it is woken', async () => {
  await open();
  await page.fire(title('alpha-now'), 'contextmenu', { button: 2, clientX: 5, clientY: 5 });
  await settle(20);
  await wholePage.click('Snooze');
  await settle(20);
  await wholePage.click('Tomorrow');
  await settle(20);
  expect(rows()).not.toContain('alpha-now');
  await page.click('Snoozed');
  await page.click(inRow('alpha-now', 'Wake'));
  await settle(20);
  expect(rows()[0]).toBe('alpha-now');
  expect(sent('setSessionShelf')).toMatchObject([{ sessionId: 'alpha-now' }, { sessionId: 'alpha-now', snoozedUntil: null }]);
});

test('a session id is copied, and a session exported whole', async () => {
  const messages = Array.from({ length: 60 }, (_, index) => ({ id: `m${index}`, role: index % 2 ? 'assistant' as const : 'user' as const, text: `line ${index}` }));
  Object.assign(pi.sessions.get('alpha-now')!, { older: messages.slice(0, 55), messages: messages.slice(55) });
  await open();
  await choose('alpha-now', 'Copy session ID');
  expect(copied).toEqual(['alpha-now']);
  await choose('alpha-now', 'Export Markdown');
  await settle(20);
  expect(toasts.at(-1)!.title).toBe('Session exported');
  expect(saved[0].filename).toBe('alpha-now-2026-10-16.md');
  expect(saved[0].data.match(/^line \d+$/gm)).toEqual(messages.map((message) => message.text));
});

test('selected sessions are archived or deleted together', async () => {
  await open('timeline');
  await page.click('Select sessions');
  await page.click(title('alpha-now'));
  await page.fire(title('beta-yesterday'), 'click', { shiftKey: true });
  expect(page.has('3 selected')).toBe(true); // home-now lies between them
  await page.fire(title('alpha-now'), 'dblclick');
  expect(page.has('Rename')).toBe(false);
  await page.press(page.container, 'Backspace', { ctrlKey: true });
  await settle(20);
  expect(pi.requests.filter((request) => request.startsWith('archiveSession'))).toHaveLength(3);
  await undo();

  await page.press(page.container, 'a', { ctrlKey: true });
  await page.click('Exit selection');
  expect(page.has('Exit selection')).toBe(false);

  await page.click('Select sessions');
  await page.click(title('beta-gone'));
  await page.click('Delete');
  expect(wholePage.has('1 session will be permanently deleted.')).toBe(true);
  await wholePage.click(wholePage.all('Delete').at(-1)!);
  await settle(20);
  expect(pi.sessions.has('beta-gone')).toBe(false);
});

test('search finds sessions, archived ones too, by title or folder', async () => {
  await open('folder');
  const search = async (text: string) => {
    if (!page.has('Search sessions...')) await page.click('Search sessions');
    await page.type('Search sessions...', text);
    await settle(150);
  };
  await search('beta');
  expect(rows()).toEqual(['beta-yesterday', 'beta-gone']);
  expect(page.has('2 matches')).toBe(true);
  await search('nothing like this');
  expect(page.has('No matching sessions')).toBe(true);
  const outside = () => settle(() => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
  await outside();
  expect(page.has('Search sessions...')).toBe(true); // the list is still filtered by it
  await page.click('Search sessions');
  expect(rows()).toHaveLength(4);
  await page.click('Search sessions');
  await outside();
  expect(page.has('Search sessions...')).toBe(false);
  await search('home-now');
  await page.click(title('home-now'));
  await settle(150);
  expect(page.has('Search sessions...')).toBe(false);
  expect(rows()).toHaveLength(4);
});

test.each<[SidebarViewMode, string[]]>([
  ['workspace', ['beta-yesterday', 'Archived', '1']],
  ['timeline', ['Yesterday', 'beta-yesterday', 'This week', 'beta-gone']],
])('for one folder, %s lists its sessions without naming it or offering others', async (view, expected) => {
  await open(view, { projectId: 'b' });
  expect(said()).toEqual(expected);
  for (const label of ['Add folder', 'Archive', 'Filter by folder']) expect(page.select(`[data-session-sidebar] > div [aria-label="${label}"]:not([data-session-row] *)`)).toEqual([]);
});

test('the folder filter narrows views to selected folders and is remembered', async () => {
  await open();
  await page.pick('Filter by folder', 'Beta');
  expect(rows()).toEqual(['beta-yesterday']);
  await wholePage.click('Alpha');
  expect(page.has('Filter by folder: 2 folders')).toBe(true);
  expect([...rows()].sort()).toEqual(['alpha-now', 'alpha-old', 'beta-yesterday'].sort());
  await page.unmount();
  await open('timeline');
  expect([...rows()].sort()).toEqual(['alpha-now', 'alpha-old', 'beta-gone', 'beta-yesterday'].sort());
  await page.click('Clear folder filter: Alpha');
  expect(rows()).toEqual(['beta-yesterday', 'beta-gone']);
  await page.click('Clear folder filter: Beta');
  expect(rows()).toHaveLength(5);
});

test('a folder folds, pages its sessions, and starts new ones', async () => {
  pi.sessions.clear();
  for (let index = 0; index < 13; index += 1) add(`s${index}`, index + 1);
  await open('folder');
  await page.click('Alpha');
  expect(rows()).toEqual([]);
  expect(said().slice(0, 3)).toEqual(['A', 'Alpha', '13']);
  await page.click('Alpha');
  expect(rows()).toHaveLength(13);
  await page.click(page.select('[aria-label="New session"]').at(-1)!);
  expect(useSessionUIStore.getState().newSessionDraft).toMatchObject({ open: true, selectedProjectId: 'b' });
});

test('long lists come a page at a time, and an open shelf is remembered', async () => {
  for (let index = 0; index < 40; index += 1) add(`t${index}`, index + 3);
  for (let index = 0; index < 11; index += 1) add(`old${index}`, 50, { archived: true, timeArchived: NOW - index });
  await open('timeline');
  expect(rows()).toHaveLength(30);
  await page.click('Show 26 more sessions');
  expect(rows()).toHaveLength(56);
  await page.click('Show fewer sessions');
  expect(rows()).toHaveLength(30);
  await page.unmount();

  await open();
  await page.click('Archived');
  await page.unmount();
  await open('folder');
  const archived = () => rows().filter((id) => id!.startsWith('old') || id === 'beta-gone').length;
  expect(archived()).toBe(10);
  await page.click('Show 2 more');
  expect(archived()).toBe(12);
  await page.click('Archived');
  expect(archived()).toBe(0);
});

test('closing a folder is not deleting its sessions, but one the server stops listing is', async () => {
  await open('folder');
  const all = useProjectsStore.getState().projects;
  await act(async () => useProjectsStore.setState({ projects: all.slice(0, 1) }));
  expect(rows()).toEqual(['alpha-now', 'alpha-old', 'home-now']);
  await act(async () => useProjectsStore.setState({ projects: all }));
  expect(rows()).toContain('beta-yesterday');

  pi.sessions.delete('beta-yesterday');
  await settle(() => getPiSessionStore().refreshAllDirectoryCatalogs(['/work/beta']));
  add('beta-yesterday', 24, { directory: '/work/beta' });
  await settle(() => getPiSessionStore().refreshAllDirectoryCatalogs(['/work/beta']));
  expect(rows()).not.toContain('beta-yesterday');
});

test('touch has no buttons on folders; a long press opens their menu', async () => {
  await open('folder', { mobileVariant: true });
  expect(page.has('Folder menu')).toBe(false);
  await page.fire('Beta', 'contextmenu', { button: 2, clientX: 5, clientY: 5 });
  await settle(20);
  await wholePage.click('Close folder');
  expect(useProjectsStore.getState().projects.map((project) => project.id)).toEqual(['a']);
});

test('the workspace bar picks a folder and opens its latest session', async () => {
  await open('workspace');
  await page.click(page.select('button').find((button) => button.textContent?.endsWith('Beta'))!);
  expect(rows()).toEqual(['beta-yesterday']);
  expect(useSessionUIStore.getState().currentSessionId).toBe('beta-yesterday');
  await page.click('All sessions');
  expect(rows()).toHaveLength(4);
});

test('the keyboard still opens a row or folds a folder after its menu was dismissed', async () => {
  await open('folder');
  const rightClickThenEnter = async (target: ReturnType<typeof title>) => {
    await page.fire(target, 'mousedown', { button: 2 });
    await page.fire(target, 'contextmenu', { button: 2, clientX: 5, clientY: 5 });
    await settle(20);
    await wholePage.press(wholePage.select('[role=menu]')[0], 'Escape');
    await settle(20);
    // Enter on a button is a click without a press before it.
    await page.click(target);
  };
  await rightClickThenEnter(title('beta-yesterday'));
  expect(useSessionUIStore.getState().currentSessionId).toBe('beta-yesterday');
  await rightClickThenEnter(page.find('Alpha'));
  expect(rows()).toEqual(['beta-yesterday', 'home-now']);
});

test('a folder folded just before a switch of server is not saved on the new one', async () => {
  const saves: unknown[] = [];
  const { fetch } = globalThis;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'PUT') saves.push(JSON.parse(String(init.body)));
    return fetch(input, init);
  }, fetch);
  try {
    await open('folder');
    await page.click('Alpha');
    await page.unmount();
    switchRuntimeEndpoint({ apiBaseUrl: 'http://other.test', runtimeKey: 'other' });
    useProjectsStore.getState().resetForRuntimeSwitch();
    await settle(1_100);
    // The folders of the new server are not known yet, so this would have emptied its list.
    expect(saves).toEqual([]);
  } finally {
    globalThis.fetch = fetch;
    switchRuntimeEndpoint({ apiBaseUrl: '' });
  }
});

test('keys pressed in the Edit folder dialog leave the selection alone', async () => {
  await open('folder');
  await page.click('Select sessions');
  await page.click(title('alpha-now'));
  await page.fire('Beta', 'contextmenu', { button: 2, clientX: 5, clientY: 5 });
  await settle(20);
  await wholePage.click('Edit folder');
  await settle(20);
  const button = wholePage.select('[role=dialog] button')[0];
  await wholePage.press(button, 'Backspace', { ctrlKey: true, metaKey: true });
  await settle(20);
  expect(rows()).toContain('alpha-now');
  await wholePage.press(button, 'Escape');
  await settle(20);
  expect([...useSessionMultiSelectStore.getState().selectedIds]).toEqual(['alpha-now']);
});

test('keyboard stepping follows workspace Show more paging, archived shelf paging, and mounted folder collapse state', async () => {
  // Workspace picked folder initially caps at 5 rows and expands when Show more is pressed.
  only();
  for (let index = 1; index <= 6; index += 1) add(`a-${index}`, index);
  await open('workspace');
  await page.click(page.select('button').find((button) => button.textContent?.endsWith('Alpha'))!);
  await settle(20);
  expect(rows()).toEqual(['a-1', 'a-2', 'a-3', 'a-4', 'a-5']);
  expect(listVisibleSidebarSessions({ now: NOW }).map((session) => session.id)).toEqual(rows());

  useSessionUIStore.setState({ currentSessionId: 'a-5', currentSessionDirectory: '/work/alpha' });
  expect(cycleSidebarSession(1, { now: NOW })).toBe(true);
  expect(useSessionUIStore.getState().currentSessionId).toBe('a-1');

  await page.click('Show 1 more session');
  await settle(20);
  expect(rows()).toEqual(['a-1', 'a-2', 'a-3', 'a-4', 'a-5', 'a-6']);
  expect(listVisibleSidebarSessions({ now: NOW }).map((session) => session.id)).toEqual(rows());
  useSessionUIStore.setState({ currentSessionId: 'a-5', currentSessionDirectory: '/work/alpha' });
  expect(cycleSidebarSession(1, { now: NOW })).toBe(true);
  expect(useSessionUIStore.getState().currentSessionId).toBe('a-6');
  await page.unmount();

  // Archived shelf caps at 10 rows while preserving the open archived session past the page.
  only();
  add('active-1', 1);
  for (let index = 1; index <= 12; index += 1) {
    add(`arch-${index}`, 10 + index, { archived: true, timeArchived: NOW - index * HOUR });
  }
  useSessionUIStore.setState({ currentSessionId: 'arch-12', currentSessionDirectory: '/work/alpha' });
  await open('threads');
  await page.click(page.select('button').find((button) => button.textContent?.includes('Archived'))!);
  await settle(20);
  expect(listVisibleSidebarSessions({ now: NOW }).map((session) => session.id)).toEqual(rows());
  expect(rows()).toContain('arch-12');
  expect(rows()).not.toContain('arch-11');

  await page.click('Show 2 more');
  await settle(20);
  expect(rows()).toContain('arch-11');
  expect(listVisibleSidebarSessions({ now: NOW }).map((session) => session.id)).toEqual(rows());
  await page.unmount();

  // Folder mode stepping stays aligned with this tab's mounted tree even if another tab writes localStorage.
  only();
  add('alpha-1', 1);
  add('beta-1', 2, { directory: '/work/beta' });
  await open('folder');
  expect(rows()).toEqual(['alpha-1', 'beta-1']);
  writeStored(COLLAPSED_FOLDERS_STORAGE_KEY, ['b']);
  expect(listVisibleSidebarSessions({ now: NOW }).map((session) => session.id)).toEqual(['alpha-1', 'beta-1']);
  await page.click(page.find('Beta'));
  await settle(20);
  expect(rows()).toEqual(['alpha-1']);
  expect(listVisibleSidebarSessions({ now: NOW }).map((session) => session.id)).toEqual(['alpha-1']);
});
