import { mount, settle, until, wholePage } from '@/test-kit/page';
import { FakePi } from '@/sync/__tests__/fake-pi';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { getPiSessionStore } from '@/apps/pi-session-store';
import type { RuntimeAPIs } from '@/lib/api/types';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useUIStore } from '@/stores/useUIStore';
import { useInputStore } from '@/sync/input-store';
import { useSessionUIStore } from '@/sync/session-ui-store';
import type { MessageFromHost } from './vscodeHost';

mock.module('@/components/auth/SessionAuthGate', () => ({ SessionAuthGate: ({ children }: React.PropsWithChildren) => children }));
mock.module('@/components/chat/ChatContainer', () => ({ ChatContainer: () => 'Chat' }));
mock.module('@/components/layout/ContextPanel', () => ({ ContextPanel: () => 'Panel' }));
mock.module('@/components/views/SettingsView', () => ({ SettingsView: () => 'Settings' }));

const { VSCodeApp } = await import('./VSCodeApp');

let pi: FakePi;
let page: Awaited<ReturnType<typeof mount>>;
const toHost: unknown[] = [];
const open = async (view: 'chat' | 'settings') => {
  page = await mount(<VSCodeApp apis={{} as RuntimeAPIs} view={{ view, directory: '/repo' }} />);
  await settle(20);
};
const say = (data: MessageFromHost, origin = window.location.origin) =>
  settle(() => { window.dispatchEvent(Object.assign(new Event('message'), { data, origin })); });
const chat = () => useSessionUIStore.getState();

window.acquireVsCodeApi = () => ({ postMessage: (message) => { toHost.push(message); } });

beforeEach(() => {
  toHost.length = 0;
  pi = new FakePi();
  getPiSessionStore().clear();
  pi.add('s1', { title: 'Here', directory: '/repo' });
  pi.add('s2', { title: 'Elsewhere', directory: '/other' });
  useProjectsStore.setState({ projects: [{ id: 'r', path: '/repo' }, { id: 'o', path: '/other' }], activeProjectId: 'r' });
});
afterEach(async () => {
  await page.unmount();
  pi.dispose();
});

test('starts with a new session in the workspace folder and does what the extension asks', async () => {
  await open('chat');
  await until(() => chat().newSessionDraft.open);
  expect(page.lines()).toContain('Chat');
  expect([chat().newSessionDraft.directoryOverride, toHost.at(-1)]).toEqual(['/repo', { type: 'ready' }]);

  await say({ type: 'addToChat', text: '@a.ts' });
  expect(useInputStore.getState().pendingInputText).toBe('@a.ts');

  await settle(() => chat().setCurrentSession('s1', '/repo'));
  expect(chat().currentSessionId).toBe('s1');
  await say({ type: 'newSession' }, 'null');
  expect(chat().currentSessionId).toBe('s1');
  await say({ type: 'newSession' });
  expect([chat().currentSessionId, chat().newSessionDraft.open]).toEqual([null, true]);
});

test('lists the sessions of the workspace folder', async () => {
  pi.add('s3', { title: 'Here too', directory: '/repo', createdAt: 50, updatedAt: 50 });
  useUIStore.setState({ isSidebarOpen: true });
  await open('chat');
  await getPiSessionStore().refreshAllDirectoryCatalogs(['/repo', '/other']);
  await until(() => page.has('Here'));
  expect(page.has('Elsewhere')).toBe(false);
  await page.click('Here');
  expect(chat().currentSessionId).toBe('s1');

  // Alt+Down/Up steps only across this workspace's sessions (never /other's s2).
  await wholePage.press(document.body as never, 'ArrowDown', { code: 'ArrowDown', altKey: true });
  expect(chat().currentSessionId).toBe('s3');
  await wholePage.press(document.body as never, 'ArrowDown', { code: 'ArrowDown', altKey: true });
  expect(chat().currentSessionId).toBe('s1');
  await wholePage.press(document.body as never, 'ArrowUp', { code: 'ArrowUp', altKey: true });
  expect(chat().currentSessionId).toBe('s3');
  await page.click('Here');
  expect(chat().currentSessionId).toBe('s1');

  const isPanelOpen = () => useUIStore.getState().contextPanelByDirectory['/repo'].isOpen;
  const width = window.innerWidth;
  await settle(() => useUIStore.getState().openContextSurface('/repo', 'context'));
  await say({ type: 'newSession' });
  expect(isPanelOpen()).toBe(true);
  await settle(() => { Object.assign(window, { innerWidth: 400 }); window.dispatchEvent(new Event('resize')); });
  await settle(40);
  await settle(() => useUIStore.getState().openContextSurface('/repo', 'context'));
  expect(isPanelOpen()).toBe(true);
  await say({ type: 'newSession' });
  expect(isPanelOpen()).toBe(false);
  Object.assign(window, { innerWidth: width });
});

test('shows the settings page the extension asks for', async () => {
  await open('settings');
  expect(page.text()).toBe('Settings');
  await say({ type: 'showSettingsPage', page: 'providers' });
  expect(useUIStore.getState().settingsPage).toBe('providers');

  // Settings tab does not hijack Alt+Down to switch chat sessions.
  chat().setCurrentSession('s1', '/repo');
  await getPiSessionStore().refreshAllDirectoryCatalogs(['/repo', '/other']);
  await wholePage.press(document.body as never, 'ArrowDown', { code: 'ArrowDown', altKey: true });
  expect(chat().currentSessionId).toBe('s1');

  await settle(() => { window.dispatchEvent(new CustomEvent('pichamber:settings-synced', { detail: {} })); });
  expect(toHost.at(-1)).toEqual({ type: 'settingsChanged' });
});
