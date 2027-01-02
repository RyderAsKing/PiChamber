import 'reflect-metadata';
import compression from 'compression';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createClientPairingRuntime } from './lib/client-auth/pairing.js';
import { registerClientAuthRoutes } from './lib/client-auth/routes.js';
import { createServerAddresses } from './lib/client-auth/server-addresses.js';
import { createRemoteClientAuthRuntime } from './lib/client-auth/remote-clients.js';
import { createRevocationCoordinator } from './lib/client-auth/principal-tracker.js';
import { resolvePiChamberDataDir } from './lib/pichamber-data-dir.js';
import { onShutdownSignal } from './lib/server/shutdown-signals.js';
import { createTunnelService } from './lib/server/tunnel-service.js';
import { createTailscaleService } from './lib/tailscale/service.js';
import { createServerIdResolver } from './lib/client-auth/server-id.js';
import { registerTailscaleRoutes } from './lib/tailscale/routes.js';
import { registerPiRuntimeRoutes } from './lib/pi/routes.js';
import { createPiDaemonPool } from './lib/pi/session-daemon/daemon-pool.js';
import { createPluginService } from './lib/plugins/service.js';
import { combineDaemonReadyHooks, createPluginDaemonSync } from './lib/plugins/daemon-sync.js';
import { createPiSettingsStore } from './lib/pi/settings-store.js';
import { titleSettingsFrom } from './lib/pi/title-generation.js';
import { registerPluginRoutes } from './lib/plugins/routes.js';
import { createFeaturedSource, DEFAULT_FEATURED_URL } from './lib/marketplace/featured.js';
import { createNpmRegistry } from './lib/marketplace/npm-registry.js';
import { registerMarketplaceRoutes } from './lib/marketplace/routes.js';
import { registerWallpaperRoutes } from './lib/wallpaper/routes.js';
import { createWallpaperImageStore } from './lib/wallpaper/store.js';
import { createMarketplaceService } from './lib/marketplace/service.js';
import { createDockerInitialLocalSettings, createPiUiSettingsStore } from './lib/pi/ui-settings-store.js';
import { detectLinuxDistribution } from './lib/server/linux-distribution.js';
import { createPiNotificationWatcher } from './lib/notifications/pi-notification-watcher.js';
import { createWebhookConfigStore, createWebhookStateStore } from './lib/notifications/webhook-config-store.js';
import { registerNotificationWebhookRoutes } from './lib/notifications/webhook-routes.js';
import { registerWorkspaceIntegrations } from './lib/workspace/host.js';
import { createPiSessionDaemonSupervisor } from './lib/pi/session-daemon/supervisor.js';
import { createOpenUrlIntake } from './lib/open-url/intake.js';
import { createNonoLauncher } from './lib/pi/sandbox/nono-launcher.js';
import { createProjectSandboxManager } from './lib/pi/sandbox/project-sandbox-manager.js';
import { createTrustAskStore } from './lib/pi/sandbox/trust-ask.js';
import {
  getUnauthenticatedLanErrorMessage,
  getUnauthenticatedPublicUrlErrorMessage,
  isNetworkExposedBindHost,
  isNetworkExposedPublicUrl,
  isUnsafeUnauthenticatedLanAllowed,
} from './lib/security/bind-host.js';
import { applyUiCorsHeaders } from './lib/server/cors.js';
import { createRequestSecurityRuntime } from './lib/security/request-security.js';
import { parsePublicUrl, PublicUrlError } from './lib/server/public-url.js';
import { parseServeCliOptions } from './lib/server/cli-options.js';
import { registerServerStatusRoutes, registerSystemRoutes } from './lib/server/system-routes.js';
import { collectServerDiagnostics } from './lib/server/diagnostics.js';
import { createTunnelAuth } from './lib/server/tunnel-auth.js';
import { createApiGate, registerSignInRoutes } from './lib/ui-auth/routes.js';
import { createUiAuth } from './lib/ui-auth/ui-auth.js';
import { resolveUiAuthStartupCredentials } from './lib/ui-auth/startup-credentials.js';
import { assertCurrentRuntimeSupported as defaultAssertCurrentRuntimeSupported } from './lib/server/runtime-requirements.js';
import { createHttpServerCloser } from './lib/server/http-server-close.js';
import { resolveStaticCacheControl } from './lib/static-cache-control.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PORT = 3000;
const PICHAMBER_DATA_DIR = resolvePiChamberDataDir();
const PACKAGE_JSON = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'));
  } catch {
    return {};
  }
})();
const PICHAMBER_VERSION = PACKAGE_JSON.version || 'unknown';
const PI_SDK_VERSION = PACKAGE_JSON.dependencies?.['@earendil-works/pi-coding-agent'] ?? null;

