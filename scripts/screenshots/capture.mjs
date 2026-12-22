// Opens one page at one size, brings it to the state it describes, and saves it.
import { writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';

import { wait } from '../perf/cdp.mjs';
import { TOOLS_SOURCE, exists } from './in-page.mjs';

export const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 900, mobile: false, scale: 1 },
  { name: 'mobile', width: 390, height: 844, mobile: true, scale: 2 },
];

// Server settings the pages depend on; a page's own `settings` replace some.
const DEFAULT_SETTINGS = {
  sidebarViewMode: 'workspace',
  draftWallpaper: 'none',
  draftWallpaperPicture: false,
  draftWallpaperInSessions: false,
  // Still, so each capture shows the same frame.
  draftWallpaperMotion: false,
};

const COMPOSER = '[data-testid="chat-input"] :is([contenteditable="true"], textarea), :is([contenteditable="true"], textarea)[data-testid="chat-input"]';

const waitFor = async (check, timeoutMs, label) => {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (error) {
      lastError = error;
    }
    await wait(150);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
};

const trackRequests = (client) => {
  const open = new Map();
  client.on('Network.requestWillBeSent', (event) => open.set(event.requestId, new URL(event.request.url).pathname));
  client.on('Network.loadingFinished', (event) => open.delete(event.requestId));
  client.on('Network.loadingFailed', (event) => open.delete(event.requestId));
  return (prefix) => [...open.values()].some((path) => path.startsWith(prefix));
};

/** Asks the server to open a page, as a tool calling $BROWSER would. */
const sendOpenRequest = (url, sessionId) => new Promise((done, fail) => {
  const socketPath = process.env.OPEN_URL_SOCKET;
  if (!socketPath) throw new Error('Set OPEN_URL_SOCKET to capture the open-request page.');
  request({ socketPath, path: '/open', method: 'POST', headers: { 'content-type': 'application/json' } }, (response) => {
    response.resume().on('end', done);
  }).on('error', fail).end(JSON.stringify({ url, sessionId }));
});

/** What a page's `act` can do: real input over the DevTools protocol. */
const createDriver = (client, pageName) => ({
  until: (check, label, timeoutMs = 45_000) => waitFor(() => client.evaluate(check), timeoutMs, `${pageName} ${label}`),
  type: (text) => client.send('Input.insertText', { text }),
  key: async (key, { ctrl = false } = {}) => {
    const enter = key === 'Enter';
    const event = {
      key,
      code: enter ? 'Enter' : `Key${key.toUpperCase()}`,
      windowsVirtualKeyCode: enter ? 13 : key.toUpperCase().charCodeAt(0),
      modifiers: ctrl ? 2 : 0,
    };
    await client.send('Input.dispatchKeyEvent', { type: enter ? 'keyDown' : 'rawKeyDown', ...event, ...(enter ? { text: '\r' } : {}) });
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  },
  openRequest: sendOpenRequest,
});

