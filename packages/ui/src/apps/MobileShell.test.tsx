import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { act, mount, setGlobal, settle, until, wholePage } from '@/test-kit/page';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useGitHubScopeStore } from '@/stores/useGitHubScopeStore';
import { useUIStore } from '@/stores/useUIStore';
import type { PageElement } from '@/test-kit/dom';

let back: () => boolean;
mock.module('./mobileNativeChrome', () => ({
  isCapacitorMobileApp: () => true,
  useNativeAndroidBackButton: (onBack: () => boolean) => { back = onBack; },
}));
let openUrl: (event: { url: string }) => void;
mock.module('@capacitor/app', () => ({
  App: { addListener: async (_: string, listener: typeof openUrl) => { openUrl = listener; return { remove: async () => {} }; } },
}));
mock.module('./mobileConnections', () => ({ getAutoConnectTargetLabel: () => 'Studio' }));
// What fills the shell, each reduced to its name and what the shell tells it.
let chatRenders = 0;
const shown = (name: string, visible: boolean) => <p>{`${name}${visible ? '' : ' (hidden)'}`}</p>;
mock.module('@/components/views/ChatView', () => ({
  ChatView: () => {
    chatRenders += 1;
    return <div><p>Chat</p><button>Send</button><div title="Code"><p>Long line</p></div></div>;
  },
}));
mock.module('@/components/views/SettingsView', () => ({ SettingsView: ({ initialMobileStage }: { initialMobileStage: string }) => <p>{`Settings at ${initialMobileStage}`}</p> }));
mock.module('@/components/views/ArchiveView', () => ({ ArchiveView: () => null }));
mock.module('@/components/views/TerminalView', () => ({ TerminalView: ({ visible }: { visible: boolean }) => shown('Terminal pane', visible) }));
mock.module('@/components/sections/pichamber/AboutSettings', () => ({ AboutSettings: () => <p>About</p> }));
mock.module('@/components/session/SessionSidebar', () => ({
  SessionSidebar: ({ onSessionSelected }: { onSessionSelected?: (id: string) => void }) => <button onClick={() => onSessionSelected?.('s1')}>Fix the bug</button>,
}));
mock.module('@/components/layout/TitlebarLeftControls', () => ({ TitlebarLeftControls: () => null }));
mock.module('@/lib/lazyViews', () => ({
  GitView: ({ isActive, initialDiffPath }: { isActive: boolean; initialDiffPath: string | null }) => shown(`Changes pane at ${initialDiffPath ?? 'the list'}`, isActive),
  FilesView: ({ isVisible }: { isVisible: boolean }) => shown('Files pane', isVisible),
  PullRequestsSurface: ({ headerActionsSlot }: { headerActionsSlot: unknown }) => shown('PRs pane', headerActionsSlot !== null),
  IssuesSurface: () => null,
}));
mock.module('./MobileServersManager', () => ({ MobileServersManager: () => <p>Server list</p> }));
mock.module('./MobileHeader', () => ({
  MobileHeader: ({ onOpenSessions, onOpenWorkspace }: { onOpenSessions: () => void; onOpenWorkspace: () => void }) => (
    <><button onClick={onOpenSessions}>List</button><button onClick={onOpenWorkspace}>Workspace button</button></>
  ),
}));
mock.module('./TabletHeader', () => ({
  TabletHeader: ({ tabs, openTab, onSelectTab }: { tabs: { id: string }[]; openTab: string | null; onSelectTab: (id: string) => void }) => (
    <>{tabs.map(({ id }) => <button key={id} aria-pressed={openTab === id} onClick={() => onSelectTab(id)}>{id}</button>)}</>
  ),
}));
const { MobileShell } = await import('./MobileShell');
const { useDeepLinkSource } = await import('./deepLinkNavigation');
const { RuntimeAPIProvider } = await import('@/contexts/RuntimeAPIProvider');

const PHONE = [400, 800];
const TABLET = [1200, 900];
const PORTRAIT_TABLET = [820, 1180];

const Links = ({ ready }: { ready: boolean }) => {
  useDeepLinkSource({ ready });
  return null;
};

