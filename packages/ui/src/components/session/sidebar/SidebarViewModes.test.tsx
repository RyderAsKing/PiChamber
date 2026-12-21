import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { useContext, type ComponentProps } from 'react';
import { mount } from '@/test-kit/page';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { getPinnedSessionKey } from '@/stores/useSessionPinnedStore';
import { SidebarProjectsList, type ProjectSection } from './SidebarProjectsList';
import { SessionShelfRowContext } from './sessionShelfRowContext';
import type { ThreadsListItem } from './SidebarThreadsList';
import { getTimelineBoundaries } from './timelineBuckets';
import type { SessionGroup, SessionNode } from './types';

// One set of sessions shown through every sidebar view.

type Props = ComponentProps<typeof SidebarProjectsList>;

const HOUR = 3_600_000;
const NOW = new Date(2026, 9, 16, 14, 0).getTime(); // a Friday
beforeEach(() => { setSystemTime(NOW); });
afterEach(() => { setSystemTime(); localStorage.clear(); });

const session = (id: string, hoursAgo: number, archived?: number) => ({
  session: { id, title: id, directory: '/work', time: { created: 1, updated: NOW - hoursAgo * HOUR, archived } }, children: [],
} as unknown as SessionNode);

const folder = (label: string, sessions: SessionNode[]): ProjectSection => ({
  project: { id: label, label, normalizedPath: `/work/${label}` },
  groups: [{ id: 'main', label: 'main', isMain: true, directory: '/work', sessions } as unknown as SessionGroup],
});

const alpha = folder('Alpha', [session('alpha-now', 1), session('alpha-old', 24 * 90)]);
const beta = folder('Beta', [session('beta-yesterday', 24)]);
const home = folder('No folder', [session('home-now', 2)]);
const everything = ['alpha-now', 'home-now', 'beta-yesterday', 'alpha-old'];
const archived: ThreadsListItem[] = Array.from({ length: 12 }, (_, index) => ({
  node: session(`archived-${index}`, index, NOW), project: alpha.project, projectLabel: 'Alpha', isPinned: false, timestamp: NOW, globalSession: false,
}));

/** A row as the real one sees it: which shelf its menu acts on. */
const TreeRow = ({ id }: { id: string }) => <i data-shelf={useContext(SessionShelfRowContext)?.sectionById.get(id)}>{id}</i>;

const nothing = () => {};
const list = (props: Partial<Props>) => (
  <TooltipProvider>
    <SidebarProjectsList
      sectionsForRender={[alpha, beta]} projectSections={props.sectionsForRender ?? [alpha, beta]} allFoldersOnlySection={home}
      isAllFoldersView={props.viewMode !== 'folder'} timelineBoundaries={getTimelineBoundaries(NOW, 1)}
      emptyState={<p>Empty</p>} searchEmptyState={<p>No match</p>}
      renderSessionNode={(node, _depth, _directory, _project, _archived, meta) => (
        <i title={`${meta?.projectLabel}${meta?.globalSession ? ', global' : ''}`}>{node.session.id}</i>
      )}
      renderGroupSessions={(group) => group.sessions.map((node) => <TreeRow key={node.session.id} id={node.session.id} />)}
      getOrderedGroups={(_, groups) => groups} projectRepoStatus={new Map()} collapsedProjects={new Set()}
      activeProjectId={null} homeDirectory="/home/tester" openSidebarMenuKey={null}
      showOnlyMainWorkspace={false} hasSessionSearchQuery={false} hideDirectoryControls={false}
      mobileVariant={false} alwaysShowActions={false} isInlineEditing={false}
      setGroupOrderByProject={nothing} toggleProject={nothing} setActiveProjectIdOnly={nothing} setActiveMainTab={nothing}
      setSessionSwitcherOpen={nothing} openNewSessionDraft={nothing} openProjectEditDialog={nothing} removeProject={nothing}
      reorderProjects={nothing} setOpenSidebarMenuKey={nothing} onOpenDirectoryDialog={nothing}
      {...props}
    />
  </TooltipProvider>
);
/** What the sidebar says, top to bottom. */
const show = async (props: Partial<Props>) => (await mount(list(props))).lines();

const views = [undefined, 'threads', 'folder', 'timeline'] as const;
const tree = ['A', 'Alpha', 'alpha-now', 'alpha-old', 'B', 'Beta', 'beta-yesterday', 'No folder', 'home-now', 'Add folder'];
const shelf = ['Archived', '12'];
const byDay = ['Today', 'alpha-now', 'home-now', 'Yesterday', 'beta-yesterday', 'Older', 'alpha-old'];
const nothingAt = { sectionsForRender: [], allFoldersOnlySection: null };

