import { act, setGlobal, settle } from '@/test-kit/page';
import { pass } from '@/test-kit/clock';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { RelayRuntimeDescriptor } from './relay/runtime-tunnel';

const [HOME, BOX, OTHER] = ['http://127.0.0.1:3000', 'https://box.example', 'https://other.example'];
const relay: RelayRuntimeDescriptor = { relayUrl: 'wss://relay.example', serverId: 'server-1', hostEncPubJwk: { kty: 'EC', x: 'x' }, grant: 'one-time' };

type Sent = { to: string; url: string; auth: string | null; headers: Headers; method: string; body?: BodyInit | null; signal?: AbortSignal | null };
let sent: Sent[];
let isNative = false;
/** What a server does with a request. By default it mints a token per request, or says ok. */
let serve: (request: Sent) => Response | Promise<Response>;
const mint = () => Response.json({ token: `url-token-${mints().length}`, expiresAt: Date.now() + 60_000 });
const mints = () => sent.filter(({ url }) => url.endsWith('/auth/url-token'));
const take = async (to: string, input: RequestInfo | URL, init: RequestInit = {}) => {
  const request = input instanceof Request ? input : null;
  const headers = new Headers(init.headers ?? request?.headers);
  const taken = { to, url: request?.url ?? String(input), auth: headers.get('Authorization'), headers, method: init.method ?? request?.method ?? 'GET', body: init.body, signal: init.signal };
  sent.push(taken);
  return serve(taken);
};
mock.module('./relay/tunnel-client', () => ({ createRelayTunnelClient: () => ({ fetch: (input: string | Request, init?: RequestInit) => take('relay', input, init), close: () => {} }) }));
mock.module('./platform', () => ({ isCapacitorApp: () => isNative }));
setGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => take('network', input, init));

const auth = await import('./runtime-auth');
const { runtimeFetch, installRuntimeFetchBridge } = await import('./runtime-fetch');
const { runtimeUpload } = await import('./runtime-upload');
const { configureRuntimeUrlResolver, getRuntimeUrlResolver, createRuntimeUrlResolver } = await import('./runtime-url');
const { getActiveRelayDescriptor } = await import('./relay/runtime-tunnel');
const runtime = await import('./runtime-switch');

const page = window as unknown as Record<string, unknown>;
const switchTo = (apiBaseUrl: string, options: Partial<Parameters<typeof runtime.switchRuntimeEndpoint>[0]> = {}) =>
  settle(() => runtime.switchRuntimeEndpoint({ apiBaseUrl, ...options }));

beforeEach(() => {
  sent = [];
  isNative = false;
  serve = ({ url }) => (url.endsWith('/auth/url-token') ? mint() : Response.json({ ok: true }));
});

test('before a server is chosen, the page names the one it was opened for, working it out once', () => {
  Object.assign(page, { __PICHAMBER_API_BASE_URL__: `${BOX}/app/`, __PICHAMBER_LOCAL_ORIGIN__: HOME });
  expect(runtime.getRuntimeKey()).toBe(`url:${BOX}/app`);
  const NativeURL = globalThis.URL;
  setGlobal('URL', class { constructor() { throw new Error('This runs on every render.'); } });
  expect(runtime.getRuntimeKey()).toBe(`url:${BOX}/app`);
  setGlobal('URL', NativeURL);
  page.__PICHAMBER_API_BASE_URL__ = `${HOME}/`;
  expect(runtime.getRuntimeKey()).toBe('local');
  page.__PICHAMBER_LOCAL_ORIGIN__ = OTHER;
  expect(runtime.getRuntimeKey()).toBe(`url:${HOME}`);
});

