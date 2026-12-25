import { mountHook, settle, setGlobal } from '@/test-kit/page';
import { pass } from '@/test-kit/clock';
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { buildPairingConnectionPayload, encodePairingConnectionPayload, type PairingEndpointCandidate } from './connectionPayload';
import type { DesktopHost } from './desktopHosts';

const LOCAL = 'http://127.0.0.1:4020';
const [LAN, MOVED, TAILNET, PUBLIC] = ['http://192.168.1.10:3000', 'http://192.168.1.77:3000', 'https://box.tail.ts.net', 'https://pi.example'];

/** The machines this desktop can reach, by address, and what the app itself saved. */
class World {
  servers: Record<string, { id: string; health?: 'silent' | 'broken'; refuses?: boolean }> = {};
  saved: { hosts: unknown[]; defaultHostId?: string | null; localOrigin?: string } = { hosts: [], defaultHostId: null, localOrigin: LOCAL };
  localToken = '';
  /** Who was shown a credential: `address credential`. */
  shown: string[] = [];
  redeemed: Array<Record<string, unknown>> = [];

  async answer(address: string, path: string, init: RequestInit = {}): Promise<Response> {
    const server = this.servers[address];
    if (!server) throw new Error('unreachable');
    const bearer = new Headers(init.headers).get('Authorization');
    if (bearer) this.shown.push(`${address} ${bearer}`);
    if (path === '/health') {
      if (server.health === 'silent') return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
      return server.health === 'broken' ? new Response('', { status: 500 }) : Response.json({ serverId: server.id });
    }
    if (path.endsWith('/pairing/redeem')) {
      this.redeemed.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Response.json({ clientToken: `token-from-${address}` });
    }
    return new Response('', { status: 404 });
  }

  async invoke(command: string, args: Record<string, unknown>): Promise<unknown> {
    switch (command) {
      case 'desktop_hosts_get': return structuredClone(this.saved);
      case 'desktop_hosts_set': return Object.assign(this.saved, structuredClone(args.input));
      case 'desktop_local_client_token_get': return this.localToken;
      case 'desktop_install_id_get': return 'install-1';
      case 'desktop_host_probe': {
        const server = this.servers[args.url as string];
        if (!server) return { status: 'unreachable', latencyMs: 0 };
        if (args.expectedServerId && args.expectedServerId !== server.id) return { status: 'wrong-service', latencyMs: 1 };
        this.shown.push(`${args.url} ${args.clientToken}`);
        return { status: server.refuses ? 'auth' : 'ok', latencyMs: 1, reportedServerId: server.id };
      }
      default: return null;
    }
  }
}

let world: World;
/** Errors shown to the person. */
const told: string[] = [];
mock.module('@/components/ui', () => ({ toast: { error: (message: string) => told.push(message) } }));
setGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  return world.answer(url.origin, url.pathname, init);
});
window.__PICHAMBER_ELECTRON__ = { runtime: 'electron' };
(window as unknown as { __PICHAMBER_DESKTOP__: unknown }).__PICHAMBER_DESKTOP__ = { invoke: (command: string, args: Record<string, unknown>) => world.invoke(command, args) };

const hosts = await import('./desktopHosts');
const { redeemDesktopHostPairing, withPairedDesktopHost } = await import('./desktopHostPairing');
const { useDesktopServers } = await import('@/components/servers/useDesktopServers');
const { restoreDesktopHost } = await import('./desktopHostRestore');
const { buildLocalDesktopHost, resolveCurrentDesktopHost } = await import('./desktopCurrentHost');
const { getRuntimeApiBaseUrl, getRuntimeKey, switchRuntimeEndpoint } = await import('./runtime-switch');
const { getRuntimeBearerTokenSync } = await import('./runtime-auth');

/** The server this window talks to, where, and with which token. */
const connection = () => [getRuntimeKey(), getRuntimeApiBaseUrl(), getRuntimeBearerTokenSync()];
const host = (changes: Partial<DesktopHost> = {}): DesktopHost => ({ id: 'box', label: 'Box', url: LAN, apiUrl: LAN, clientToken: 'secret', ...changes });

beforeEach(async () => {
  world = new World();
  localStorage.clear();
  await settle(() => switchRuntimeEndpoint({ apiBaseUrl: LOCAL, runtimeKey: 'local' }));
});

