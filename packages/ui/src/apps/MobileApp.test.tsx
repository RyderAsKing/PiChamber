import { beforeEach, expect, mock, test } from 'bun:test';
import { deferred, mount, setGlobal, settle } from '@/test-kit/page';
import { pass } from '@/test-kit/clock';
import type { ReactNode } from 'react';
import { create } from 'zustand';

import { initialCatalog } from '@/sync/pi-session-catalog';
import { clearLastActiveSession, persistLastActiveSession, readLastActiveSession } from '@/sync/last-session-cache';
import { getRuntimeApiBaseUrl, switchRuntimeEndpoint } from '@/lib/runtime-switch';
import type { ReprobeOutcome } from './mobile/mobileConnectionTypes';
import type { AutoConnectOutcome } from './mobileConnections';

// ---- The phone and the saved server ----------------------------------------

let native: boolean;
let resume: () => void;
/** How the saved server answers when the app checks on it, and how often it was asked. */
let answer: ReprobeOutcome | Promise<ReprobeOutcome> | 'crash';
let probes: number;
let token: Promise<void>;
/** What connecting to the last saved server comes to, and how often that was tried. */
let connect: AutoConnectOutcome;
let connects: number;
/** What the app told the rest of itself: bootstraps, rebinds, resets, reopened sessions. */
let log: string[];
let listing: object | Promise<never>;

const config = create(() => ({
  isConnected: true,
  isInitialized: true,
  connectionPhase: 'connected',
  lastDisconnectReason: null as string | null,
  providers: [{}],
  initializeApp: async () => { log.push('bootstrap'); },
  loadProviders: async () => {},
}));
const session = create(() => ({
  currentSessionId: null as string | null,
  setCurrentSession: (id: string, directory: string) => { log.push(`open ${id} in ${directory}`); },
}));

const through = ({ children }: { children?: ReactNode }) => children;
for (const [module, ...names] of [
  ['@/components/update/MobileAppUpdateToast', 'MobileAppUpdateToast'],
  ['@/components/session/SessionDialogs', 'SessionDialogs'],
  ['@/components/perf/PerfHudHost', 'PerfHudHost'],
  ['@/components/ui/sonner', 'Toaster'],
  ['@/components/worktree/WorktreeCreationToasts', 'WorktreeCreationToasts'],
  ['@/components/chat/NeedsInputAlerts', 'NeedsInputAlerts', 'NeedsInputBadge', 'NotificationOpenSessionBridge'],
  ['@/components/chat/OpenRequestAlerts', 'OpenRequestAlerts'],
  ['@/hooks/useWindowTitle', 'WindowTitleEffect'],
  ['@/hooks/useUpdatePolling', 'DeferredUpdatePolling'],
  ['@/hooks/useRouter', 'useRouter'],
  ['./useAppFontEffects', 'useAppFontEffects'],
  ['./deepLinkNavigation', 'useDeepLinkSource'],
  ['./useMobileFolderFocus', 'useMobileFolderFocus'],
] as string[][]) mock.module(module!, () => Object.fromEntries(names.map((name) => [name, () => null])));
mock.module('@/contexts/RuntimeAPIProvider', () => ({ RuntimeAPIProvider: through }));
mock.module('@/contexts/FireworksContext', () => ({ FireworksProvider: through }));
mock.module('@/sync/pi-session-context', () => ({ PiSessionProvider: through }));
mock.module('./useFontsReady', () => ({ useFontsReady: () => true }));
mock.module('@/components/chat/AgentThinkingLoader', () => ({ AgentThinkingLoader: ({ text }: { text: string }) => <p>{text}</p> }));
mock.module('@/lib/persistence', () => ({ syncDesktopSettings: async () => {}, refreshDesktopSettings: async () => {}, updateDesktopSettings: async () => {} }));
mock.module('@/stores/useConfigStore', () => ({ useConfigStore: config }));
mock.module('@/sync/session-ui-store', () => ({ useSessionUIStore: session }));
const piStore = { getRuntimeGeneration: () => 0 };
mock.module('@/apps/pi-session-store', () => ({ getPiSessionStore: () => piStore }));
mock.module('@/sync/session-catalog-access', () => ({ loadSessionCatalog: async () => listing }));
mock.module('./runtimeEndpointReset', () => ({
  reconnectAppForTransportSwitch: () => { log.push('rebind'); },
  resetAppForRuntimeEndpointChange: () => { log.push('reset'); },
}));
mock.module('./mobileNativeChrome', () => ({
  isCapacitorMobileApp: () => native,
  useNativeMobileChrome: () => {},
  useNativeMobileLifecycle: (onResume: () => void) => { resume = onResume; },
}));
mock.module('./mobileConnections', () => ({
  autoConnectLastInstance: async () => { connects += 1; return connect; },
  getAutoConnectTargetLabel: () => 'Studio',
  restoreColdLaunchCredential: () => token,
  reprobeActiveConnection: async () => {
    probes += 1;
    if (answer === 'crash') throw new Error('no route');
    return answer;
  },
}));
// The three things the app can show once it is past its own screens.
mock.module('./MobileShell', () => ({
  MobileShell: ({ onActiveConnectionDeleted }: { onActiveConnectionDeleted: () => void }) => <button onClick={onActiveConnectionDeleted}>Shell</button>,
}));
mock.module('./AppEffects', () => ({
  SyncAppEffects: ({ embeddedBackgroundWorkEnabled }: { embeddedBackgroundWorkEnabled: boolean }) => embeddedBackgroundWorkEnabled ? null : <p>Sending paused</p>,
}));
mock.module('./MobileConnectionWelcome', () => ({
  MobileConnectionWelcome: ({ notice }: { notice: { kind: string; label: string } | null }) => (
    <p>{`Pick a server${notice ? `: ${notice.kind} ${notice.label}` : ''}`}</p>
  ),
}));
const { MobileApp } = await import('./MobileApp');

