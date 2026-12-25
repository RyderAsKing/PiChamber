import { mount, settle, wholePage } from '@/test-kit/page';
import { pass } from '@/test-kit/clock';
import { FakePi } from '@/sync/__tests__/fake-pi';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { getPiSessionStore } from '@/apps/pi-session-store';
import type { RuntimeAPIs } from '@/lib/api/types';
import { useConfigStore } from '@/stores/useConfigStore';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useUIStore } from '@/stores/useUIStore';
import { useSessionUIStore } from '@/sync/session-ui-store';

mock.module('@/components/mini-chat/MiniChatLayout', () => ({
  MiniChatLayout: ({ unavailable }: { unavailable: boolean }) => (unavailable ? 'Session unavailable' : 'Chat'),
}));
const { ElectronMiniChatApp } = await import('./ElectronMiniChatApp');

const initial = [useUIStore, useSessionUIStore, useConfigStore, useDirectoryStore].map((store) => [store, store.getState()] as const);
let pi: FakePi;
let page: Awaited<ReturnType<typeof mount>>;
const open = async (query: string) => {
  window.location.search = `?${query}`;
  document.body.insertAdjacentHTML('beforeend', '<div id="initial-loading"></div>');
  page = await mount(<ElectronMiniChatApp apis={{} as RuntimeAPIs} />);
  await settle(20);
};
const chat = () => useSessionUIStore.getState();

beforeEach(() => {
  pi = new FakePi();
  getPiSessionStore().clear();
  for (const [store, state] of initial) (store.setState as (next: unknown, replace: true) => void)(state, true);
  pi.add('s1', { directory: '/repo' });
  pi.add('s2', { directory: '/other' });
});
afterEach(async () => {
  await page.unmount();
  pi.dispose();
  document.getElementById('initial-loading')?.remove();
  window.location.search = '';
});

test('opens the session it was made for, and another one a notification asks for', async () => {
  await open('mode=session&sessionId=s1&directory=%2Frepo');
  expect([chat().currentSessionId, useDirectoryStore.getState().currentDirectory]).toEqual(['s1', '/repo']);
  await settle(450);
  expect(document.getElementById('initial-loading')).toBeNull();
  await settle(() => window.dispatchEvent(new CustomEvent('pichamber:open-session', { detail: { sessionId: 's2', directory: '/other' } })));
  await settle(20);
  expect([chat().currentSessionId, useDirectoryStore.getState().currentDirectory]).toEqual(['s2', '/other']);
  await pass(5_000);
  expect(page.text()).toContain('Chat');
});

test('says when its session cannot be found', async () => {
  await open('mode=session&sessionId=gone&directory=%2Frepo');
  expect(page.text()).toContain('Chat');
  await pass(5_000);
  expect(page.text()).toContain('Session unavailable');
});

test('opens a draft in its folder, and follows the draft to another one', async () => {
  await open('mode=draft&directory=%2Frepo');
  expect(chat().newSessionDraft).toMatchObject({ open: true, directoryOverride: '/repo' });
  await settle(() => chat().openNewSessionDraft({ selectedProjectId: null, directoryOverride: '/other' }));
  expect(useDirectoryStore.getState().currentDirectory).toBe('/other');
  const { id } = chat().newSessionDraft;
  await wholePage.press(document.body as never, 'n', { code: 'KeyN', ctrlKey: true });
  expect(chat().newSessionDraft).toMatchObject({ open: true, directoryOverride: '/other' });
  expect(chat().newSessionDraft.id).not.toBe(id);
});
