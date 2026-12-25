import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { afterTest } from '../http.test-kit.js';
import { findChromeExecutable } from './chrome-executable.js';
import { createFakeChrome, createViewer, settle } from './fake-chrome.test-kit.js';
import { createNetworkGuard } from './network-guard.js';
import { createServerBrowser } from './server-browser.js';

const PUBLIC = 'https://public.example/';
const LOCAL = 'http://127.0.0.1:3000/';

const fakeClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
const pass = (ms) => vi.advanceTimersByTimeAsync(ms);
afterEach(() => { vi.useRealTimers(); });

const folder = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-server-browser-'));
  afterTest(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** The server browser on a fake Chrome. `dns` answers the network rule's lookups; other names are public. */
const start = (options = {}) => {
  const chrome = createFakeChrome();
  const dns = {};
  const lookup = async (host) => (dns[host] ? dns[host]() : [{ address: '93.184.216.34' }]);
  const dataDir = folder();
  const browser = createServerBrowser({
    dataDir,
    env: {},
    isRoot: false,
    findExecutable: () => ({ path: '/fake/chrome', source: 'env' }),
    readChromeVersion: async () => '156.0.8078.4',
    launchChrome: async () => chrome.context,
    createGuard: (guard) => createNetworkGuard({ ...guard, lookup }),
    log: () => {},
    ...options,
  });
  afterTest(() => browser.shutdown());
  return { browser, chrome, dns, dataDir };
};

/** A tab showing `url` with one viewer. */
const openTab = async (url = PUBLIC, options) => {
  const env = start(options);
  const tab = await env.browser.openTab('tab', { url });
  const viewer = createViewer();
  const leave = tab.attachViewer(viewer);
  const [page] = env.chrome.pages;
  await settle();
  viewer.messages.length = 0;
  return { ...env, tab, viewer, leave, page };
};

describe('Chrome', () => {
  it.each([
    ['one named by the environment', ['/opt/chrome', '/usr/bin/chromium'], { CHROME: '/opt/chrome' }, { path: '/opt/chrome', source: 'env', envKey: 'CHROME' }],
    ['a missing one named by the environment', ['/usr/bin/chromium'], { CHROME: '/opt/chrome' }, { path: null, source: 'env', envKey: 'CHROME' }],
    ['an installed one', ['/usr/bin/chromium', '/cache/chromium-1248/chrome-linux64/chrome'], {}, { path: '/usr/bin/chromium', source: 'system' }],
    ["Playwright's newest full one", ['/cache/chromium-1161/chrome-linux/chrome', '/cache/chromium-1248/chrome-linux64/chrome'], {},
      { path: '/cache/chromium-1248/chrome-linux64/chrome', source: 'playwright' }],
    ['never a headless shell', ['/cache/chromium_headless_shell-1300/chrome-linux/chrome'], {}, null],
  ])('is %s', (_name, files, env, expected) => {
    const builds = ['chromium-1161', 'chromium_headless_shell-1300', 'chromium-1248', 'ffmpeg-1011'];
    expect(findChromeExecutable({
      env: { PATH: '/usr/bin', PLAYWRIGHT_BROWSERS_PATH: '/cache', ...env },
      platform: 'linux',
      exists: (file) => files.includes(file),
      readdir: () => builds,
    })).toEqual(expected);
  });

  /** An executable that prints a version and otherwise dies saying `stderr`. */
  const brokenChrome = (stderr = '') => {
    const dir = folder();
    const executable = path.join(dir, 'chrome');
    fs.writeFileSync(executable, `#!/bin/sh\necho "$1" >> '${dir}/runs'\n[ "$1" = --version ] && echo 'Chromium 148.0.7778.1' && exit\necho '${stderr}' >&2\nexit 1\n`, { mode: 0o755 });
    return { runs: () => fs.existsSync(path.join(dir, 'runs')), findExecutable: () => ({ path: executable, source: 'env' }) };
  };
  const real = { launchChrome: undefined, readChromeVersion: undefined };

  it.skipIf(process.platform === 'win32').each([
    ['chrome: error while loading shared libraries: libnss3.so: cannot open shared object file', {}, { reason: 'missing-library', library: 'libnss3.so' }],
    ['No usable sandbox! Update your kernel', {}, { reason: 'sandbox-namespaces' }],
    ['Running as root without --no-sandbox is not supported', {}, { reason: 'sandbox-root' }],
    // The command line quoted in the error names --no-sandbox.
    ['Something else broke', { isRoot: true, env: { PICHAMBER_BROWSER_NO_SANDBOX: '1' } }, { reason: 'unknown' }],
  ])('says why it did not start: %s', async (stderr, options, problem) => {
    const { browser } = start({ ...real, ...options, findExecutable: brokenChrome(stderr).findExecutable });
    await expect(browser.openTab('tab')).rejects.toThrow('failed to start');
    expect(browser.status()).toMatchObject({ available: false, problem: { kind: 'launch-failed', detail: stderr, ...problem } });
  });

  it.skipIf(process.platform === 'win32').each([
    // A Chrome asked for its version on Windows opens a window, so it is learned from a first run.
    ['win32', [null, expect.stringMatching(/Windows.* Chrome\/156\.0\.0\.0 /)], false],
    ['linux', [expect.stringMatching(/Linux.* Chrome\/148\.0\.0\.0 /)], true],
    ['darwin', [expect.stringMatching(/Macintosh.* Chrome\/148\.0\.0\.0 /)], true],
  ])('shows pages a regular user agent of its version on %s', async (platform, expected, asked) => {
    const agents = [];
    const { findExecutable, runs } = brokenChrome();
    const { browser } = start({
      ...real,
      platform,
      findExecutable,
      launchChrome: async ({ userAgent }) => { agents.push(userAgent); return createFakeChrome().context; },
    });
    await browser.openTab('tab');
    expect(agents).toEqual(expected);
    expect(runs()).toBe(asked);
  });

  it('runs without its sandbox only once allowed, and keeps that choice', async () => {
    const launches = [];
    const root = { isRoot: true, launchChrome: async ({ noSandbox }) => { launches.push(noSandbox); return createFakeChrome().context; } };
    const { browser, dataDir } = start(root);
    expect(browser.status().problem).toEqual({ kind: 'sandbox-root' });
    await expect(browser.openTab('tab')).rejects.toThrow('unavailable');
    expect(await browser.saveSettings({ allowNoSandbox: true })).toMatchObject({ available: true });
    expect(fs.statSync(path.join(dataDir, 'server-browser', 'settings.json')).mode & 0o777).toBe(0o600);
    await start({ ...root, dataDir }).browser.openTab('tab');
    expect(launches).toEqual([true]);
  });

  it('is stopped when its setup fails', async () => {
    const { browser, chrome } = start({ createGuard: () => ({ attach: async () => { throw new Error('setup failed'); }, detach: async () => {} }) });
    await expect(browser.openTab('tab')).rejects.toThrow('setup failed');
    expect(chrome.closed).toBe(true);
  });

  it('tells viewers when it exits, not that the page closed itself', async () => {
    const { chrome, viewer } = await openTab();
    fakeClock();
    chrome.exit();
    await pass(1_000);
    expect(viewer.closedWith).toEqual(['browser-exited']);
  });

  it('exits some time after its last page closes', async () => {
    const { browser, chrome, leave } = await openTab();
    fakeClock();
    leave();
    await pass(10 * 60_000);
    expect(chrome.pages[0].closed).toBe(true);
    expect(chrome.closed).toBe(false);
    await pass(5 * 60_000);
    expect(chrome.closed).toBe(true);
    // Opening the tab again shows the address it had.
    chrome.closed = false;
    (await browser.openTab('tab')).attachViewer(createViewer());
    await settle();
    expect(chrome.pages[1].url()).toBe(PUBLIC);
  });

  it('closes a page whose device left before it was open', async () => {
    const { browser, chrome } = start();
    fakeClock();
    await browser.openTab('tab', { url: PUBLIC });
    await pass(15 * 60_000);
    expect([chrome.pages[0].closed, chrome.closed]).toEqual([true, true]);
  });

  it('starts again only once the last one has let go of its profile', async () => {
    const launched = [];
    const { browser, leave } = await openTab(PUBLIC, { launchChrome: async () => { launched.push(createFakeChrome()); return launched.at(-1).context; } });
    let exited;
    launched[0].context.close = () => new Promise((resolve) => { exited = resolve; });
    fakeClock();
    leave();
    await pass(15 * 60_000);
    const reopened = browser.openTab('tab');
    await settle();
    expect(launched).toHaveLength(1);
    exited();
    await reopened;
    expect(launched).toHaveLength(2);
  });

  it('keeps 16 pages, and only 6 nobody watches', async () => {
    const { browser, chrome } = start();
    const watched = [];
    for (let index = 0; index < 16; index += 1) watched.push((await browser.openTab(`tab${index}`)).attachViewer(createViewer()));
    await expect(browser.openTab('one-more')).rejects.toThrow('Too many');
    for (const leave of watched) leave();
    await settle();
    expect(chrome.pages.map((page) => page.closed)).toEqual([...Array(10).fill(true), ...Array(6).fill(false)]);
  });

  it('deletes the profile only after a launch in progress stops, and starts again after', async () => {
    const chrome = createFakeChrome();
    const signedIn = [];
    let finishLaunch;
    const { browser, dataDir } = start({
      launchChrome: ({ userDataDir }) => {
        signedIn.push(fs.existsSync(path.join(userDataDir, 'Cookies')));
        return signedIn.length > 1 ? createFakeChrome().context : new Promise((resolve) => { finishLaunch = () => resolve(chrome.context); });
      },
    });
    const opened = browser.openTab('tab').catch(() => {});
    await vi.waitFor(() => expect(finishLaunch).toBeTypeOf('function'));
    const cleared = browser.clearData();
    const reopened = browser.openTab('other').catch(() => {});
    fs.writeFileSync(path.join(dataDir, 'server-browser', 'profile', 'Cookies'), 'signed in');
    finishLaunch();
    await Promise.all([cleared, opened, reopened]);
    expect(chrome.closed).toBe(true);
    expect(signedIn).toEqual([false, false]);
  });

  it('does not outlive the server when that closes during a launch, nor start after', async () => {
    const chrome = createFakeChrome();
    let finishLaunch;
    const { browser } = start({ launchChrome: () => new Promise((resolve) => { finishLaunch = () => resolve(chrome.context); }) });
    const opened = browser.openTab('tab').catch(() => {});
    await vi.waitFor(() => expect(finishLaunch).toBeTypeOf('function'));
    const closed = browser.shutdown();
    finishLaunch();
    await Promise.all([closed, opened]);
    expect(chrome.closed).toBe(true);
    await expect(browser.openTab('other')).rejects.toThrow('The server is closing');
  });
});

describe('server-network rule', () => {
  it.each([
    ['a local address', PUBLIC, LOCAL, 'Aborted'],
    ['a private address', PUBLIC, 'http://10.0.0.1/', 'Aborted'],
    ['a public address', PUBLIC, 'http://8.8.8.8/', 'loaded'],
    ['a public name', PUBLIC, 'https://other.example/', 'loaded'],
    ['a name for this machine', PUBLIC, 'http://loopback.example:6379/', 'Aborted'],
    ['a name for a benchmarking address', PUBLIC, 'http://bench.example/', 'Aborted'],
    ['a name for a translated private address', PUBLIC, 'http://nat64.example/', 'Aborted'],
    ['a name nobody knows', PUBLIC, 'http://gone.example/', 'NameNotResolved'],
    ['a name without addresses', PUBLIC, 'http://empty.example/', 'NameNotResolved'],
    // An IPv4 address written as IPv6 is judged as the IPv4 one, on either end.
    ['a local address written as IPv6', 'http://[::ffff:8.8.8.8]/', 'http://[::ffff:127.0.0.1]/', 'Aborted'],
    ['a local address from a local page', 'http://localhost:3000/', 'http://10.0.0.1/', 'loaded'],
    ['a public page that redirects to a local one', PUBLIC, 'https://public.example/go', 'Aborted'],
  ])('answers a link to %s', async (_name, from, to, answer) => {
    const { chrome, dns, page, tab, viewer } = await openTab(from);
    Object.assign(dns, {
      'loopback.example': async () => [{ address: '127.0.0.1' }],
      'bench.example': async () => [{ address: '198.18.0.1' }],
      'nat64.example': async () => [{ address: '93.184.216.34' }, { address: '64:ff9b::a00:1' }],
      'gone.example': async () => { throw new Error('ENOTFOUND'); },
      'empty.example': async () => [],
    });
    chrome.redirects['https://public.example/go'] = LOCAL;
    expect(await page.follow(to)).toBe(answer);
    const normal = new URL(to).href;
    expect(tab.state.url).toBe(answer === 'loaded' ? normal : new URL(from).href);
    // Only a refusal names the server network.
    expect(viewer.all('notice').map(({ kind }) => kind)).toEqual(answer === 'Aborted' ? ['blocked-server-network'] : []);
  });

  it('gives a name five seconds to resolve', async () => {
    const { dns, page } = await openTab();
    dns['slow.example'] = () => new Promise(() => {});
    fakeClock();
    const answer = page.follow('http://slow.example/');
    await pass(5_000);
    expect(await answer).toBe('TimedOut');
  });

  it('lets a person open a local address, but not where a public one sends them', async () => {
    const { chrome, tab, viewer, page } = await openTab();
    chrome.redirects['https://public.example/go'] = LOCAL;
    tab.navigate(LOCAL);
    await settle();
    expect(tab.state.url).toBe(LOCAL);
    // Judged by the public address that sent it, not the local page showing.
    tab.navigate('https://public.example/go');
    await settle();
    expect(tab.state.url).toBe(LOCAL);
    expect(viewer.all('notice')).toEqual([{ type: 'notice', kind: 'blocked-server-network', url: LOCAL }]);
    expect(page.url()).toBe(LOCAL);
  });

  it('counts a typed address as the person\'s once, and judges the page by what it shows meanwhile', async () => {
    const { chrome, tab, page } = await openTab();
    chrome.stalled.add(LOCAL);
    tab.navigate(LOCAL);
    expect(tab.state.url).toBe(LOCAL);
    expect(await page.follow('http://10.0.0.1/')).toBe('Aborted');
    // The page changing its own address does not use the typed one up.
    page.session.emit('Page.navigatedWithinDocument', { frameId: page.id, url: `${PUBLIC}#s2` });
    chrome.stalled.clear();
    const twice = [await chrome.request(page.id, LOCAL), await chrome.request(page.id, LOCAL)];
    expect(twice.map(({ answer }) => answer)).toEqual(['loaded', 'Aborted']);
  });

  it('forgets a reload that lands without a request, as from the back/forward cache', async () => {
    const { chrome, tab, page } = await openTab(LOCAL);
    chrome.stalled.add(LOCAL);
    await tab.reload();
    page.commit(LOCAL);
    page.commit(PUBLIC);
    chrome.stalled.clear();
    expect(await page.follow(LOCAL)).toBe('Aborted');
  });

  it('judges a frame by the page it is nested in, also one Chrome reports late or never', async () => {
    const { chrome, page, viewer, tab } = await openTab();
    page.session.emit('Page.frameAttached', { frameId: 'child', parentFrameId: page.id });
    chrome.addFrame('grandchild', 'child');
    expect((await chrome.request('grandchild', LOCAL)).answer).toBe('Aborted');
    await settle();
    expect(viewer.all('notice')).toHaveLength(1);
    fakeClock();
    const late = chrome.request('late', LOCAL);
    await settle();
    chrome.addFrame('late', page.id);
    expect((await late).answer).toBe('Aborted');
    const unknown = [chrome.request('unknown', LOCAL), chrome.request('unknown', PUBLIC)];
    await pass(1_000);
    expect((await Promise.all(unknown)).map(({ answer }) => answer)).toEqual(['Aborted', 'loaded']);
    tab.navigate(LOCAL);
    await settle();
    expect((await chrome.request('grandchild', LOCAL)).answer).toBe('loaded');
  });

  it('keeps linking frames after one moves out of the page\'s process a second time', async () => {
    const { EventEmitter } = await import('node:events');
    const { chrome, page } = await openTab();
    const frame = { parentFrame: () => ({}) };
    let session;
    page.context = () => ({
      newCDPSession: async () => {
        session = new EventEmitter();
        session.send = async () => ({ frameTree: { frame: { id: 'moved' }, childFrames: [{ frame: { id: 'inside' } }] } });
        return session;
      },
    });
    chrome.addFrame('moved', page.id);
    for (const id of ['first', 'second']) {
      page.emit('framenavigated', frame);
      await settle();
      session.emit('Page.frameAttached', { frameId: id, parentFrameId: 'inside' });
      fakeClock();
      // Linked, so it is refused at once instead of after the wait for an unknown frame.
      expect((await chrome.request(id, LOCAL)).answer).toBe('Aborted');
      vi.useRealTimers();
      session.emit('close');
    }
  });

  it('keeps pages off the server network for scripts too', async () => {
    const { chrome } = await openTab();
    expect(chrome.permissions).toEqual(['denied', 'denied', 'denied']);
  });
});

describe('popups', () => {
  it('open on the device that used the page last, once, and keep their page', async () => {
    const { browser, chrome, tab, viewer: idle, page } = await openTab();
    const active = createViewer();
    tab.attachViewer(active);
    await tab.insertText('x', active);
    const popup = page.popup(`${PUBLIC}popup`);
    await popup.loaded;
    expect(idle.all('popup')).toEqual([]);
    const [{ id }] = active.all('popup');
    const claimed = await browser.openTab('popup', { popup: id });
    expect(claimed.state.url).toBe(`${PUBLIC}popup`);
    expect(chrome.pages).toHaveLength(2);
    expect(popup.closed).toBe(false);
    for (const used of [id, 'unknown']) await expect(browser.openTab('again', { popup: used })).rejects.toMatchObject({ pageClosed: true });
  });

  it('close when nobody watches, too many wait, or nobody claims them', async () => {
    const { browser, viewer, leave, tab, page } = await openTab();
    leave();
    expect(page.popup().closed).toBe(true);
    tab.attachViewer(viewer);
    fakeClock();
    const popups = Array.from({ length: 5 }, () => page.popup());
    expect(popups.map(({ closed }) => closed)).toEqual([false, false, false, false, true]);
    expect(popups[0].popup().closed).toBe(true);
    await pass(30_000);
    expect(popups.every(({ closed }) => closed)).toBe(true);
    await expect(browser.openTab('late', { popup: viewer.last('popup').id })).rejects.toMatchObject({ pageClosed: true });
  });

  it('close when their opener\'s link is refused, and say so there', async () => {
    const { page, viewer, tab } = await openTab();
    const popup = page.popup(LOCAL);
    expect(await popup.loaded).toBe('Aborted');
    await settle();
    expect(popup.closed).toBe(true);
    expect(viewer.all('notice')).toEqual([{ type: 'notice', kind: 'blocked-server-network', url: LOCAL }]);
    expect(tab.state.url).toBe(PUBLIC);
  });

  it('that close themselves stay closed until their tab is closed', async () => {
    const { browser, chrome, viewer, page } = await openTab();
    fakeClock();
    await page.close();
    await pass(1_000);
    expect(viewer.closedWith).toEqual(['page-closed']);
    await expect(browser.openTab('tab', { url: PUBLIC })).rejects.toMatchObject({ pageClosed: true });
    expect(chrome.pages).toHaveLength(1);
    await browser.closeTab('tab');
    await browser.openTab('tab', { url: PUBLIC });
    expect(chrome.pages).toHaveLength(2);
  });
});

describe('a page', () => {
  it('closed while it opens does not stay open, and its address is forgotten', async () => {
    const { browser, chrome } = start();
    const opened = browser.openTab('tab', { url: PUBLIC });
    await browser.closeTab('tab');
    const waited = createViewer();
    (await opened).attachViewer(waited);
    expect([waited.closedWith, chrome.pages.map(({ closed }) => closed)]).toEqual([['closed'], [true]]);
    (await browser.openTab('tab', { url: PUBLIC })).attachViewer(createViewer());
    await settle();
    await browser.closeTab('tab');
    (await browser.openTab('tab')).attachViewer(createViewer());
    await settle();
    expect(chrome.pages.at(-1).url()).toBe('about:blank');
  });

  it.each(['file:///etc/passwd', 'chrome://settings', 'javascript:alert(1)', 'not a url'])('refuses the address %s', async (address) => {
    const { tab, viewer } = await openTab();
    tab.navigate(address);
    expect(tab.state.url).toBe(PUBLIC);
    expect(viewer.last('notice')).toEqual({ type: 'notice', kind: 'unsupported-address', url: address });
  });

  it('reports its title, and a load that failed', async () => {
    const { chrome, tab, page, viewer } = await openTab();
    page.session.emit('Runtime.bindingCalled', { name: 'someOtherBinding', payload: 'Ignored' });
    page.session.emit('Runtime.bindingCalled', { name: 'pichamberTitleChanged', payload: 'Inbox (3)' });
    expect(viewer.all('state').map(({ title }) => title)).toEqual(['Inbox (3)']);
    chrome.failures['http://gone.example/'] = 'NameNotResolved';
    tab.navigate('http://gone.example/');
    await settle();
    expect(viewer.last('notice')).toEqual({ type: 'notice', kind: 'navigation-failed', url: 'http://gone.example/', message: 'net::ERR_NAME_NOT_RESOLVED' });
  });

  it('goes back and forward, but never back to the blank page it starts on', async () => {
    const { tab, page } = await openTab();
    const history = () => [page.url(), tab.state.canGoBack, tab.state.canGoForward];
    expect(history()).toEqual([PUBLIC, false, false]);
    await tab.goBack();
    await page.follow(`${PUBLIC}next`);
    await settle();
    expect(history()).toEqual([`${PUBLIC}next`, true, false]);
    await tab.goBack();
    await settle();
    expect(history()).toEqual([PUBLIC, false, true]);
    await tab.goForward();
    await settle();
    expect(history()).toEqual([`${PUBLIC}next`, true, false]);
  });

  it('is replaced on reload after a crash, for the same viewers', async () => {
    const { chrome, tab, viewer, page } = await openTab();
    page.unanswered.add('Runtime.evaluate');
    const inspected = tab.inspectAt(10, 10);
    await settle();
    page.emit('crash');
    // Whatever Chrome was still asked for is let go.
    expect(await inspected).toBeNull();
    expect(viewer.last('state').crashed).toBe(true);
    await tab.reload();
    await settle();
    expect(chrome.pages.map(({ closed }) => closed)).toEqual([true, false]);
    expect(viewer.last('state')).toMatchObject({ crashed: false, url: PUBLIC });
    expect(chrome.pages[1].url()).toBe(PUBLIC);
  });

  it('takes input while a load or a command hangs', async () => {
    const { chrome, tab, page } = await openTab();
    chrome.stalled.add('https://slow.example/');
    tab.navigate('https://slow.example/');
    await tab.insertText('typed');
    expect(page.input).toEqual([{ text: 'typed' }]);
    fakeClock();
    page.unanswered.add('Runtime.evaluate');
    const inspected = tab.inspectAt(10, 10);
    await pass(10_000);
    expect(await inspected).toBeNull();
  });

  it('is tried once more when Chrome never reports it, and closed if it turns up', async () => {
    const { browser, chrome } = start();
    await browser.openTab('warm-up');
    let showLate;
    chrome.openPage = () => {
      chrome.openPage = async () => chrome.addPage();
      return new Promise((resolve) => { showLate = resolve; });
    };
    fakeClock();
    const opened = browser.openTab('tab');
    await pass(5_000);
    (await opened).navigate(PUBLIC);
    const late = chrome.addPage();
    showLate(late);
    await settle();
    expect(late.closed).toBe(true);
    expect(chrome.pages[1].url()).toBe(PUBLIC);
  });
});

describe('input', () => {
  const key = (name, modifiers, action = 'down') => ({ action, key: name, code: `Key${name}`, modifiers });
  const wheel = (deltaY, modifiers) => ({ action: 'wheel', x: 10, y: 20, deltaX: 0, deltaY, modifiers });
  const press = { action: 'down', x: 5, y: 6, button: 'left', clickCount: 1 };

  it.each([
    ['c', { ctrl: true }, ['copy']],
    ['x', { meta: true }, ['cut']],
    ['a', { meta: true }, ['selectAll']],
    ['z', { meta: true }, ['undo']],
    ['Z', { meta: true, shift: true }, ['redo']],
    // Chrome already does these; doubling them would undo twice.
    ['a', { ctrl: true }, undefined],
    ['z', { ctrl: true }, undefined],
    ['c', {}, undefined],
  ])('sends %s with %j as the command %j', async (name, modifiers, commands) => {
    const { tab, page, viewer } = await openTab();
    page.copied = 'copied text';
    await tab.handleKey(key(name, modifiers), viewer);
    expect(page.input).toEqual([expect.objectContaining({ key: name })]);
    expect(page.input[0].commands).toEqual(commands);
    const copies = ['copy', 'cut'].includes(commands?.[0]);
    expect(viewer.all('clipboard')).toEqual(copies ? [{ type: 'clipboard', text: 'copied text' }] : []);
  });

  it('lets go of the keys and buttons a viewer held when it leaves', async () => {
    const { tab, page, viewer, leave } = await openTab();
    await tab.handleMouse(press, viewer);
    for (const [name, action] of [['Shift', 'down'], ['a', 'down'], ['a', 'up']]) await tab.handleKey(key(name, {}, action), viewer);
    page.input.length = 0;
    leave();
    leave();
    await settle();
    expect(page.input.map(({ type, code, button }) => [type, code ?? button])).toEqual([['keyUp', 'KeyShift'], ['mouseReleased', 'left']]);
  });

  it('adds up wheel movement while Chrome is busy, apart per modifier and before a click', async () => {
    const { tab, page } = await openTab();
    const answers = [];
    const send = page.session.send;
    page.session.send = async (method, params) => {
      await send(method, params);
      // Chrome answers a wheel event only after the page handles it.
      if (params?.type === 'mouseWheel') await new Promise((resolve) => answers.push(resolve));
      return {};
    };
    const events = () => page.input.map(({ type, deltaY, modifiers }) => (type === 'mouseWheel' ? [deltaY, modifiers] : type));
    // Each call returns before Chrome answers, so later input is never stuck behind it.
    for (const next of [wheel(10), wheel(10), wheel(20), wheel(-5, { ctrl: true }), wheel(1)]) await tab.handleMouse(next);
    const click = tab.handleMouse(press);
    expect(events()).toEqual([[10, 0]]);
    for (let turn = 0; turn < 4; turn += 1) {
      answers.shift()();
      await settle();
    }
    await click;
    expect(events()).toEqual([[10, 0], [30, 0], [-5, 2], [1, 0], 'mousePressed']);
  });

  it('sends only the newest of several mouse moves', async () => {
    const { tab, page } = await openTab();
    for (const x of [1, 2, 3]) await tab.handleMouse({ action: 'move', x, y: 0 });
    await settle();
    expect(page.input.map(({ x }) => x)).toEqual([1, 3]);
  });
});

describe('frames', () => {
  const FULL = { quality: 70, maxWidth: 800, maxHeight: 600 };
  const SMALL = { quality: 50, maxWidth: 400, maxHeight: 300 };
  const settings = (page) => page.screencasts.map(({ quality, maxWidth, maxHeight }) => ({ quality, maxWidth, maxHeight }));
  const wheel = { action: 'wheel', x: 1, y: 1, deltaX: 0, deltaY: 1 };

  it.each([
    ['30 a second while nobody touches the page', null, 20, 34],
    ['60 a second for a moment after input', 100, 10, 17],
    ['30 a second again after that', 2_000, 20, 34],
  ])('come about %s', async (_name, sinceInput, tooSoon, due) => {
    const { tab, page } = await openTab();
    fakeClock();
    await pass(5_000);
    if (sinceInput !== null) {
      await tab.insertText('x');
      await pass(sinceInput);
    }
    // Chrome sends the next frame only after the last one is acknowledged.
    page.frame();
    await pass(0);
    page.frame();
    await pass(tooSoon);
    expect(page.frameAcks).toHaveLength(1);
    await pass(due - tooSoon);
    expect(page.frameAcks).toHaveLength(2);
  });

  it('skip a viewer that falls behind to the newest', async () => {
    const { tab, page, viewer } = await openTab();
    for (let frame = 0; frame < 5; frame += 1) page.frame();
    const received = () => viewer.frames.map((frame) => JSON.parse(frame.subarray(4, 4 + frame.readUInt32BE(0))).seq);
    expect(received()).toEqual([1, 2]);
    tab.ackFrame(viewer);
    tab.ackFrame(viewer);
    expect(received()).toEqual([1, 2, 5]);
  });

  it('show a viewer that comes later, and Inspect, the newest one', async () => {
    const { tab, page, viewer } = await openTab();
    page.frame('jpeg');
    const late = createViewer();
    tab.attachViewer(late);
    expect(late.frames).toEqual([viewer.frames[0]]);
    expect(tab.captureViewport()).toMatchObject({ base64: Buffer.from('jpeg').toString('base64'), cssWidth: 640, cssHeight: 480 });
  });

  it('are smaller while the page scrolls, and full again once it stops', async () => {
    const { tab, page } = await openTab();
    await tab.setViewport({ width: 400, height: 300, dpr: 2 });
    page.screencasts.splice(0, page.screencasts.length - 1);
    fakeClock();
    for (let step = 0; step < 6; step += 1) {
      await tab.handleMouse(wheel);
      page.frame();
      await pass(30);
    }
    await pass(100);
    expect(settings(page)).toEqual([FULL, SMALL]);
    await pass(250);
    expect(settings(page)).toEqual([FULL, SMALL, FULL]);
    // One wheel step, and a page that animates on its own, stay sharp.
    await pass(1_000);
    await tab.handleMouse(wheel);
    page.frame();
    page.frame();
    await pass(1_000);
    for (let frame = 0; frame < 20; frame += 1) {
      page.frame();
      await pass(16);
    }
    expect(settings(page)).toHaveLength(3);
  });
});

describe('dialogs', () => {
  const dialog = (page, type) => {
    const answers = [];
    const answer = (name) => async (text) => { answers.push(text === undefined ? name : `${name} ${text}`); };
    page.emit('dialog', { type: () => type, message: () => 'Sure?', defaultValue: () => 'default', accept: answer('accept'), dismiss: answer('dismiss') });
    return answers;
  };

  it.each([
    ['confirm', { accept: true }, 'accept'],
    ['confirm', { accept: false }, 'dismiss'],
    ['prompt', { accept: true, text: 'Ada' }, 'accept Ada'],
    // Nobody left to answer, so the page does not stall on it.
    ['confirm', null, 'dismiss'],
    ['beforeunload', null, 'accept'],
  ])('%s answered with %j gets %s', async (type, answer, expected) => {
    const { tab, page, viewer, leave } = await openTab();
    const answers = dialog(page, type);
    expect(viewer.last('dialog')).toMatchObject({ kind: type, message: 'Sure?', defaultPrompt: type === 'prompt' ? 'default' : '' });
    if (answer) await tab.respondDialog(answer);
    else leave();
    await settle();
    expect(answers).toEqual([expected]);
    leave();
    // With nobody watching, the next one is answered at once.
    const unseen = dialog(page, 'confirm');
    await settle();
    expect(unseen).toEqual(['dismiss']);
  });

  it('wait for a viewer that comes later, until the page shows another document', async () => {
    const { tab, page, viewer } = await openTab();
    dialog(page, 'alert');
    const late = createViewer();
    tab.attachViewer(late);
    expect(late.last('dialog')).toMatchObject({ kind: 'alert' });
    await page.follow(`${PUBLIC}next`);
    expect(viewer.all('dialog-closed')).toHaveLength(1);
  });
});

describe('uploads', () => {
  const MB = 1024 * 1024;
  const megabytes = (count) => Readable.from(Array.from({ length: count }, () => Buffer.alloc(MB)));

  /** A page's file chooser, and how a viewer answers it with uploads. */
  const chooser = async ({ multiple = false, refuses = false } = {}) => {
    const env = await openTab();
    const picked = [];
    const setFiles = async (files) => {
      if (refuses) throw new Error('Cannot set buffer');
      picked.push(...files);
    };
    env.page.emit('filechooser', { isMultiple: () => multiple, setFiles });
    const answer = (ids) => env.tab.respondFileChooser({ id: env.viewer.last('file-chooser').id, files: env.browser.takeUploads(ids) });
    return { ...env, picked, answer };
  };

  it('reach the page that asked, once, as many as it takes', async () => {
    const { browser, picked, answer } = await chooser();
    const upload = (name, mimeType) => browser.saveUpload({ name, mimeType, lastModified: 1_700_000_000_000, stream: Readable.from(['hello']) });
    const first = await upload('../notes.txt', 'text/plain');
    const second = await upload('b.txt', 'text/html; charset=x\r\nX: y');
    await answer(['unknown', first.id, second.id]);
    expect(picked).toEqual([{ name: 'notes.txt', mimeType: 'text/plain', lastModifiedMs: 1_700_000_000_000, buffer: Buffer.from('hello') }]);
    const third = await upload('b.txt', 'text/html; charset=x\r\nX: y');
    const [file] = browser.takeUploads([third.id, first.id]);
    // Not a type, so the page is not told one.
    expect(file).toMatchObject({ name: 'b.txt', mimeType: undefined });
    expect(browser.takeUploads([third.id])).toEqual([]);
  });

  it('say when the page gets none', async () => {
    const large = await chooser({ multiple: true });
    const ids = [];
    for (let file = 0; file < 2; file += 1) ids.push((await large.browser.saveUpload({ name: 'half', stream: megabytes(26) })).id);
    await large.answer(ids);
    expect(large.picked).toEqual([]);
    expect(large.viewer.last('notice')).toMatchObject({ kind: 'upload-failed', message: 'Files for one upload must be under 50 MB together' });

    const refusing = await chooser({ refuses: true });
    await refusing.answer([(await refusing.browser.saveUpload({ name: 'a', stream: megabytes(1) })).id]);
    expect(refusing.viewer.last('notice')).toMatchObject({ kind: 'upload-failed', message: 'The page did not take the files' });
  });

  it('refuse 50 MB at once, and more waiting or arriving than four answers can take', async () => {
    const { browser } = start();
    await expect(browser.saveUpload({ name: 'big', stream: megabytes(50) })).rejects.toMatchObject({ code: 'TOO_LARGE' });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const slow = async function* slow() {
      for (let part = 0; part < 45; part += 1) yield Buffer.alloc(MB);
      await gate;
    };
    const outcomes = [];
    const saves = Array.from({ length: 5 }, () => browser.saveUpload({ name: 'part', stream: slow() })
      .then(() => 'saved', (error) => error.code).then((outcome) => outcomes.push(outcome)));
    // The fifth is refused while the other four are still arriving.
    await vi.waitFor(() => expect(outcomes).toEqual(['TOO_LARGE']));
    release();
    await Promise.all(saves);
    expect(outcomes.slice(1)).toEqual(Array(4).fill('saved'));
    await expect(browser.saveUpload({ name: 'more', stream: megabytes(21) })).rejects.toMatchObject({ code: 'TOO_LARGE' });
  });

  it('are let go after ten minutes without an answer', async () => {
    const { browser } = start();
    fakeClock();
    const { id } = await browser.saveUpload({ name: 'late.txt', stream: Readable.from(['late']) });
    await pass(10 * 60_000);
    expect(browser.takeUploads([id])).toEqual([]);
  });
});