const saved = 'https://studio.example';
const element = <MobileApp apis={{} as never} />;
let page: Awaited<ReturnType<typeof mount>>;
const launch = async () => {
  page = await mount(element);
  await settle();
};
/** What the person sees, with "Logo" for the boot logo filling the screen. */
const sees = () => [...(page.select('svg[width=120]').length > 0 ? ['Logo'] : []), ...page.lines()];
const event = (type: string, target: EventTarget = window) => settle(() => target.dispatchEvent(new Event(type)));
const setOnline = (online: boolean) => setGlobal('navigator', { onLine: online });
const setVisible = (visible: boolean) => Object.assign(document, { visibilityState: visible ? 'visible' : 'hidden' });
const comeBack = () => settle(() => { resume(); });
const connected = (isConnected: boolean) => config.setState({ isConnected, connectionPhase: isConnected ? 'connected' : 'connecting' });

const shell = ['Shell'];
const reconnecting = ['Sending paused', 'Reconnecting to Studio…', 'Shell'];
const unreachable = ['Sending paused', "Can't reach Studio", 'Its address may only work on another network. Still retrying in the background.', 'Use another server', 'Retry', 'Shell'];
const nativeError = ['Logo', 'Unable to reach server', 'Could not connect to the saved server. Check that it is running, or pick another server.', 'Use another server'];

beforeEach(() => {
  native = true;
  answer = 'unchanged';
  probes = 0;
  token = Promise.resolve();
  connect = { status: 'no-candidate' };
  connects = 0;
  log = [];
  listing = new Promise<never>(() => {});
  setOnline(true);
  setVisible(true);
  switchRuntimeEndpoint({ apiBaseUrl: saved, runtimeKey: 'studio' });
  clearLastActiveSession('studio');
  config.setState({ isInitialized: true, lastDisconnectReason: null });
  connected(true);
  session.setState({ currentSessionId: null });
});

// ---- Starting ---------------------------------------------------------------

test.each<[string, ReprobeOutcome, AutoConnectOutcome, string[], number]>([
  ['is out of reach', 'unreachable', { status: 'no-candidate' }, reconnecting, 0],
  ['wants a new sign-in', 'needs-login', { status: 'no-candidate' }, ['Pick a server: auth-expired Studio'], 0],
  ['answers', 'unchanged', { status: 'no-candidate' }, ['Logo'], 0],
  ['answers another way', 'switched', { status: 'no-candidate' }, ['Logo'], 0],
  ['is no longer saved', 'no-connection', { status: 'no-candidate' }, ['Pick a server'], 1],
  ['is no longer saved, and the last one is out of reach', 'no-connection', { status: 'unreachable', label: 'Attic' }, ['Pick a server: unreachable Attic'], 1],
  ['is no longer saved, and the last one wants a sign-in', 'no-connection', { status: 'needs-login', label: 'Attic' }, ['Pick a server: auth-expired Attic'], 1],
  ['is no longer saved, and the last one connects', 'no-connection', { status: 'connected' } as AutoConnectOutcome, ['Logo'], 1],
])('starting when the open server %s', async (_, outcome, fallback, expected, tries) => {
  connected(false);
  answer = outcome;
  connect = fallback;
  await launch();
  expect([sees(), probes, connects]).toEqual([expected, 1, tries]);
  expect(getRuntimeApiBaseUrl()).toBe(expected[0]!.startsWith('Pick') ? '' : saved);
});

