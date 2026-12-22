import { mount, setGlobal, settle, until, wholePage } from '@/test-kit/page';
import { pass } from '@/test-kit/clock';
import type { ClientAuthAPI, PairingTransports, RemoteClientRecord, RuntimeAPIs } from '@/lib/api/types';
import type { TailscaleConfig, TailscaleStatus } from '@/lib/tailscale';
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const LOCAL = 'http://127.0.0.1:4020';
const LAN = 'http://192.168.1.10:4020';
const TAILNET = 'https://studio.tail.example';

const device = (id: string, rest: Partial<RemoteClientRecord> = {}): RemoteClientRecord => ({
  id, label: id, createdAt: '2026-06-01T00:00:00Z', lastUsedAt: null, revokedAt: null, ...rest,
});

/** A PiChamber server that other devices may reach: its routes, its devices, Tailscale beside it, and the desktop app around it. */
class Server {
  isDown = false;
  transports: PairingTransports = { local: LOCAL, lan: null, relayAvailable: false };
  clients: RemoteClientRecord[] = [];
  pairings: Array<{ id: string; expiresAt: string }> = [];
  made = 0;
  asked: Parameters<ClientAuthAPI['createPairingSession']>[0];
  tailscale: TailscaleStatus = {
    installed: true, running: true, loggedIn: true, magicDnsName: 'studio.tail.example', httpsCertsAvailable: true,
    config: { enabled: false, mode: 'private', httpsPort: 443 }, state: 'off', url: null, approvalUrl: null, errorCode: null, errorMessage: null,
  };
  /** Tailscale's refusal of the next change. */
  refusal: { error: string; code?: string } | null = null;
  /** What Tailscale was asked: `status`, `retry`, or the change. */
  asks: unknown[] = [];
  /** Holds an answer back until this is called. */
  hold: Promise<void> | null = null;
  settings: Record<string, unknown> = { desktopLanAccessEnabled: false, desktopUiPassword: '' };
  password: 'set' | 'none' | 'unknown' = 'set';
  passkeys: Array<{ id: string; label: string; createdAt: number; lastUsedAt: number | null }> = [];
  hosts: Record<string, unknown> = { hosts: [], defaultHostId: 'local', localClientToken: 'token-1' };
  restarts = 0;
  cannotRestart = false;
  opened: string[] = [];
  copied: string[] = [];

  setTailscale(config: Partial<TailscaleConfig>) {
    const next = { ...this.tailscale.config, ...config };
    const [state, url] = next.enabled ? ['active', TAILNET] as const : ['off', null] as const;
    this.tailscale = { ...this.tailscale, config: next, state, url, errorCode: null, errorMessage: null };
  }

