import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createServerBrowserTab, normalizeServerBrowserUrl } from './browser-tab.js';
import { chromeInstallCommands, findChromeExecutable } from './chrome-executable.js';
import { ChromeLaunchError, chromeVersion, launchChrome as defaultLaunchChrome, pageUserAgent } from './chrome-launch.js';
import { createDownloadStore } from './downloads.js';
import { createNetworkGuard } from './network-guard.js';
import { createUploadStore } from './uploads.js';
import { within } from './within.js';

// A tab nobody watches keeps running this long, then its page closes. Its
// address is remembered, so opening it again reloads that address.
const TAB_IDLE_MS = 10 * 60 * 1000;
// Chrome exits this long after its last page closes.
const BROWSER_IDLE_MS = 5 * 60 * 1000;
// Pages kept open without viewers before the least recently viewed closes.
const MAX_IDLE_TABS = 6;
const MAX_TABS = 16;
// Addresses of closed tabs, and pages that closed themselves.
const MAX_REMEMBERED = 200;
// A popup waits this long for the device it opened on to show it.
const POPUP_CLAIM_MS = 30_000;
// Popups waiting to be shown; more are closed, so a page cannot pile them up.
const MAX_WAITING_POPUPS = 4;
// A page that closed itself stays closed for this long: a device that
// reconnects to it is told so instead of opening it again.
const CLOSED_PAGE_MEMORY_MS = 10 * 60 * 1000;
const CLOSE_TIMEOUT_MS = 5_000;
// Playwright closes every page before it reports that Chrome exited; a page
// that closed itself is told apart once Chrome had time to report that.
const SELF_CLOSE_SETTLE_MS = 250;
const TAB_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,160}$/;

export const isValidTabKey = (value) => typeof value === 'string' && TAB_KEY_PATTERN.test(value);

/** Thrown when a viewer opens a page that closed itself or a popup that is gone. */
const pageClosedError = (message) => Object.assign(new Error(message), { pageClosed: true });

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

/**
 * The server browser: one headless Chrome on the server (driven through
 * Playwright), with a page per PiChamber browser tab. People watch and drive
 * pages through viewers; see `DOCUMENTATION.md`.
 */