describe('a pairing link', () => {
  const pair = async (candidates: PairingEndpointCandidate[], saved: DesktopHost[] = [], label?: string) => {
    const link = encodePairingConnectionPayload(buildPairingConnectionPayload({ pairingId: 'pair-1', secret: 'one-time', label, candidates }));
    const importing = redeemDesktopHostPairing(link).then((paired) => withPairedDesktopHost(saved, paired));
    importing.catch(() => {});
    await settle(5);
    await pass(5_000);
    return importing;
  };
  const lan = { type: 'lan', url: LAN } as const;
  const old = host({ id: 'old', label: 'My box', clientToken: 'old', serverId: 'server-1' });

  test.each<[string, PairingEndpointCandidate[], DesktopHost[], Array<Partial<DesktopHost>>]>([
    ['adds a new server and remembers who it is', [lan], [], [{ label: LAN + '/', url: LAN, clientToken: `token-from-${LAN}`, serverId: 'server-1' }]],
    ['renews a server paired before at another address', [{ type: 'tailscale', url: TAILNET }], [old], [{ id: 'old', label: 'My box', url: TAILNET, clientToken: `token-from-${TAILNET}`, serverId: 'server-1' }]],
    // The desktop app saves addresses with a slash at the end; links have none.
    ['renews one that was never identified', [lan], [host({ id: 'old', url: `${LAN}/`, apiUrl: `${LAN}/` })], [{ id: 'old', clientToken: `token-from-${LAN}`, serverId: 'server-1' }]],
    ['leaves alone another server that had this address', [lan], [host({ id: 'old', serverId: 'server-2' })], [{ serverId: 'server-1' }, { id: 'old', serverId: 'server-2', clientToken: 'secret' }]],
    ['passes an address that does not answer', [{ type: 'lan', url: MOVED }, { type: 'tailscale', url: TAILNET }], [], [{ url: TAILNET, clientToken: `token-from-${TAILNET}` }]],
  ])('%s', async (_, candidates, saved, expected) => {
    for (const address of [LAN, TAILNET]) world.servers[address] = { id: 'server-1' };
    const result = await pair(candidates, saved);
    expect(result).toMatchObject(expected);
    expect(result).toHaveLength(expected.length);
  });

  test.each(['silent', 'broken'] as const)('saves a server whose identity check is %s, unidentified', async (health) => {
    world.servers[LAN] = { id: 'server-1', health };
    const [saved] = await pair([lan], [], 'Studio');
    expect([saved!.label, saved!.url, saved!.serverId]).toEqual(['Studio', LAN, undefined]);
  });

  test('names this install, so pairing again reuses its place on the server', async () => {
    world.servers[LAN] = { id: 'server-1' };
    await pair([lan]);
    expect(world.redeemed).toMatchObject([{ pairingId: 'pair-1', secret: 'one-time', clientKind: 'desktop', dedupeKey: 'desktop:install-1' }]);
    expect(world.shown).toEqual([]);
  });

  test('that nobody takes, or that is none, changes nothing', async () => {
    await expect(pair([lan])).rejects.toThrow('Could not pair with that server. Check that it is running, or make a new link.');
    await expect(redeemDesktopHostPairing('pichamber://connect?v=2&p=broken')).rejects.toThrow('Invalid PiChamber connection link.');
  });
});