test.each<[string, AutoConnectOutcome, string]>([
  ['nothing is saved', { status: 'no-candidate' }, 'Pick a server'],
  ['it is out of reach', { status: 'unreachable', label: 'Studio' }, 'Pick a server: unreachable Studio'],
  ['it wants a new sign-in', { status: 'needs-login', label: 'Studio' }, 'Pick a server: auth-expired Studio'],
])('starting with no server open tries the last one, then says why not when %s', async (_, outcome, expected) => {
  switchRuntimeEndpoint({ apiBaseUrl: '', runtimeKey: 'none' });
  connected(false);
  const gate = deferred<AutoConnectOutcome>();
  connect = gate.promise as never;
  await launch();
  expect(sees()).toEqual(['Logo', 'Connecting to device:', 'Studio']);
  await settle(() => gate.resolve(outcome));
  expect(sees()).toEqual([expected]);
  expect(log).toEqual([]);

  connect = outcome;
  await comeBack();
  expect(connects).toBe(2);
});

test('nothing is asked of the server before the saved token is back; a bootstrap that ran without it is repeated', async () => {
  const gate = deferred();
  token = gate.promise;
  connected(false);
  answer = 'switched';
  await launch();
  expect([log, probes]).toEqual([[], 0]);
  await settle(() => gate.resolve());
  expect([log, probes]).toEqual([['bootstrap', 'bootstrap', 'bootstrap'], 1]);
});

test('a slow check holds the logo; a server that answers but never connects gets an error and a way out', async () => {
  connected(false);
  const gate = deferred<ReprobeOutcome>();
  answer = gate.promise;
  await launch();
  await pass(60_000);
  expect(sees()).toEqual(['Logo']);
  await settle(() => gate.resolve('unchanged'));
  await pass(3999);
  expect(sees()).toEqual(['Logo']);
  await pass(1);
  expect(sees()).toEqual(nativeError);
  await page.click('Use another server');
  expect(sees()).toEqual(['Pick a server']);
});

test.each([[true, 4000], [false, 8000]])('while Pi starts the app says so, and an error follows only if it fails (native: %p)', async (isNative, wait) => {
  native = isNative;
  connected(false);
  config.setState({ lastDisconnectReason: 'daemon_starting' });
  await launch();
  await pass(60_000);
  expect(sees()).toEqual(['Logo', 'Starting Pi…']);
  await settle(() => config.setState({ lastDisconnectReason: 'health_check_unhealthy' }));
  await pass(wait - 1);
  expect(sees()).toEqual(['Logo']);
  await pass(1);
  expect(sees()).toContain('Unable to reach server');
  await settle(() => connected(true));
  expect(sees()).toEqual(shell);
});

test('a drop after connecting keeps the app on screen', async () => {
  await launch();
  await settle(() => config.setState({ isConnected: false, connectionPhase: 'reconnecting' }));
  expect(sees()).toEqual(shell);
});

// ---- Losing the server and getting it back ----------------------------------

test('retries wait 1, 2, 4, 8, 15, then 30 seconds, then every minute, until the server is back', async () => {
  connected(false);
  answer = 'unreachable';
  await launch();
  expect(sees()).toEqual(reconnecting);
  for (const [index, wait] of [1, 2, 4, 8, 15, 30, 30, 30, 60, 60].entries()) {
    if (index === 2) answer = 'crash';
    await pass(wait * 1000 - 1);
    expect(probes).toBe(index + 1);
    await pass(1);
    expect(probes).toBe(index + 2);
    expect(sees()).toEqual(unreachable);
  }
  answer = 'unchanged';
  await settle(() => connected(true));
  log = [];
  await pass(60_000);
  expect([sees(), log, getRuntimeApiBaseUrl()]).toEqual([shell, ['bootstrap'], saved]);
  await pass(600_000);
  expect(probes).toBe(12);
});

