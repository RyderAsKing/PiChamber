import http from 'node:http';
import vm from 'node:vm';

import express from 'express';
import { describe, expect, it, vi } from 'vitest';

import { afterTest } from '../http.test-kit.js';
import { createRequestSecurityRuntime } from '../security/request-security.js';
import { createPreviewProxyRuntime } from './proxy-runtime.js';

// The real proxy between a real PiChamber-like server and a small dev server.

const listen = async (server) => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  afterTest(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return `http://127.0.0.1:${server.address().port}`;
};

const send = (url, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const { hostname, port, pathname, search } = new URL(url);
  // Not fetch: it would follow redirects and refuse to set Origin and Cookie.
  const req = http.request({ hostname, port, path: pathname + search, method, headers });
  req.on('response', (res) => {
    let text = '';
    res.setEncoding('utf8').on('data', (chunk) => { text += chunk; }).on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
  });
  req.on('upgrade', (res, socket) => { socket.destroy(); resolve({ status: res.statusCode }); });
  req.on('error', reject);
  req.end(body);
});

const setup = async ({ auth } = {}) => {
  // What the dev server was asked, and what it answers per path.
  const seen = [];
  const answers = {};
  const devServer = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    const { status = 200, type = 'text/html', headers = {}, body = '' } = answers[new URL(req.url, 'http://x').pathname] ?? {};
    res.writeHead(status, { 'content-type': type, ...headers }).end(body);
  });
  devServer.on('upgrade', (req, socket) => {
    seen.push({ url: req.url, headers: req.headers });
    socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  });
  const devOrigin = await listen(devServer);

  const app = express();
  const server = http.createServer(app);
  const origin = await listen(server);
  createPreviewProxyRuntime({ app, server, express, uiAuthController: auth ?? null, security: createRequestSecurityRuntime() });
  const register = async (body, headers = {}) => {
    const answer = await send(`${origin}/api/preview/targets`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    return { ...answer, ...JSON.parse(answer.text) };
  };
  const open = async () => {
    const target = await register({ url: `${devOrigin}/` });
    const base = target.proxyBasePath;
    const token = `oc_preview_token=${target.previewToken}`;
    return {
      ...target, base, token,
      get: (path, headers, query = '') => send(`${origin}${base}${path}${path.includes('?') ? '&' : '?'}${token}${query}`, { headers }),
    };
  };
  return { seen, answers, devOrigin, devPort: new URL(devOrigin).port, origin, register, open };
};

const upgrade = { connection: 'Upgrade', upgrade: 'websocket' };

describe('a preview target', () => {
  it.each([
    ['https://docs.example.com/security/', true, 200],
    ['http://[fec0::1]/', true, 200],
    ['https://example.com/', false, 400],
    ['http://127.0.0.1/', true, 400],
    ['http://localhost/', true, 400],
    ['http://2130706433/', true, 400],
    ['http://169.254.169.254/latest/meta-data/', true, 400],
    ['http://[::ffff:127.0.0.1]/', true, 400],
    ['ftp://localhost/', false, 400],
    ['not a url', false, 400],
    ['', false, 400],
  ])('%s with external pages allowed: %s answers %i', async (url, allowExternal, status) => {
    const { register } = await setup();
    expect((await register({ url, allowExternal })).status).toBe(status);
  });

  it('needs a signed-in request from an allowed origin when PiChamber has a password', async () => {
    let session = null;
    const { register, origin } = await setup({ auth: { enabled: true, ensureSessionToken: async () => session } });
    const target = { url: 'http://localhost:3000' };
    expect((await register(target, { origin })).status).toBe(401);
    session = 'signed-in';
    expect((await register(target, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await register(target, { origin })).status).toBe(200);
  });

  it('opens with its token, in the address or its own cookie, until it expires', async () => {
    const { open, origin } = await setup();
    const { base, headers, get } = await open();
    const blocked = async (path, cookie) => {
      const answer = await send(`${origin}${path}`, { headers: cookie ? { cookie } : {} });
      return [answer.status, answer.headers['x-pichamber-preview-target-error']];
    };
    expect(await blocked(`${base}/`)).toEqual([403, 'invalid-token']);
    expect(await blocked(`${base}/?oc_preview_token=${'0'.repeat(32)}`)).toEqual([403, 'invalid-token']);
    expect(await blocked('/api/preview/proxy/')).toEqual([404, 'missing']);
    expect(await blocked(`/api/preview/proxy/${'a'.repeat(32)}/`)).toEqual([404, 'expired']);

    const [cookie] = headers['set-cookie'];
    expect(cookie).toContain(`Path=${base}; Max-Age=1800; HttpOnly; SameSite=Lax`);
    expect(await blocked(`${base}/`, `other=1; ${cookie.split(';')[0]}`)).toEqual([200, undefined]);

    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + 31 * 60 * 1000);
    afterTest(() => vi.restoreAllMocks());
    expect((await get('/')).headers['x-pichamber-preview-target-error']).toBe('expired');
  });
});