export const createServerBrowser = ({
  dataDir,
  env = process.env,
  platform = process.platform,
  isRoot = typeof process.getuid === 'function' && process.getuid() === 0,
  findExecutable = () => findChromeExecutable({ env, platform }),
  installCommands = () => chromeInstallCommands({ platform }),
  launchChrome = defaultLaunchChrome,
  readChromeVersion = (executable) => chromeVersion(executable, { env, platform }),
  createGuard = createNetworkGuard,
  // Extra Chrome flags, for tests (such as `--host-resolver-rules`).
  extraChromeArgs = [],
  // Where downloads wait (a per-run folder is made in it), and where Save to
  // server copies them.
  downloadsTmpRoot = os.tmpdir(),
  serverDownloadsDir = () => path.join(os.homedir(), 'Downloads'),
  log = (message) => console.warn(message),
}) => {
  const root = path.join(dataDir, 'server-browser');
  const profileDir = path.join(root, 'profile');
  const settingsFile = path.join(root, 'settings.json');
  // Tabs by key; downloads reach a tab's current viewers through it.
  const tabs = new Map();
  const downloads = createDownloadStore({
    broadcast: (key, message) => tabs.get(key)?.tab.broadcast(message),
    tmpRoot: downloadsTmpRoot,
    serverDownloadsDir,
    log,
  });
  const uploads = createUploadStore();
  // Uploads were files here before they were held in memory, and downloads
  // before they moved to the temp directory.
  for (const legacy of ['uploads', 'downloads']) {
    void fs.promises.rm(path.join(root, legacy), { recursive: true, force: true }).catch(() => {});
  }

  let settings = { allowNoSandbox: false, ...(readJson(settingsFile) || {}) };
  const envNoSandbox = env.PICHAMBER_BROWSER_NO_SANDBOX === '1';
  let browser = null;
  let launching = null;
  let clearing = null;
  // The last Chrome to be stopped still holds the profile until this resolves.
  let stopped = Promise.resolve();
  // The server is closing: Chrome does not start again.
  let shuttingDown = false;
  let lastFailure = null;
  let browserIdleTimer = null;
  // Tabs still opening, by key.
  const opening = new Map();
  const lastUrls = new Map();
  // Popups by claim id, until a viewer opens a tab for them.
  const waitingPopups = new Map();
  // Keys of pages that closed themselves, with when.
  const closedPages = new Map();
  // Versions of executables that print none (Chrome on Windows), learned on
  // their first launch.
  const learnedVersions = new Map();

  // Root needs it (Chrome refuses its sandbox as root); elsewhere it is for
  // servers where Chrome cannot create the sandbox (no user namespaces).
  const noSandbox = () => settings.allowNoSandbox === true || envNoSandbox;

  const status = () => {
    const executable = findExecutable();
    const base = {
      running: Boolean(browser),
      isRoot,
      platform,
      allowNoSandbox: noSandbox(),
      allowNoSandboxFromEnv: envNoSandbox,
      installCommands: installCommands(),
      executable: executable?.path ? { path: executable.path, source: executable.source } : null,
      version: browser?.version || null,
    };
    if (!executable) return { ...base, available: false, problem: { kind: 'missing' } };
    if (!executable.path) return { ...base, available: false, problem: { kind: 'missing-env', envKey: executable.envKey } };
    if (isRoot && !noSandbox()) return { ...base, available: false, problem: { kind: 'sandbox-root' } };
    if (lastFailure) return { ...base, available: false, problem: lastFailure };
    return { ...base, available: true, problem: null };
  };

  const saveSettings = async (next) => {
    settings = { ...settings, allowNoSandbox: next.allowNoSandbox === true };
    await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
    await fs.promises.writeFile(settingsFile, JSON.stringify(settings, null, 2), { mode: 0o600 });
    lastFailure = null;
    return status();
  };

  /** Sets `key` as the newest entry of a map that keeps only so many. */
  const remember = (map, key, value) => {
    map.delete(key);
    map.set(key, value);
    if (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value);
  };

  const forgetTab = (entry, reason) => {
    const { url } = entry.tab.state;
    if (url !== 'about:blank') remember(lastUrls, entry.tab.key, url);
    if (tabs.get(entry.tab.key) === entry) tabs.delete(entry.tab.key);
    clearTimeout(entry.idleTimer);
    entry.tab.detachAll(reason);
  };

  const scheduleBrowserIdle = () => {
    clearTimeout(browserIdleTimer);
    if (!browser || tabs.size > 0) return;
    browserIdleTimer = setTimeout(() => {
      if (tabs.size === 0) void stopBrowser();
    }, BROWSER_IDLE_MS);
    browserIdleTimer.unref?.();
  };

  const closeTabEntry = async (entry, reason) => {
    forgetTab(entry, reason);
    await entry.tab.close(reason);
    scheduleBrowserIdle();
  };

  const trimIdleTabs = () => {
    const idle = [...tabs.values()].filter((entry) => entry.tab.viewerCount === 0).sort((a, b) => a.tab.lastViewedAt - b.tab.lastViewedAt);
    while (idle.length > MAX_IDLE_TABS) void closeTabEntry(idle.shift(), 'closed');
  };

  const entryOf = (tab) => {
    const entry = tabs.get(tab.key);
    return entry?.tab === tab ? entry : null;
  };

  /** Closes the tab's page after a while, unless someone watches it then. */
  const startIdleTimer = (entry) => {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (entry.tab.viewerCount === 0) void closeTabEntry(entry, 'closed');
    }, TAB_IDLE_MS);
    entry.idleTimer.unref?.();
  };

  const onTabEmpty = (tab) => {
    const entry = entryOf(tab);
    if (!entry) return;
    startIdleTimer(entry);
    trimIdleTabs();
  };

  const closedItself = (key) => {
    const at = closedPages.get(key);
    if (at === undefined) return false;
    if (Date.now() - at < CLOSED_PAGE_MEMORY_MS) return true;
    closedPages.delete(key);
    return false;
  };

  // A page closed itself (`window.close()`, as a sign-in popup does when it
  // is done). Its viewers close their tab for it.
  const onTabClosed = (tab) => {
    const timer = setTimeout(() => {
      const entry = entryOf(tab);
      if (!entry) return;
      forgetTab(entry, 'page-closed');
      lastUrls.delete(tab.key);
      remember(closedPages, tab.key, Date.now());
      scheduleBrowserIdle();
    }, SELF_CLOSE_SETTLE_MS);
    timer.unref?.();
  };

  const dropWaitingPopup = (id, { close }) => {
    const waiting = waitingPopups.get(id);
    if (!waiting) return null;
    waitingPopups.delete(id);
    clearTimeout(waiting.timer);
    waiting.page.off('popup', waiting.closeNested);
    if (close) void waiting.page.close().catch(() => {});
    return waiting;
  };

  // A page opened a popup: it becomes a tab of its own and keeps
  // `window.opener`, so a sign-in popup can report back. The viewer that
  // gave the opener input last is asked to show it; that device opens a
  // browser tab, and its first connection claims the popup's page.
  const onPopup = (opener, popup) => {
    const viewer = opener.popupViewer();
    if (!viewer || waitingPopups.size >= MAX_WAITING_POPUPS || tabs.size + waitingPopups.size >= MAX_TABS) {
      void popup.close().catch(() => {});
      return;
    }
    const id = crypto.randomUUID();
    const waiting = {
      page: popup,
      timer: setTimeout(() => dropWaitingPopup(id, { close: true }), POPUP_CLAIM_MS),
      // A popup nobody shows yet has no tab to open its own popups in.
      closeNested: (nested) => void nested.close().catch(() => {}),
    };
    waiting.timer.unref?.();
    waitingPopups.set(id, waiting);
    popup.on('popup', waiting.closeNested);
    popup.once('close', () => dropWaitingPopup(id, { close: false }));
    viewer.sendJson({ type: 'popup', id });
  };

  // The network rule for a popup until its tab claims it: its first load is
  // judged as a link its opener followed. A popup whose first load is
  // blocked closes, and the notice goes to the opener.
  const popupOwner = (instance) => ({ targetId, opener }) => ({
    sourceUrl: () => opener.sourceUrl(),
    consumeUserLoad: () => false,
    blocked: (url, { mainFrame }) => {
      opener.blocked(url, { mainFrame: false });
      if (mainFrame) void instance.guard.closeTarget(targetId);
    },
  });

  const stopInstance = async (instance) => {
    await instance.guard.detach();
    await within(instance.context.close().catch(() => {}), CLOSE_TIMEOUT_MS);
  };

  const stopBrowser = (reason = 'closed') => {
    const current = browser;
    browser = null;
    clearTimeout(browserIdleTimer);
    for (const id of [...waitingPopups.keys()]) dropWaitingPopup(id, { close: false });
    for (const entry of [...tabs.values()]) forgetTab(entry, reason);
    if (current) stopped = stopInstance(current);
    return stopped;
  };

  const launch = async (executable) => {
    const version = learnedVersions.get(executable) ?? await readChromeVersion(executable);
    const options = { executable, userDataDir: profileDir, noSandbox: noSandbox(), extraArgs: extraChromeArgs, isRoot, env };
    let context = await launchChrome({ ...options, userAgent: pageUserAgent(version, platform) });
    const running = context.browser()?.version() || null;
    if (!version && pageUserAgent(running, platform)) {
      // The version was unknown until Chrome ran; start again with the user agent.
      learnedVersions.set(executable, running);
      await context.close().catch(() => {});
      context = await launchChrome({ ...options, userAgent: pageUserAgent(running, platform) });
    }
    return { context, version: running };
  };

  const ensureBrowser = async () => {
    // Never start Chrome on a profile that another Chrome still holds, or
    // that is being deleted.
    await stopped;
    while (clearing) await clearing.catch(() => {});
    if (shuttingDown) throw new Error('The server is closing');
    if (browser) return browser;
    if (launching) return launching;
    const current = status();
    if (current.problem && current.problem.kind !== 'launch-failed') {
      throw Object.assign(new Error('Server browser unavailable'), { status: current });
    }
    launching = (async () => {
      await fs.promises.mkdir(profileDir, { recursive: true, mode: 0o700 });
      let launched;
      try {
        launched = await launch(current.executable.path);
      } catch (error) {
        const failure = error instanceof ChromeLaunchError ? error.failure : { kind: 'unknown', detail: error?.message || String(error) };
        lastFailure = { kind: 'launch-failed', reason: failure.kind, library: failure.library, detail: failure.detail };
        throw Object.assign(new Error('Server browser failed to start'), { status: status() });
      }
      lastFailure = null;
      const instance = { ...launched, guard: null };
      instance.guard = createGuard({ onPopupTarget: popupOwner(instance), log });
      instance.context.on('close', () => {
        if (browser !== instance) return;
        log('[server-browser] Chrome exited unexpectedly');
        void stopBrowser('browser-exited');
      });
      try {
        await instance.guard.attach(instance.context);
      } catch (error) {
        // Not tracked yet, so nothing else would stop it; a running Chrome
        // keeps the profile locked for the next launch.
        await stopInstance(instance);
        throw error;
      }
      browser = instance;
      return instance;
    })();
    try {
      return await launching;
    } finally {
      launching = null;
    }
  };

  const createTab = async (key, { url, page } = {}) => {
    const instance = await ensureBrowser();
    if (tabs.size >= MAX_TABS) trimIdleTabs();
    if (tabs.size >= MAX_TABS) {
      if (page) void page.close().catch(() => {});
      throw new Error('Too many server browser tabs are open');
    }
    const tab = createServerBrowserTab({
      key,
      openPage: () => instance.context.newPage(),
      guard: instance.guard,
      onEmpty: onTabEmpty,
      onClosed: onTabClosed,
      onPopup,
      onDownload: (owner, download) => void downloads.add(owner.key, download),
      onDownloadProgress: (owner, update) => downloads.progress(owner.key, update),
      log,
    });
    const entry = { tab, idleTimer: null };
    tabs.set(key, entry);
    // Whoever asked for the page may be gone before it is ready.
    startIdleTimer(entry);
    clearTimeout(browserIdleTimer);
    try {
      await tab.init({ url, page });
    } catch (error) {
      await closeTabEntry(entry, 'closed');
      throw error;
    }
    return tab;
  };

  /**
   * The page for a PiChamber browser tab, opening it on `url` (or the address
   * it last showed) when it is not open. `popup` claims a waiting popup as
   * the tab's page; a popup that is gone, like a page that closed itself,
   * throws an error with `pageClosed`. A claim never loads an address, so a
   * popup the network rule closed cannot be loaded as if it were typed.
   */
  const openTab = async (key, { url, popup } = {}) => {
    if (!isValidTabKey(key)) throw new Error('Invalid tab');
    const existing = tabs.get(key);
    if (opening.has(key)) return opening.get(key);
    if (existing) {
      startIdleTimer(existing);
      return existing.tab;
    }
    if (closedItself(key)) throw pageClosedError('The page closed itself');
    let promise;
    if (popup) {
      const waiting = dropWaitingPopup(popup, { close: false });
      if (!waiting || waiting.page.isClosed()) throw pageClosedError('The popup closed');
      promise = createTab(key, { page: waiting.page });
    } else {
      const startUrl = normalizeServerBrowserUrl(url);
      promise = createTab(key, { url: startUrl && startUrl !== 'about:blank' ? startUrl : lastUrls.get(key) });
    }
    opening.set(key, promise);
    try {
      return await promise;
    } finally {
      opening.delete(key);
    }
  };

  const closeTab = async (key) => {
    // A page still opening is closed once it is there.
    await opening.get(key)?.catch(() => {});
    const entry = tabs.get(key);
    if (entry) await closeTabEntry(entry, 'closed');
    lastUrls.delete(key);
    closedPages.delete(key);
  };

  /** Clears cookies, logins, and site data by starting over with an empty profile. */
  const clearData = () => {
    clearing ??= (async () => {
      // A launch in progress would assign Chrome after the stop below.
      await launching?.catch(() => {});
      await stopBrowser('browser-restarting');
      await fs.promises.rm(profileDir, { recursive: true, force: true });
    })().finally(() => { clearing = null; });
    return clearing;
  };

  const shutdown = async () => {
    shuttingDown = true;
    // A launch in progress would leave Chrome running after the server.
    if (launching) await within(launching.catch(() => {}), CLOSE_TIMEOUT_MS);
    await stopBrowser('closed');
    uploads.clear();
    await downloads.dispose();
  };

  return {
    status,
    saveSettings,
    openTab,
    closeTab,
    clearData,
    saveUpload: uploads.save,
    takeUploads: uploads.take,
    getDownload: downloads.get,
    cancelDownload: downloads.cancel,
    saveDownloadToServer: downloads.saveToServer,
    downloadMessages: downloads.messagesFor,
    shutdown,
  };
};
