import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

import { request } from '../http.test-kit.js';
import { findChromeExecutable } from './chrome-executable.js';
import { createNetworkGuard } from './network-guard.js';
import { createServerBrowser } from './server-browser.js';
import { createServerBrowserRuntime } from './runtime.js';

// What only a real headless Chrome can show; server-browser.test.js covers the
// rest on a fake one. Skipped where none is installed.
const chrome = findChromeExecutable();
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

const block = (top) => `style="position:absolute;left:0;top:${top}px;width:300px;height:30px"`;
const pages = (origin) => ({
  '/': `<title>Test page</title><body style="margin:0">
    <input id="field" oninput="fetch('/typed?' + encodeURIComponent(value))" ${block(0)}>
    <p style="position:absolute;top:40px;margin:0">copy these words</p>
    <button onclick="window.open('/popup')" ${block(80)}>popup</button>
    <input type="file" onchange="files[0].text().then((text) => fetch('/uploaded?' + [files[0].name, files[0].type, text]))" ${block(120)}>
    <button onclick="document.title = 'After'; confirm('Sure?') && fetch('/agreed')" ${block(160)}>ask</button>
    <script>onmessage = (event) => fetch('/opener-got?' + event.data)</script>`,
  '/popup': `<title>Popup</title><button onclick="window.close()" ${block(0)}>close</button><script>opener.postMessage('from-popup', '*')</script>`,
  '/link': `<title>Link</title><a href="${origin}/secret" target="_blank" ${block(0)}>open</a>`,
  '/frame': `<iframe src="${origin.replace('127.0.0.1', 'public.example')}/redirect"></iframe>`,
  '/nest': `<iframe src="${origin.replace('127.0.0.1', 'other.example')}/nest-inner"></iframe>`,
  '/nest-inner': `<iframe src="${origin}/secret"></iframe>`,
  '/local-nest': `<iframe src="${origin}/local-mid"></iframe>`,
  '/local-mid': `<iframe src="${origin}/local-leaf"></iframe>`,
});

// The pixel size of a JPEG, from its start-of-frame marker.
const jpegSize = (bytes) => {
  for (let at = 2; at + 9 < bytes.length;) {
    if (bytes[at + 1] >= 0xc0 && bytes[at + 1] <= 0xc2) return [bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)];
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return null;
};

/** The processes of the Chrome on `profile`: its main one, and its renderers. */
const chromeProcesses = (profile) => {
  const processes = fs.readdirSync('/proc').filter((entry) => /^\d+$/.test(entry)).flatMap((pid) => {
    try {
      const command = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      return [{ pid: Number(pid), parent: Number(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /, '').split(' ')[1]), command }];
    } catch {
      return [];
    }
  });
  const main = processes.filter(({ command }) => command.includes(`--user-data-dir=${profile}`) && !command.includes('--type=')).map(({ pid }) => pid);
  const isInside = (entry) => Boolean(entry) && (main.includes(entry.parent) || isInside(processes.find(({ pid }) => pid === entry.parent)));
  return { main, renderers: processes.filter((entry) => entry.command.includes('--type=renderer') && isInside(entry)).map(({ pid }) => pid) };
};

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));