/** Prepares the browser's one page for captures against `baseUrl`. */
export const createCamera = async (client, { baseUrl, theme, outDir }) => {
  const isRequesting = trackRequests(client);
  await client.send('Page.addScriptToEvaluateOnNewDocument', { source: TOOLS_SOURCE });
  // A new browser can open in the home folder, where no Git panel or branch
  // shows, when the server answers its home before its settings. Start in the
  // first project, as a browser that was here before would.
  const uiSettings = await fetch(new URL('/api/pi/ui-settings', baseUrl)).then((response) => (response.ok ? response.json() : {}));
  const startFolder = uiSettings.projects?.[0]?.path;
  if (startFolder) {
    await client.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `if (location.origin === ${JSON.stringify(new URL(baseUrl).origin)}) localStorage.lastDirectory ??= ${JSON.stringify(startFolder)};`,
    });
  }
  await client.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: 'reduce' }],
  });

  const applySettings = async (page) => {
    const response = await fetch(new URL('/api/pi/ui-settings', baseUrl), {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...DEFAULT_SETTINGS, ...page.settings }),
    });
    if (!response.ok) throw new Error(`could not write the UI settings (${response.status})`);
  };

  /** The check has held, with no matching request in flight, for half a second: content can show while its own request is pending. */
  const waitUntilSettled = async (page, label) => {
    let since = null;
    await waitFor(async () => {
      const busy = page.idleRequests && isRequesting(page.idleRequests);
      if (busy || !(await client.evaluate(page.settled))) since = null;
      else since ??= Date.now();
      return since !== null && Date.now() - since >= 500;
    }, 20_000, label);
  };

  const compose = async (page, name, driver, viewport) => {
    await driver.until(`(() => {
      const editor = document.querySelector(${JSON.stringify(COMPOSER)});
      editor?.focus();
      return Boolean(editor?.contains(document.activeElement));
    })()`, 'composer focus', 15_000);
    for (const text of page.compose) {
      await driver.type(text);
      await wait(100);
    }
    if (!page.send) return;
    await driver.key('Enter');
    // A phone composer takes Enter as a new line; it sends with its button.
    if (viewport.mobile) {
      await wait(300);
      await client.evaluate(`document.querySelector('button[aria-label="Send message"], button[aria-label="Run command"]')?.click()`);
    }
    await waitUntilSettled(page, `${name} settled after send`);
  };

  const reachState = async (name, page, viewport) => {
    const driver = createDriver(client, name);
    if (page.compose || page.freshStorage) {
      // Captures share one profile, so an earlier draft or panel tab would come
      // back. Leave the page first so its last write lands before the clear.
      await client.navigate('about:blank');
      await wait(300);
      await client.send('Storage.clearDataForOrigin', { origin: new URL(baseUrl).origin, storageTypes: 'local_storage' });
    }
    await client.navigate(new URL(page.path, baseUrl).href);
    if (page.click) {
      const control = JSON.stringify(page.click);
      await driver.until(`${exists(page.click)} && (document.querySelector(${control}).click(), true)`, `control (${page.click})`);
    }
    await driver.until(`${JSON.stringify(page.readyText)}.every((text) => document.body.innerText.includes(text))`, `content (${page.readyText.join(', ')})`);
    if (page.expand) await client.evaluate(`document.querySelectorAll(${JSON.stringify(page.expand)}).forEach((control) => control.click())`);
    if (page.act) await page.act(driver);
    // A page that sends settles on what the send opens.
    if (page.settled && !page.send) await waitUntilSettled(page, `${name} settled`);
    if (page.hover) {
      const point = await client.evaluate(page.hover);
      if (!point) throw new Error('nothing to hover');
      await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
      await wait(150);
    }
    if (!page.compose) return;
    // What an earlier size's send opened can still wait, and a second send would only be refused as busy.
    const alreadyOpen = page.send && await driver.until(page.settled, 'open question', 3_000).then(() => true, () => false);
    if (!alreadyOpen) await compose(page, name, driver, viewport);
  };

  const save = async (file) => {
    const { data } = await client.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(outDir, file), Buffer.from(data, 'base64'));
    return join(outDir, file);
  };

  return {
    capture: async (name, page, viewport) => {
      await client.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width, height: page.height ?? viewport.height, deviceScaleFactor: viewport.scale, mobile: viewport.mobile,
      });
      await client.send('Emulation.setTouchEmulationEnabled', { enabled: viewport.mobile });
      await client.send('Emulation.setFocusEmulationEnabled', { enabled: Boolean(page.focusEvents) });
      // A locked server refuses the write, and its unlock screen needs none.
      if (!page.locked) await applySettings(page);
      try {
        await reachState(name, page, viewport);
      } catch (error) {
        // What the page showed instead, such as a login screen.
        await save(`${name}-${viewport.name}-FAILED.png`);
        throw error;
      }
      await client.evaluate(`(async () => {
        const style = document.createElement('style');
        style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}';
        document.head.appendChild(style);
        await document.fonts.ready;
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      })()`);
      return save(`${name}-${viewport.name}-${theme}.png`);
    },
    /** Closes what a page left open, and waits until it is gone. */
    dismiss: async (name, page) => {
      await client.evaluate(`document.querySelector(${JSON.stringify(page.dismiss)})?.click()`);
      await waitFor(async () => !(await client.evaluate(page.settled)), 10_000, `${name} dismissed`);
    },
  };
};
