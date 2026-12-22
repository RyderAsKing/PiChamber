import { beforeEach, expect, mock, test } from 'bun:test';
import { deferred, mount, mountHook, setGlobal, settle, until, wholePage } from '@/test-kit/page';
import { pass, pendingWaits } from '@/test-kit/clock';

import { buildPairingConnectionPayload, encodePairingConnectionPayload } from '@/lib/connectionPayload';
import { getRuntimeBearerTokenSync, setRuntimeBearerToken } from '@/lib/runtime-auth';

// Saved servers on the phone, from the hook the screens use down to the
// requests sent. Made up here: the servers, the relay, and the phone's keystore.

type Server = {
  /** What /health says the server is called. */
  id?: string;
  up: boolean;
  password?: string;
  /** What a right password gives besides a cookie. */
  issues?: string;
  tokens: string[];
  cookie?: boolean;
  /** How a session check that names no valid credential is refused. */
  refusal: number;
  /** Holds back answers to this path until released. */
  hold?: { path: string; until: Promise<unknown> };
  candidates?: object[];
};
let servers: Record<string, Server>;
let sent: Array<{ to: string; token?: string; body?: Record<string, unknown> }>;
let tunnels: { opened: number; closed: number };
const server = (url: string, about: Partial<Server> = {}) => {
  servers[url] = { up: true, tokens: [], refusal: 401, ...about };
  return servers[url]!;
};
const ask = async (url: string, path: string, init: { method?: string; headers?: HeadersInit; body?: unknown } = {}) => {
  const token = new Headers(init.headers).get('authorization')?.replace('Bearer ', '');
  const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
  if (path !== '/auth/url-token') sent.push({ to: url + path, ...(token && { token }), ...(body && { body }) });
  const at = servers[url];
  if (at?.hold?.path === path) await at.hold.until;
  if (!at?.up) throw new Error('no route');
  if (path === '/health') return Response.json({ ok: true, serverId: at.id });
  if (path === '/auth/session' && init.method === 'POST') {
    return body.password === at.password ? Response.json({ authenticated: true, clientToken: at.issues }) : new Response(null, { status: 401 });
  }
  if (path === '/auth/session') {
    if (token ? at.tokens.includes(token) : at.cookie) return Response.json({ authenticated: true, scope: token ? 'client' : 'session' });
    if (!at.password && at.tokens.length === 0) return Response.json({ authenticated: false, disabled: true });
    return Response.json({ authenticated: false }, { status: at.refusal });
  }
  if (path === '/api/client-auth/pairing/redeem') {
    return body.secret === 'one-time' ? Response.json({ clientToken: 'paired', server: { label: 'Studio' } }) : new Response(null, { status: 403 });
  }
  if (path === '/api/client-auth/connection/candidates') return Response.json({ serverId: at.id, candidates: at.candidates });
  return new Response(null, { status: 404 });
};
const split = (url: string) => {
  const { origin, pathname } = new URL(url);
  return [origin, pathname] as const;
};
globalThis.fetch = ((url: RequestInfo | URL, init?: RequestInit) => ask(...split(String(url)), init)) as typeof fetch;
mock.module('@/lib/relay/tunnel-client', () => ({
  createRelayTunnelClient: ({ serverId }: { serverId: string }) => {
    tunnels.opened += 1;
    let open = true;
    return {
      fetch: (path: string, init?: RequestInit) => ask(`relay:${serverId}`, path, init),
      close: () => { if (open) tunnels.closed += 1; open = false; },
    };
  },
}));

let native: boolean;
const platform = await import('@/lib/platform');
mock.module('@/lib/platform', () => ({ ...platform, isCapacitorApp: () => native }));
/** Whether the phone's own HTTP answers; the page's fetch is the fallback. */
let nativeHttp: 'answers' | 'hangs';
let nativeTimeouts: number[];
const capacitor = await import('@capacitor/core');
mock.module('@capacitor/core', () => ({
  ...capacitor,
  Capacitor: { getPlatform: () => (native ? 'android' : 'web'), isNativePlatform: () => native },
  CapacitorHttp: {
    request: async ({ url, method, headers, data, connectTimeout, readTimeout }: Record<string, never>) => {
      nativeTimeouts.push(connectTimeout, readTimeout);
      if (nativeHttp === 'hangs') return new Promise(() => {});
      const response = await ask(...split(url), { method, headers, body: data });
      return { status: response.status, headers: {}, data: await response.text() };
    },
  },
}));
let keystore: Map<string, string>;
let keystoreState: 'ok' | 'hangs' | { code?: string; message: string };
let keystoreReads: number;
const inKeystore = async <T,>(work: () => T): Promise<T> => {
  if (keystoreState === 'hangs') return new Promise<T>(() => {});
  if (keystoreState !== 'ok') throw keystoreState;
  return work();
};
mock.module('@aparajita/capacitor-secure-storage', () => ({
  SecureStorage: {
    internalGetItem: ({ prefixedKey }: { prefixedKey: string }) => {
      keystoreReads += 1;
      return inKeystore(() => ({ data: keystore.get(prefixedKey) ?? null }));
    },
    internalSetItem: ({ prefixedKey, data }: { prefixedKey: string; data: string }) => inKeystore(() => { keystore.set(prefixedKey, data); }),
    internalRemoveItem: ({ prefixedKey }: { prefixedKey: string }) => inKeystore(() => ({ success: keystore.delete(prefixedKey) })),
  },
}));