describe('the dev server', () => {
  it('sees its own address, and none of PiChamber\'s tokens or credentials', async () => {
    const { open, origin, devOrigin, seen } = await setup();
    const { base, token, get } = await open();
    const headers = {
      origin,
      referer: `${origin}${base}//other.example/x?x=1&${token}&oc_url_token=u&ocPreview=2`,
      cookie: 'pichamber_session=secret',
      authorization: 'Bearer secret',
      'x-pichamber-ui-session': 'secret',
      'x-inertia': 'true',
      'x-inertia-version': 'v1',
    };
    const extra = '&oc_url_token=u&oc_client_token=c&ocPreview=2';
    expect((await get('/feedback?q=a+b', headers, extra)).status).toBe(200);
    expect((await get('/socket?room=1', { ...headers, ...upgrade }, extra)).status).toBe(101);

    // Broken percent-encoding is the dev server's to judge.
    expect((await get('/bad?%zz=%', headers, extra)).status).toBe(200);

    // What a page names with a relative address has the token in its cookie only.
    expect((await send(`${origin}${base}/app.js`, { headers: { ...headers, cookie: token } })).status).toBe(200);

    expect(seen.map(({ url }) => url)).toEqual(['/feedback?q=a+b', '/socket?room=1', '/bad?%zz=%', '/app.js']);
    for (const request of seen) {
      expect(request.headers).toMatchObject({ origin: devOrigin, referer: `${devOrigin}//other.example/x?x=1`, 'x-inertia': 'true', 'x-inertia-version': 'v1' });
      expect(JSON.stringify(request)).not.toMatch(/secret|oc_/);
    }
  });

  it('is told when another site calls it, and never sees a PiChamber page outside the preview', async () => {
    const { open, origin, seen } = await setup();
    const { base, get } = await open();
    const foreign = { origin: 'https://evil.example', referer: 'https://evil.example/x' };
    await get('/', foreign);
    await get('/', { referer: `${origin}/api/preview/proxy/other/` });
    expect(seen[0].headers).toMatchObject(foreign);
    expect(seen[1].headers.referer).toBeUndefined();
    // Another site cannot open a WebSocket at all.
    expect((await get('/', { ...foreign, ...upgrade })).status).toBe(403);
    // Nor can anyone without this preview's token, or at an address nobody serves.
    expect((await send(`${origin}${base}/`, { headers: { origin, ...upgrade } })).status).toBe(403);
    expect((await send(`${origin}/api/no-such-socket`, { headers: { origin, ...upgrade } })).status).toBe(404);
    expect(seen).toHaveLength(2);
  });

  it('that cannot be reached is a 502', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    afterTest(() => vi.restoreAllMocks());
    const { origin, register } = await setup();
    const { proxyBasePath, previewToken } = await register({ url: 'http://127.0.0.1:1/' });
    expect((await send(`${origin}${proxyBasePath}/?oc_preview_token=${previewToken}`)).status).toBe(502);
  });
});