describe.skipIf(!chrome?.path)('server browser over its WebSocket', () => {
  const seen = [];
  const userAgents = new Set();
  const logs = [];
  let site;
  let origin;
  let server;
  let api;
  let runtime;
  let dataDir;

  beforeAll(async () => {
    site = http.createServer((req, res) => {
      seen.push(decodeURIComponent(req.url));
      userAgents.add(req.headers['user-agent']);
      const html = pages(origin)[req.url];
      if (html) return res.setHeader('content-type', 'text/html').end(`<!doctype html>${html}`);
      if (req.url === '/redirect') return res.writeHead(302, { location: `${origin}/secret` }).end();
      if (!req.url.startsWith('/slow.bin')) return res.end('ok');
      // Half now and the rest once asked for, so progress shows in between.
      res.writeHead(200, { 'content-disposition': 'attachment; filename="slow.bin"', 'content-length': 128 * 1024 });
      res.write(Buffer.alloc(64 * 1024, 7));
      site.once('finish-download', () => res.end(Buffer.alloc(64 * 1024, 7)));
      return undefined;
    });
    origin = await listen(site);
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-server-browser-'));
    const app = express();
    server = http.createServer(app);
    const browser = createServerBrowser({
      dataDir,
      // Root always needs it; elsewhere keep the runner's own choice.
      env: { ...process.env, PICHAMBER_BROWSER_NO_SANDBOX: isRoot ? '1' : (process.env.PICHAMBER_BROWSER_NO_SANDBOX ?? '') },
      // Public-looking names for this machine, which the rule's own lookup sees as public.
      extraChromeArgs: ['--host-resolver-rules=MAP *.example 127.0.0.1'],
      createGuard: (options) => createNetworkGuard({ ...options, lookup: async () => [{ address: '93.184.216.34' }] }),
      downloadsTmpRoot: dataDir,
      serverDownloadsDir: () => path.join(dataDir, 'Downloads'),
      log: (message) => logs.push(message),
    });
    runtime = createServerBrowserRuntime({
      app,
      server,
      express,
      dataDir,
      uiAuthController: null,
      isRequestOriginAllowed: async () => true,
      isCrossSiteRequest: async () => false,
      rejectWebSocketUpgrade: (socket) => socket.destroy(),
      browser,
    });
    api = `${await listen(server)}/api/server-browser`;

    // Chrome's first start on a fresh CI machine has taken 13 to 30 seconds,
    // longer than a test's waits, so start it before the tests (retrying a
    // start that timed out).
    const deadline = Date.now() + 90_000;
    while (!(await browser.openTab('warmup').catch((error) => { logs.push(error?.status?.problem?.detail || error?.message); }))) {
      if (Date.now() > deadline) throw new Error(logs.join('\n'));
    }
    await browser.closeTab('warmup');
  }, 120_000);

  afterAll(async () => {
    await runtime?.shutdown();
    for (const each of [server, site]) {
      each?.closeAllConnections();
      await new Promise((resolve) => (each ? each.close(resolve) : resolve()));
    }
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const until = (check, label, timeout = 8_000) => expect.poll(check, { timeout, interval: 25, message: `${label}\n${logs.join('\n')}` }).toBeTruthy();

  /** Opens a page as a device does, and waits until it shows `title`. */
  const open = async (tab, url, { title, dpr = 1, popup = '' } = {}) => {
    const socket = new WebSocket(`${api.replace('http', 'ws')}/ws?tab=${tab}&url=${encodeURIComponent(url)}&popup=${popup}`);
    const page = { messages: [], frames: [], closedWith: null };
    socket.on('close', (code) => { page.closedWith = code; });
    socket.on('message', (data, isBinary) => {
      if (!isBinary) return page.messages.push(JSON.parse(data));
      const headerEnd = 4 + data.readUInt32BE(0);
      page.frames.push({ ...JSON.parse(data.subarray(4, headerEnd)), jpeg: data.subarray(headerEnd) });
      return page.send({ type: 'ack' });
    });
    page.send = (message) => socket.send(JSON.stringify(message));
    page.leave = () => socket.close();
    page.find = (type, match = () => true) => page.messages.findLast((message) => message.type === type && match(message));
    page.waitFor = async (type, match, timeout) => {
      await until(() => page.find(type, match), `a ${type} message`, timeout);
      return page.find(type, match);
    };
    page.shows = (wanted) => until(() => {
      const state = page.find('state');
      return state?.title === wanted && !state.loading && !state.crashed;
    }, `the page "${wanted}"`, 15_000);
    page.click = (x, y, clickCount = 1) => {
      for (const action of ['down', 'up']) page.send({ type: 'mouse', action, x, y, button: 'left', clickCount });
    };
    page.press = (key, modifiers) => {
      const code = key.toUpperCase();
      for (const action of ['down', 'up']) page.send({ type: 'key', action, key, code: `Key${code}`, keyCode: code.charCodeAt(0), modifiers });
    };
    await new Promise((resolve, reject) => socket.once('open', resolve).once('error', reject));
    page.send({ type: 'viewport', width: 600, height: 400, dpr });
    if (title) await page.shows(title);
    return page;
  };
  const requested = (address) => until(() => seen.includes(address), `a request for ${address}`);

  it('streams the page at its pixel ratio, and takes typing, copying, and Inspect', async () => {
    const page = await open('main', `${origin}/`, { title: 'Test page', dpr: 2 });
    await until(() => page.frames.some((frame) => frame.width === 600 && frame.height === 400 && String(jpegSize(frame.jpeg)) === '1200,800'), 'a frame at 2x');
    // Sites see a regular Chrome, not HeadlessChrome.
    expect([...userAgents].filter((agent) => !/ Chrome\/\d+/.test(agent) || agent.includes('Headless'))).toEqual([]);

    page.click(50, 15);
    page.press('h');
    page.press('i');
    page.send({ type: 'text', text: ' there' });
    await requested('/typed?hi there');
    page.click(30, 48, 3);
    page.press('c', { ctrl: true });
    expect((await page.waitFor('clipboard')).text.trim()).toBe('copy these words');

    page.send({ type: 'inspect', x: 50, y: 15, requestId: 1 });
    expect((await page.waitFor('inspect-hover')).target).toMatchObject({ tag: 'input', selector: '#field' });
    page.send({ type: 'inspect', x: 50, y: 15, pick: true, requestId: 2 });
    expect((await page.waitFor('inspect-pick')).screenshot).toMatchObject({ cssWidth: 600, cssHeight: 400, base64: expect.stringMatching(/^\/9j/) });
    page.leave();
  }, 30_000);

  it('gives a popup its own tab that can reach its opener, until it closes itself', async () => {
    const page = await open('opener', `${origin}/`, { title: 'Test page' });
    page.click(25, 90);
    const { id } = await page.waitFor('popup');
    const popup = await open('popup', '', { popup: id, title: 'Popup' });
    await requested('/opener-got?from-popup');
    await until(() => popup.frames.length > 0, 'frames of the popup');
    popup.click(50, 10);
    await until(() => popup.closedWith === 4005, 'the popup to close');
    page.leave();
  }, 30_000);

  it('asks its viewer for files and answers, and follows a title the page changes', async () => {
    const page = await open('asking', `${origin}/`, { title: 'Test page' });
    page.click(40, 130);
    const chooser = await page.waitFor('file-chooser');
    const upload = await fetch(`${api}/uploads?name=hello.txt&type=text%2Fmarkdown`, { method: 'POST', body: 'file contents' });
    page.send({ type: 'file-chooser', id: chooser.id, uploadIds: [(await upload.json()).id] });
    await requested('/uploaded?hello.txt,text/markdown,file contents');
    page.click(40, 170);
    expect(await page.waitFor('dialog')).toMatchObject({ kind: 'confirm', message: 'Sure?' });
    page.send({ type: 'dialog', accept: true });
    await requested('/agreed');
    await page.shows('After');
    page.leave();
  }, 30_000);

  it('downloads with progress, to the device or the server, and can cancel', async () => {
    const page = await open('downloads', `${origin}/`, { title: 'Test page' });
    page.send({ type: 'navigate', url: `${origin}/slow.bin` });
    const { id } = await page.waitFor('download', ({ receivedBytes, totalBytes }) => receivedBytes === 64 * 1024 && totalBytes === 128 * 1024);
    site.emit('finish-download');
    const done = await page.waitFor('download', ({ state }) => state === 'completed');
    expect(done).toMatchObject({ id, filename: 'slow.bin', receivedBytes: 128 * 1024 });
    const copy = await request(`${api}/downloads/${id}`);
    expect([copy.body.length, copy.header('content-length'), copy.header('content-disposition')]).toEqual([131072, '131072', 'attachment; filename=slow.bin']);
    const saved = await request(`${api}/downloads/${id}/save-to-server`, { method: 'POST' });
    expect(saved.body).toEqual({ path: path.join(dataDir, 'Downloads', 'slow.bin') });

    page.send({ type: 'navigate', url: `${origin}/slow.bin?again` });
    const second = await page.waitFor('download', (download) => download.id !== id && download.state === 'inProgress');
    page.send({ type: 'download-cancel', id: second.id });
    await page.waitFor('download', (download) => download.id === second.id && download.state === 'canceled');
    // A viewer that comes later is told about the tab's downloads.
    const later = await open('downloads', '');
    await later.waitFor('download', (download) => download.id === id && download.savedPath === saved.body.path);
    later.leave();
    page.leave();
  }, 30_000);

  it.each([
    ['a redirect', 'public.example', '/redirect'],
    ['a redirect in a public frame', '127.0.0.1', '/frame'],
    ['a frame nested in a public frame', 'public.example', '/nest'],
    ['a new window', 'public.example', '/link'],
  ])('keeps a public page off the server network: %s', async (_name, host, address) => {
    const page = await open(`blocked${address.replace('/', '-')}`, origin.replace('127.0.0.1', host) + address);
    if (address === '/link') {
      await page.shows('Link');
      page.click(50, 10);
    }
    expect(await page.waitFor('notice')).toEqual({ type: 'notice', kind: 'blocked-server-network', url: `${origin}/secret` });
    // The load is cancelled: no error page stands in for the blocked one.
    if (address === '/redirect') expect(page.find('state').url).toBe('about:blank');
    expect(seen).not.toContain('/secret');
    page.leave();
  }, 30_000);

  it("loads frames nested in a local page's frames", async () => {
    const page = await open('nested-local', `${origin.replace('127.0.0.1', 'localhost')}/local-nest`);
    await requested('/local-leaf');
    expect(page.find('notice')).toBeUndefined();
    page.leave();
  }, 30_000);

  it.skipIf(!fs.existsSync('/proc/self/cmdline'))('recovers when a page or all of Chrome is killed', async () => {
    const page = await open('crash', `${origin}/`, { title: 'Test page' });
    const kill = (kind) => {
      const pids = chromeProcesses(path.join(dataDir, 'server-browser', 'profile'))[kind];
      expect(pids).not.toEqual([]);
      for (const pid of pids) process.kill(pid, 'SIGKILL');
    };
    kill('renderers');
    await page.waitFor('state', ({ crashed }) => crashed);
    page.frames.length = 0;
    page.send({ type: 'reload' });
    await page.shows('Test page');
    await until(() => page.frames.length > 0, 'frames after the reload');
    kill('main');
    await until(() => page.closedWith === 4001, 'the viewer to be let go');
    const again = await open('crash', '', { title: 'Test page' });
    expect(again.find('state').url).toBe(`${origin}/`);
    again.leave();
  }, 40_000);
});