const { getRuntimeApiBaseUrl, switchRuntimeEndpoint } = await import('@/lib/runtime-switch');
const { getActiveRelayDescriptor } = await import('@/lib/relay/runtime-tunnel');
const { __resetMobileProbeStateForTests: relaunch, autoConnectLastInstance, reprobeActiveConnection, restoreColdLaunchCredential } =
  await import('./mobile/mobileConnectionTransport');
const { loadMobileConnections, secureTokenKeyOf } = await import('./mobile/mobileConnectionStorage');
const { getMobileDeviceId, MOBILE_CONNECTIONS_STORAGE_KEY } = await import('./mobile/mobileConnectionTypes');
const { useMobileServers } = await import('./mobile/useMobileServers');
const { setMobileConnectionUncertain } = await import('./mobile/mobileRecoveryStatus');
const { MobileServersManager } = await import('./MobileServersManager');
const { MobileConnectionWelcome } = await import('./MobileConnectionWelcome');

const home = 'http://192.168.1.10:2606';
const away = 'https://studio.example';
const relay = { relayUrl: 'wss://relay.example/tunnel', serverId: 'srv', hostEncPubJwk: { kty: 'EC', crv: 'P-256', x: 'eHhY', y: 'eVlZ' } } as const;
const direct = (url: string) => ({ kind: 'direct' as const, url });
const viaRelay = { kind: 'relay' as const, relay };
type Row = NonNullable<Awaited<ReturnType<typeof loadMobileConnections>>[number]>;
const row = (about: Partial<Row> = {}): Row => ({ id: 'studio', label: 'Studio', candidates: [direct(home)], lastUsedAt: 1, ...about });
const store = (...rows: unknown[]) => localStorage.setItem(MOBILE_CONNECTIONS_STORAGE_KEY, JSON.stringify(rows));
const stored = () => JSON.parse(localStorage.getItem(MOBILE_CONNECTIONS_STORAGE_KEY) ?? '[]') as Array<Row & Record<string, unknown>>;
/** Saves a row and opens the app on it at `url`, with its token in use. */
const openOn = (saved: Row, url = home, token = saved.clientToken) => {
  store(saved);
  switchRuntimeEndpoint({ apiBaseUrl: url, runtimeKey: secureTokenKeyOf(saved), clientToken: token, relay: url.startsWith('relay') ? relay : null });
  tunnels = { opened: tunnels.opened, closed: 0 };
  sent = [];
};
const leave = () => switchRuntimeEndpoint({ apiBaseUrl: '', runtimeKey: 'mobile-disconnected' });
/** Starts work that waits on something the test holds back. */
const begin = async <T,>(work: () => Promise<T>) => {
  const started: { done?: Promise<T> } = {};
  await settle(() => { started.done = work(); });
  return { done: () => settle(() => started.done) };
};
/** Where the app is connected, and with which token. */
const on = () => [getActiveRelayDescriptor() ? 'relay' : getRuntimeApiBaseUrl(), getRuntimeBearerTokenSync() || null];
const nowhere = ['', null];

let connected: number;
let dropped: number;
const open = async () => {
  const hook = await mountHook(useMobileServers, {
    onConnected: () => { connected += 1; },
    onActiveConnectionDeleted: () => { dropped += 1; },
  });
  await settle();
  const conn = () => hook.current.conn;
  return {
    hook,
    connect: (input: Parameters<ReturnType<typeof conn>['connect']>[0]) => settle(() => conn().connect(input)),
    pair: (candidates: object[] = [{ type: 'lan', url: home, priority: 10 }], secret = 'one-time') =>
      settle(() => conn().redeemPairingConnection(buildPairingConnectionPayload({ pairingId: 'pair_1', secret, candidates } as never))),
    unlock: (password: string) => settle(() => conn().submitPassword(password)),
    asks: () => conn().pendingConnection?.label ?? null,
    error: () => conn().error,
    rows: () => hook.current.items.map(({ label, status, activeRoute }) => [label, status, activeRoute?.kind ?? null]),
  };
};

beforeEach(() => {
  servers = {};
  native = false;
  nativeHttp = 'answers';
  nativeTimeouts = [];
  keystore = new Map();
  keystoreState = 'ok';
  keystoreReads = 0;
  connected = 0;
  dropped = 0;
  localStorage.clear();
  leave();
  relaunch();
  sent = [];
  tunnels = { opened: 0, closed: 0 };
});

// ---- Connecting to a server ---------------------------------------------------

test.each<[string, Partial<Server>, object, unknown[]]>([
  ['a server without a password', {}, {}, [home, null]],
  ['a valid access token', { tokens: ['good'] }, { clientToken: ' good ' }, [home, 'good']],
  ['a saved cookie', { password: 'pw', cookie: true }, {}, [home, null]],
])('connects with %s, saves the server, and remembers which one it is', async (_, about, input, expected) => {
  server(home, { id: 'srv', ...about });
  const app = await open();
  await app.connect({ url: '192.168.1.10:2606/', label: ' Studio ', ...input });
  expect([app.error(), app.asks(), on(), connected]).toEqual([null, null, expected, 1]);
  expect(stored()).toMatchObject([{ label: 'Studio', candidates: [direct(home)], pinnedServerId: 'srv' }]);
  expect(app.rows()).toEqual([['Studio', 'connected', 'lan']]);
});