let now = 0;
const { now: realNow } = Date;
let page: Awaited<ReturnType<typeof mount>>;
const open = async ([width, height]: number[], { github = false } = {}) => {
  setGlobal('innerWidth', width);
  setGlobal('innerHeight', height);
  setGlobal('matchMedia', (query: string) => ({ matches: query.includes('landscape') && width > height, addEventListener() {}, removeEventListener() {} }));
  useUIStore.setState({ isSidebarOpen: false, isArchivePageOpen: false });
  useDirectoryStore.setState({ currentDirectory: '/code/app' });
  const scope = { isLoading: false, scope: { repositories: [{ host: 'github.com', owner: 'acme', repo: 'app' }] } };
  useGitHubScopeStore.setState({ entriesByDirectory: github ? { '/code/app': scope } : {} } as never);
  page = await mount(<RuntimeAPIProvider apis={{} as never}><MobileShell onActiveConnectionDeleted={() => {}} /></RuntimeAPIProvider>);
  await settle();
};
beforeEach(() => { Date.now = () => now; });
afterEach(() => { Date.now = realNow; });

/** The open panels, from what a screen reader and a finger can still reach. */
const openPanels = () => [
  ...wholePage.select('[role=dialog]').filter((drawer) => !drawer.closest('[inert]')).map((drawer) => drawer.getAttribute('aria-label')),
  ...wholePage.select('aside').map((panel, index) => (panel.hasAttribute('inert') ? null : ['Sessions', 'Workspace'][index])),
].filter(Boolean);

const touch = (target: PageElement, type: string, points: number[][]) => act(async () => {
  const touches = points.map(([clientX, clientY]) => ({ clientX, clientY }));
  const event = new Event(type, { bubbles: true, cancelable: true });
  target.dispatchEvent(Object.assign(event, { touches: type === 'touchend' ? [] : touches, changedTouches: touches }));
});
/** Drags a finger by this much at a walking pace, or in a flick, and leaves it there. */
const drag = async (target: PageElement, dx: number, dy = 0, ms = 2000) => {
  await touch(target, 'touchstart', [[200, 300]]);
  await touch(target, 'touchmove', [[200 + dx / 2, 300 + dy / 2]]);
  now += ms;
  await touch(target, 'touchmove', [[200 + dx, 300 + dy]]);
};
const swipe = async (target: PageElement, dx: number, dy = 0, ms = 2000) => {
  await drag(target, dx, dy, ms);
  await touch(target, 'touchend', [[200 + dx, 300 + dy]]);
};
const on = (name: string) => wholePage.find(name);
const drawer = (name: string) => wholePage.select(`[aria-label=${name}]`).find((element) => element.getAttribute('role') === 'dialog')!;

test.each<[string, () => Promise<void>, string[]]>([
  ['a slow swipe right, most of the way', () => swipe(on('Chat'), 180), ['Sessions']],
  ['a slow swipe left, most of the way', () => swipe(on('Chat'), -180), ['Workspace']],
  ['a slow swipe right that stops early', () => swipe(on('Chat'), 100), []],
  ['a short flick right', () => swipe(on('Chat'), 40, 0, 100), ['Sessions']],
  ['a mostly vertical one, which scrolls', () => swipe(on('Chat'), 150, 250), []],
  ['one that starts on a button', () => swipe(on('Send'), 180), []],
  ['one in a code block that scrolls sideways', () => {
    const code = Object.assign(on('Code'), { scrollWidth: 900, clientWidth: 300 });
    code.style.overflowX = 'auto';
    return swipe(on('Long line'), 180);
  }, []],
])('%s in the chat', async (_, gesture, opened) => {
  await open(PHONE);
  await gesture();
  expect(openPanels()).toEqual(opened);
});

test('a drawer follows the finger without rendering the chat, and closes towards its own side only', async () => {
  await open(PHONE);
  const renders = chatRenders;
  await drag(on('Chat'), 100);
  expect(drawer('Sessions').style).toMatchObject({ transform: 'translateX(-75%)', transition: 'none' });
  expect(wholePage.find('Close sessions').style.opacity).toBe(0.25);
  expect(openPanels()).toEqual([]);
  await touch(on('Chat'), 'touchmove', [[380, 300]]);
  await touch(on('Chat'), 'touchend', [[380, 300]]);
  expect(drawer('Sessions').style.transform).toBe('none');
  expect(openPanels()).toEqual(['Sessions']);

  await swipe(on('Fix the bug'), 150);
  expect(openPanels()).toEqual(['Sessions']);
  // A button in the drawer does not hold on to the finger, unlike one in the chat.
  await swipe(on('Fix the bug'), -300);
  expect(openPanels()).toEqual([]);
  expect(drawer('Sessions').style.transform).toBe('translateX(-100%)');
  expect(chatRenders).toBe(renders);

  // The dimmed page beside it takes the swipe too.
  await swipe(on('Chat'), 180);
  await swipe(on('Close sessions'), -300);
  expect(openPanels()).toEqual([]);
});