describe('a proxied answer', () => {
  it.each([
    ['html', 'text/html', '<img src="/logo.png">', '<img src="{/logo.png}">'],
    ['html', 'text/html', '<a href="http://localhost:{port}/docs?x=1&oc_client_token=old">', '<a href="{/docs?x=1}">'],
    ['html', 'text/html', '<a href="https://example.com/"><a href="//cdn.example/x">', '<a href="https://example.com/"><a href="//cdn.example/x">'],
    ['html', 'text/html', '<img srcset="/a.png 1x, /b.png 2x">', '<img srcset="{/a.png} 1x, {/b.png} 2x">'],
    ['html', 'text/html', '<script type=module>import x from "/m.js"; const u = "/api";</script>', '<script type=module>import x from "{/m.js}"; const u = "/api";</script>'],
    ['html', 'text/html', '<script type="text/javascript">import "/plain.js";</script>', '<script type="text/javascript">import "/plain.js";</script>'],
    ['html', 'text/html', '<meta http-equiv="Content-Security-Policy" content="x"><p>', '<p>'],
    ['css', 'text/css', '@import "/t.css"; a { background: url(/h.png) } b::after { content: "/no" }', '@import "{/t.css}"; a { background: url({/h.png}) } b::after { content: "/no" }'],
    ['js', 'text/javascript', 'import "/e.js"; import y from "/m.js"; import("/d.js"); fetch("/api")', 'import "{/e.js}"; import y from "{/m.js}"; import("{/d.js}"); fetch("/api")'],
    ['json', 'application/json', '{"import":"/m.js"}', '{"import":"/m.js"}'],
  ])('loads what a %s answer names through the proxy (%#)', async (_kind, type, body, expected) => {
    const { open, answers, devPort } = await setup();
    const { base, token, get } = await open();
    answers['/page'] = { type, body: body.replace('{port}', devPort) };
    const { text } = await get('/page', {}, '&oc_url_token=u');
    const through = expected.replace(/\{(\/[^}]*)\}/g, (_match, path) => `${base}${path}${path.includes('?') ? '&' : '?'}${token}&oc_url_token=u`);
    expect(text.endsWith(through) || text.startsWith(through), text.slice(0, 300)).toBe(true);
  });

  it.each([
    ["script-src 'self'", "script-src 'self' NONCE"],
    ["script-src 'none'", 'script-src NONCE'],
    ["script-src-elem 'self'; script-src 'self'", "script-src-elem 'self' NONCE; script-src 'self' NONCE"],
    ["default-src 'self' https://cdn.example", "default-src 'self' https://cdn.example; script-src 'self' https://cdn.example NONCE"],
    ["img-src *; frame-ancestors 'none'; require-trusted-types-for 'script'", 'img-src *'],
    ["frame-ancestors 'none'", undefined],
  ])('can be framed, with a script nonce, under %s', async (policy, expected) => {
    const { open, answers } = await setup();
    const { get } = await open();
    answers['/'] = { headers: { 'x-frame-options': 'DENY', 'content-security-policy': policy, etag: '"1"' }, body: '<head><title>Hi</title></head>' };
    const { headers, text } = await get('/');
    const nonce = /<script nonce="([^"]+)">/.exec(text)[1];
    expect(headers['content-security-policy']?.replaceAll(`'nonce-${nonce}'`, 'NONCE')).toBe(expected);
    expect(headers['x-frame-options']).toBeUndefined();
    expect(headers.etag).toBeUndefined();
    expect(headers['cache-control']).toContain('no-store');
    expect(text).toMatch(/^<head><script.*<title>Hi<\/title><\/head>$/s);
  });

  it.each([
    ['<!doctype html><html lang="en"><head><script>one()</script></head>', '<!doctype html><html lang="en"><head>|<script>one()</script></head>'],
    ['<!-- hi -->\n<!doctype html><title>Hi</title><script>one()</script></body>', '<!-- hi -->\n<!doctype html>|<title>Hi</title><script>one()</script></body>'],
    ['<h1>Hi</h1>', '|<h1>Hi</h1>'],
  ])('puts its script before the ones of %j', async (body, expected) => {
    const { open, answers } = await setup();
    const { get } = await open();
    answers['/'] = { body };
    const { text } = await get('/');
    expect(text.replace(/<script nonce=.*?<\/script>/s, '|')).toBe(expected);
  });

  it.each([
    ['a fetch', { 'sec-fetch-dest': 'empty', accept: 'text/html' }, false],
    // Browsers send no Sec-Fetch-Dest to a plain-HTTP address on the network.
    ['a fetch over the network', { accept: '*/*' }, false],
    ['a frame', { 'sec-fetch-dest': 'iframe', accept: '*/*' }, true],
    ['a frame over the network', { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }, true],
  ])('answers %s with its script only when that loads a page', async (_case, headers, hasScript) => {
    const { open, answers } = await setup();
    const { get } = await open();
    answers['/row'] = { body: '<li>One</li>' };
    const { text } = await get('/row', headers);
    expect(text.endsWith('<li>One</li>')).toBe(true);
    expect(text.includes('<script')).toBe(hasScript);
  });

  it('keeps redirects inside the proxy unless they leave the dev server', async () => {
    const { open, answers, devPort } = await setup();
    const { base, token, get } = await open();
    const redirect = async (location) => {
      answers['/go'] = { status: 302, headers: { location, 'x-inertia': 'true', 'x-pichamber-preview-target-error': 'expired' } };
      const { headers } = await get('/go');
      expect(headers['x-inertia']).toBe('true');
      // Only PiChamber may say a target is gone.
      expect(headers['x-pichamber-preview-target-error']).toBeUndefined();
      return headers.location;
    };
    expect(await redirect(`http://localhost:${devPort}/login?next=%2F#top`)).toBe(`${base}/login?next=%2F&${token}#top`);
    expect(await redirect('/login')).toBe(`${base}/login?${token}`);
    expect(await redirect('https://example.com/login')).toBe('https://example.com/login');
    expect(await redirect('http://localhost:1/other-app')).toBe('http://localhost:1/other-app');
  });

  it('points Vite\'s live reload at the proxy', async () => {
    const { open, answers } = await setup();
    const { base, get } = await open();
    answers['/@vite/client'] = { type: 'text/javascript', body: 'const hmrPort = 24678;\nconst base = "/";\nnew WebSocket(u, "vite-hmr");' };
    expect((await get('/@vite/client')).text).toBe(`const hmrPort = importMetaUrl.port;\nconst base = "${base}/";\nnew WebSocket(u, "vite-hmr");`);
  });
});