test.each<[string, Partial<Server> | null, object, string | null, string | null]>([
  ['nothing answers', null, { url: home }, 'Could not reach that PiChamber server.', null],
  ['no address was given', null, { url: ' ' }, 'Enter a server URL.', null],
  ['the address makes no sense', null, { url: 'http://[' }, 'Enter a server URL.', null],
  ['it wants a password', { password: 'pw' }, { url: home }, null, '192.168.1.10:2606'],
  ['it says so without an error code', { password: 'pw', refusal: 200 }, { url: home }, null, '192.168.1.10:2606'],
  ['it refuses the token', { tokens: ['good'] }, { url: home, clientToken: 'bad', label: 'Studio' }, null, 'Studio'],
  ['it breaks', { password: 'pw', refusal: 503 }, { url: home }, 'Could not reach that PiChamber server.', null],
])('stays where it was when %s', async (_, about, input, error, asks) => {
  if (about) server(home, about);
  const app = await open();
  await app.connect(input);
  expect([app.error(), app.asks(), on(), connected]).toEqual([error, asks, nowhere, 0]);
  expect(app.hook.current.conn.isBusy).toBe(false);
});

test('a different server at a known address never sees the token, the password, or the pairing secret', async () => {
  server(home, { id: 'stranger', password: 'pw' });
  store(row({ pinnedServerId: 'srv', clientToken: 'good' }));
  const app = await open();
  await settle(() => app.hook.current.connectServer('studio'));
  expect(app.error()).toBe('That address belongs to a different server. Check the address or re-pair.');
  await app.pair();
  expect(app.error()).toBe('Could not reach that PiChamber server.');

  servers[home]!.id = 'srv';
  await app.connect({ id: 'studio', url: home });
  expect(app.asks()).toBe('Studio');
  servers[home]!.id = 'stranger';
  sent = [];
  await app.unlock('pw');
  expect(sent).toEqual([{ to: `${home}/health` }]);
  expect(on()).toEqual(nowhere);
});

test('the right password connects and is not asked for again; a wrong one says so', async () => {
  const studio = server(home, { id: 'srv', password: 'pw', issues: 'issued' });
  native = true;
  const app = await open();
  await app.connect({ url: home, label: 'Studio' });
  expect(app.rows()).toEqual([['Studio', 'unknown', null]]);
  await app.unlock('nope');
  expect([app.error(), app.asks(), on()]).toEqual(['Could not unlock that server. Check the password.', 'Studio', nowhere]);
  await app.unlock('pw');
  expect([app.error(), app.asks(), on(), connected]).toEqual([null, null, [home, 'issued'], 1]);
  expect(sent.at(-1)?.body).toMatchObject({ password: 'pw', issueClientToken: true, clientKind: 'mobile', dedupeKey: `mobile:${getMobileDeviceId()}`, devicePlatform: 'android' });
  // The token is in the phone's keystore, and nowhere readable.
  expect([...keystore.values()]).toEqual(['issued']);
  expect(JSON.stringify(stored())).not.toContain('issued');
  expect(stored()).toMatchObject([{ hasToken: true, pinnedServerId: 'srv' }]);

  studio.tokens = ['issued'];
  leave();
  relaunch();
  await settle(() => app.hook.current.connectServer(stored()[0]!.id));
  expect(on()).toEqual([home, 'issued']);
});

test.each([[false, [home, null], null], [true, nowhere, 'This server needs a password or client token.']] as const)(
  'a server that gives only a cookie works in a browser and not on the phone (phone: %p)', async (isNative, expected, error) => {
    native = isNative;
    server(home, { password: 'pw' });
    const app = await open();
    await app.connect({ url: home });
    await app.unlock('pw');
    expect([on(), app.error()]).toEqual([expected, error]);
  });

test('giving up on a password while it is checked leaves nothing behind', async () => {
  const gate = deferred();
  server(home, { password: 'pw', issues: 'issued' });
  const app = await open();
  await app.connect({ url: home });
  servers[home]!.hold = { path: '/auth/session', until: gate.promise };
  const unlocking = await begin(() => app.hook.current.conn.submitPassword('pw'));
  expect(app.hook.current.conn.isPasswordBusy).toBe(true);
  await settle(() => app.hook.current.conn.cancelPassword());
  gate.resolve();
  await unlocking.done();
  expect([on(), connected, app.asks(), app.hook.current.conn.isBusy]).toEqual([nowhere, 0, null, false]);
  expect(stored()[0]?.clientToken).toBeUndefined();
});

// ---- Pairing ------------------------------------------------------------------

test('a pairing link connects, best address first, and keeps the token in the keystore', async () => {
  native = true;
  server(home, { id: 'srv' });
  const app = await open();
  await app.pair([{ type: 'relay', relayUrl: relay.relayUrl, serverId: 'srv', hostEncPubJwk: relay.hostEncPubJwk, priority: 30 }, { type: 'lan', url: home, priority: 10 }]);
  expect([on(), connected, tunnels.opened]).toEqual([[home, 'paired'], 1, 0]);
  expect(stored()).toMatchObject([{ label: 'Studio', candidates: [direct(home), viaRelay], hasToken: true, pinnedServerId: 'srv' }]);
  expect([...keystore.values()]).toEqual(['paired']);
});

