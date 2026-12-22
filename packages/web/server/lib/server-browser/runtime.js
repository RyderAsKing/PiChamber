import fs from 'node:fs';

import { serveAuthenticatedWebSocket } from '../security/authenticated-websocket.js';
import { createDevServerFinder } from './dev-servers.js';
import { createFramePolicyChecker } from './frame-policy.js';
import { createServerBrowser, isValidTabKey } from './server-browser.js';
import { MAX_CHOOSER_BYTES } from './uploads.js';

const SERVER_BROWSER_WS_PATH = '/api/server-browser/ws';
const MAX_CLIENT_MESSAGE_BYTES = 2 * 1024 * 1024;
// A viewer whose socket holds this much unsent data is too slow to keep up:
// it is disconnected and reconnects to a fresh stream.
const MAX_SOCKET_BUFFER_BYTES = 8 * 1024 * 1024;
// Close codes viewers act on.
const CLOSE_CODES = { closed: 4000, 'browser-exited': 4001, 'browser-restarting': 4002, unavailable: 4003, 'bad-request': 4004, 'page-closed': 4005 };

const parseMessage = (raw) => {
  try {
    const message = JSON.parse(raw.toString('utf8'));
    return message && typeof message === 'object' ? message : null;
  } catch {
    return null;
  }
};

/**
 * Routes and the viewer WebSocket for the server browser.
 *
 * Viewers connect to `/api/server-browser/ws?tab=<key>&url=<start>` (or
 * `&popup=<id>` to claim a popup); see
 * `DOCUMENTATION.md` for the message protocol.
 */