// The script the proxy adds to each page, run in a page made of plain objects.
describe('the script inside a previewed page', () => {
  const page = async () => {
    const { open, answers, origin, devOrigin } = await setup();
    const { base, token, get } = await open();
    answers['/docs'] = { body: '<head></head>' };
    const scripts = [...(await get('/docs')).text.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(([, code]) => code);

    const posted = [];
    const requested = [];
    const listeners = {};
    const href = `${origin}${base}/docs?${token}`;
    const parent = { postMessage: (message, to) => posted.push({ ...message, to }) };
    class Socket { constructor(url) { requested.push(String(url)); } addEventListener() {} }
    class Xhr { open(_method, url) { requested.push(url); } }
    const root = { style: {}, dataset: {}, hasAttribute: () => true };
    const quiet = Object.fromEntries(['log', 'info', 'warn', 'error', 'debug'].map((level) => [level, () => {}]));
    const document = { referrer: '', title: 'Docs', documentElement: root, querySelector: () => null };
    const window = {
      location: Object.assign(new URL(href), { ancestorOrigins: [origin] }),
      parent,
      history: { pushState: (_state, _title, url) => requested.push(url), replaceState: (_state, _title, url) => requested.push(url) },
      fetch: async (url) => { requested.push(url); },
      WebSocket: Socket, XMLHttpRequest: Xhr, EventSource: Socket,
      matchMedia: (media) => ({ media, matches: false }),
      addEventListener: (type, listener) => { (listeners[type] ??= []).push(listener); },
    };
    const context = vm.createContext({
      window, console: quiet, URL, Request, Node: { ELEMENT_NODE: 1 },
      document, CSS: { escape: (text) => text.replace(/[^\w-]/g, '\\$&') },
    });
    for (const code of scripts) vm.runInContext(code, context);
    const emit = (type, event) => { for (const listener of listeners[type]) listener(event); };
    const take = () => posted.splice(0).map(({ source: _source, version: _version, ts: _ts, to: _to, ...message }) => message);
    return { window, document, console: quiet, root, parent, base, token, origin, devOrigin, requested, posted, emit, take };
  };

  it('tells PiChamber, and only PiChamber, that the page is ready', async () => {
    const { posted, origin } = await page();
    expect(posted).toEqual([expect.objectContaining({ source: 'pichamber-preview-bridge', type: 'ready', title: 'Docs', to: origin })]);
  });

  it('reports the page\'s own failures and output, not its dev tooling\'s', async () => {
    const { emit, take, origin, base, console } = await page();
    take();
    const fail = (tag, path) => emit('error', { target: { nodeType: 1, tagName: tag.toUpperCase(), src: `${origin}${base}${path}`, hasAttribute: () => false } });
    for (const path of [
      '/@vite/client', '/@id/x', '/node_modules/.vite/deps/react.js', '/src/global.css', '/src/a.astro?astro&type=script&index=0&lang.ts',
      '/_next/static/chunks/webpack.js', '/_next/static/chunks/react-refresh.js', '/.svelte-kit/generated/client/app.js',
      '/@remix-run/dev/dist/browser.js', '/__hmr?runtime=remix', '/_nuxt/@vite/client', '/webpack-dev-server/client/index.js', '/__webpack_hmr',
    ]) fail('script', path);
    fail('link', '/@id/astro:scripts/page.js');
    emit('error', { filename: `${origin}${base}/@vite/client`, message: 'tooling' });
    console.debug('[vite] connected.');
    console.error('[vite] failed to connect to websocket');
    expect(take()).toEqual([]);

    fail('script', '/assets/app.js');
    fail('img', '/missing.png');
    fail('link', '/styles/missing.css');
    emit('error', { filename: '/app.js', message: 'x is not defined', lineno: 3, colno: 7 });
    emit('unhandledrejection', { reason: new Error('no network') });
    console.warn('careful', { a: 1 });
    expect(take()).toEqual([
      expect.objectContaining({ type: 'resource-error', tag: 'script', url: `${origin}${base}/assets/app.js` }),
      expect.objectContaining({ type: 'resource-error', tag: 'img' }),
      expect.objectContaining({ type: 'resource-error', tag: 'link' }),
      expect.objectContaining({ type: 'runtime-error', message: 'x is not defined', line: 3, column: 7 }),
      expect.objectContaining({ type: 'runtime-error', message: 'no network' }),
      { type: 'console', level: 'warn', args: ['careful', '{"a":1}'] },
    ]);
  });

  it('follows links itself, hands dev server links to the preview and other sites to the browser', async () => {
    const { emit, take, origin, base, token, devOrigin } = await page();
    take();
    const click = (href) => {
      let stopped = false;
      emit('click', { target: { closest: () => ({ href }) }, preventDefault: () => { stopped = true; }, stopPropagation: () => {} });
      return [stopped, take()[0]];
    };
    for (const href of [`${origin}${base}/docs?${token}#section`, `${origin}${base}/roadmap`, 'mailto:a@example.com']) {
      expect(click(href), href).toEqual([false, undefined]);
    }
    for (const [href, navigation, url] of [
      ['http://localhost:3000/roadmap', 'proxy', 'http://localhost:3000/roadmap'],
      [`${origin}/support`, 'proxy', `${devOrigin}/support`],
      ['https://example.com/docs', 'external', 'https://example.com/docs'],
    ]) expect(click(href)).toEqual([true, { type: 'navigate-preview', navigation, url }]);
  });

  it('sends the page\'s own requests through the proxy', async () => {
    const { window, requested, base, token, origin } = await page();
    const ws = origin.replace('http', 'ws');
    await window.fetch('/api/data?x=1');
    await window.fetch(`${origin}/api/data`);
    await window.fetch('https://example.com/api');
    new window.XMLHttpRequest().open('GET', '/xhr');
    new window.EventSource('/events');
    new window.WebSocket(`${ws}/socket`);
    new window.WebSocket(`${ws}/`, 'vite-hmr');
    new window.WebSocket('wss://example.com/socket');
    window.history.pushState(null, '', 'http://localhost:3000/next');
    window.history.replaceState(null, '', '/next');
    expect(requested).toEqual([
      `${base}/api/data?x=1&${token}`, `${base}/api/data?${token}`, 'https://example.com/api',
      `${base}/xhr?${token}`, `${base}/events?${token}`,
      `${ws}${base}/socket?${token}`, `${ws}${base}/?${token}`, 'wss://example.com/socket',
      `${base}/next?${token}`, `${base}/next?${token}`,
    ]);
  });

  it('names a picked element so that its selector finds it', async () => {
    const { document, emit, parent, take, window } = await page();
    const element = (tagName, attributes = {}, ...children) => {
      const node = {
        nodeType: 1, tagName, id: attributes.id ?? '', className: attributes.class ?? '', classList: (attributes.class ?? '').split(' ').filter(Boolean),
        children, parentElement: null, getAttribute: (name) => attributes[name] ?? null, getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 20 }),
      };
      for (const child of children) child.parentElement = node;
      return node;
    };
    const buttons = [{ 'data-cy': 'save' }, { class: 'bg-[#fff] wide' }].map((attributes) => element('BUTTON', attributes));
    element('MAIN', { id: 'app' }, ...buttons);
    window.getComputedStyle = () => ({ display: 'block' });
    emit('message', { source: parent, data: { source: 'pichamber-preview-parent', version: 1, type: 'set-inspect-mode', enabled: true } });
    take();
    const pick = (node) => {
      document.elementFromPoint = () => node;
      emit('click', { clientX: 3, clientY: 4, preventDefault: () => {}, stopPropagation: () => {} });
      return take()[0];
    };
    expect(pick(buttons[0])).toMatchObject({ type: 'select', pointer: { x: 3, y: 4 }, target: { selector: 'main#app > button[data-cy="save"]', path: 'main > button', center: { x: 5, y: 10 } } });
    expect(pick(buttons[1]).target.selector).toBe('main#app > button.bg-\\[\\#fff\\].wide:nth-of-type(2)');
  });

  it('takes its colour scheme from PiChamber alone', async () => {
    const { window, emit, root, parent } = await page();
    const dark = window.matchMedia('(prefers-color-scheme: dark)');
    const changes = [];
    dark.addEventListener('change', ({ matches }) => changes.push(matches));
    const message = { source: 'pichamber-preview-parent', version: 1, type: 'set-color-scheme', scheme: 'dark' };
    emit('message', { source: {}, data: message });
    expect(dark.matches).toBe(false);
    emit('message', { source: parent, data: message });
    expect(dark.matches).toBe(true);
    emit('message', { source: parent, data: { ...message, scheme: 'light' } });
    expect(changes).toEqual([true, false]);
    expect(root.dataset.theme).toBe('light');
  });
});