test('away from home it pairs through the relay, on one tunnel', async () => {
  server('relay:srv');
  const app = await open();
  await app.pair([{ type: 'lan', url: home }, { type: 'relay', relayUrl: relay.relayUrl, serverId: 'srv', hostEncPubJwk: relay.hostEncPubJwk }]);
  expect([on(), connected, tunnels]).toEqual([['relay', 'paired'], 1, { opened: 1, closed: 0 }]);
  expect(app.rows()).toEqual([['Studio', 'connected', 'relay']]);
});

test.each<[string, () => void, string]>([
  ['the link was used before', () => {}, 'wrong'],
  ['the keystore cannot save the token', () => { keystoreState = { message: 'busy' }; }, 'one-time'],
])('pairing saves nothing when %s', async (_, arrange, secret) => {
  native = true;
  server('relay:srv');
  arrange();
  const app = await open();
  await app.pair([{ type: 'relay', relayUrl: relay.relayUrl, serverId: 'srv', hostEncPubJwk: relay.hostEncPubJwk }], secret);
  expect([app.error(), on(), stored(), tunnels]).toEqual(['This server needs a password or client token.', nowhere, [], { opened: 1, closed: 1 }]);
});

// ---- The saved list -----------------------------------------------------------

test('editing keeps the other ways to reach a server and its token; a new address forgets which server it was', async () => {
  native = true;
  store(row({ candidates: [direct(home), direct(away)], hasToken: true, pinnedServerId: 'srv' }));
  keystore.set(`pichamber.mobile.token.${encodeURIComponent(home)}`, 'good');
  const app = await open();
  await settle(() => app.hook.current.conn.saveConnection({ id: 'studio', url: home, label: 'Den' }));
  expect(stored()).toMatchObject([{ id: 'studio', label: 'Den', candidates: [direct(home), direct(away)], pinnedServerId: 'srv' }]);

  const moved = 'http://192.168.1.99:2606';
  await settle(() => app.hook.current.conn.saveConnection({ id: 'studio', url: moved }));
  expect(stored()).toMatchObject([{ id: 'studio', candidates: [direct(moved), direct(away)], hasToken: true }]);
  expect(stored()[0]?.pinnedServerId).toBeUndefined();
  expect(keystore.get(`pichamber.mobile.token.${encodeURIComponent(moved)}`)).toBe('good');

  await settle(() => app.hook.current.conn.saveConnection({ id: 'studio', url: '' }));
  expect(stored()[0]?.candidates).toEqual([direct(away)]);
});

test('removing the open server or the last one leaves the app; removing another does not', async () => {
  native = true;
  const app = await open();
  for (const url of [home, away, 'http://10.0.0.5:1']) {
    server(url, { tokens: ['good'] });
    await app.connect({ url, clientToken: 'good', label: url });
  }
  const id = (url: string) => stored().find(({ label }) => label === url)!.id;
  await settle(() => app.hook.current.removeServer(id(home)));
  expect([dropped, keystore.size]).toEqual([0, 2]);
  await settle(() => app.hook.current.removeServer(id('http://10.0.0.5:1')));
  expect(dropped).toBe(1);
  leave();
  await settle(() => app.hook.current.removeServer(id(away)));
  expect([dropped, keystore.size, stored()]).toEqual([2, 0, []]);
  await settle(() => app.hook.current.removeServer('gone'));
  expect(dropped).toBe(2);
});

test('a server reached another way joins its saved row, and a different relay server gets its own', async () => {
  server('relay:srv');
  server('relay:cabin');
  const app = await open();
  await app.connect({ candidates: [viaRelay], label: 'Studio' });
  await app.connect({ candidates: [direct(away), viaRelay], label: 'Den' });
  await app.connect({ candidates: [{ kind: 'relay', relay: { ...relay, serverId: 'cabin' } }], label: 'Cabin' });
  expect(stored().map(({ label }) => label).sort()).toEqual(['Cabin', 'Den']);
  expect(app.rows()).toContainEqual(['Cabin', 'connected', 'relay']);
  await settle(() => setMobileConnectionUncertain(true));
  expect(app.rows()).toContainEqual(['Cabin', 'offline', null]);
  await settle(() => setMobileConnectionUncertain(false));
});

test('two taps on one server ask it once, and its row says it is being checked', async () => {
  const gate = deferred();
  server(home, { hold: { path: '/health', until: gate.promise } });
  store(row());
  const app = await open();
  const taps = await begin(() => Promise.all([app.hook.current.connectServer('studio'), app.hook.current.connectServer('studio')]));
  expect(app.rows()).toEqual([['Studio', 'checking', null]]);
  gate.resolve();
  await taps.done();
  expect([sent.length, on(), connected]).toEqual([2, [home, null], 1]);
});