export const createServerBrowserRuntime = ({
  app,
  server,
  express,
  dataDir,
  uiAuthController,
  security,
  liveRevocation,
  browser = createServerBrowser({ dataDir }),
  devServers = createDevServerFinder(),
  framePolicy = createFramePolicyChecker(),
}) => {
  app.get('/api/server-browser/status', (_req, res) => {
    res.json(browser.status());
  });

  app.get('/api/server-browser/dev-servers', async (req, res) => {
    const directory = typeof req.query?.directory === 'string' && req.query.directory ? req.query.directory : null;
    try {
      res.setHeader('Cache-Control', 'no-store');
      // PiChamber's own port is not a dev server.
      res.json(await devServers.find({ directory, excludePorts: [req.socket?.localPort].filter(Boolean) }));
    } catch (error) {
      res.status(500).json({ error: error?.message || 'Failed to find dev servers' });
    }
  });

  // Whether a public page refuses to be shown in an iframe on `origin` (the
  // "This device" browser). Answers `refused`, `allowed`, or `unknown`.
  app.get('/api/server-browser/frame-policy', async (req, res) => {
    const url = typeof req.query?.url === 'string' ? req.query.url : '';
    const origin = typeof req.query?.origin === 'string' ? req.query.origin : '';
    res.setHeader('Cache-Control', 'no-store');
    res.json(await framePolicy.check(url, origin));
  });

  app.put('/api/server-browser/settings', express.json({ limit: '4kb' }), async (req, res) => {
    try {
      res.json(await browser.saveSettings({ allowNoSandbox: req.body?.allowNoSandbox === true }));
    } catch (error) {
      res.status(500).json({ error: error?.message || 'Failed to save server browser settings' });
    }
  });

  app.post('/api/server-browser/clear-data', async (_req, res) => {
    try {
      await browser.clearData();
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ error: error?.message || 'Failed to clear browsing data' });
    }
  });

  app.delete('/api/server-browser/tabs/:key', async (req, res) => {
    if (!isValidTabKey(req.params.key)) return res.status(400).json({ error: 'Invalid tab' });
    await browser.closeTab(req.params.key);
    res.json({ ok: true });
  });

  app.post('/api/server-browser/uploads', async (req, res) => {
    const name = typeof req.query?.name === 'string' ? req.query.name : 'file';
    const mimeType = typeof req.query?.type === 'string' ? req.query.type : undefined;
    const lastModified = Number(req.query?.lastModified);
    if (Number(req.headers['content-length'] || 0) > MAX_CHOOSER_BYTES) return res.status(413).json({ error: 'Files for one upload must be under 50 MB together' });
    try {
      res.json(await browser.saveUpload({ name, mimeType, lastModified, stream: req }));
    } catch (error) {
      if (res.headersSent) return;
      res.status(error?.code === 'TOO_LARGE' ? 413 : 500).json({ error: error?.message || 'Upload failed' });
    }
  });

  app.get('/api/server-browser/downloads/:id', (req, res) => {
    const download = browser.getDownload(req.params.id);
    if (!download) return res.status(404).json({ error: 'Download not found' });
    res.setHeader('Cache-Control', 'no-store');
    res.attachment(download.filename);
    // The size lets the device show how far its copy has come.
    try { res.setHeader('Content-Length', String(fs.statSync(download.path).size)); } catch { /* read below fails too */ }
    fs.createReadStream(download.path)
      .on('error', () => { if (!res.headersSent) res.status(404).end(); else res.destroy(); })
      .pipe(res);
  });

  // Copies a finished download into the server's Downloads folder.
  app.post('/api/server-browser/downloads/:id/save-to-server', async (req, res) => {
    try {
      const saved = await browser.saveDownloadToServer(req.params.id);
      if (!saved) return res.status(404).json({ error: 'Download not found' });
      res.json(saved);
    } catch (error) {
      res.status(500).json({ error: error?.message || 'Could not save the download on the server' });
    }
  });

  const onConnection = (socket, req) => {
    const { searchParams } = new URL(req.url, 'http://localhost');
    const key = searchParams.get('tab') || '';
    const startUrl = searchParams.get('url') || '';
    const popup = searchParams.get('popup') || '';
    let detach = null;
    let tab = null;
    let closed = false;

    const write = (data, options) => {
      if (socket.readyState !== 1) return;
      const bytes = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
      if (socket.bufferedAmount + bytes > MAX_SOCKET_BUFFER_BYTES) {
        socket.terminate();
        return;
      }
      socket.send(data, options);
    };
    const sendJson = (message) => write(JSON.stringify(message));
    const viewer = {
      sendJson,
      sendFrame(frame) {
        write(frame, { binary: true });
      },
      close(reason) {
        if (socket.readyState <= 1) socket.close(CLOSE_CODES[reason] ?? CLOSE_CODES.closed, reason);
      },
    };

    socket.on('close', () => {
      closed = true;
      detach?.();
    });

    if (!isValidTabKey(key)) {
      viewer.close('bad-request');
      return;
    }

    const handle = async (message) => {
      if (!tab) return;
      switch (message.type) {
        case 'viewport': await tab.setViewport(message); return;
        case 'mouse': await tab.handleMouse(message, viewer); return;
        case 'key': await tab.handleKey(message, viewer); return;
        case 'text': await tab.insertText(message.text, viewer); return;
        case 'navigate': tab.navigate(message.url); return;
        case 'back': await tab.goBack(); return;
        case 'forward': await tab.goForward(); return;
        case 'reload': await tab.reload(); return;
        case 'stop': await tab.stop(); return;
        case 'dialog': await tab.respondDialog({ accept: message.accept === true, text: message.text }); return;
        case 'file-chooser':
          await tab.respondFileChooser({ id: message.id, files: browser.takeUploads(message.uploadIds) });
          return;
        case 'download-cancel': await browser.cancelDownload(String(message.id || '')); return;
        case 'inspect': {
          const target = await tab.inspectAt(message.x, message.y);
          if (message.pick !== true) {
            sendJson({ type: 'inspect-hover', requestId: message.requestId, target });
            return;
          }
          const screenshot = target ? tab.captureViewport() : null;
          sendJson({ type: 'inspect-pick', requestId: message.requestId, target, screenshot });
          return;
        }
        default:
      }
    };

    // Messages apply in arrival order, even when one waits on the page, and
    // the first ones wait for the tab to open.
    let markReady;
    let queue = new Promise((resolve) => { markReady = resolve; });
    socket.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const message = parseMessage(raw);
      if (!message) return;
      // Frame acks only release frames; they never wait behind page input.
      if (message.type === 'ack') {
        tab?.ackFrame(viewer);
        return;
      }
      // The click or key that opened a dialog waits in the queue until the
      // dialog is answered, so the answer cannot wait behind it.
      if (message.type === 'dialog') {
        void handle(message).catch(() => {});
        return;
      }
      queue = queue.then(() => handle(message)).catch(() => {});
    });

    void (async () => {
      try {
        tab = await browser.openTab(key, { url: startUrl, popup });
      } catch (error) {
        if (error?.pageClosed) {
          viewer.close('page-closed');
          return;
        }
        sendJson({ type: 'unavailable', status: error?.status ?? browser.status(), message: error?.status ? undefined : error?.message });
        viewer.close('unavailable');
        return;
      }
      if (closed) return;
      detach = tab.attachViewer(viewer);
      // Downloads the tab made before this viewer came.
      for (const download of browser.downloadMessages(key)) sendJson(download);
      markReady();
    })();
  };

  const endpoint = serveAuthenticatedWebSocket({
    server, path: SERVER_BROWSER_WS_PATH, maxPayload: MAX_CLIENT_MESSAGE_BYTES, security, uiAuthController, liveRevocation, onConnection,
  });

  return {
    browser,
    shutdown: async () => {
      await endpoint.close();
      await browser.shutdown();
    },
  };
};