describe('switching servers', () => {
  test('is told before and after, and remembered for the next start', async () => {
    await switchTo(HOME);
    const told: unknown[] = [];
    const stop = [
      runtime.subscribeRuntimeEndpointWillChange((detail) => told.push([runtime.getRuntimeKey(), detail.runtimeKey])),
      runtime.subscribeRuntimeEndpointChanged(({ previousRuntimeKey }) => told.push([runtime.getRuntimeKey(), previousRuntimeKey])),
    ];
    const generation = runtime.getRuntimeEndpointGeneration();
    await switchTo(BOX, { runtimeKey: 'host:box' });
    stop.forEach((leave) => leave());
    await switchTo(BOX, { runtimeKey: 'host:box' });
    expect(told).toEqual([[`url:${HOME}`, 'host:box'], ['host:box', `url:${HOME}`]]);
    expect(runtime.getRuntimeEndpointGeneration()).toBe(generation + 2);
    expect(JSON.parse(localStorage.getItem('pichamber:lastRuntimeEndpoint.v1')!)).toEqual({ apiBaseUrl: BOX, runtimeKey: 'host:box' });
    await switchTo('', { runtimeKey: 'mobile-disconnected' });
    expect(localStorage.getItem('pichamber:lastRuntimeEndpoint.v1')).toBeNull();
  });

  test('never shows one server the other\'s token', async () => {
    Object.defineProperty(page, '__PICHAMBER_API_BASE_URL__', { configurable: true, value: HOME, writable: false });
    await switchTo(BOX, { clientToken: 'box-secret' });
    await switchTo(OTHER, { clientToken: 'other-secret' });
    await auth.refreshRuntimeUrlAuthToken();
    expect(mints().map(({ url, auth: shown }) => [url, shown])).toEqual([
      [`${BOX}/auth/url-token`, 'Bearer box-secret'], [`${OTHER}/auth/url-token`, 'Bearer other-secret'],
    ]);
    Object.defineProperty(page, '__PICHAMBER_API_BASE_URL__', { configurable: true, value: HOME, writable: true });
  });

  test('drops the link token the old server still sends', async () => {
    let answer!: (response: Response) => void;
    serve = () => new Promise((resolve) => { answer = resolve; });
    await switchTo(BOX);
    const late = answer;
    serve = mint;
    await switchTo(OTHER);
    await settle(() => late(Response.json({ token: 'from-box', expiresAt: Date.now() + 60_000 })));
    expect(auth.getRuntimeUrlAuthTokenSync()).toBe('url-token-2');
  });

  test('to a relay sends everything of the server\'s through it, and nothing else', async () => {
    await switchTo(HOME, { relay, clientToken: 'secret' });
    expect(getActiveRelayDescriptor()).toEqual({ relayUrl: relay.relayUrl, serverId: 'server-1', hostEncPubJwk: relay.hostEncPubJwk });
    await runtimeFetch('/api/fs/list', { query: { path: '/a b', none: undefined }, method: 'POST' });
    await runtimeFetch(new Request(`${window.location.origin}/health`));
    await runtimeFetch(`${OTHER}/api/x`);
    expect(sent.map(({ to, url, auth: shown }) => [to, url, shown])).toEqual([
      ['relay', '/auth/url-token', 'Bearer secret'],
      ['relay', '/api/fs/list?path=%2Fa+b', 'Bearer secret'],
      ['relay', `${window.location.origin}/health`, 'Bearer secret'],
      ['network', `${OTHER}/api/x`, null],
    ]);
  });
});

