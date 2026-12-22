import { settle, setGlobal } from '@/test-kit/page';
import { pass } from '@/test-kit/clock';
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { buildPairingConnectionPayload, encodePairingConnectionPayload, type PairingEndpointCandidate } from './connectionPayload';
import type { DesktopHost, HostProbeResult } from './desktopHosts';

const key: JsonWebKey = { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' };
const relayTo = (serverId: string) => ({ relayUrl: 'wss://relay.example/', serverId, hostEncPubJwk: key });
const LOCAL = 'http://127.0.0.1:4020';
const [LAN, MOVED, TAILNET, PUBLIC] = ['http://192.168.1.10:3000', 'http://192.168.1.77:3000', 'https://box.tail.ts.net', 'https://pi.example'];

/** The machines this desktop can reach, by address, and what the app itself saved. */
class World {
  servers: Record<string, { id: string; health?: 'silent' | 'broken'; takesMs?: number; token?: string }> = {};
  /** Addresses a server says it can be reached at now. */
  addresses: Array<{ type: string; url: string }> = [];
  saved: { hosts: unknown[]; defaultHostId?: string | null; localOrigin?: string } = { hosts: [], defaultHostId: null, localOrigin: LOCAL };
  localToken = '';
  /** Who was shown a credential: `address credential`. */
  shown: string[] = [];
  redeemed: Array<Record<string, unknown>> = [];
  tunnels = 0;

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
    if (path.endsWith('/connection/candidates')) return Response.json({ serverId: server.id, candidates: this.addresses });
    return path === '/auth/session' ? new Response('', { status: bearer === `Bearer ${server.token}` ? 200 : 401 }) : new Response('', { status: 404 });
  }

  async invoke(command: string, args: Record<string, unknown>): Promise<unknown> {
    switch (command) {
      case 'desktop_hosts_get': return structuredClone(this.saved);
      case 'desktop_hosts_set': return Object.assign(this.saved, structuredClone(args.input));
      case 'desktop_local_client_token_get': return this.localToken;
      case 'desktop_install_id_get': return 'install-1';
      case 'desktop_host_probe': {
        const server = this.servers[args.url as string];
        if (server?.takesMs) await new Promise((resolve) => setTimeout(resolve, server.takesMs));
        if (!server) return { status: 'unreachable', latencyMs: 0 };
        if (args.expectedServerId && args.expectedServerId !== server.id) return { status: 'wrong-service', latencyMs: 1 };
        this.shown.push(`${args.url} ${args.clientToken}`);
        return { status: 'ok', latencyMs: 1, reportedServerId: server.id };
      }
      default: return null;
    }
  }
}

let world: World;
mock.module('@/lib/relay/tunnel-client', () => ({
  createRelayTunnelClient: ({ serverId }: { serverId: string }) => {
    world.tunnels += 1;
    return { fetch: (path: string, init?: RequestInit) => world.answer(serverId, path, init), close: () => { world.tunnels -= 1; }, openWebSocket: () => ({}) };
  },
}));
setGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  return world.answer(url.origin, url.pathname, init);
});
window.__PICHAMBER_ELECTRON__ = { runtime: 'electron' };
(window as unknown as { __PICHAMBER_DESKTOP__: unknown }).__PICHAMBER_DESKTOP__ = { invoke: (command: string, args: Record<string, unknown>) => world.invoke(command, args) };

const hosts = await import('./desktopHosts');
const { restoreDesktopRelayRuntime } = await import('./desktopRelayRestore');
const { buildLocalDesktopHost, resolveCurrentDesktopHost } = await import('./desktopCurrentHost');
const { getRuntimeApiBaseUrl, getRuntimeKey, switchRuntimeEndpoint } = await import('./runtime-switch');
const { getRuntimeBearerTokenSync } = await import('./runtime-auth');
const { isRelayModeActive } = await import('./relay/runtime-tunnel');

/** The server this window talks to, how, and with which token. */
const connection = () => [getRuntimeKey(), isRelayModeActive() ? 'relay' : getRuntimeApiBaseUrl(), getRuntimeBearerTokenSync()];
const host = (changes: Partial<DesktopHost> = {}): DesktopHost => ({ id: 'box', label: 'Box', url: LAN, apiUrl: LAN, clientToken: 'secret', ...changes });
const savedUrl = () => (world.saved.hosts[0] as DesktopHost).apiUrl;

beforeEach(async () => {
  world = new World();
  localStorage.clear();
  await settle(() => switchRuntimeEndpoint({ apiBaseUrl: LOCAL, runtimeKey: 'local' }));
});