test.each<[ReprobeOutcome, string]>([
  ['needs-login', 'Pick a server: auth-expired Studio'],
  ['no-connection', 'Pick a server'],
])('a retry that ends in %s goes to the server list, during the retries and after', async (outcome, expected) => {
  for (const wait of [1000, 180_000]) {
    switchRuntimeEndpoint({ apiBaseUrl: saved, runtimeKey: 'studio' });
    answer = 'unreachable';
    await launch();
    await pass(wait - 1000);
    answer = outcome;
    await pass(60_000);
    expect([sees(), getRuntimeApiBaseUrl()]).toEqual([[expected], '']);
    await page.unmount();
  }
});

test('an outage ends when a retry finds another route; one that was overtaken is asked again', async () => {
  answer = 'unreachable';
  await launch();
  answer = 'superseded';
  await pass(1000);
  expect([probes, sees()]).toEqual([2, reconnecting]);
  const gate = deferred<ReprobeOutcome>();
  answer = gate.promise;
  await pass(1000);
  log = [];
  await settle(() => {
    switchRuntimeEndpoint({ apiBaseUrl: 'https://studio.example', runtimeKey: 'studio' });
    gate.resolve('switched');
  });
  expect([sees(), log]).toEqual([shell, ['rebind', 'bootstrap']]);
});

test('starting offline keeps the server and asks once there is a network', async () => {
  setOnline(false);
  await launch();
  expect([probes, sees()]).toEqual([0, reconnecting]);
  setOnline(true);
  await event('online');
  expect([probes, sees()]).toEqual([1, shell]);
});

test('the reason for the server list goes with the next server', async () => {
  answer = 'needs-login';
  await launch();
  expect(sees()).toEqual(['Pick a server: auth-expired Studio']);
  answer = 'unchanged';
  await settle(() => switchRuntimeEndpoint({ apiBaseUrl: saved, runtimeKey: 'studio' }));
  await page.click('Shell');
  expect(sees()).toEqual(['Pick a server']);
});

test('nothing is asked while offline or in the background, and a return asks at once', async () => {
  await launch();
  answer = 'unreachable';
  setOnline(false);
  await comeBack();
  await pass(300_000);
  expect([probes, sees()]).toEqual([1, reconnecting]);
  setOnline(true);
  await event('online');
  expect(probes).toBe(2);
  setVisible(false);
  await event('online');
  await pass(300_000);
  expect(probes).toBe(2);
  setVisible(true);
  await event('visibilitychange', document);
  expect(probes).toBe(3);

  // The same once the paced retries are over.
  await pass(120_000);
  const before = probes;
  setVisible(false);
  await comeBack();
  await event('online');
  await pass(300_000);
  expect(probes).toBe(before);
  setVisible(true);
  await pass(60_000);
  expect(probes).toBe(before + 1);
  await event('online');
  expect(sees()).toEqual(reconnecting);
  await pass(1000);
  expect([probes, sees()]).toEqual([before + 2, unreachable]);
});

test('Retry and coming back ask at once, during the retries and after; Use another server ends them', async () => {
  answer = 'unreachable';
  await launch();
  await pass(1000);
  await page.click('Retry');
  expect(probes).toBe(3);
  await comeBack();
  expect(probes).toBe(4);
  await pass(300_000);
  const before = probes;
  const gate = deferred<ReprobeOutcome>();
  answer = gate.promise;
  await page.click('Retry');
  expect([probes, sees()]).toEqual([before + 1, reconnecting]);
  await event('online');
  await comeBack();
  expect(probes).toBe(before + 1);
  await settle(() => gate.resolve('unreachable'));
  answer = 'unreachable';
  await pass(3000);
  await page.click('Use another server');
  const after = probes;
  await pass(300_000);
  await event('online');
  expect([sees(), probes]).toEqual([['Pick a server'], after]);
});