describe('a request', () => {
  beforeEach(async () => {
    await switchTo(BOX, { clientToken: 'secret', requestHeaders: { ' X-Team ': ' core ', authorization: 'no', empty: '' } });
    sent = [];
  });

  test.each<[string, string | URL | Request, string, string | null]>([
    ['a path of the server', '/api/x?a=1', `${BOX}/api/x?a=1`, 'Bearer secret'],
    ['its health check', '/health', `${BOX}/health`, 'Bearer secret'],
    ['an address of the page, meant for the server', new URL('/auth/me', window.location.href), `${BOX}/auth/me`, 'Bearer secret'],
    ['a request for it', new Request(`${window.location.origin}/api/x`), `${BOX}/api/x`, 'Bearer secret'],
    ['its full address', `${BOX}/api/x`, `${BOX}/api/x`, 'Bearer secret'],
    ['another page of it', `${BOX}/index.html`, `${BOX}/index.html`, null],
    ['somebody else\'s api', `${OTHER}/api/x`, `${OTHER}/api/x`, null],
    ['a file of the page', '/logo.svg', '/logo.svg', null],
  ])('for %s', async (_, input, url, shown) => {
    await runtimeFetch(input instanceof Request ? input.clone() : input);
    expect(sent.map((request) => [request.url, request.auth, request.headers.get('X-Team')])).toEqual([[url, shown, shown && 'core']]);
  });

  test('keeps its own sign-in and header, and carries any letter', async () => {
    await runtimeFetch('/api/x', { headers: { Authorization: 'Basic me', 'X-Team': 'mine', 'X-Path': '/código', 'X-Dir': '/данные' } });
    const { headers } = sent[0]!;
    expect(['Authorization', 'X-Team', 'X-Path', 'X-Dir'].map((name) => headers.get(name))).toEqual(['Basic me', 'mine', '/código', encodeURIComponent('/данные')]);
  });

  test('that others make too is sent once, and each reads the answer', async () => {
    const read = () => runtimeFetch('/api/pi/health').then((response) => response.json());
    expect(await Promise.all([read(), read(), read()])).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    expect(sent).toHaveLength(1);
    await read();
    expect(sent).toHaveLength(2);
    const { signal } = new AbortController();
    for (const init of [{ signal }, { method: 'POST' }]) {
      sent = [];
      await Promise.all([runtimeFetch('/api/pi/health', init), runtimeFetch('/api/pi/health', init)]);
      expect(sent).toHaveLength(2);
    }
  });

  test.each(['init', 'request'])('given up on a phone stops, though the phone\'s own fetch does not (signal in the %s)', async (place) => {
    isNative = true;
    serve = () => new Promise(() => {});
    const controller = new AbortController();
    const { signal } = controller;
    const start = () => (place === 'init' ? runtimeFetch('/api/x', { signal }) : runtimeFetch(new Request(`${BOX}/api/x`, { signal })));
    const waiting = start();
    controller.abort();
    await expect(waiting).rejects.toThrow('abort');
    sent = [];
    await expect(start()).rejects.toThrow('abort');
    expect(sent).toEqual([]);
  });

  test('made with the page\'s own fetch reaches the server too', async () => {
    installRuntimeFetchBridge();
    await window.fetch('/api/x');
    await window.fetch(new Request(`${window.location.origin}/api/y`, { method: 'PUT' }));
    await window.fetch(new URL(`${BOX}/api/z`));
    await window.fetch(`${OTHER}/api/x`);
    expect(sent.map(({ url, method, auth: shown }) => [url, method, shown])).toEqual([
      [`${BOX}/api/x`, 'GET', 'Bearer secret'], [`${BOX}/api/y`, 'PUT', 'Bearer secret'], [`${BOX}/api/z`, 'GET', 'Bearer secret'], [`${OTHER}/api/x`, 'GET', null],
    ]);
  });
});

test('without a saved token, the one the desktop app gave the page is used', async () => {
  await switchTo(BOX);
  expect(auth.buildRuntimeAuthHeaders().get('Authorization')).toBeNull();
  page.__PICHAMBER_CLIENT_TOKEN__ = ' injected ';
  expect(auth.buildRuntimeAuthHeaders().get('Authorization')).toBe('Bearer injected');
  page.__PICHAMBER_CLIENT_TOKEN__ = undefined;
});

describe('an upload', () => {
  const upload = async (file: Blob) => {
    const progress: number[] = [];
    await runtimeUpload('/api/pi/attachments', file, { filename: 'año 1.txt', mime: 'text/plain', onProgress: ({ loaded }) => progress.push(loaded) });
    return { ...sent.at(-1)!, progress };
  };

  test('goes as it is, with its name', async () => {
    await switchTo(BOX);
    const file = new Blob(['hello']);
    const { body, headers, progress } = await upload(file);
    expect([body, headers.get('X-PiChamber-Filename'), headers.get('Content-Type'), progress]).toEqual([file, 'a%C3%B1o%201.txt', 'application/octet-stream', [0, 5]]);
  });

  test('goes as a file from a phone, which drops the bytes of anything else', async () => {
    await switchTo(BOX);
    isNative = true;
    const { body } = await upload(new Blob(['hello']));
    expect(body).toBeInstanceOf(File);
    expect([(body as File).name, await (body as File).text()]).toEqual(['año 1.txt', 'hello']);
    const file = new File(['x'], 'x.txt');
    expect((await upload(file)).body).toBe(file);
  });

  test('goes in parts over a relay', async () => {
    await switchTo(HOME, { relay });
    let size = 0;
    serve = async ({ body }) => { size = (await new Response(body as ReadableStream).arrayBuffer()).byteLength; return Response.json({}); };
    expect((await upload(new Blob([new Uint8Array(100_000)]))).progress).toEqual([65_536, 100_000]);
    expect(size).toBe(100_000);
  });
});

