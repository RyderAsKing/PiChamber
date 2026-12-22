import { beforeEach, expect, mock, test } from 'bun:test';
import { deferred, mount, settle } from '@/test-kit/page';
import { create } from 'zustand';

import { piClient } from '@/lib/pi/client';

// Two stores each hold "the current folder": Pi's session store and the
// directory store. AppEffects copies the first into the second, the phone's
// hook copies the second into the first, and both can run in one commit. The
// stores and both effects are real here; only the server's answers are made up.

let feeders = 0;
let viewed: string[];
const notifications = await import('@/sync/notification-store');
mock.module('@/sync/notification-store', () => ({ ...notifications, markSessionViewed: (id: string) => { viewed.push(id); } }));
for (const [module, name] of [
  ['@/hooks/useKeyboardShortcuts', 'useKeyboardShortcuts'],
  ['@/hooks/usePwaManifestSync', 'usePwaManifestSync'],
  ['@/hooks/useQueuedMessageAutoSend', 'useQueuedMessageAutoSend'],
  ['@/hooks/useSessionAutoCleanup', 'useSessionAutoCleanup'],
  ['@/hooks/useWindowControlsOverlayLayout', 'useWindowControlsOverlayLayout'],
  ['@/hooks/useDesktopMenuActions', 'useDesktopMenuActions'],
  ['@/sync/worktree-discovery', 'WorktreeDiscovery'],
] as const) mock.module(module, () => ({ [name]: () => null }));
mock.module('@/sync/pi-session-catalog-feeder', () => ({ PiSessionCatalogFeeder: () => { feeders += 1; return null; } }));
const noop = async () => {};
const config = create(() => ({ isInitialized: true, isConnected: true, providers: [{}], initializeApp: noop, loadProviders: noop, activateDirectory: noop }));
mock.module('@/stores/useConfigStore', () => ({ useConfigStore: config }));
const chat = create(() => ({} as { currentSessionId: string | null; currentSessionDirectory: string | null; newSessionDraft: { open: boolean } | null; closeNewSessionDraft: () => void }));
mock.module('@/sync/session-ui-store', () => ({ useSessionUIStore: chat }));
let moves: string[];
const folder = create<{ currentDirectory: string; setDirectory: (directory: string) => void }>((set) => ({
  currentDirectory: '',
  setDirectory: (directory) => {
    moves.push(directory);
    if (moves.length > 50) throw new Error('The two stores keep swapping folders');
    set({ currentDirectory: directory.replaceAll('\\', '/') });
  },
}));
mock.module('@/stores/useDirectoryStore', () => ({ useDirectoryStore: folder }));

const { getPiSessionStore } = await import('./pi-session-store');
const { SyncAppEffects } = await import('./AppEffects');
const { useMobileFolderFocus } = await import('./useMobileFolderFocus');

/** Session rows the server has for a folder, newest first. */
let rows: string[] | Promise<string[]>;
const server = {
  selectProject: async (directory: string) => ({ directory }),
  listSessions: async ({ directory = '' } = {}) => ({
    sessions: (await rows).map((id) => ({ session: { id, directory }, updatedAt: 1 })),
  }),
  getSession: async (id: string) => ({ session: { id, directory: pi().getState().directory }, lastSequence: 0, messages: [] }),
};
Object.assign(piClient, server);

const pi = () => getPiSessionStore();
/** Puts the store on `directory` as if its stream had connected there. */
const piOn = (directory: string | null) => {
  pi().dispose();
  const inside = pi() as unknown as { stream: unknown; state: object };
  inside.stream = { dispose: () => undefined };
  inside.state = { ...pi().getState(), directory, connection: 'ready', selectedSessionId: null };
};

const Phone = () => {
  useMobileFolderFocus(folder((state) => state.currentDirectory), config((state) => state.isConnected));
  return <SyncAppEffects embeddedBackgroundWorkEnabled={false} />;
};
const openPhone = async ({ on, piIsOn = on }: { on: string; piIsOn?: string | null }) => {
  piOn(piIsOn);
  folder.setState({ currentDirectory: on });
  const page = await mount(<Phone />);
  await settle();
  return page;
};
const choose = (directory: string) => settle(() => folder.getState().setDirectory(directory));
const where = () => ({ pi: pi().getState().directory, folder: folder.getState().currentDirectory, moves });