test('the screen names each server and how it is reached, never the relay\'s own address', async () => {
  store(row({ lastUsedAt: 2 }), row({ id: 'cabin', label: 'Cabin', candidates: [viaRelay] }));
  const page = await mount(<MobileServersManager onConnect={() => {}} onActiveConnectionDeleted={() => {}} />);
  expect(['Connect to Studio', 'Connect to Cabin', 'Add server'].filter((name) => !page.has(name))).toEqual([]);
  expect(page.lines()).toEqual(expect.arrayContaining(['Local network', 'PiChamber Relay']));
  expect(page.text()).not.toContain('relay://');

  // The first screen lists the same rows, with the camera offered where there is one.
  const plugins = { getPlatform: () => 'ios', isNativePlatform: () => true, Plugins: { BarcodeScanner: { scan: async () => undefined } } };
  native = true;
  setGlobal('Capacitor', plugins);
  const welcome = await mount(<MobileConnectionWelcome onConnected={() => {}} />);
  setGlobal('Capacitor', undefined);
  native = false;
  expect([welcome.has('Connect to Studio'), welcome.has('Scan QR code'), welcome.lines().includes('Saved servers')]).toEqual([true, true, true]);
  expect(welcome.text()).not.toContain('relay://');

  store();
  const empty = await mount(<MobileServersManager onConnect={() => {}} onActiveConnectionDeleted={() => {}} />);
  expect(empty.lines()).toContain('No saved servers yet.');
});

test('both screens scan a code, take a pasted link, and ask for a password in place', async () => {
  const studio = server(home, { id: 'srv', password: 'pw', issues: 'issued' });
  const link = encodePairingConnectionPayload(buildPairingConnectionPayload({ pairingId: 'pair_1', secret: 'one-time', candidates: [{ type: 'lan', url: home }] }));
  let seen: string | undefined;
  setGlobal('Capacitor', { getPlatform: () => 'ios', Plugins: { BarcodeScanner: { scan: async () => ({ barcodes: seen ? [{ rawValue: seen }] : [] }) } } });
  try {
    for (const screen of ['welcome', 'manager'] as const) {
      leave();
      store();
      const page = await mount(screen === 'welcome'
        ? <MobileConnectionWelcome onConnected={() => {}} />
        : <MobileServersManager onConnect={() => {}} onActiveConnectionDeleted={() => {}} />);
      const scan = async (code?: string) => {
        seen = code;
        if (screen === 'manager') await page.click('Add server');
        await wholePage.click('Scan QR code');
        await settle();
      };
      await scan('hello');
      expect(page.lines()).toContain('That QR code is not a PiChamber connection code.');
      await scan(home);
      await until(() => page.has('Unlock and connect'));
      expect(page.lines()).toEqual(expect.arrayContaining(['192.168.1.10:2606', home]));
      await page.type('PiChamber password', 'nope');
      await page.click('Unlock and connect');
      await settle();
      expect(page.lines()).toContain('Could not unlock that server. Check the password.');
      await page.click('Use another server');

      if (screen === 'welcome') {
        await page.type('Server URL', link);
      } else {
        await page.click('Add server');
        await wholePage.click('Paste a pairing link');
        await wholePage.type('pichamber://connect?...', link);
        await wholePage.click('Import link');
      }
      await until(() => on()[1] === 'paired');
      expect(on()).toEqual([home, 'paired']);
      studio.tokens = [];
      await page.unmount();
    }
  } finally {
    setGlobal('Capacitor', undefined);
  }
});

test('a server is edited in place, and the list changing meanwhile keeps what was typed', async () => {
  store(row(), row({ id: 'cabin', label: 'Cabin', candidates: [viaRelay] }));
  const page = await mount(<MobileServersManager onConnect={() => {}} onActiveConnectionDeleted={() => {}} />);
  await page.click('Actions for Studio');
  await wholePage.click('Edit');
  await page.type('Optional display name', 'Den');
  await page.click('Actions for Cabin');
  await wholePage.click('Remove');
  await page.click('Remove');
  await settle();
  await page.click('Save server');
  await settle();
  expect(stored()).toMatchObject([{ id: 'studio', label: 'Den', candidates: [direct(home)] }]);
  expect(page.has('Save server')).toBe(false);
});

test('rows from older versions still load; broken ones are dropped', async () => {
  store(
    { id: 'a', label: 'Studio', url: home, lastUsedAt: 10, clientToken: 'good' },
    { id: 'b', url: away, lastUsedAt: 5 },
    { id: 'c', label: 'Cabin', mode: 'relay', relay, lastUsedAt: 4 },
    { id: 'd', mode: 'relay', relay: { ...relay, hostEncPubJwk: {} } },
    { id: 'e', candidates: [{ kind: 'direct', url: '' }] }, { url: home }, null, 'x',
  );
  expect((await loadMobileConnections()).map(({ id, label, candidates, clientToken }) => [id, label, candidates, clientToken])).toEqual([
    ['a', 'Studio', [direct(home)], 'good'],
    ['b', 'studio.example', [direct(away)], undefined],
    ['c', 'Cabin', [viaRelay], undefined],
  ]);
  for (const broken of ['{', '{}']) {
    localStorage.setItem(MOBILE_CONNECTIONS_STORAGE_KEY, broken);
    expect(await loadMobileConnections()).toEqual([]);
  }
});