describe('a pairing link', () => {
  const pair = async (candidates: PairingEndpointCandidate[], saved: DesktopHost[] = [], label?: string) => {
    const link = encodePairingConnectionPayload(buildPairingConnectionPayload({ pairingId: 'pair-1', secret: 'one-time', label, candidates }));
    const importing = hosts.importDesktopHostPairing(link, saved);
    importing.catch(() => {});
    await settle(5);
    await pass(5_000);
    return importing;
  };
  const lan = { type: 'lan', url: LAN } as const;
  const relay = { type: 'relay', ...relayTo('server-1') } as const;
  const old = host({ id: 'old', label: 'My box', clientToken: 'old', serverId: 'server-1' });

  test.each<[string, PairingEndpointCandidate[], DesktopHost[], Array<Partial<DesktopHost>>]>([
    ['adds a new server and remembers who it is', [lan], [], [{ label: LAN + '/', url: LAN, clientToken: `token-from-${LAN}`, serverId: 'server-1' }]],
    ['renews a server paired before at another address', [{ type: 'tailscale', url: TAILNET }], [old], [{ id: 'old', label: 'My box', url: TAILNET, clientToken: `token-from-${TAILNET}`, serverId: 'server-1' }]],
    ['renews one that was never identified', [lan], [host({ id: 'old' })], [{ id: 'old', clientToken: `token-from-${LAN}`, serverId: 'server-1' }]],
    ['leaves alone another server that had this address', [lan], [host({ id: 'old', serverId: 'server-2' })], [{ serverId: 'server-1' }, { id: 'old', serverId: 'server-2', clientToken: 'secret' }]],
    ['renews a server known by its relay', [lan, relay], [host({ id: 'old', url: 'relay://server-1', apiUrl: undefined, relay: relayTo('server-1') })], [{ id: 'old', url: LAN, relay: relayTo('server-1') }]],
    ['uses the relay when no address answers, and keeps the address', [relay, { type: 'lan', url: MOVED }], [], [{ url: MOVED, relay: relayTo('server-1'), clientToken: 'token-from-server-1' }]],
    ['works with a relay alone', [relay], [], [{ url: 'relay://server-1', apiUrl: undefined, relay: relayTo('server-1') }]],
  ])('%s', async (_, candidates, saved, expected) => {
    for (const address of [LAN, TAILNET, 'server-1']) world.servers[address] = { id: 'server-1' };
    const result = await pair(candidates, saved);
    expect(result.hosts).toMatchObject(expected);
    expect(result.hosts).toHaveLength(expected.length);
    expect(result.hostId).toBe(result.hosts[0]!.id);
    expect(world.tunnels).toBe(0);
  });

  test.each(['silent', 'broken'] as const)('saves a server whose identity check is %s, unidentified', async (health) => {
    world.servers[LAN] = { id: 'server-1', health };
    const [saved] = (await pair([lan], [], 'Studio')).hosts;
    expect([saved!.label, saved!.url, saved!.serverId]).toEqual(['Studio', LAN, undefined]);
  });

  test('names this install, so pairing again reuses its place on the server', async () => {
    world.servers[LAN] = { id: 'server-1' };
    await pair([lan]);
    expect(world.redeemed).toMatchObject([{ pairingId: 'pair-1', secret: 'one-time', clientKind: 'desktop', dedupeKey: 'desktop:install-1' }]);
    expect(world.shown).toEqual([]);
  });

  test('that nobody takes, or that is none, changes nothing', async () => {
    await expect(pair([lan, relay])).rejects.toThrow('pairing-redeem-failed');
    await expect(hosts.importDesktopHostPairing('pichamber://connect?v=2&p=broken', [])).rejects.toThrow('invalid-connect-link');
  });
});

