/**
 * Browser-visible Pi routes deliberately translate the authenticated server
 * boundary to private daemon requests. They never expose local daemon details.
 */

import { createPiArchiveStore } from './archive-store.js';
import { createPiAttachmentStore } from './attachment-store.js';
import { listPiCustomThemes } from './custom-themes.js';
import * as packageUpdates from '../updates/index.js';
import { createUpdateJobStore } from '../updates/job-store.js';
import { createPiSettingsStore } from './settings-store.js';
import { createPiSessionShelfStore } from './session-shelf-store.js';
import { createPiUiSettingsStore } from './ui-settings-store.js';
import { createPiSnippetsStore } from './snippets-store.js';
import { createPiDaemonPool } from './session-daemon/daemon-pool.js';
import { registerPiSandboxRoutes } from './sandbox/sandbox-routes.js';
import { createPiEventStreamRegistry, DEFAULT_EVENT_STREAM_MAX_BUFFERED_BYTES } from './event-stream.js';
import { codedError, integer, number, pickAll, string, stringUpTo } from './public-fields.js';
import { createDaemonRouting } from './routes/daemon-routing.js';
import { registerEventRoute } from './routes/events.js';
import { registerExtensionRoutes } from './routes/extensions.js';
import { createRoute, warn } from './routes/http.js';
import { registerProviderRoutes } from './routes/providers.js';
import { registerResourceRoutes } from './routes/resources.js';
import { registerSessionRoutes } from './routes/sessions.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { registerUpdateRoutes } from './routes/updates.js';

/** An uploaded attachment's name and type, which travel in headers beside its bytes. */
const readAttachmentHeaders = (req) => {
  const encodedFilename = stringUpTo(2_048)(req.get('x-pichamber-filename'));
  const mime = stringUpTo(200)(req.get('x-pichamber-mime'));
  if (!encodedFilename || !mime) throw codedError('ATTACHMENT_FAILED');
  try {
    return { filename: decodeURIComponent(encodedFilename), mime };
  } catch {
    throw codedError('ATTACHMENT_FAILED');
  }
};

/**
 * Browser-visible Pi runtime and session-collection routes. The authenticated
 * /api middleware is registered by the server composition root before these
 * adapters.
 */