test('a token an older version saved in the open moves to the keystore, or stays until it can', async () => {
  native = true;
  store({ id: 'a', label: 'Studio', url: home, lastUsedAt: 1, clientToken: 'good' });
  keystoreState = { message: 'busy' };
  expect(await loadMobileConnections()).toMatchObject([{ id: 'a', hasToken: true }]);
  expect(stored()[0]?.clientToken).toBe('good');
  keystoreState = 'ok';
  expect(await loadMobileConnections()).toMatchObject([{ id: 'a', hasToken: true }]);
  expect([JSON.stringify(stored()).includes('good'), [...keystore.values()]]).toEqual([false, ['good']]);
});

// ---- Checking the open server ---------------------------------------------------

const elsewhere = 'https://attic.example';
const both = { candidates: [direct(home), direct(away)] };
test.each<[string, Row, Record<string, Partial<Server>>, string, unknown[]]>([
  ['stays when the better address is out of reach', row({ ...both, clientToken: 'good' }), { [away]: { tokens: ['good'] } }, 'unchanged', [away, 'good']],
  ['moves to a better address that answers', row({ ...both, clientToken: 'good' }), { [home]: { tokens: ['good'] }, [away]: { tokens: ['good'] } }, 'switched', [home, 'good']],
  ['works for a server that has no password', row(both), { [away]: {} }, 'unchanged', [away, null]],
  ['moves to a better address without a password', row(both), { [home]: {} }, 'switched', [home, null]],
  ['falls back to the relay', row({ candidates: [direct(away), viaRelay], clientToken: 'good' }), { 'relay:srv': { tokens: ['good'] } }, 'switched', ['relay', 'good']],
  ['says when nothing answers', row({ ...both, clientToken: 'good' }), {}, 'unreachable', [away, 'good']],
  ['asks for a sign-in when the token is refused', row({ ...both, clientToken: 'old' }), { [away]: { tokens: ['good'] } }, 'needs-login', [away, 'old']],
  ['asks for a sign-in when the cookie ran out', row(both), { [away]: { password: 'pw', refusal: 200 } }, 'needs-login', [away, null]],
  ['waits out a server error', row({ ...both, clientToken: 'good' }), { [away]: { tokens: ['x'], refusal: 503 } }, 'unreachable', [away, 'good']],
  ['waits out a server error behind the relay', row({ candidates: [direct(away), viaRelay], clientToken: 'good' }), { 'relay:srv': { tokens: ['x'], refusal: 503 } }, 'unreachable', [away, 'good']],
  ['stays when only the better address wants a sign-in', row(both), { [home]: { password: 'pw' }, [away]: { password: 'pw', cookie: true } }, 'unchanged', [away, null]],
  ['asks for a sign-in when that is all that answers', row(both), { [home]: { password: 'pw' } }, 'needs-login', [away, null]],
])('a check of the open server %s', async (_, saved, reachable, outcome, expected) => {
  for (const [url, about] of Object.entries(reachable)) server(url, about);
  openOn(saved, away);
  expect([await reprobeActiveConnection(), on()]).toEqual([outcome as never, expected]);
  expect(tunnels.opened - tunnels.closed).toBe(expected[0] === 'relay' ? 1 : 0);
});

test.each([[false, 'unreachable'], [true, 'unreachable']] as const)('over the relay no answer or a refusal is tried again, not a reason to pair again (answers: %p)', async (up, outcome) => {
  server('relay:srv', { up, tokens: ['other'] });
  openOn(row({ candidates: [viaRelay], clientToken: 'good' }), 'relay:srv');
  expect(await reprobeActiveConnection()).toBe(outcome);
});

test('a relay that is slow at the start is asked once, on one tunnel', async () => {
  const [slowHome, viaTunnel] = [deferred(), deferred()];
  server(home, { up: false, hold: { path: '/health', until: slowHome.promise } });
  server('relay:srv', { tokens: ['good'], hold: { path: '/auth/session', until: viaTunnel.promise } });
  store(row({ candidates: [direct(home), viaRelay], clientToken: 'good' }));
  const connecting = autoConnectLastInstance();
  await settle();
  await pass(1500);
  await settle(() => slowHome.resolve());
  await settle(() => viaTunnel.resolve());
  expect([await connecting, tunnels]).toEqual([{ status: 'connected' }, { opened: 1, closed: 0 }]);
});

test('a check left behind by a switch ends, so the next one can run', async () => {
  const gate = deferred();
  server(home, { hold: { path: '/health', until: gate.promise } });
  server(elsewhere, { tokens: ['good'] });
  const attic = row({ id: 'attic', candidates: [direct(elsewhere)], clientToken: 'good' });
  const studio = row({ candidates: [direct(home), viaRelay], clientToken: 'good' });
  openOn(studio, away);
  const before = reprobeActiveConnection();
  await settle();
  openOn(attic, elsewhere);
  const after = reprobeActiveConnection();
  gate.resolve();
  expect([await before, await after]).toEqual(['no-connection', 'unchanged']);
});