describe('saved servers', () => {
  test('are read as saved by any version, without what cannot be used', async () => {
    world.saved = {
      hosts: [
        { id: 'a', label: 'A', url: LAN, api_url: TAILNET, client_token: 't', server_id: ' s ', requestHeaders: { ' X-Team ': ' core ', authorization: 'no', 'bad:name': 'x', 'X-Split': 'a\r\nb', empty: ' ' } },
        { id: 'b', label: 'B', url: 'relay://s', relay: { relay_url: 'wss://r', server_id: 's', host_enc_pub_jwk: key } },
        { id: 'c', label: 'C', url: LAN, relay: { relayUrl: 'wss://r' } },
        { id: 'no-url', label: 'D' }, null,
      ],
      ...{ default_host_id: 'a', initial_host_choice_completed: true, local_origin: LOCAL, localOrigin: undefined, defaultHostId: undefined },
    };
    expect(await hosts.desktopHostsGet()).toEqual({
      hosts: [
        { id: 'a', label: 'A', url: LAN, apiUrl: TAILNET, clientToken: 't', serverId: 's', requestHeaders: { 'X-Team': 'core' } },
        { id: 'b', label: 'B', url: 'relay://s', relay: { relayUrl: 'wss://r', serverId: 's', hostEncPubJwk: key } },
        { id: 'c', label: 'C', url: LAN },
      ],
      defaultHostId: 'a', initialHostChoiceCompleted: true, localOrigin: LOCAL,
    });
  });

  test('forget who they are when their address changes, not when it stays', () => {
    const box = host({ serverId: 'server-1' });
    expect(hosts.withEditedDesktopHostUrl(box, MOVED)).toEqual({ ...host(), url: MOVED, apiUrl: MOVED });
    expect(hosts.withEditedDesktopHostUrl(box, `${LAN}#here`).serverId).toBe('server-1');
  });

  test.each([
    [`${PUBLIC}/connect?t=secret`, { persistedUrl: PUBLIC, redeemUrl: `${PUBLIC}/connect?t=secret`, kind: 'tunnel-connect-link' }],
    [`${PUBLIC}/connect/?t=secret`, { persistedUrl: PUBLIC, redeemUrl: `${PUBLIC}/connect/?t=secret`, kind: 'tunnel-connect-link' }],
    [` ${PUBLIC}/connect#x `, { persistedUrl: `${PUBLIC}/connect`, redeemUrl: null, kind: 'normal-host' }],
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

  test('that answer nonsense count as unreachable', async () => {
    world.invoke = async () => ({ status: 'fine', latency_ms: 7 });
    expect(await hosts.desktopHostProbe(LAN)).toEqual({ status: 'unreachable', latencyMs: 7 });
  });

  test.each<[string, Partial<World['servers'][string]> | null, HostProbeResult['status']]>([
    ['signs in', { token: 'secret' }, 'ok'], ['refuses the token', { token: 'other' }, 'auth'],
    ['is broken', { health: 'broken' }, 'unreachable'], ['never answers', { health: 'silent' }, 'unreachable'], ['is gone', null, 'unreachable'],
  ])('checked over the relay: one that %s', async (_, server, status) => {
    if (server) world.servers['server-1'] = { id: 'server-1', ...server };
    const check = async (keepTunnel: boolean) => {
      const probe = hosts.probeRelayDesktopHost(relayTo('server-1'), { clientToken: 'secret', requestHeaders: { Authorization: 'no' }, keepTunnel });
      await settle(5);
      await pass(8_000);
      return probe;
    };
    expect((await check(false)).status).toBe(status);
    expect(world.tunnels).toBe(0);
    await check(true);
    expect(world.tunnels).toBe(status === 'ok' ? 1 : 0);
  });
});

describe('opening the app', () => {
  const box = host({ relay: relayTo('server-1') });
  /** Reload: the window knows the server it was on, not the token. */
  const open = async (saved: DesktopHost[], on: { key: string; url: string } | null = null, target?: string) => {
    Object.assign(world.saved, { hosts: saved, defaultHostId: 'box' });
    await settle(() => switchRuntimeEndpoint({ apiBaseUrl: on?.url ?? `${PUBLIC}/other`, runtimeKey: on?.key }));
    await settle(() => { void restoreDesktopRelayRuntime(target); });
    await settle(10);
  };

  test.each<[string, DesktopHost[], { key: string; url: string } | null, unknown[]]>([
    ['the default server', [host()], null, ['host:box', LAN, 'secret']],
    ['the server it was on', [host({ id: 'other', url: PUBLIC, apiUrl: PUBLIC }), host()], { key: 'host:other', url: PUBLIC }, ['host:other', PUBLIC, 'secret']],
    ['a server without a saved token', [host({ clientToken: undefined })], { key: 'host:box', url: LAN }, ['host:box', LAN, '']],
    ['a server it reached by its address', [box], { key: 'host:box', url: LAN }, ['host:box', LAN, 'secret']],
    ['a server it reached over the relay', [box], { key: 'host:box', url: LOCAL }, ['host:box', 'relay', 'secret']],
    ['this computer', [host()], { key: 'local', url: LOCAL }, ['local', LOCAL, 'local-token']],
  ])('signs in to %s', async (_, saved, on, expected) => {
    world.localToken = 'local-token';
    await open(saved, on);
    expect(connection()).toEqual(expected);
  });

  test('uses the address when it answers, the relay when it does not, or is somebody else\'s', async () => {
    world.servers[LAN] = { id: 'server-1' };
    await open([box]);
    expect(connection()).toEqual(['host:box', LAN, 'secret']);
    for (const servers of [{}, { [LAN]: { id: 'server-2' } }]) {
      Object.assign(world, { servers, shown: [] });
      await open([box]);
      expect([...connection(), world.shown]).toEqual(['host:box', 'relay', 'secret', []]);
    }
  });

  test.each([true, false])('takes the relay after 1.5 s, then the address if it answers late (still here: %p)', async (stays) => {
    world.servers[LAN] = { id: 'server-1', takesMs: 3_000 };
    await open([box]);
    await pass(1_500);
    expect(connection()).toEqual(['host:box', 'relay', 'secret']);
    if (!stays) await settle(() => switchRuntimeEndpoint({ apiBaseUrl: LOCAL, runtimeKey: 'local' }));
    await pass(1_500);
    expect(connection()).toEqual(stays ? ['host:box', LAN, 'secret'] : ['local', LOCAL, '']);
  });

  test('does nothing for a server that is not saved', async () => {
    await open([box], null, 'gone');
    expect(connection()).toEqual([`url:${PUBLIC}/other`, `${PUBLIC}/other`, '']);
  });

  describe('over the relay looks for a direct way after 5 s', () => {
    const answers = [LAN, MOVED, TAILNET, PUBLIC];
    test.each<[string, string[], string[], DesktopHost, string, string]>([
      ['finds the server where it moved', [MOVED], [MOVED], box, MOVED, MOVED],
      ['takes a public address that proves itself', [PUBLIC], [PUBLIC, MOVED], box, PUBLIC, PUBLIC],
      ['passes one that does not answer', [MOVED], [PUBLIC, MOVED], box, MOVED, MOVED],
      ['uses Tailscale only without a local address', [TAILNET], [TAILNET], box, TAILNET, TAILNET],
      ['remembers a moved address for next time', [], [MOVED], box, 'relay', MOVED],
      ['never remembers an https one that did not answer', [], [PUBLIC], box, 'relay', LAN],
      ['keeps the address with no news', [], [], box, 'relay', LAN],
      ['never replaces an https address', [MOVED], [MOVED], { ...box, apiUrl: PUBLIC }, 'relay', PUBLIC],
    ])('%s', async (_, up, reported, saved, reached, kept) => {
      world.servers['server-1'] = { id: 'server-1' };
      await open([saved]);
      for (const address of answers) if (up.includes(address)) world.servers[address] = { id: 'server-1' };
      world.addresses = reported.map((url) => ({ type: url === TAILNET ? 'tailscale' : url === PUBLIC ? 'tunnel' : 'lan', url }));
      await pass(5_000);
      await settle(10);
      expect([connection(), savedUrl()]).toEqual([['host:box', reached, 'secret'], kept]);
    });

    test('but not on the word of another server, nor after you left', async () => {
      world.addresses = [{ type: 'lan', url: MOVED }];
      world.servers = { 'server-1': { id: 'server-2' }, [MOVED]: { id: 'server-1' } };
      await open([box]);
      await pass(5_000);
      expect([connection()[1], savedUrl(), world.shown.filter((line) => line.startsWith(MOVED))]).toEqual(['relay', LAN, []]);
      world.servers['server-1'] = { id: 'server-1' };
      await open([box]);
      await settle(() => switchRuntimeEndpoint({ apiBaseUrl: LOCAL, runtimeKey: 'local' }));
      await pass(5_000);
      expect([connection()[1], savedUrl()]).toEqual([LOCAL, LAN]);
    });
  });
});

test.each<[string, { apiBaseUrl: string; runtimeKey?: string }, DesktopHost[], string]>([
  ['this computer', { apiBaseUrl: LOCAL }, [host()], 'Local'],
  ['a server by its address', { apiBaseUrl: `${LAN}/` }, [host()], 'Box'],
  ['a server on the relay, whose address is the window\'s own', { apiBaseUrl: LOCAL, runtimeKey: 'host:box' }, [host({ relay: relayTo('server-1') })], 'Box'],
])('the window names %s', async (_, endpoint, saved, label) => {
  await settle(() => switchRuntimeEndpoint(endpoint));
  expect(resolveCurrentDesktopHost([buildLocalDesktopHost(LOCAL), ...saved]).label).toBe(label);
});