beforeEach(() => {
  rows = [];
  moves = [];
  feeders = 0;
  viewed = [];
  config.setState({ isConnected: true });
  chat.setState({ currentSessionId: null, currentSessionDirectory: null, newSessionDraft: null, closeNewSessionDraft: () => {} });
});

test('when the two start on different folders, both settle on Pi\'s', async () => {
  await openPhone({ on: '/a', piIsOn: '/b' });
  expect(where()).toEqual({ pi: '/b', folder: '/b', moves: ['/b'] });
});

test('a folder chosen on the phone moves Pi, and one chosen by Pi moves the phone, each once', async () => {
  await openPhone({ on: '/a' });
  await choose('/c');
  expect(where()).toEqual({ pi: '/c', folder: '/c', moves: ['/c'] });

  await settle(() => pi().focusProject('/d', null));
  expect(where()).toEqual({ pi: '/d', folder: '/d', moves: ['/c', '/d'] });
});

test('the phone does not move Pi until it is connected', async () => {
  config.setState({ isConnected: false });
  await openPhone({ on: '/a', piIsOn: null });
  expect(where()).toEqual({ pi: null, folder: '/a', moves: [] });

  await settle(() => config.setState({ isConnected: true }));
  expect(where()).toEqual({ pi: '/a', folder: '/a', moves: [] });
});

test('two spellings of one Windows folder are the same folder', async () => {
  await openPhone({ on: 'C:/repo', piIsOn: 'C:\\repo' });
  expect(moves).toEqual([]);
});

test('a session picked while the folder\'s list is still loading stays picked', async () => {
  const list = deferred<string[]>();
  rows = list.promise;
  await openPhone({ on: '/repo', piIsOn: null });
  expect(pi().getState().focusPending).toBe(true);

  await settle(() => pi().select('picked', '/repo'));
  await settle(() => list.resolve(['newest', 'picked']));

  expect(pi().getState().selectedSessionId).toBe('picked');
  expect(chat.getState()).toMatchObject({ currentSessionId: 'picked', currentSessionDirectory: '/repo' });
});

test.each([
  ['keeps the open chat when it belongs to that folder', { currentSessionId: 'open', currentSessionDirectory: '/repo' }, 'open'],
  ['opens that folder\'s newest chat when the open one is elsewhere', { currentSessionId: 'open', currentSessionDirectory: '/a' }, 'newest'],
  ['leaves a draft on screen', { newSessionDraft: { open: true } }, null],
] as const)('switching folder %s', async (_behaviour, before, after) => {
  await openPhone({ on: '/a' });
  rows = ['newest', 'open'];
  chat.setState(before);
  await choose('/repo');
  expect(where().pi).toBe('/repo');
  expect(chat.getState().currentSessionId).toBe(after);
});

test('sessions are gathered once per app, even with background work off', async () => {
  await openPhone({ on: '/a' });
  expect(feeders).toBe(1);
});

test('the open chat follows Pi, is marked as seen, and clears once no session is left', async () => {
  rows = ['s1'];
  await openPhone({ on: '/a', piIsOn: null });
  expect(chat.getState()).toMatchObject({ currentSessionId: 's1', currentSessionDirectory: '/a' });
  expect(viewed).toEqual(['s1']);

  rows = [];
  await choose('/empty');
  expect(chat.getState()).toMatchObject({ currentSessionId: null, currentSessionDirectory: null });
});

test('a session on show in a mini chat window is marked as seen here', async () => {
  await openPhone({ on: '/a' });
  const window = new BroadcastChannel('pichamber:mini-chat-presence');
  const shown = { type: 'mini-chat-session-presence', sessionId: 's1', directory: '/a' };
  for (const message of [{ ...shown, viewed: false }, { ...shown, type: 'other' }, { ...shown, sessionId: '' }, shown]) window.postMessage(message);
  await settle(20);
  window.close();
  expect(viewed).toEqual(['s1']);
});