test.each<[string, () => void]>([
  ['disconnected', leave],
  ['opened another server', () => switchRuntimeEndpoint({ apiBaseUrl: elsewhere, runtimeKey: 'attic' })],
  ['left and came back', () => { leave(); switchRuntimeEndpoint({ apiBaseUrl: away, runtimeKey: home, clientToken: 'good' }); }],
  ['removed the server', () => store()],
])('an answer that comes after the person %s changes nothing', async (_, move) => {
  for (const path of ['/health', '/auth/session', 'relay']) {
    const gate = deferred();
    const [first, url] = path === 'relay' ? [viaRelay, 'relay:srv'] : [direct(home), home];
    servers = {};
    server(url, { tokens: ['good'], hold: { path: path === 'relay' ? '/auth/session' : path, until: gate.promise } });
    const saved = row({ candidates: [first, direct(away)], clientToken: 'good' });
    openOn(saved, away);
    const check = reprobeActiveConnection();
    await settle();
    move();
    const [place, rows] = [on(), stored()];
    gate.resolve();
    expect(await check).toBe('no-connection');
    expect([on(), stored()]).toEqual([place, rows]);
    expect(sent.filter(({ to, token }) => token && !to.startsWith(url))).toEqual([]);
    expect(tunnels.closed).toBe(path === 'relay' ? 1 : 0);
  }
});

test('checks at the same time share one; a changed address list gets its own', async () => {
  const gate = deferred();
  server(home, { tokens: ['good'], hold: { path: '/health', until: gate.promise } });
  const saved = row({ ...both, clientToken: 'good' });
  openOn(saved, away);
  const checks = [reprobeActiveConnection(), reprobeActiveConnection()];
  await settle();
  store({ ...saved, candidates: [direct(home), direct('https://new.example')] });
  checks.push(reprobeActiveConnection());
  gate.resolve();
  expect(await Promise.all(checks)).toEqual(['no-connection', 'no-connection', 'switched']);
  expect(sent.filter(({ to }) => to === `${home}/health`)).toHaveLength(2);
});

test('after five seconds over the relay the server\'s other addresses are learned and the best one used', async () => {
  server('relay:srv', { id: 'srv', tokens: ['good'], candidates: [{ type: 'tailscale', url: 'https://studio.ts.net' }, { type: 'lan', url: home }, { type: 'lan', url: 'http://[' }, { type: 'other', url: elsewhere }] });
  const saved = row({ candidates: [direct(away), viaRelay], clientToken: 'good' });
  openOn(saved, 'relay:srv');
  expect(await reprobeActiveConnection()).toBe('unchanged');
  server(home, { id: 'srv', tokens: ['good'] });
  await pass(4999);
  expect(stored()[0]?.candidates).toEqual(saved.candidates);
  await pass(1);
  expect(stored()[0]?.candidates).toEqual([direct(home), direct('https://studio.ts.net'), direct(away), viaRelay]);
  expect(on()).toEqual([home, 'good']);
});

test.each<[string, Partial<Server>]>([
  ['another server', { id: 'stranger', candidates: [{ type: 'lan', url: home }] }],
  ['no addresses', { id: 'srv', candidates: [] }],
])('addresses are not taken from %s', async (_, about) => {
  server('relay:srv', { tokens: ['good'], ...about });
  const saved = row({ candidates: [viaRelay], clientToken: 'good' });
  openOn(saved, 'relay:srv');
  await reprobeActiveConnection();
  await pass(5000);
  expect(stored()[0]?.candidates).toEqual([viaRelay]);
});

// ---- Starting the app -----------------------------------------------------------

test('the saved token is back before anything is asked, and never replaces a newer one', async () => {
  native = true;
  server(home, { tokens: ['good', 'newer'] });
  const saved = row({ hasToken: true });
  const inStore = `pichamber.mobile.token.${encodeURIComponent(home)}`;
  keystore.set(inStore, 'good');
  openOn(saved, home, undefined);
  await restoreColdLaunchCredential();
  expect([on(), sent]).toEqual([[home, 'good'], []]);
  expect(await reprobeActiveConnection()).toBe('unchanged');

  relaunch();
  setRuntimeBearerToken('newer');
  await restoreColdLaunchCredential();
  expect(on()).toEqual([home, 'newer']);

  // A keystore that was busy at the start is made up for by the first check.
  relaunch();
  openOn(saved, home, undefined);
  keystoreState = { message: 'busy' };
  await restoreColdLaunchCredential();
  expect(on()).toEqual([home, null]);
  keystoreState = 'ok';
  expect(await reprobeActiveConnection()).toBe('switched');
  expect(on()).toEqual([home, 'good']);
});

test.each<[string, typeof keystoreState, string | null, boolean, object]>([
  ['a saved token', 'ok', 'good', true, { status: 'connected' }],
  ['no saved token', 'ok', null, false, { status: 'no-candidate' }],
  ['a token that is gone', 'ok', null, true, { status: 'needs-login', label: 'Studio' }],
  ['a refused token', 'ok', 'old', true, { status: 'needs-login', label: 'Studio' }],
  ['a busy keystore', { code: 'osError', message: 'KeyStoreException: busy' }, 'good', true, { status: 'unreachable', label: 'Studio' }],
  ['a token that cannot be decrypted', { code: 'osError', message: 'javax.crypto.AEADBadTagException' }, 'good', true, { status: 'needs-login', label: 'Studio' }],
  ['a damaged token', { code: 'invalidData', message: 'Invalid data' }, 'good', true, { status: 'needs-login', label: 'Studio' }],
  ['a keystore that never answers', 'hangs', 'good', true, { status: 'unreachable', label: 'Studio' }],
])('the last server on the phone with %s', async (_, state, token, hasToken, outcome) => {
  native = true;
  server(home, { id: 'srv', tokens: ['good'] });
  store(row({ hasToken }));
  if (token) keystore.set(`pichamber.mobile.token.${encodeURIComponent(home)}`, token);
  keystoreState = state;
  const connecting = autoConnectLastInstance();
  await settle();
  await pass(5000);
  expect(await connecting).toEqual(outcome as never);
  const works = 'connected' === (outcome as { status: string }).status;
  expect([on(), stored()[0]?.pinnedServerId]).toEqual(works ? [[home, 'good'], 'srv'] : [nowhere, undefined]);

  // The same failure while it is open: sign in again, or try later.
  if (works || !hasToken || token === 'old') return;
  openOn(row({ hasToken }), home);
  const checking = reprobeActiveConnection();
  await settle();
  await pass(5000);
  expect(await checking).toBe((outcome as { status: never }).status);
});