export const registerPiRuntimeRoutes = (app, {
  getPiSessionDaemonRuntime,
  // Which daemon serves a request (session-daemon/daemon-pool.js). Without
  // one, the single runtime from `getPiSessionDaemonRuntime` is the main
  // daemon and owns every directory.
  daemonPool = createPiDaemonPool({ getMainRuntime: getPiSessionDaemonRuntime }),
  // Sandboxed projects (sandbox/project-sandbox-manager.js). Without one no
  // project is sandboxed and no sandbox route exists.
  sandboxManager,
  // Folders whose trust must stay "ask" after a sandbox was turned off
  // (sandbox/trust-ask.js); an explicit trust decision clears one.
  trustAsk,
  archiveStore = createPiArchiveStore(),
  attachmentStore = createPiAttachmentStore(),
  settingsStore = createPiSettingsStore(),
  sessionShelfStore = createPiSessionShelfStore({ archiveStore }),
  uiSettingsStore = createPiUiSettingsStore(),
  snippetsStore = createPiSnippetsStore(),
  listCustomThemes = listPiCustomThemes,
  updates = packageUpdates,
  updateJobs = createUpdateJobStore(),
  offlineMode = false,
  smallModelGenerator = async (input) => (await import('./small-model-generation.js')).generateWithSmallModel(input),
  eventHeartbeatMs = 15_000,
  eventStreamMaxBufferedBytes = DEFAULT_EVENT_STREAM_MAX_BUFFERED_BYTES,
  eventStreamRetryBaseMs,
  // Called with the id after a session is deleted, for PiChamber state kept
  // per session elsewhere (plugin switches). Must not throw.
  onSessionDeleted = () => {},
  // Called after the PiChamber session defaults change, so the server pushes
  // the title settings to every daemon. Must not throw.
  onPiChamberSettingsChanged = () => {},
}) => {
  const eventStreamRegistry = createPiEventStreamRegistry();
  const route = createRoute(app);
  const routing = createDaemonRouting({ daemonPool, sandboxManager });
  const { mainDaemon } = routing;
  // PiChamber changed Pi's config files: running sandbox daemons are
  // replaced at their next idle edge. Never fails the write.
  const piConfigChanged = () => {
    sandboxManager?.configChanged().catch(warn('[pi-sandbox] config change handling failed'));
  };
  // The pool owns sandboxed projects only after a reconcile has read the
  // settings. While the last one failed (unreadable settings at start, or a
  // failed apply after a save), try again before anything can route; if it
  // still fails, every Pi route is refused rather than run on the main
  // daemon. Settings and sandbox routes stay open so the cause can be fixed,
  // and so does the event stream, which starts nothing.
  if (sandboxManager) {
    const OPEN_WHILE_UNKNOWN = /^\/(?:ui-settings|sandbox(?:\/|$)|events(?:\/|$))/;
    const OPEN_WHEN_OFFLINE = /^\/(?:update-check(?:\/|$)|update-install(?:\/|$)|marketplace(?:\/|$))/;
    app.use('/api/pi', async (req, res, next) => {
      if (offlineMode && (OPEN_WHEN_OFFLINE.test(req.path) || (req.method === 'POST' && req.path === '/extensions/packages'))) return next();
      if (!sandboxManager.needsReconcile()) return next();
      try {
        await sandboxManager.reconcile();
        return next();
      } catch (error) {
        if (OPEN_WHILE_UNKNOWN.test(req.path)) return next();
        console.warn('[pi-sandbox] sandbox settings are unreadable; refusing Pi requests', error?.code ?? '');
        return res.status(503).json({ error: { code: 'SANDBOX_UNAVAILABLE', reason: 'SANDBOX_SETTINGS_UNREADABLE' } });
      }
    });
    registerPiSandboxRoutes(app, { sandboxManager });
  }

  registerSettingsRoutes(route, {
    mainDaemon, piConfigChanged, sandboxManager, trustAsk, settingsStore, uiSettingsStore, listCustomThemes, smallModelGenerator, onPiChamberSettingsChanged,
  });
  registerUpdateRoutes(route, { updates, updateJobs, uiSettingsStore, offlineMode });
  registerProviderRoutes(route, { mainDaemon, piConfigChanged });
  registerResourceRoutes(route, { mainDaemon, daemonForClientDirectory: routing.daemonForClientDirectory, snippetsStore });
  registerEventRoute(app, {
    daemonPool, sandboxManager, mainDaemon, registry: eventStreamRegistry,
    heartbeatMs: eventHeartbeatMs, maxBufferedBytes: eventStreamMaxBufferedBytes, retryBaseMs: eventStreamRetryBaseMs,
  });
  registerSessionRoutes(route, { daemonPool, sandboxManager, routing, archiveStore, sessionShelfStore, attachmentStore, onSessionDeleted });
  registerExtensionRoutes(route, { daemonPool, sandboxManager, routing, offlineMode });

  route('post', '/attachments', async (req, res) => {
    const attachment = pickAll(req.is('application/octet-stream')
      ? await attachmentStore.createFromStream({ ...readAttachmentHeaders(req), stream: req })
      : await attachmentStore.create(req.body ?? {}), { id: string, name: string, mime: string, size: integer, expiresAt: number });
    res.status(201);
    return { attachment };
  });

  route('delete', '/attachments/:attachmentId', async (req) => {
    await attachmentStore.remove(req.params.attachmentId);
  });

  return {
    dispose: () => attachmentStore.dispose?.(),
    /** End every live event stream (active or still opening) during shutdown. */
    closeEventStreams: () => eventStreamRegistry.closeAll(),
    // Whether any device holds a live `/api/pi/events` stream (Open request delivery).
    hasLiveEventStreams: () => eventStreamRegistry.size > 0,
  };
};
