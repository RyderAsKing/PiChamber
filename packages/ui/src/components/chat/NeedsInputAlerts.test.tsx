import { mount, setGlobal, settle } from '@/test-kit/page';
import { page as document } from '@/test-kit/dom';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { FakePi } from '@/sync/__tests__/fake-pi';

/** The toasts on screen, by id. */
const shown = new Map<string, { title: string; description: string; onDismiss: () => void; action: { onClick: () => void } }>();
const toast = {
  warning: (title: string, options: never) => { shown.set((options as { id: string }).id, { title, ...(options as object) } as never); },
  dismiss: (id: string) => { shown.delete(id); },
};
mock.module('@/components/ui', () => ({ toast }));
const { NeedsInputAlerts, NeedsInputBadge } = await import('./NeedsInputAlerts');
const { getPiSessionStore } = await import('@/apps/pi-session-store');
const { registerRuntimeAPIs } = await import('@/contexts/runtimeAPIRegistry');
const { useSessionUIStore } = await import('@/sync/session-ui-store');
const { useUIStore } = await import('@/stores/useUIStore');

const MINUTE = 60_000;
let pi: FakePi;
/** Notifications of the operating system, by tag, and the number on the app's icon. */
let system: Map<string, string>;
let badge: number;
const look = (state: { visible?: boolean; focused?: boolean } = {}) => {
  setGlobal('document', Object.assign(document, { visibilityState: state.visible === false ? 'hidden' : 'visible', hasFocus: () => state.focused !== false }));
};

beforeEach(async () => {
  pi = new FakePi();
  system = new Map();
  shown.clear();
  look();
  useUIStore.setState({ notificationMode: 'hidden-only', nativeNotificationsEnabled: true, notifyOnInputNeeded: true });
  registerRuntimeAPIs({ notifications: {
    notify: async ({ tag, title, body }: { tag: string; title: string; body: string }) => { system.set(tag, `${title}: ${body}`); return true; },
    close: async (tag: string) => { system.delete(tag); },
    setAttentionCount: (count: number) => { badge = count; },
  } } as never);
  pi.add('open');
  pi.add('s1', { title: 'Deploy pipeline' });
  getPiSessionStore().clear();
  await getPiSessionStore().start({ directory: '/repo', sessionId: 'open' });
  useSessionUIStore.getState().setCurrentSession('open', '/repo');
  await mount(<><NeedsInputAlerts /><NeedsInputBadge /></>);
});
afterEach(() => { registerRuntimeAPIs(null); pi.dispose(); });

const ask = (id = 's1', { age = 0, ...fields }: { age?: number; [field: string]: unknown } = {}) =>
  settle(() => pi.emit('session.input', id, { pending: { count: 1, kind: 'input', since: Date.now() - age }, ...fields }));
const toasts = () => [...shown.values()].map((entry) => `${entry.title}: ${entry.description}`);
const message = 'Input needed: Deploy pipeline';

test.each<[string, Parameters<typeof look>[0], 'always' | 'hidden-only', session: string, age: number, toast: boolean, system: boolean]>([
  ['in the session on screen', {}, 'always', 'open', 0, false, false],
  ['in another session', {}, 'hidden-only', 's1', 0, true, false],
  ['in another session, always notified', {}, 'always', 's1', 0, true, true],
  ['while the app is hidden', { visible: false }, 'hidden-only', 's1', 0, true, true],
  ['while another window has focus', { focused: false }, 'hidden-only', 'open', 0, true, true],
  ['ten minutes ago, told again after a reconnect', { visible: false }, 'hidden-only', 's1', 10 * MINUTE + 1_000, false, false],
  ['nine minutes ago', { visible: false }, 'hidden-only', 's1', 9 * MINUTE, true, true],
  ['by a server whose clock runs ahead', { visible: false }, 'hidden-only', 's1', -5 * MINUTE, true, true],
])('a question %s', async (_, state, notificationMode, id, age, asToast, asSystem) => {
  look(state);
  useUIStore.setState({ notificationMode });
  await ask(id, { age });
  expect([shown.size, system.size]).toEqual([Number(asToast), Number(asSystem)]);
  expect(badge).toBe(1);
});

test('how old a question is goes by the server clock', async () => {
  const hourBehind = Date.now() - 60 * MINUTE;
  await settle(() => pi.emit('session.input', 's1', { pending: { count: 1, kind: 'approval', since: hourBehind }, serverNow: hourBehind + 1_000 }));
  expect(toasts()).toEqual(['Approval needed: Deploy pipeline']);
});

test.each<[string, () => unknown]>([
  ['it is answered', () => pi.emit('session.input', 's1', { pending: null })],
  ['its session is opened', () => useSessionUIStore.getState().setCurrentSession('s1', '/repo')],
  ['the toast says so', () => [...shown.values()][0]!.action.onClick()],
  ['a list read later knows it was answered', () => {
    pi.sessions.get('s1')!.row = { inputState: { pending: null, sequence: 100 } };
    return getPiSessionStore().refreshDirectoryCatalog('/repo');
  }],
])('both alerts go once %s', async (_, happen) => {
  look({ visible: false });
  await ask();
  expect([toasts(), [...system.values()]]).toEqual([[message], [message]]);
  await settle(happen);
  await settle();
  expect([shown.size, system.size]).toEqual([0, 0]);
});

test('a toast follows its session\'s title, until it is closed', async () => {
  const rename = (title: string) => settle(() => pi.emit('session.updated', 's1', { title }));
  await ask();
  const { onDismiss } = [...shown.values()][0]!;
  await rename('Fix login');
  expect(toasts()).toEqual(['Input needed: Fix login']);

  // Answered and asked again: the first toast closing late does not forget the second.
  await settle(() => pi.emit('session.input', 's1', { pending: null }));
  await ask();
  onDismiss();
  await rename('Fix logout');
  expect(toasts()).toEqual(['Input needed: Fix logout']);
  [...shown.values()][0]!.onDismiss();
  shown.clear();
  await rename('Ship it');
  expect(toasts()).toEqual([]);
});
