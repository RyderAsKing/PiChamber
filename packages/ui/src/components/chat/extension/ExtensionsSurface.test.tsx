import { mount, settle } from '@/test-kit/page';
import { FakePi } from '@/sync/__tests__/fake-pi';
import { afterEach, beforeEach, expect, test } from 'bun:test';

import { getPiSessionStore } from '@/apps/pi-session-store';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useUIStore } from '@/stores/useUIStore';
import { ExtensionsSurface } from './ExtensionsSurface';

let pi: FakePi;
let page: Awaited<ReturnType<typeof mount>>;
const initial = useUIStore.getState();
const say = (name: string, payload: object) => settle(() => pi.emit(name, 's1', payload as never));

beforeEach(async () => {
  pi = new FakePi();
  getPiSessionStore().clear();
  useUIStore.setState(initial, true);
  useDirectoryStore.setState({ currentDirectory: '/repo' });
  pi.add('s1');
  await getPiSessionStore().start({ directory: '/repo', sessionId: 's1' });
  page = await mount(<ExtensionsSurface sessionId="s1" />);
});
afterEach(async () => {
  await page.unmount();
  pi.dispose();
});

test('says what would show here while there is nothing; a status is not something', async () => {
  await say('extension.status', { key: 'token-speed', text: 'TPS: 54.2 tok/s' });
  expect(page.has('extensions-surface-empty')).toBe(true);
  expect(page.text()).not.toContain('TPS');
});

test('a widget shows its lines in their colours and folds', async () => {
  await say('extension.widget', { key: 'git-status', placement: 'belowEditor', lines: ['\x1b[38;2;255;100;100m3 files changed\x1b[0m', 'Branch: main'] });
  expect(page.text()).toContain('below editor');
  expect(page.find('3 files changed').style.color).toBe('rgb(255, 100, 100)');
  const title = page.select('[aria-expanded=true]')[0]!;
  await page.click(title);
  expect([title.getAttribute('aria-expanded'), page.has('Branch: main')]).toEqual(['false', false]);
});

test('a panel opens, and leaves the rail and comes back', async () => {
  await say('extension.panel', { id: 'crew', panel: { id: 'crew', title: 'Crew', badge: '3 agents, 1 failed', attention: 'warning', blocks: [] } });
  expect(page.has('Warning')).toBe(true);
  expect(page.text()).toContain('3 agents, 1 failed');
  await page.click('Hide from rail');
  expect(useUIStore.getState().contextRailHidden).toHaveLength(1);
  await page.click('Show on rail');
  expect(useUIStore.getState().contextRailHidden).toHaveLength(0);
});