test.each([['Sessions', 180], ['Workspace', -180]])('the %s drawer takes the focus, and with it the keyboard, from the chat', async (name, dx) => {
  await open(PHONE);
  on('Send').focus();
  await swipe(on('Chat'), dx);
  expect(openPanels()).toEqual([name]);
  expect(document.activeElement).toBe(document.body);
  expect(on('Chat').closest('[inert]')).not.toBeNull();
  await swipe(on(name === 'Sessions' ? 'Close sessions' : 'Close workspace panel'), -dx * 2);
  expect(openPanels()).toEqual([]);
  expect(on('Chat').closest('[inert]')).toBeNull();
});

test.each<[string, () => Promise<void>]>([
  ['a second finger', () => touch(on('Chat'), 'touchstart', [[300, 300], [100, 100]])],
  ['the system taking the touch', () => touch(on('Chat'), 'touchcancel', [])],
])('%s puts a dragged drawer back', async (_, interrupt) => {
  await open(PHONE);
  await drag(on('Chat'), 190);
  await interrupt();
  expect(drawer('Sessions').style.transform).toBe('translateX(-100%)');
});

test('a tablet has both panels beside the chat, and a swipe closes the one it pushes away', async () => {
  await open(TABLET);
  expect(openPanels()).toEqual(['Sessions']);
  await page.click('files');
  expect(openPanels()).toEqual(['Sessions', 'Workspace']);
  expect(document.documentElement.style.getPropertyValue('--oc-chat-inset-right')).toBe('380px');

  await swipe(on('Chat'), 900);
  expect(openPanels()).toEqual(['Sessions']);
  await swipe(on('Chat'), 900);
  expect(openPanels()).toEqual(['Sessions']);
  await swipe(on('Chat'), -900);
  expect(openPanels()).toEqual([]);

  // No wider for the chat until the finger is up; the panel shows over it.
  const [, workspace] = wholePage.select('aside');
  workspace.children[0].offsetWidth = 380;
  await drag(on('Chat'), -190);
  expect(workspace.style).toMatchObject({ width: '0', overflow: 'visible' });
  expect(workspace.children[0].style.transform).toBe('translateX(50%)');
  await touch(on('Chat'), 'touchend', [[10, 300]]);
  expect(openPanels()).toEqual(['Workspace']);
  await until(() => workspace.style.overflow === '');
  expect(workspace.style.overflow).toBe('');
});

test('a portrait tablet keeps the sessions beside the chat, closed at first, and the workspace over it', async () => {
  await open(PORTRAIT_TABLET);
  expect(openPanels()).toEqual([]);
  await swipe(on('Chat'), 500);
  await page.click('changes');
  expect(openPanels()).toEqual(['Workspace', 'Sessions']);
  await page.click('changes');
  expect(openPanels()).toEqual(['Sessions']);
});

test('panes stay once opened, and a GitHub tab gives way to Changes while there is no repository', async () => {
  await open(PHONE, { github: true });
  await page.click('Workspace button');
  await wholePage.click('Terminal');
  await wholePage.click('PRs');
  const panes = () => wholePage.lines().filter((line) => line.includes('pane'));
  expect(panes()).toEqual(['Changes pane at the list (hidden)', 'Terminal pane (hidden)', 'PRs pane']);

  await settle(() => useGitHubScopeStore.setState({ entriesByDirectory: {} }));
  expect(wholePage.has('PRs')).toBe(false);
  expect(panes()).toEqual(['Changes pane at the list', 'Terminal pane (hidden)', 'PRs pane (hidden)']);
});