test('the keystore is read once per token', async () => {
  native = true;
  server(home, { tokens: ['good'] });
  keystore.set(`pichamber.mobile.token.${encodeURIComponent(home)}`, 'good');
  openOn(row({ hasToken: true }), home, 'good');
  await reprobeActiveConnection();
  await reprobeActiveConnection();
  expect(keystoreReads).toBe(1);
});

test('the server remembered is the one that answered, not one that was only passed on the way', async () => {
  server(home, { id: 'neighbour', tokens: ['x'], refusal: 503 });
  server(away, { id: 'srv', tokens: ['good'] });
  store(row({ ...both, clientToken: 'good' }));
  expect([await autoConnectLastInstance(), stored()[0]?.pinnedServerId]).toEqual([{ status: 'connected' }, 'srv']);
});

test('connecting to the last server is dropped when the person picks another meanwhile', async () => {
  const gate = deferred();
  server(home, { tokens: ['good'], hold: { path: '/health', until: gate.promise } });
  store(row({ clientToken: 'good' }));
  const connecting = autoConnectLastInstance();
  await settle();
  switchRuntimeEndpoint({ apiBaseUrl: elsewhere, runtimeKey: 'attic' });
  gate.resolve();
  expect([await connecting, on()]).toEqual([{ status: 'no-candidate' }, [elsewhere, null]]);
});

// ---- Slow networks ----------------------------------------------------------------

test('the phone\'s own request gets 2.5 seconds, then the page\'s gets the rest of eight', async () => {
  native = true;
  nativeHttp = 'hangs';
  server(home, { hold: { path: '/health', until: new Promise(() => {}) } });
  const app = await open();
  const connecting = await begin(() => app.hook.current.conn.connect({ url: home }));
  expect([nativeTimeouts, sent]).toEqual([[2500, 2500], []]);
  await pass(2500);
  expect(sent).toHaveLength(1);
  await pass(5499);
  expect(app.hook.current.conn.isBusy).toBe(true);
  await pass(1);
  await connecting.done();
  expect(app.error()).toBe('Could not reach that PiChamber server.');
});

test('the relay gets a turn when home is slow, and a tunnel that is not needed is closed', async () => {
  const gate = deferred();
  const saved = row({ candidates: [direct(home), viaRelay], clientToken: 'good' });
  const relayGate = deferred();
  server(home, { tokens: ['good'], hold: { path: '/health', until: gate.promise } });
  server('relay:srv', { tokens: ['good'], hold: { path: '/auth/session', until: relayGate.promise } });
  store(saved);
  const connecting = autoConnectLastInstance();
  await settle();
  await pass(1499);
  expect(tunnels.opened).toBe(0);
  await pass(1);
  expect(tunnels.opened).toBe(1);
  await settle(() => gate.resolve());
  expect([await connecting, on()]).toEqual([{ status: 'connected' }, [home, 'good']]);
  await settle(() => relayGate.resolve());
  expect(tunnels.closed).toBe(1);

  leave();
  servers[home]!.hold = { path: '/health', until: new Promise(() => {}) };
  const again = autoConnectLastInstance();
  await settle();
  await pass(1500);
  expect([await again, on()]).toEqual([{ status: 'connected' }, ['relay', 'good']]);
  expect(pendingWaits()).toBeGreaterThan(0);
});

// ---- Ids on plain-HTTP pages --------------------------------------------------------

test('ids are made without randomUUID, kept when they exist, and never made up without randomness', async () => {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  server(home);
  const real = globalThis.crypto;
  const random = { getRandomValues: real.getRandomValues.bind(real) };
  setGlobal('crypto', random);
  try {
    const device = getMobileDeviceId();
    const app = await open();
    await app.connect({ url: home });
    const { id } = stored()[0]!;
    expect([device, id]).toEqual([expect.stringMatching(uuid), expect.stringMatching(uuid)]);

    random.getRandomValues = () => { throw new Error('no entropy'); };
    expect(getMobileDeviceId()).toBe(device);
    await app.connect({ url: home, label: 'Renamed' });
    expect(stored()).toMatchObject([{ id, label: 'Renamed' }]);
    localStorage.clear();
    expect(() => getMobileDeviceId()).toThrow('no entropy');
  } finally {
    setGlobal('crypto', real);
  }
});