describe('saved servers', () => {
  test('forget who they are when their address changes, not when it stays', () => {
    const box = host({ serverId: 'server-1' });
    expect(hosts.withEditedDesktopHostUrl(box, MOVED)).toEqual({ ...host(), url: MOVED, apiUrl: MOVED });
    expect(hosts.withEditedDesktopHostUrl(box, `${LAN}#here`).serverId).toBe('server-1');
  });

  test.each([
    [`${PUBLIC}/connect?t=secret`, { persistedUrl: PUBLIC, redeemUrl: `${PUBLIC}/connect?t=secret` }],
    [`${PUBLIC}/connect/?t=secret`, { persistedUrl: PUBLIC, redeemUrl: `${PUBLIC}/connect/?t=secret` }],
    [` ${PUBLIC}/connect#x `, { persistedUrl: `${PUBLIC}/connect`, redeemUrl: null }],
    ['ftp://pi.example', null], ['pi.example', null], ['', null],
  ] as const)('added as "%s"', (typed, expected) => expect(hosts.resolveDesktopHostUrl(typed)).toEqual(expected as never));

  test('are shown without passwords or tokens', () => {
    expect(hosts.redactSensitiveUrl('https://me:pw@pi.example/a?t=1&api_key=2&myToken=3&page=4'))
      .toBe('https://pi.example/a?t=%5BREDACTED%5D&api_key=%5BREDACTED%5D&myToken=%5BREDACTED%5D&page=4');
    expect(hosts.redactSensitiveUrl('not a url')).toBe('not a url');
  });

  test.each([
    [`${PUBLIC}/anything`, PUBLIC, true], [`${PUBLIC}/app/x`, `${PUBLIC}/app/`, true], [`${PUBLIC}/apple`, `${PUBLIC}/app`, false],
    [`${PUBLIC}/?a=1`, `${PUBLIC}/?a=2`, false], [PUBLIC, TAILNET, false], ['', PUBLIC, false],
  ])('"%s" is at "%s": %p', (at, url, expected) => expect(hosts.locationMatchesHost(at, url)).toBe(expected));

});

describe('opening the app', () => {
  /** Reload: the window knows the server it was on, not the token. */
  const open = async (saved: DesktopHost[], on: { key: string; url: string } | null = null) => {
    Object.assign(world.saved, { hosts: saved, defaultHostId: 'box' });
    await settle(() => switchRuntimeEndpoint({ apiBaseUrl: on?.url ?? `${PUBLIC}/other`, runtimeKey: on?.key }));
    await settle(() => { void restoreDesktopHost(); });
    await settle(10);
  };

  test.each<[string, DesktopHost[], { key: string; url: string } | null, unknown[]]>([
    ['the default server', [host()], null, ['host:box', LAN, 'secret']],
    ['the server it was on', [host({ id: 'other', url: PUBLIC, apiUrl: PUBLIC }), host()], { key: 'host:other', url: PUBLIC }, ['host:other', PUBLIC, 'secret']],
    ['a server without a saved token', [host({ clientToken: undefined })], { key: 'host:box', url: LAN }, ['host:box', LAN, '']],
    ['this computer', [host()], { key: 'local', url: LOCAL }, ['local', LOCAL, 'local-token']],
  ])('signs in to %s', async (_, saved, on, expected) => {
    world.localToken = 'local-token';
    await open(saved, on);
    expect(connection()).toEqual(expected);
  });

});

test.each<[string, { apiBaseUrl: string; runtimeKey?: string }, DesktopHost[], string]>([
  ['this computer', { apiBaseUrl: LOCAL }, [host()], 'Local'],
  ['a server by its address', { apiBaseUrl: `${LAN}/` }, [host()], 'Box'],
])('the window names %s', async (_, endpoint, saved, label) => {
  await settle(() => switchRuntimeEndpoint(endpoint));
  expect(resolveCurrentDesktopHost([buildLocalDesktopHost(LOCAL), ...saved]).label).toBe(label);
});