describe('an address', () => {
  test('of the page\'s own server stays relative, but for a socket', () => {
    page.__PICHAMBER_API_BASE_URL__ = '';
    const urls = createRuntimeUrlResolver({ currentHref: () => 'https://pi.example/app' });
    expect([urls.api('api/x', { a: 1, none: null }), urls.health(), urls.websocket('/api/ws', undefined, '')]).toEqual(['/api/x?a=1', '/health', 'wss://pi.example/api/ws']);
    expect(urls.rawFile('/a b', { download: true, outsideFileGrant: 'g' })).toBe('/api/fs/raw?path=%2Fa+b&download=true&outsideFileGrant=g');
  });

  test('carries a short-lived token only where a header cannot go', async () => {
    await switchTo(BOX, { clientToken: 'secret' });
    const urls = getRuntimeUrlResolver();
    expect([urls.api('/api/x'), urls.auth('/auth/me'), urls.rawFile('/a')].join()).not.toContain('token');
    expect(urls.authenticatedAsset('/api/x', { a: 1 })).toBe(`${BOX}/api/x?a=1&oc_url_token=url-token-1`);
    expect(urls.sse('/api/events?oc_url_token=old')).toBe(`${BOX}/api/events?oc_url_token=url-token-1`);
    expect(urls.websocket('/api/ws', undefined, 'its-own')).toBe('wss://box.example/api/ws?oc_url_token=its-own');
    configureRuntimeUrlResolver({ apiBaseUrl: BOX, realtimeBaseUrl: `${OTHER}/` });
    expect([getRuntimeUrlResolver().sse('/e'), getRuntimeUrlResolver().api('/e')]).toEqual([`${OTHER}/e?oc_url_token=url-token-1`, `${BOX}/e`]);
  });
});

describe('the token in addresses, while something on the page needs it', () => {
  let release = () => {};
  let changes = 0;
  auth.subscribeRuntimeUrlAuthToken(() => { changes += 1; });
  const need = async () => { changes = 0; await act(async () => { release = auth.acquireRuntimeUrlAuthToken(BOX); }); await settle(5); };
  afterEach(() => release());

  // The last two clocks are the server's: hours behind and ahead of this one.
  test.each([
    ['', () => ({ expiresAt: Date.now() + 60_000 })],
    [', by a server whose clock runs behind', () => ({ expiresAt: Date.now() - 3_600_000, expiresInMs: 60_000 })],
    [', by a server whose clock runs ahead', () => ({ expiresAt: Date.now() + 3_600_000, expiresInMs: 60_000 })],
  ])('is renewed 15 s before it ends%s, and not after nothing needs it', async (_, lifetime) => {
    serve = () => Response.json({ token: `url-token-${mints().length}`, ...lifetime() });
    await switchTo(BOX);
    await need();
    await pass(44_000);
    expect([mints().length, changes]).toEqual([1, 0]);
    await pass(1_000);
    expect([mints().length, changes, auth.getRuntimeUrlAuthTokenSync()]).toEqual([2, 1, 'url-token-2']);
    release();
    await pass(300_000);
    expect(mints()).toHaveLength(2);
  });

  test.each<[string, () => Response | Promise<Response>]>([
    ['cannot be reached', () => { throw new Error('offline'); }],
    ['refuses', () => new Response('', { status: 401 })],
    ['is an older one with a clock that runs behind', () => Response.json({ token: 'old', expiresAt: Date.now() - 1 })],
  ])('is asked for at growing intervals when the server %s', async (_, answer) => {
    serve = answer;
    await switchTo(BOX);
    await need();
    sent = [];
    await pass(15_000);
    expect(mints().length).toBeLessThan(5);
    await pass(300_000);
    expect(mints().length).toBeLessThan(16);
    serve = mint;
    await pass(30_000);
    expect(auth.getRuntimeUrlAuthTokenSync()).not.toBe('');
  });
});