let activeController = null;
let signalsAttached = false;

const isEnvFlagEnabled = (value) => value === true || value === 1 || (typeof value === 'string' && ['1', 'true'].includes(value.trim().toLowerCase()));

// Serve-time tunnel startup is intentionally separate from server startup; the
// standalone `pichamber tunnel` command manages cloudflared. Options parsed for
// the unsupported serve integration must fail loudly instead of being silently
// ignored. A user passing --tunnel expects an exposed URL.
const IGNORED_TUNNEL_OPTION_NAMES = ['tryCfTunnel', 'tunnelProvider', 'tunnelMode', 'tunnelConfigPath', 'tunnelToken', 'tunnelHostname'];
const warnIgnoredTunnelOptions = (options) => {
  const ignored = IGNORED_TUNNEL_OPTION_NAMES.filter((name) => options[name] !== undefined && options[name] !== false && options[name] !== null && options[name] !== '');
  if (ignored.length === 0) return;
  console.warn(`[pichamber] Ignoring unsupported serve option(s): ${ignored.join(', ')}. This server does not start a tunnel; use the \`pichamber tunnel\` command to manage cloudflared.`);
};

const resolveDistPath = () => {
  const configured = typeof process.env.PICHAMBER_DIST_DIR === 'string' ? process.env.PICHAMBER_DIST_DIR.trim() : '';
  return configured ? path.resolve(configured) : path.join(__dirname, '..', 'dist');
};

const registerStaticRoutes = (app, { apiOnly }) => {
  if (apiOnly) {
    app.get(/^(?!\/api|\/auth|\/health).*/, (_req, res) => res.status(200).type('text/plain').send('PiChamber API-only server is running.'));
    return;
  }
  const distPath = resolveDistPath();
  if (!fs.existsSync(distPath)) {
    app.get(/.*/, (_req, res) => res.status(404).send('Static files not found. Please build the application first.'));
    return;
  }
  app.use(express.static(distPath, {
    setHeaders(res, filePath) {
      const cacheControl = resolveStaticCacheControl(distPath, filePath);
      if (cacheControl) res.setHeader('Cache-Control', cacheControl);
    },
  }));
  app.get(/^(?!\/api|\/auth|\/health|.*\.(js|css|svg|png|jpg|jpeg|gif|ico|woff|woff2|ttf|eot|map)).*$/, (_req, res) => {
    // Send relative to a root: with an absolute path, a dot folder anywhere in
    // the install path (~/.local, ~/.nvm) makes the response a 404.
    res.sendFile('index.html', { root: distPath });
  });
};

const listen = (server, port, host) => new Promise((resolve, reject) => {
  const onError = (error) => { server.off('listening', onListening); reject(error); };
  const onListening = () => { server.off('error', onError); resolve(); };
  server.once('error', onError);
  server.once('listening', onListening);
  server.listen(port, host);
});

export async function gracefulShutdown({ exitProcess = false } = {}) {
  const controller = activeController;
  if (!controller) return;
  await controller.stop({ exitProcess });
}