describe('the server list', () => {
  const open = async (...saved: DesktopHost[]) => {
    world.saved.hosts = saved;
    const list = await mountHook(useDesktopServers, {});
    await settle();
    const servers = () => list.current;
    return {
      servers,
      do: async (work: () => Promise<unknown>) => { await settle(() => { void work(); }); await settle(10); },
      rows: () => servers().items.map(({ label, status, isCurrent, isDefault }) => [label, status, isCurrent && 'current', isDefault && 'default'].filter(Boolean).join(' ')),
    };
  };
  const input = (about: object = {}) => ({ label: '', url: MOVED, token: ' new ', headers: [{ id: '1', name: 'X-Team', value: 'core' }, { id: '2', name: 'Authorization', value: 'no' }], ...about });
  const savedHosts = () => world.saved.hosts as DesktopHost[];

  test('adds, edits, picks a default, and removes', async () => {
    const { servers, rows, do: act } = await open();
    expect(rows()).toEqual(['Local unknown current default']);
    await act(() => servers().addManualServer(input()));
    const { id } = savedHosts()[0]!;
    expect(savedHosts()).toEqual([{ id, label: `${MOVED}/`, url: MOVED, apiUrl: MOVED, clientToken: 'new', requestHeaders: { 'X-Team': 'core' } }]);
    await act(() => servers().updateServer(id, input({ label: ' Den ', url: LAN, token: '', headers: [] })));
    expect(savedHosts()).toEqual([{ id, label: 'Den', url: LAN, apiUrl: LAN }]);
    await act(() => servers().setDefaultServer(id));
    expect(rows()).toEqual(['Local unknown current', 'Den unknown default']);
    await act(() => servers().removeServer(id));
    expect([rows(), savedHosts(), world.saved.defaultHostId]).toEqual([['Local unknown current default'], [], 'local']);
    await act(() => servers().addManualServer(input({ url: 'ftp://x' })));
    expect([servers().error, savedHosts()]).toEqual(['Invalid URL (must be http/https)', []]);
  });

  test('keeps what was saved elsewhere since the list was read', async () => {
    const { servers, rows, do: act } = await open(host());
    // Another window added a server, and the first one's address and identity were learned.
    world.saved.hosts = [host({ id: 'attic', label: 'Attic' }), host({ apiUrl: MOVED, serverId: 'server-1' })];
    await act(() => servers().addManualServer(input({ url: PUBLIC, label: 'Den' })));
    expect(savedHosts()).toMatchObject([{ label: 'Den' }, { label: 'Attic' }, { label: 'Box', apiUrl: MOVED, serverId: 'server-1' }]);
    expect(rows()).toHaveLength(4);
  });

  test('says why a pairing link did not work', async () => {
    const { servers, do: act } = await open();
    const link = encodePairingConnectionPayload(buildPairingConnectionPayload({ pairingId: 'p', secret: 's', candidates: [{ type: 'lan', url: LAN }] }));
    await act(() => servers().importPairingLink('nonsense'));
    expect(servers().error).toBe('Invalid PiChamber connection link.');
    await act(() => servers().importPairingLink(link));
    expect([servers().error, savedHosts()]).toEqual(['Could not pair with that server. Check that it is running, or make a new link.', []]);
    world.servers[LAN] = { id: 'server-1' };
    await act(() => servers().importPairingLink(link));
    expect([servers().error, savedHosts()]).toMatchObject([null, [{ url: LAN, serverId: 'server-1' }]]);
  });

  test('checks every server, and moves the window to one that answers', async () => {
    const { servers, rows, do: act } = await open(
      host({ id: 'direct', label: 'Direct' }),
      host({ id: 'refused', label: 'Refused', url: TAILNET, apiUrl: TAILNET }),
      host({ id: 'moved', label: 'Moved', url: MOVED, apiUrl: MOVED, serverId: 'server-1' }),
      host({ id: 'gone', label: 'Gone', url: PUBLIC, apiUrl: PUBLIC }),
    );
    Object.assign(world.servers, { [LOCAL]: { id: 'me' }, [LAN]: { id: 'server-2' }, [TAILNET]: { id: 'server-3', refuses: true }, [MOVED]: { id: 'server-4' } });
    await act(() => servers().probeAll(servers().allHosts));
    expect(rows()).toEqual(['Local connected current default', 'Direct connected', 'Gone offline', 'Moved wrong-service', 'Refused sign-in-required']);
    // An address that is another server's by now never sees the token.
    expect(world.shown.filter((line) => line.startsWith(MOVED))).toEqual([]);

    const arrived: string[] = [];
    const go = async (id: string) => {
      told.length = 0;
      await act(() => servers().switchToHost(id, { onSwitched: () => arrived.push(id) }));
      return [...connection(), told[0] ?? null];
    };
    expect(await go('direct')).toEqual(['host:direct', LAN, 'secret', null]);
    expect(rows()[0]).toBe('Direct connected current');
    expect(await go('gone')).toEqual(['host:direct', LAN, 'secret', 'Server "Gone" is unreachable']);
    expect(await go('moved')).toEqual(['host:direct', LAN, 'secret', 'Server "Moved" is unreachable']);
    // One that wants a sign-in asks for it once the window is there.
    expect(await go('refused')).toEqual(['host:refused', TAILNET, 'secret', null]);
    expect(arrived).toEqual(['direct', 'refused']);
  });
});