test('coming back to the app checks the server once, and says so to the live connection at most once a second', async () => {
  await launch();
  let resumed = 0;
  window.addEventListener('pichamber:system-resume', () => { resumed += 1; });
  log = [];
  const gate = deferred<ReprobeOutcome>();
  answer = gate.promise;
  await comeBack();
  await comeBack();
  expect([probes, resumed]).toEqual([2, 1]);
  // The answer counts however often the app came back while it was awaited.
  await settle(() => gate.resolve('unchanged'));
  expect(log).toEqual(['bootstrap']);

  answer = 'unchanged';
  await pass(1000);
  await comeBack();
  expect([probes, resumed, log]).toEqual([3, 2, ['bootstrap', 'bootstrap']]);

  // A new network is given a moment, and a flapping one counts once.
  await event('online');
  await pass(1000);
  await event('online');
  await pass(1499);
  expect(probes).toBe(3);
  await pass(1);
  expect(probes).toBe(4);
});

test.each<[string, () => unknown, string[]]>([
  ['the sign-in expires', () => event('pichamber:auth-expired'), ['Pick a server: auth-expired Studio']],
  ['the open server is deleted', () => page.click('Shell'), ['Pick a server']],
  ['another server is picked', () => settle(() => switchRuntimeEndpoint({ apiBaseUrl: 'https://attic.example', runtimeKey: 'attic' })), shell],
])('an answer that arrives after %s changes nothing', async (_, leave, expected) => {
  persistLastActiveSession('studio', { sessionId: 's1', directory: '/repo' });
  await launch();
  await pass(6000);
  const gate = deferred<ReprobeOutcome>();
  answer = gate.promise;
  await comeBack();
  await leave();
  expect(sees()).toEqual(expected);
  const url = getRuntimeApiBaseUrl();
  log = [];
  await settle(() => gate.resolve('needs-login'));
  expect([sees(), log, getRuntimeApiBaseUrl()]).toEqual([expected, [], url]);
  expect(readLastActiveSession('studio')).toMatchObject({ sessionId: 's1' });
});

test('another route to the same server only rebinds; another server starts over', async () => {
  await launch();
  log = [];
  await settle(() => switchRuntimeEndpoint({ apiBaseUrl: 'https://studio.example', runtimeKey: 'studio' }));
  expect(log).toEqual(['rebind']);
  await settle(() => switchRuntimeEndpoint({ apiBaseUrl: 'https://attic.example', runtimeKey: 'attic' }));
  expect(log).toEqual(['rebind', 'reset', 'bootstrap']);
});

// ---- Reopening the last session ---------------------------------------------

const row = { id: 's1', directory: '/repo' };
const listed = (rows: object[], extra: object = {}) => ({
  stale: false, readyDirectories: new Set(['/repo']),
  catalog: { ...initialCatalog(), byId: new Map(rows.map((entry) => ['s1', entry])) }, ...extra,
});
test.each<[string, object, string[], boolean]>([
  ['is still there', listed([row]), ['open s1 in /repo'], true],
  ['is gone', listed([]), [], false],
  ['is archived', listed([{ ...row, archived: true }]), [], false],
  ['could not be looked up', listed([], { readyDirectories: new Set() }), [], true],
  ['was looked up on another server', listed([], { stale: true }), [], true],
])('the last session is reopened under the logo when it %s', async (_, found, opened, remembered) => {
  persistLastActiveSession('studio', { sessionId: 's1', directory: '/repo' });
  const gate = deferred<never>();
  listing = gate.promise;
  await launch();
  expect(sees()).toEqual(['Logo', 'Shell']);
  await settle(() => gate.resolve(found as never));
  expect([sees(), log.filter((entry) => entry.startsWith('open'))]).toEqual([shell, opened]);
  expect(readLastActiveSession('studio') !== null).toBe(remembered);
});

test('the logo gives way after six seconds, for a session already open, and for good once the server was lost', async () => {
  persistLastActiveSession('studio', { sessionId: 's1', directory: '/repo' });
  await launch();
  await pass(5999);
  expect(sees()).toEqual(['Logo', 'Shell']);
  await pass(1);
  expect(sees()).toEqual(shell);
  await page.unmount();

  session.setState({ currentSessionId: 's2' });
  await launch();
  expect(sees()).toEqual(shell);
  await page.unmount();

  session.setState({ currentSessionId: null });
  connected(false);
  answer = 'unreachable';
  await launch();
  answer = 'unchanged';
  await settle(() => connected(true));
  await event('online');
  expect(sees()).toEqual(shell);
});