export async function startWebUiServer(options = {}) {
  // Enforce the actual current runtime before any resource allocation so
  // direct CLI foreground and Electron in-process hosts are checked via the
  // real process versions. Never probe an external Node binary here: under
  // Bun `process.version` emulates Node and must not mask an old Bun.
  defaultAssertCurrentRuntimeSupported();
  warnIgnoredTunnelOptions(options);
  const port = Number.isInteger(options.port) && options.port >= 0 ? options.port : DEFAULT_PORT;
  const host = typeof options.host === 'string' && options.host.trim() ? options.host.trim() : (process.env.PICHAMBER_HOST || '127.0.0.1');
  const uiAuthCredentials = resolveUiAuthStartupCredentials(options, process.env);
  if (isNetworkExposedBindHost(host) && !uiAuthCredentials.uiAuthConfigured && !isUnsafeUnauthenticatedLanAllowed(process.env)) {
    throw new Error(getUnauthenticatedLanErrorMessage(host));
  }
  const apiOnly = options.apiOnly === true || isEnvFlagEnabled(process.env.PICHAMBER_API_ONLY);
  // Throws on a set-but-invalid value so a typo stops startup instead of
  // pairing devices against interface addresses again.
  // The desktop app starts this server in-process: an unusable value
  // inherited from the shell is ignored with a warning there, so it cannot
  // keep the app from opening.
  const publicUrl = (() => {
    try {
      const value = typeof options.publicUrl !== 'string'
        ? parsePublicUrl(process.env.PICHAMBER_PUBLIC_URL)
        : parsePublicUrl(options.publicUrl, { source: '--public-url' });
      if (typeof options.publicUrl === 'string' && !value) {
        throw new PublicUrlError('--public-url needs a value, such as https://pichamber.example.com.');
      }
      // A proxy publishes a loopback-bound server too, so the public URL
      // needs a UI password like a network bind does.
      if (isNetworkExposedPublicUrl(value) && !uiAuthCredentials.uiAuthConfigured && !isUnsafeUnauthenticatedLanAllowed(process.env)) {
        throw new PublicUrlError(getUnauthenticatedPublicUrlErrorMessage());
      }
      return value;
    } catch (error) {
      if (process.env.PICHAMBER_RUNTIME === 'desktop' && error instanceof PublicUrlError) {
        console.warn(`[public-url] ${error.message} Ignored in the desktop app.`);
        return null;
      }
      throw error;
    }
  })();
  const app = express();
  const server = http.createServer(app);
  const closeHttpServer = createHttpServerCloser(server);
  // The port the server is listening on, or null before it binds.
  const boundPort = () => {
    const address = server.address();
    return typeof address === 'object' && address ? address.port : null;
  };
  const serverStartedAt = new Date().toISOString();
  const dataPath = (name) => path.join(PICHAMBER_DATA_DIR, name);
  const remoteClientAuthRuntime = createRemoteClientAuthRuntime({ storePath: dataPath('remote-clients.json') });
  // Live credential revocation (#9): tracks authenticated SSE/terminal/dictation
  // connections and closes a revoked principal's connections. The revoke route
  // closes in-process immediately; the bounded poll converges with revocations
  // committed by other processes sharing this data directory.
  const liveRevocation = createRevocationCoordinator({
    listRevokedClientIds: () => remoteClientAuthRuntime.listRevokedClientIds(),
  });
  liveRevocation.start();
  const clientPairingRuntime = createClientPairingRuntime({ storePath: dataPath('client-pairing-sessions.json'), remoteClientAuthRuntime });
  const tunnelAuthController = createTunnelAuth({ getPublicUrl: () => publicUrl });
  const uiAuthController = createUiAuth({
    password: uiAuthCredentials.password,
    passwordVerifier: uiAuthCredentials.passwordVerifier,
    cliToken: uiAuthCredentials.cliToken,
    getPublicUrl: () => publicUrl,
    clientAuthController: remoteClientAuthRuntime,
    liveRevocation,
  });
  // One daemon per server profile. The supervisor is created after HTTP
  // listen so the profile key uses the bound port; routes observe it through
  // the getter and report unavailable until it exists.
  let piSessionDaemonRuntime = null;
  let notificationWatcher = null;
  const uiSettingsStore = createPiUiSettingsStore({
    initialLocalSettings: process.env.PICHAMBER_DEPLOYMENT_KIND === 'docker'
      ? createDockerInitialLocalSettings()
      : {},
  });
  const tunnelService = createTunnelService({
    getPort: boundPort,
    tunnelAuthController,
  });
  const hasUiPasswordConfigured = () => uiAuthCredentials.uiAuthConfigured;
  const serverIdResolver = createServerIdResolver({ dataDir: PICHAMBER_DATA_DIR });
  // Before anything rewrites settings.json, where an old install keeps the key
  // behind its id. A failure is not fatal here: the routes ask again.
  await serverIdResolver.getServerId().catch((error) => {
    console.warn(`[server-id] Could not read this server's id at startup: ${error?.message || error}`);
  });
  // Tailscale remote access (tailnet-only serve / public funnel). Off by
  // default; enabled only via its settings API or CLI flags. The service
  // owns its persisted config, lifecycle and conflict rules — see
  // `packages/web/server/lib/tailscale/DOCUMENTATION.md`.
  const tailscaleService = createTailscaleService({
    dataDir: PICHAMBER_DATA_DIR,
    getServerId: serverIdResolver.getServerId,
    getPort: boundPort,
    isUiAuthEnabled: hasUiPasswordConfigured,
    isUnsafeUnauthenticatedLanAllowed,
  });
  await tailscaleService.loadConfig();
  const addresses = createServerAddresses({
    getPort: boundPort,
    bindHost: host,
    publicUrl,
    getTailscaleCandidate: tailscaleService.getPairingCandidate,
    advertiseInterfaces: process.env.PICHAMBER_DEPLOYMENT_KIND !== 'docker',
  });
  let stopped = false;

  // trust proxy = true is intentional for PiChamber's deployment model:
  // - In production the server sits behind the user's reverse proxy / tunnel
  //   (Caddy, Nginx, Cloudflare Tunnel) which terminates TLS and sets
  //   X-Forwarded-* . Client IP rate-limiting and secure-cookie detection
  //   (`isSecureRequest` checks X-Forwarded-Proto) depend on this.
  // - For direct LAN access without a proxy, Express correctly ignores the
  //   header when none is present. Changing to 'loopback' or false would break
  //   `getClientIp` and `isSecureRequest` behind a tunnel; see
  //   `security/bind-host.js` and `ui-auth.js` . Do not change without a
  //   deployment-wide review.
  app.set('trust proxy', true);
  app.use((_req, res, next) => { res.setHeader('X-Robots-Tag', 'noindex, nofollow'); next(); });
  app.get('/robots.txt', (_req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /\n'));
  app.use((req, res, next) => {
    if (applyUiCorsHeaders(req, res)) return res.status(204).end();
    next();
  });
  const requestSecurity = createRequestSecurityRuntime({ getPublicUrl: () => publicUrl });
  app.use(requestSecurity.rejectCrossSiteRequests);
  app.use(compression({ filter: (req, res) => req.path === '/api/pi/events' || req.headers.accept?.includes('text/event-stream') ? false : compression.filter(req, res) }));

  // Declared before the system routes, whose diagnostics ask them on demand.
  let piDaemonPool = null;
  let piSandboxManager = null;
  const serverDistribution = detectLinuxDistribution();
  const deploymentKind = process.env.PICHAMBER_DEPLOYMENT_KIND === 'docker' ? 'docker' : 'host';
  const offlineMode = options.offline === true || isEnvFlagEnabled(process.env.PICHAMBER_OFFLINE);

  const requireApiAuth = createApiGate({ tunnelAuthController, uiAuthController });
  registerServerStatusRoutes(app, {
    origin: {
      pichamberVersion: PICHAMBER_VERSION,
      runtime: process.env.PICHAMBER_RUNTIME || 'web',
      deploymentKind,
      serverPlatform: process.platform,
      serverDistribution: serverDistribution ?? undefined,
    },
    apiOnly,
    offlineMode,
    serverStartedAt,
    getServerPort: boundPort,
    getServerId: serverIdResolver.getServerId,
    gracefulShutdown,
    requireApiAuth,
  });
  // These answer callers who are not signed in, so they read small bodies only.
  app.use(['/auth', '/connect', '/api/auth', '/api/passkeys', '/api/client-auth'], express.json({ limit: '64kb' }));
  if (isEnvFlagEnabled(process.env.PICHAMBER_VERBOSE_REQUEST_LOGS)) {
    app.use((req, _res, next) => {
      console.log(`${new Date().toISOString()} - ${req.method} ${req.path}`);
      next();
    });
  }
  registerSignInRoutes(app, { tunnelAuthController, uiAuthController });
  registerClientAuthRoutes(app, {
    uiAuthController,
    remoteClientAuthRuntime,
    clientPairingRuntime,
    liveRevocation,
    addresses,
    serverLabel: os.hostname() || 'PiChamber',
  });
  // Each route below still enforces its own narrower limit.
  app.use('/api', requireApiAuth, express.json({ limit: '50mb' }), express.urlencoded({ extended: true, limit: '50mb' }));
  registerSystemRoutes(app, {
    publicUrl,
    getDiagnostics: () => collectServerDiagnostics({
      pichamberVersion: PICHAMBER_VERSION,
      piVersion: PI_SDK_VERSION,
      deploymentKind,
      offlineMode,
      platform: process.platform,
      arch: process.arch,
      distribution: serverDistribution,
      getLiveDaemonCount: async () => {
        // A sandboxed project's daemon has no isRunning(): the pool lists it only while it runs.
        const running = await Promise.all(piDaemonPool.live().map(({ runtime }) => runtime.isRunning?.() ?? true));
        return running.filter(Boolean).length;
      },
      getSandboxLaunchers: () => piSandboxManager?.launcherStatus() ?? null,
    }),
  });
  // Plugins: the server owns manifests and state and pushes the enabled set
  // to every daemon (lib/plugins/DOCUMENTATION.md). A health probe runs the
  // supervisor's onDaemonReady hook, which pushes. A sandboxed project's
  // daemon gets a config trimmed to its own folders.
  const pluginService = createPluginService();
  const pluginDaemonSync = createPluginDaemonSync({
    buildConfig: (scope) => pluginService.daemonConfig(scope),
    refresh: () => piSessionDaemonRuntime?.health(),
  });
  // Session title settings: pushed the same way, because a sandboxed
  // project's daemon cannot read the PiChamber data folder they live in.
  const piSettingsStore = createPiSettingsStore();
  const titleDaemonSync = createPluginDaemonSync({
    command: 'titles.configure',
    label: 'titles',
    buildConfig: async () => titleSettingsFrom(await piSettingsStore.read()),
    refresh: () => piSessionDaemonRuntime?.health(),
  });
  // The main daemon is today's supervisor; project daemons register here.
  piDaemonPool = createPiDaemonPool({ getMainRuntime: () => piSessionDaemonRuntime });
  // Sandboxed projects get their own daemon, started through nono on first
  // use. With no sandboxed project this registers nothing and probes nothing.
  let piRuntimeRoutes = null;
  // Folders whose Pi trust stays "ask" after their sandbox was turned off;
  // the daemons read the same file (sandbox/trust-ask.js).
  const piTrustAsk = createTrustAskStore({ dataDir: PICHAMBER_DATA_DIR });
  piSandboxManager = createProjectSandboxManager({
    daemonPool: piDaemonPool,
    trustAsk: piTrustAsk,
    uiSettingsStore,
    launcher: createNonoLauncher({
      stageDir: path.join(PICHAMBER_DATA_DIR, 'pi', 'sandbox'),
      customProfileFile: path.join(PICHAMBER_DATA_DIR, 'pi', 'sandbox', 'nono-profile.custom.json'),
    }),
    dataDir: PICHAMBER_DATA_DIR,
    agentDir: async () => {
      const configured = typeof process.env.PICHAMBER_PI_AGENT_DIR === 'string' ? process.env.PICHAMBER_PI_AGENT_DIR.trim() : '';
      if (configured) return configured;
      return (await import('@earendil-works/pi-coding-agent')).getAgentDir();
    },
    getServerPort: boundPort,
    hasConnectedDevices: () => piRuntimeRoutes?.hasLiveEventStreams() ?? false,
    // The same port and version as the main daemon, so sandbox profile keys
    // extend the main daemon's.
    supervisorOptions: ({ roots } = {}) => ({
      port: boundPort() ?? port,
      version: PICHAMBER_VERSION,
      offline: offlineMode,
      onDaemonReady: combineDaemonReadyHooks(
        pluginDaemonSync.onDaemonReadyFor({ roots }),
        titleDaemonSync.onDaemonReady,
      ),
    }),
  });
  const webhookConfigStore = createWebhookConfigStore({ file: dataPath(path.join('notifications', 'webhook.json')) });
  const webhookStateStore = createWebhookStateStore({ file: dataPath(path.join('notifications', 'webhook-state.json')) });
  piRuntimeRoutes = registerPiRuntimeRoutes(app, {
    daemonPool: piDaemonPool,
    sandboxManager: piSandboxManager,
    trustAsk: piTrustAsk,
    uiSettingsStore,
    settingsStore: piSettingsStore,
    onPiChamberSettingsChanged: titleDaemonSync.changed,
    offlineMode,
    onSessionDeleted: async (sessionId) => {
      if (await pluginService.forgetSession(sessionId)) pluginDaemonSync.changed();
      await webhookStateStore.forgetSession(sessionId).catch(() => {});
    },
  });
  registerPluginRoutes(app, { service: pluginService, onChange: pluginDaemonSync.changed });
  registerNotificationWebhookRoutes(app, {
    express,
    configStore: webhookConfigStore,
    getPublicUrl: () => publicUrl,
    onConfigChanged: () => notificationWatcher?.reconcile(),
  });
  // The new-session wallpaper picture (lib/wallpaper/DOCUMENTATION.md).
  registerWallpaperRoutes(app, { express, store: createWallpaperImageStore({ dataDir: PICHAMBER_DATA_DIR }) });
  // Marketplace: npm search and the featured list (lib/marketplace/DOCUMENTATION.md).
  // PICHAMBER_NPM_REGISTRY_URL / PICHAMBER_NPM_DOWNLOADS_URL point it at a
  // mirror or a test fixture; PICHAMBER_FEATURED_URL=off stops refreshing the
  // featured list from the repository; PICHAMBER_OFFLINE=1 disables server
  // remote featured refreshes, npm marketplace lookups, and update endpoints
  // (the standalone `pichamber update` CLI command runs outside the server).
  const featuredUrlSetting = process.env.PICHAMBER_FEATURED_URL;
  registerMarketplaceRoutes(app, {
    service: createMarketplaceService({
      registry: createNpmRegistry({
        ...(process.env.PICHAMBER_NPM_REGISTRY_URL ? { registryUrl: process.env.PICHAMBER_NPM_REGISTRY_URL } : {}),
        ...(process.env.PICHAMBER_NPM_DOWNLOADS_URL ? { downloadsUrl: process.env.PICHAMBER_NPM_DOWNLOADS_URL } : {}),
      }),
      featuredSource: createFeaturedSource({
        cachePath: dataPath(path.join('pi', 'featured.json')),
        remoteUrl: offlineMode || featuredUrlSetting === 'off' ? null : featuredUrlSetting || DEFAULT_FEATURED_URL,
      }),
      bundledPackageNames: () => pluginService.bundledPackageNames(),
      offline: offlineMode,
    }),
  });
  // Cloudflare Tunnel external access (managed-remote and managed-local modes).
  const requireTunnelAuth = (req, res, next) => uiAuthController.requireAuth(req, res, next);
  const TUNNEL_ERROR_STATUS = { missing_dependency: 400, quick_tunnel_removed: 410, validation_error: 422 };
  const tunnelRoute = (run) => async (req, res) => {
    try {
      res.json(await run(req));
    } catch (error) {
      res.status(TUNNEL_ERROR_STATUS[error?.code] ?? 500).json({ ok: false, error: error?.message || 'Tunnel request failed', code: error?.code });
    }
  };
  app.get('/api/pichamber/tunnel/status', requireTunnelAuth, tunnelRoute(() => tunnelService.getStatus()));
  app.get('/api/pichamber/tunnel/check', requireTunnelAuth, tunnelRoute(() => tunnelService.check()));
  app.post('/api/pichamber/tunnel/start', express.json({ limit: '64kb' }), requireTunnelAuth, tunnelRoute((req) => tunnelService.start(req.body ?? {})));
  app.post('/api/pichamber/tunnel/stop', requireTunnelAuth, tunnelRoute(() => tunnelService.stop()));
  registerTailscaleRoutes(app, { express, tailscaleService, uiAuthController });
  const workspaceRuntime = registerWorkspaceIntegrations({ app, server, express, uiAuthController, dataDir: PICHAMBER_DATA_DIR, liveRevocation, security: requestSecurity, extraFoldersFor: piSandboxManager.extraFoldersFor });
  registerStaticRoutes(app, { apiOnly });

  await listen(server, port, host);
  // A mapping leads to the bound port. Applying it can wait minutes for
  // approval, so nothing here waits for it; its status carries any failure.
  void tailscaleService.reconcile();
  const resolvedPort = boundPort();
  try {
    piSessionDaemonRuntime = createPiSessionDaemonSupervisor({
      dataDir: PICHAMBER_DATA_DIR,
      port: typeof resolvedPort === 'number' ? resolvedPort : port,
      version: PICHAMBER_VERSION,
      offline: offlineMode,
      onDaemonReady: combineDaemonReadyHooks(pluginDaemonSync.onDaemonReady, titleDaemonSync.onDaemonReady),
    });
  } catch (error) {
    await closeHttpServer().catch(() => {});
    throw error;
  }
  if (typeof resolvedPort === 'number') {
    process.send?.({
      type: 'pichamber:ready',
      port: resolvedPort,
      profileKey: piSessionDaemonRuntime.paths.profileKey,
    });
  }
  // Warm startup creates the daemon credential before subscriptions can read
  // it. The watcher owns transport retries independently of browsers, and only
  // subscribes to daemons when desktop notifications or server webhooks are
  // active (toggled dynamically via `reconcile()`).
  notificationWatcher = createPiNotificationWatcher({
    daemonPool: piDaemonPool,
    uiSettingsStore,
    webhookConfigStore,
    webhookStateStore,
    publicUrl,
    notify: typeof options.onDesktopNotification === 'function' ? options.onDesktopNotification : undefined,
  });
  // Open requests from `$BROWSER` children of the daemon (lib/open-url).
  // Bound before the daemon starts so its first commands can reach it.
  const openUrlIntake = createOpenUrlIntake({
    socketPath: piSessionDaemonRuntime.paths.openUrlSocket,
    publish: (payload) => piSessionDaemonRuntime.request('openUrl.publish', payload),
    hasConnectedDevices: () => piRuntimeRoutes.hasLiveEventStreams(),
  });
  try {
    await openUrlIntake.start();
  } catch (error) {
    console.warn(`[open-url] Intake unavailable: ${error?.code ?? 'UNKNOWN'}`);
  }
  // Register sandboxed projects before any request can route; a failure
  // leaves those projects unregistered, so log it loudly.
  try {
    await piSandboxManager.reconcile();
  } catch (error) {
    console.warn(`[pi-sandbox] Could not load project sandbox settings: ${error?.code ?? error?.message ?? 'UNKNOWN'}`);
  }
  void piSessionDaemonRuntime.start()
    .then(() => {
      // Configure plugins on the started daemon; later requests re-check.
      if (!stopped) void piSessionDaemonRuntime.health();
    })
    .catch((error) => {
      console.warn(`[PiSessionDaemon] unavailable: ${error?.code ?? 'DAEMON_UNAVAILABLE'}`);
    })
    .finally(() => {
      if (!stopped) return notificationWatcher?.start();
    });
  const controller = {
    expressApp: app,
    httpServer: server,
    getPort: boundPort,
    getDaemonProfileKey: () => piSessionDaemonRuntime?.paths?.profileKey ?? null,
    getTailscaleStatus: () => tailscaleService.getStatus(),
    getQuitRiskStatus: () => ({ tunnel: { active: tunnelService.isActive() }, tailscale: tailscaleService.getTransports() }),
    isReady: () => !stopped,
    stop: async ({ exitProcess = false } = {}) => {
      if (stopped) return;
      stopped = true;
      if (activeController === controller) activeController = null;
      // Stop revocation polling and end active or opening SSE streams before
      // asking the HTTP server to wait on its sockets.
      liveRevocation.dispose();
      piRuntimeRoutes.closeEventStreams();
      await Promise.allSettled([
        notificationWatcher?.stop(),
        openUrlIntake.stop(),
        piSandboxManager.stop(),
        workspaceRuntime.shutdown(),
        tunnelService.stop(),
        piSessionDaemonRuntime ? piSessionDaemonRuntime.stop() : Promise.resolve(),
        tailscaleService.shutdown(),
        closeHttpServer(),
      ]);
      uiAuthController.dispose?.();
      if (exitProcess) process.exit(0);
    },
  };
  activeController = controller;
  if (options.attachSignals !== false && !signalsAttached) {
    signalsAttached = true;
    onShutdownSignal(() => { void controller.stop({ exitProcess: options.exitOnShutdown === true }); });
  }
  console.log(`PiChamber listening on http://${host}:${controller.getPort()}`);
  if (publicUrl) console.log(`Public URL for pairing: ${publicUrl}`);
  return controller;
}

if (process.argv[1] === __filename) {
  const options = parseServeCliOptions({ argv: process.argv.slice(2), env: process.env, defaultPort: DEFAULT_PORT });
  startWebUiServer({ ...options, attachSignals: true, exitOnShutdown: true }).catch((error) => {
    console.error('Failed to start server:', error);
    process.exit(1);
  });
}