test.each<[string, Partial<Props>, unknown[]]>([
  ['the same sessions', {}, [everything, everything, tree, byDay]],
  ['archived sessions on a closed shelf at the end', { archivedShelfItems: archived },
    [[...everything, ...shelf], ['Recent', ...everything, ...shelf], [...tree, ...shelf], byDay]],
  ['only archived sessions', { ...nothingAt, archivedShelfItems: archived },
    [['Empty', ...shelf], ['Recent', 'Nothing recent. Archived sessions are below.', ...shelf], ['Add folder', ...shelf], ['Empty']]],
  ['a folder with no sessions', { sectionsForRender: [folder('Alpha', [])], allFoldersOnlySection: null },
    [['Empty'], ['Empty'], ['A', 'Alpha', 'Add folder'], ['Empty']]],
  ['no folders', nothingAt, views.map(() => ['Empty'])],
  ['a search that matches', { hasSessionSearchQuery: true }, [everything, everything, tree, byDay]],
  ['a search that matches only No folder', { sectionsForRender: [], hasSessionSearchQuery: true },
    [['home-now'], ['home-now'], ['No folder', 'home-now', 'Add folder'], ['Today', 'home-now']]],
  ['a search that matches nothing', { ...nothingAt, projectSections: [alpha], hasSessionSearchQuery: true }, views.map(() => ['No match'])],
])('every view shows %s', async (_, props, expected) => {
  const shown = [];
  for (const viewMode of views) shown.push(await show({ viewMode, ...props }));
  expect(shown).toEqual(expected);
});

test('Workspace stays with the folder picked, and is what a missing view means', async () => {
  const picked = { sectionsForRender: [beta], projectSections: [alpha, beta], allFoldersOnlySection: null, isAllFoldersView: false };
  expect(await show(picked)).toEqual(['beta-yesterday']);
  expect(await show({ ...picked, viewMode: 'workspace' })).toEqual(['beta-yesterday']);
  expect(await show({ ...picked, allFoldersOnlySection: home })).not.toContain('home-now');
});

test('pinned sessions lead, and rows carry their folder', async () => {
  const pinnedSessionIds = new Set([getPinnedSessionKey(getRuntimeKey(), '/work', 'alpha-old')!]);
  expect((await show({ viewMode: 'timeline', pinnedSessionIds })).slice(0, 4)).toEqual(['Pinned', 'alpha-old', 'Today', 'alpha-now']);
  const page = await mount(list({ viewMode: 'timeline', pinnedSessionIds }));
  expect(page.select('i').map((row) => row.getAttribute('title'))).toEqual(['Alpha', 'Alpha', 'No folder, global', 'Beta']);
});

test('a long list draws thirty rows at a time', async () => {
  const sectionsForRender = [folder('Alpha', Array.from({ length: 5000 }, (_, index) => session(`s${index}`, index / 1000)))];
  const page = await mount(list({ viewMode: 'timeline', sectionsForRender, allFoldersOnlySection: null }));
  expect(page.select('i')).toHaveLength(30);
  await page.click('Show 4970 more sessions');
  expect(page.select('i')).toHaveLength(60);
  await page.click('Show fewer sessions');
  expect(page.select('i')).toHaveLength(30);
});

test('the Archived shelf opens a page at a time, and is remembered', async () => {
  const page = await mount(list({ viewMode: 'threads', archivedShelfItems: archived }));
  const count = () => page.lines().filter((line) => line.startsWith('archived-')).length;
  await page.click('Archived');
  expect([count(), page.has('Show 2 more')]).toEqual([10, true]);
  await page.click('Show 2 more');
  expect(count()).toBe(12);
  expect(await show({ viewMode: 'folder', archivedShelfItems: archived })).toContain('archived-9');
  await page.click('Archived');
  expect(count()).toBe(0);
});

test('a folded folder draws none of its sessions until a search, and only open ones stick', async () => {
  const collapsedProjects = new Set(['Alpha']);
  const closed = await mount(list({ viewMode: 'folder', collapsedProjects, stickyFolderHeaders: true }));
  expect(closed.lines()).toEqual(['A', 'Alpha', '2', ...tree.slice(4)]);
  expect(closed.select('[data-sidebar-sticky-header]')).toHaveLength(1);
  expect(await show({ viewMode: 'folder', collapsedProjects, hasSessionSearchQuery: true })).toEqual(tree);
});

test('rows in a folder know their shelf, also while searching', async () => {
  for (const hasSessionSearchQuery of [false, true]) {
    const page = await mount(list({ viewMode: 'folder', hasSessionSearchQuery }));
    // The No folder row is drawn by the caller.
    expect(page.select('i').map((row) => row.dataset.shelf)).toEqual(['active', 'active', 'active', undefined]);
  }
});

test('folder headers offer their actions to a mouse; touch uses a long press', async () => {
  const started: unknown[] = [];
  const page = await mount(list({ viewMode: 'folder', openNewSessionDraft: (options) => started.push(options?.selectedProjectId) }));
  for (const button of page.all('New session')) await page.click(button);
  expect(started).toHaveLength(3);
  expect(page.all('Folder menu')).toHaveLength(2);

  await page.render(list({ viewMode: 'folder', alwaysShowActions: true, mobileVariant: true, hideDirectoryControls: true }));
  expect(['New session', 'Folder menu', 'Add folder'].filter(page.has)).toEqual([]);
});