  private api<Args extends unknown[], Result>(run: (...args: Args) => Result) {
    return async (...args: Args) => {
      if (this.isDown) throw new Error('The server did not answer.');
      this.pairings = this.pairings.filter(({ expiresAt }) => Date.parse(expiresAt) > Date.now());
      return structuredClone(run(...args));
    };
  }
  clientAuth = {
    listClients: this.api(() => this.clients),
    listPendingPairings: this.api(() => this.pairings),
    getPairingTransports: this.api(() => this.transports),
    createPairingSession: this.api((input: Server['asked']) => {
      this.asked = input;
      const pairing = { id: `pair-${++this.made}`, label: '', expiresAt: new Date(Date.now() + 120_000).toISOString() };
      this.pairings.push(pairing);
      const { lan, tailscale, relayAvailable } = this.transports;
      const publicUrl = this.transports.publicUrl ?? this.transports.requestUrl;
      return { pairing: { ...pairing, secret: 'one-time' }, server: { label: 'Studio', candidates: [
        ...(publicUrl ? [{ type: publicUrl.startsWith('https') ? 'tunnel' : 'lan', url: publicUrl }] : []),
        ...(lan ? [{ type: 'lan', url: lan, priority: 10 }] : []),
        ...(tailscale ? [{ type: 'tailscale', url: tailscale.url, mode: tailscale.mode }] : []),
        ...(relayAvailable ? [{ type: 'relay', relayUrl: 'wss://relay.example/ws', serverId: 'studio', hostEncPubJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' } }] : []),
      ] } };
    }),
    cancelPairing: this.api((id: string) => { this.pairings = this.pairings.filter((pairing) => pairing.id !== id); }),
    revokeClient: this.api((id: string) => {
      for (const client of this.clients) if (client.id === id) client.revokedAt = new Date().toISOString();
      return { revoked: true };
    }),
    purgeRevokedClients: this.api(() => { this.clients = this.clients.filter(({ revokedAt }) => !revokedAt); return { purged: 1 }; }),
  } as unknown as ClientAuthAPI;

  async answer(method: string, path: string, body: Record<string, unknown>): Promise<Response> {
    if (this.isDown) throw new TypeError('Failed to fetch');
    const [, tailscale] = /^\/api\/pichamber\/tailscale\/(\w+)$/.exec(path) ?? [];
    if (tailscale) {
      this.asks.push(tailscale === 'config' ? body : tailscale);
      if (tailscale !== 'status' && this.refusal) return Response.json(this.refusal, { status: 403 });
      const before = structuredClone(this.tailscale);
      if (tailscale === 'config') this.setTailscale(body);
      const now = tailscale === 'config' ? structuredClone(this.tailscale) : before;
      await this.hold;
      return Response.json(now);
    }
    if (path === '/api/pi/ui-settings') {
      if (method === 'PUT') Object.assign(this.settings, body);
      return Response.json(this.settings);
    }
    if (path === '/auth/session') {
      return { set: () => Response.json({ locked: true }, { status: 401 }), none: () => Response.json({ disabled: true }), unknown: () => new Response('', { status: 500 }) }[this.password]();
    }
    if (path === '/auth/passkey/status') return Response.json({ enabled: this.password === 'set' });
    if (path.startsWith('/api/passkeys')) {
      if (method === 'DELETE') this.passkeys = this.passkeys.filter(({ id }) => !path.endsWith(id));
      return Response.json({ passkeys: this.passkeys });
    }
    return new Response('', { status: 404 });
  }

  async invoke(command: string, args: Record<string, unknown>): Promise<unknown> {
    switch (command) {
      case 'desktop_get_lan_address': return '192.168.1.10';
      case 'desktop_restart': if (this.cannotRestart) throw new Error('no'); this.restarts += 1; return null;
      case 'desktop_hosts_get': return structuredClone(this.hosts);
      case 'desktop_hosts_set': return Object.assign(this.hosts, structuredClone(args.input));
      default: return null;
    }
  }
}

let server: Server;
const toasts: string[] = [];
const say = (text: string) => toasts.push(text);
mock.module('@/components/ui', () => ({ toast: { success: say, error: say, message: say } }));
setGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const { pathname } = new URL(input instanceof Request ? input.url : String(input), LOCAL);
  return server.answer(init.method ?? 'GET', pathname, init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {});
});

const { RemoteAccessPage } = await import('./RemoteAccessPage');
const { RuntimeAPIContext } = await import('@/contexts/runtimeAPIContext');
const { switchRuntimeEndpoint } = await import('@/lib/runtime-switch');
const { parsePairingConnectionPayload } = await import('@/lib/connectionPayload');

const browser = window as unknown as Record<string, unknown>;
const open = async ({ desktop = false } = {}) => {
  Object.assign(browser, {
    __PICHAMBER_ELECTRON__: desktop ? { runtime: 'electron' } : undefined,
    __PICHAMBER_LOCAL_ORIGIN__: desktop ? LOCAL : undefined,
    __PICHAMBER_DESKTOP__: {
      openExternal: async (url: string) => { server.opened.push(url); },
      ...(desktop ? { invoke: (command: string, args: Record<string, unknown>) => server.invoke(command, args) } : {}),
    },
  });
  await settle(() => switchRuntimeEndpoint({ apiBaseUrl: LOCAL, runtimeKey: desktop ? 'local' : 'studio' }));
  const apis = { runtime: { platform: desktop ? 'desktop' : 'web' }, clientAuth: server.clientAuth } as unknown as RuntimeAPIs;
  await mount(<RuntimeAPIContext.Provider value={apis}><RemoteAccessPage /></RuntimeAPIContext.Provider>);
  await settle();
};
const part = (item: string) => wholePage.select(`[data-settings-item="${item}"]`)[0]?.textContent ?? '';
const tailscale = () => part('remote-access.tailscale');
const click = async (name: string) => { await wholePage.click(name); await settle(); };
const isChosen = (name: string) => wholePage.find(name).getAttribute('aria-checked') === 'true';
const alerts = () => wholePage.select('[role="alert"]').map((alert) => alert.textContent);

beforeEach(() => {
  server = new Server();
  toasts.length = 0;
  browser.isSecureContext = true;
  Object.assign(navigator, { clipboard: { writeText: async (text: string) => { server.copied.push(text); } } });
});

describe('Tailscale', () => {
  test.each<[string, Partial<TailscaleStatus>, string[], string[]]>([
    ['off', {}, ['Off', 'Tailscale is not used.'], []],
    ['no Tailscale here, though its state says off', { installed: false }, ['Not installed', 'Install Tailscale on this computer'], ['Get Tailscale', 'Check again']],
    ['a daemon that is not running', { running: false }, ['Not signed in', 'daemon is not running'], ['Check again']],
    ['nobody signed in', { loggedIn: false }, ['Not signed in', 'you are not signed in'], ['Check again']],
    ['not signed in, told by the error alone', { state: 'error', errorCode: 'not_logged_in' }, ['Not signed in'], ['Check again']],
    ['a system without it', { state: 'unavailable', errorMessage: 'Not on this system.' }, ['Unavailable', 'Not on this system.'], []],
    ['starting', { state: 'starting' }, ['Setting up…'], []],
    ['waiting for the admin', { state: 'needs-approval', approvalUrl: 'https://tail.example/approve' }, ['Waiting for approval…', 'admin must approve'], ['Approve in Tailscale']],
    ['a port in use', { state: 'conflict', errorMessage: 'Port 443 is taken.', config: { enabled: true, mode: 'private', httpsPort: 443 } }, ['Port in use', 'Port 443 is taken.'], ['Port 8443']],
    ['no permission', { state: 'error', errorCode: 'permission_denied' }, ['Permission needed', 'sudo tailscale set --operator=$USER'], ['Copy fix command', 'Try again']],
    ['another error', { state: 'error', errorMessage: 'It broke.' }, ['Error', 'It broke.'], ['Try again']],
    ['an error without words', { state: 'error' }, ['Error', 'Something went wrong. Nothing was changed.'], ['Try again']],
    ['on, private', { state: 'active', url: TAILNET, config: { enabled: true, mode: 'private', httpsPort: 443 } }, ['On · Private', TAILNET, 'signed in to your Tailscale'], ['Copy Tailscale address']],
    ['on, public, not in DNS yet', { state: 'active', url: TAILNET, publicDns: 'pending', config: { enabled: true, mode: 'public', httpsPort: 443 } }, ['On · Public', 'waiting for DNS'], []],
    ['on, public, DNS unread', { state: 'active', url: TAILNET, publicDns: 'unknown', config: { enabled: true, mode: 'public', httpsPort: 443 } }, ["Couldn't check public DNS"], []],
  ])('%s', async (_what, status, says, offers) => {
    Object.assign(server.tailscale, status);
    await open();
    for (const text of says) expect(tailscale()).toContain(text);
    for (const button of offers) expect(wholePage.has(button)).toBe(true);
    const cannotUse = status.installed === false || status.running === false || status.loggedIn === false || status.errorCode === 'not_logged_in' || status.state === 'unavailable';
    expect(wholePage.select('[role=radio]').slice(0, 3).map((mode) => mode.disabled)).toEqual([false, cannotUse, cannotUse]);
    expect(wholePage.has('Try again')).toBe(offers.includes('Try again'));
    expect(tailscale().includes('DNS')).toBe(says.some((text) => text.includes('DNS')));
  });

  test('private is on at once, public asks first, and off can always be chosen', async () => {
    await open();
    await click('Private');
    expect([isChosen('Private'), tailscale().includes('On · Private')]).toEqual([true, true]);
    await click('Private');
    await click('Public');
    expect(wholePage.has('Make PiChamber reachable from the internet?')).toBe(true);
    await click('Cancel');
    expect(isChosen('Private')).toBe(true);
    await click('Public');
    await click('Make public');
    expect(tailscale()).toContain('On · Public');
    await click('Off');
    expect(isChosen('Off')).toBe(true);
    expect(server.asks.filter((ask) => ask !== 'status')).toEqual([{ enabled: true, mode: 'private' }, { enabled: true, mode: 'public' }, { enabled: false }]);
  });

  test('arrow keys move between the modes without choosing one', async () => {
    await open();
    wholePage.find('Off').focus();
    for (const key of ['ArrowRight', 'ArrowDown', 'ArrowRight', 'ArrowLeft', 'a']) await wholePage.press(document.activeElement as never, key);
    expect(document.activeElement?.textContent).toBe('Public');
    expect(server.asks).toEqual(['status']);
  });

  test('another port is saved, the same one is not', async () => {
    server.setTailscale({ enabled: true });
    await open();
    await click('Advanced');
    await click('Port 443');
    await click('Port 8443');
    expect(isChosen('Port 8443')).toBe(true);
    expect(server.asks.slice(1)).toEqual([{ httpsPort: 8443 }]);
  });

  test.each<[string, NonNullable<TailscaleStatus['authGate']>, boolean, string]>([
    ['both modes on the web', { privateAllowed: false, publicAllowed: false }, false, 'Start the server with --ui-password'],
    ['both modes in the desktop app', { privateAllowed: false, publicAllowed: false }, true, 'Tailscale needs a desktop UI password'],
    ['public only', { privateAllowed: true, publicAllowed: false }, true, 'Public needs a desktop UI password'],
  ])('a missing UI password blocks %s', async (_what, authGate, desktop, says) => {
    server.tailscale.authGate = authGate;
    await open({ desktop });
    expect(tailscale()).toContain(says);
    expect(wholePage.find('Public (Set a UI password first)').disabled).toBe(true);
    expect(wholePage.find('Private').disabled).toBe(!authGate.privateAllowed);
    expect(wholePage.has('Go to password')).toBe(desktop);
    if (!desktop) return;
    await wholePage.click('Go to password');
    await settle(300);
    expect(document.activeElement?.id).toBe('desktop-ui-password');
  });

  test('a refused change keeps the mode and says why', async () => {
    await open();
    server.refusal = { error: 'Funnel is off for this tailnet.', code: 'funnel_disabled' };
    await click('Private');
    expect([isChosen('Off'), alerts()]).toEqual([true, ['Funnel is off for this tailnet. (funnel_disabled)']]);
    server.refusal = null;
    server.isDown = true;
    await click('Private');
    expect(alerts()).toEqual(['Failed to fetch Check your connection and try again.']);
  });

  test('a status that cannot be read is unknown, never off', async () => {
    server.isDown = true;
    await open();
    expect(tailscale()).toContain('Unknown');
    expect(wholePage.has('Off')).toBe(false);
    server.isDown = false;
    await click('Try again');
    expect(isChosen('Off')).toBe(true);
    server.isDown = true;
    await pass(15_000);
    expect(isChosen('Off')).toBe(true);
  });

  test('it is read again every 15 seconds, or 2 while Tailscale is about to answer', async () => {
    await open();
    await pass(30_000);
    expect(server.asks.length).toBe(3);
    server.tailscale.state = 'starting';
    await pass(15_000);
    expect(tailscale()).toContain('Setting up…');
    server.setTailscale({ enabled: true });
    await pass(2_000);
    expect(tailscale()).toContain('On · Private');
    Object.assign(document, { visibilityState: 'hidden' });
    await pass(60_000);
    Object.assign(document, { visibilityState: 'visible' });
    expect(server.asks.length).toBe(5);
  });

  test('a slow read does not undo a change made after it', async () => {
    await open();
    let release = () => {};
    server.hold = new Promise((resolve) => { release = resolve; });
    await pass(15_000);
    server.hold = null;
    await click('Private');
    await settle(release);
    expect(isChosen('Private')).toBe(true);
  });

  test('its links open outside the app, its texts are copied', async () => {
    Object.assign(server.tailscale, { state: 'needs-approval', approvalUrl: 'https://tail.example/approve' });
    await open();
    await click('Approve in Tailscale');
    server.setTailscale({ enabled: true });
    await pass(2_000);
    await click('Open Tailscale address');
    await click('Copy Tailscale address');
    expect([server.opened, server.copied]).toEqual([['https://tail.example/approve', `${TAILNET}/`], [TAILNET]]);
    expect(wholePage.has('Copied')).toBe(true);
    await pass(2_000);
    expect(wholePage.has('Copied')).toBe(false);
  });
});

describe('the local network', () => {
  test.each<[string, Partial<PairingTransports>, string[]]>([
    ['exposed', { lan: LAN }, ['On', LAN]],
    ['not exposed', {}, ['Off', 'Start the server with --lan']],
    ['in a container', { inContainer: true }, ['Not detected', 'Set PICHAMBER_PUBLIC_URL']],
    ['in a container with a public address', { inContainer: true, publicUrl: 'https://pi.example' }, ['Not used', 'through the public address']],
  ])('a server %s', async (_what, transports, says) => {
    Object.assign(server.transports, transports);
    await open();
    for (const text of says) expect(part('remote-access.lan')).toContain(text);
    expect(wholePage.has('Public address')).toBe('publicUrl' in transports);
  });

  test('a server that cannot say is unknown, never off', async () => {
    server.isDown = true;
    await open();
    expect(part('remote-access.lan')).toContain('Unknown');
  });

  test('the desktop app switches it on with a password, and restarts', async () => {
    await open({ desktop: true });
    const save = () => wholePage.find('Save + Restart');
    expect(save().disabled).toBe(true);
    await click('Allow LAN access to desktop sidecar');
    expect([part('remote-access.lan').includes('requires a Desktop UI Password'), save().disabled]).toEqual([true, true]);
    await wholePage.type('No password required', 'open sesame');
    expect([part('remote-access.lan').includes('Restart needed'), save().disabled]).toEqual([true, false]);
    await click('Save + Restart');
    expect([server.settings, server.restarts]).toEqual([{ desktopLanAccessEnabled: true, desktopUiPassword: 'open sesame' }, 1]);
  });

  test('without a password it goes off again; a restart that fails says so', async () => {
    Object.assign(server.settings, { desktopLanAccessEnabled: true, desktopUiPassword: 'open sesame', desktopLanAccessActive: true });
    await open({ desktop: true });
    expect(part('remote-access.lan')).toContain('On');
    expect(part('remote-access.lan')).toContain(LAN);
    await click('Show password');
    expect(wholePage.find('No password required').getAttribute('type')).toBe('text');
    await wholePage.type('No password required', '');
    expect(part('remote-access.lan')).toContain('Off');
    server.cannotRestart = true;
    const { warn } = console;
    console.warn = () => {};
    await click('Save + Restart');
    console.warn = warn;
    expect(server.settings).toMatchObject({ desktopLanAccessEnabled: false, desktopUiPassword: '' });
    expect(wholePage.has('Saved, but failed to restart app')).toBe(true);
  });

  test('it says when a missing password kept it off', async () => {
    Object.assign(server.settings, { desktopLanAccessEnabled: true, desktopUiPassword: 'later', desktopLanAccessBlockedReason: 'missing-password' });
    await open({ desktop: true });
    expect(part('remote-access.lan')).toContain('the desktop app starts local-only');
  });
});

describe('adding a device', () => {
  /** Drawing the code takes a few turns of the event loop. */
  const askForCode = async (button = 'Add a device') => {
    await click(button);
    for (let turns = 0; turns < 100 && wholePage.has('Creating secure code…'); turns += 1) await settle(5);
  };
  const link = async () => {
    await click('Copy pairing link');
    return parsePairingConnectionPayload(server.copied.at(-1)!);
  };

  test('one code carries every route, and closes once a device has paired with it', async () => {
    Object.assign(server.transports, { lan: LAN, publicUrl: 'https://pi.example', relayAvailable: true, tailscale: { available: true, url: TAILNET, mode: 'public' } });
    await open();
    await askForCode();
    expect(wholePage.select('img')[0]?.getAttribute('src')).toMatch(/^data:image\/png/);
    expect(wholePage.lines()).toEqual(expect.arrayContaining([
      'Expires in 2:00', 'Public address · pi.example', 'Local network · 192.168.1.10', 'Tailscale · Public', 'Relay · works away from home', 'Waiting for device…',
    ]));
    expect(server.asked).toEqual({ allowedClientKinds: ['mobile', 'desktop'], serverUrl: LAN, includeRelay: true, includeDirect: true });
    expect(await link()).toMatchObject({
      pairingId: 'pair-1', secret: 'one-time', label: 'Studio',
      candidates: [{ type: 'tunnel', url: 'https://pi.example' }, { type: 'lan', url: LAN, priority: 10 }, { type: 'tailscale', url: TAILNET, mode: 'public' }, { type: 'relay', serverId: 'studio' }],
    });
    server.clients.push(device('tablet', { pairingId: 'pair-0' }));
    await pass(5_000);
    expect(wholePage.has('Scan with the PiChamber app')).toBe(true);
    server.clients.push(device('phone', { pairingId: 'pair-1' }));
    await pass(5_000);
    expect(toasts).toEqual(['Device connected.']);
    await pass(1_000);
    expect(wholePage.has('Waiting for device…')).toBe(false);
  });

  test.each<[string, Partial<PairingTransports>, string[]]>([
    ['a public address set over http', { publicUrl: 'http://203.0.113.5:4020' }, ['Public address · 203.0.113.5']],
    ['a private tailnet', { tailscale: { available: true, url: TAILNET, mode: 'private' } }, ['Tailscale · Private']],
    ['only the address this page was opened at', { requestUrl: 'https://pi.example' }, ['Public address · pi.example']],
  ])('its routes: %s', async (_what, transports, routes) => {
    Object.assign(server.transports, transports);
    await open();
    await askForCode();
    expect(wholePage.lines().filter((line) => /^(Public address|Local network|Tailscale) · /.test(line))).toEqual(routes);
    expect(wholePage.has('Waiting for device…')).toBe(true);
  });

  test('a screen reader hears the time left once a minute, then the last seconds', async () => {
    server.transports.lan = LAN;
    await open();
    await askForCode();
    const heard = () => wholePage.select('[aria-live="polite"]')[0]?.textContent;
    const times = [heard()];
    for (const ms of [30_000, 30_000, 45_000, 7_000]) { await pass(ms); times.push(heard()); }
    expect(times).toEqual(['Expires in less than 2 minutes', 'Expires in less than 2 minutes', 'Expires in less than a minute', 'Expires in less than a minute', 'Expires in 0:08']);
  });

  test('an expired code stays and says so, and a new one replaces it', async () => {
    server.transports.lan = LAN;
    await open();
    await askForCode();
    await pass(130_000);
    expect(wholePage.lines()).toContain('Code expired');
    expect(wholePage.has('Copy pairing link')).toBe(false);
    expect(toasts).toEqual([]);
    await askForCode('New code');
    expect(wholePage.lines()).toContain('Expires in 2:00');
    await askForCode('New code');
    expect(server.pairings.map(({ id }) => id)).toEqual(['pair-3']);
    await wholePage.press(wholePage.find('New code'), 'Escape');
    await settle();
    expect(server.pairings).toEqual([]);
  });

  test('a code made after the dialog closed is canceled', async () => {
    server.transports.lan = LAN;
    await open();
    const make = server.clientAuth.createPairingSession;
    let release = () => {};
    server.clientAuth.createPairingSession = async (input) => { await new Promise<void>((resolve) => { release = resolve; }); return make(input); };
    await click('Add a device');
    expect(wholePage.has('Creating secure code…')).toBe(true);
    await click('Cancel');
    await settle(release);
    await until(() => server.made === 1 && server.pairings.length === 0);
    expect([server.made, server.pairings]).toEqual([1, []]);
  });

  test('a refusal is shown, and can be tried again', async () => {
    server.transports.lan = LAN;
    await open();
    server.isDown = true;
    await askForCode();
    expect(alerts()).toContain('The server did not answer.');
    server.isDown = false;
    await askForCode('New code');
    expect(wholePage.has('Waiting for device…')).toBe(true);
  });

  test.each<[string, Partial<PairingTransports>, boolean, string[]]>([
    ['the desktop app', {}, true, ['Turn on local network', 'Set up Tailscale']],
    ['a server', { publicUrl: 'http://localhost:4020', requestUrl: 'http://[::1]:4020' }, false, ['Local network needs the server started with --lan.', 'Set up Tailscale']],
    ['a container', { inContainer: true, requestUrl: 'http://127.0.0.1:4020' }, false, ['PiChamber runs in a container. Set PICHAMBER_PUBLIC_URL to the address other devices use, then restart it.', 'Set up Tailscale']],
  ])('%s that no device can reach has no code, but says what to set up', async (_what, transports, desktop, offers) => {
    Object.assign(server.transports, transports);
    await open({ desktop });
    await askForCode();
    for (const text of offers) expect(wholePage.has(text)).toBe(true);
    expect([server.made, wholePage.has('Turn on local network')]).toEqual([0, desktop]);
    await click('Set up Tailscale');
    await pass(1_000);
    expect(wholePage.has('Set up Tailscale')).toBe(false);
  });
});

describe('devices with access', () => {
  const seconds = (ago: number) => new Date(Date.now() - ago * 1000).toISOString();

  test('each one says where it is', async () => {
    server.clients = [
      device('Phone', { devicePlatform: 'ios', lastUsedAt: seconds(30) }), device('Laptop', { devicePlatform: 'darwin', lastUsedAt: seconds(30), lastTransport: 'relay' }),
      device('Tablet', { devicePlatform: 'android', lastUsedAt: '2026-06-01T09:05:00' }), device('New one', { devicePlatform: 'toaster' }),
      device('This Mac', { clientKind: 'desktop-local', lastTransport: 'relay' }), device('Old', { lastUsedAt: seconds(5), revokedAt: seconds(1) }),
    ];
    await open();
    const text = part('remote-access.devices');
    for (const row of ['PhoneiOSConnected · Local network', 'LaptopmacOSConnected · Relay', 'TabletAndroidLast used Jun 1', 'New oneNever used', 'This MacThis deviceConnected · Local network', 'OldRevoked']) expect(text).toContain(row);
    expect([wholePage.find('Revoke Old').disabled, wholePage.find('Revoke Phone').disabled]).toEqual([true, false]);
  });

  test('one is revoked, then cleared; a waiting code can be canceled', async () => {
    server.clients = [device('Phone')];
    server.pairings = [{ id: 'pair-9', expiresAt: seconds(-600) }];
    await open();
    expect(part('remote-access.devices')).toContain('Waiting to connect…');
    await click('Cancel pairing for new device');
    await click('Revoke Phone');
    expect(part('remote-access.devices')).toContain('Revoked');
    await click('Clear revoked');
    expect(part('remote-access.devices')).toContain('No devices connected yet.');
    expect([server.pairings, server.clients]).toEqual([[], []]);
  });

  test('revoking the desktop app itself forgets its token', async () => {
    server.clients = [device('This Mac', { clientKind: 'desktop-local' })];
    await open({ desktop: true });
    await click('Revoke This Mac');
    expect(part('remote-access.devices')).toContain('Revoked');
    expect(server.hosts).toMatchObject({ defaultHostId: 'local', localClientToken: null });
  });

  test('a list that cannot be read says so and keeps what it had', async () => {
    server.clients = [device('Phone')];
    await open();
    server.isDown = true;
    await pass(5_000);
    expect(alerts()).toEqual([]);
    await click('Revoke Phone');
    expect(alerts()).toEqual(['The server did not answer.']);
    expect(wholePage.has('Phone')).toBe(true);
  });
});

describe('sign-in from a browser', () => {
  test.each([
    ['set', 'UI password is set.', 'No passkeys saved for this host yet.'],
    ['none', 'No UI password is set.', 'Passkeys are available only when the UI password lock is enabled.'],
    ['unknown', 'The UI password is set when the server starts.', 'Passkeys are available only when the UI password lock is enabled.'],
  ] as const)('a password that is %s', async (password, says, passkeys) => {
    server.password = password;
    await open();
    expect(part('remote-access.security')).toContain(says);
    expect(part('remote-access.passkeys')).toContain(passkeys);
    expect(wholePage.find('Add passkey').disabled).toBe(password !== 'set');
  });

  test('its passkeys can be deleted', async () => {
    server.passkeys = [{ id: 'k1', label: 'Studio Mac', createdAt: Date.parse('2026-06-01T09:05:00'), lastUsedAt: null }, { id: 'k2', label: 'Phone', createdAt: 1, lastUsedAt: Date.parse('2026-06-02T09:05:00') }];
    await open();
    expect(part('remote-access.passkeys')).toContain('Added Jun 1, 2026');
    expect(part('remote-access.passkeys')).toContain('Last used Jun 2, 2026');
    await click('Delete Phone');
    expect(server.passkeys.map(({ id }) => id)).toEqual(['k1']);
    expect([wholePage.has('Phone'), toasts]).toEqual([false, ['Passkey removed']]);
  });

  test.each([[false, 'Passkeys require HTTPS or localhost.'], [true, 'Failed to fetch']])('passkeys that cannot be used say why (secure page: %p)', async (isSecure, says) => {
    browser.isSecureContext = isSecure;
    server.isDown = isSecure;
    await open();
    expect(part('remote-access.passkeys')).toContain(says);
    expect(wholePage.find('Add passkey').disabled).toBe(true);
  });

  test('the desktop app has no passkeys', async () => {
    await open({ desktop: true });
    expect(wholePage.has('Add passkey')).toBe(false);
  });
});