test('back closes the page on top, then the drawer under it, then leaves the app to the phone', async () => {
  await open(PHONE);
  await page.click('List');
  await wholePage.click('Fix the bug');
  expect(openPanels()).toEqual([]);

  await page.click('List');
  expect(await settle(() => back())).toBe(true);
  expect(openPanels()).toEqual([]);

  await page.click('Workspace button');
  useUIStore.setState({ isArchivePageOpen: true });
  const press = async () => {
    const taken = await settle(() => back());
    return [taken, useUIStore.getState().isArchivePageOpen, openPanels()];
  };
  expect(await press()).toEqual([true, false, ['Workspace']]);
  expect(await press()).toEqual([true, false, []]);
  expect(await press()).toEqual([false, false, []]);
});

test('Escape closes a drawer, but not from the terminal in it', async () => {
  await open(PHONE);
  await page.click('Workspace button');
  await wholePage.click('Terminal');
  const terminal = wholePage.find('Terminal pane');
  terminal.setAttribute('data-terminal-owner', 'pane');
  await wholePage.press(terminal, 'Escape');
  expect(openPanels()).toEqual(['Workspace']);
  // A field in the drawer that uses the key, as the file search does to clear itself.
  const files = wholePage.find('Files');
  const use = (event: Event) => event.preventDefault();
  files.addEventListener('keydown', use);
  await wholePage.press(files, 'Escape');
  files.removeEventListener('keydown', use);
  expect(openPanels()).toEqual(['Workspace']);
  await wholePage.press('Terminal', 'Escape');
  expect(openPanels()).toEqual([]);
});

test.each<[string, string[], string]>([
  ['pichamber://sessions?filter=attention', ['Sessions'], 'Fix the bug'],
  ['pichamber://status', ['Sessions'], 'Fix the bug'],
  ['pichamber://view/files', ['Workspace'], 'Files pane'],
  ['pichamber://changes/src/app.ts', ['Workspace'], 'Changes pane at src/app.ts'],
  ['pichamber://view/instances', ['Servers'], 'Server list'],
  ['pichamber://settings', ['Settings'], 'Settings at nav'],
  ['pichamber://settings/appearance', ['Settings'], 'Settings at page-content'],
  // An app has no page for these: it is updated by its store.
  ['pichamber://view/update', [], 'Chat'],
  ['pichamber://nowhere', [], 'Chat'],
])('%s opens %p, also when it launched the app', async (url, panels, text) => {
  setGlobal('Capacitor', { isNativePlatform: () => true });
  const early = await mount(<Links ready={false} />);
  await settle();
  openUrl({ url });
  await open(PHONE);
  expect(openPanels()).toEqual([]);
  await early.render(<Links ready />);
  await until(() => wholePage.has(text) && openPanels().length === panels.length);
  expect(openPanels()).toEqual(panels);
  expect(wholePage.has(text)).toBe(true);
});

const resizeTo = ([innerWidth, innerHeight]: number[]) => {
  Object.assign(globalThis, { innerWidth, innerHeight });
  return settle(() => { window.dispatchEvent(new Event('resize')); });
};

test('a page stays on top when the tablet is turned, and Escape closes it alone', async () => {
  setGlobal('Capacitor', { isNativePlatform: () => true });
  const links = await mount(<Links ready={false} />);
  await settle();
  await open(TABLET);
  await links.render(<Links ready />);
  await page.click('changes');
  openUrl({ url: 'pichamber://settings' });
  await until(() => wholePage.has('Settings at nav'));

  await resizeTo(PORTRAIT_TABLET);
  await until(() => wholePage.select('aside').length === 1);
  // Both cover the whole screen, and the later one covers the other.
  expect(wholePage.select('[role=dialog]').map((panel) => panel.getAttribute('aria-label'))).toEqual(['Workspace', 'Settings']);

  await wholePage.press('Settings at nav', 'Escape');
  expect(openPanels()).toEqual(['Workspace', 'Sessions']);
  await wholePage.press('Chat', 'Escape');
  expect(openPanels()).toEqual(['Sessions']);
});

test('folding a tablet shut puts its sidebar away', async () => {
  await open(TABLET);
  expect(openPanels()).toEqual(['Sessions']);
  await resizeTo(PHONE);
  await until(() => wholePage.has('List'));
  expect(openPanels()).toEqual([]);
  expect(useUIStore.getState().isSidebarOpen).toBe(false);
});
