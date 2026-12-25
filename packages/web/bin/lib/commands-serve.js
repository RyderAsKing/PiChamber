import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { EXIT_CODE, TunnelCliError } from './cli-errors.js';
import {
  assertAuthenticatedNetworkExposure,
  assertSafeBrowserPort,
  buildLocalUrl,
  hasUiPasswordConfigured,
  resolveBindHost,
  resolvePublicUrlOption,
  resolveServeUiPassword,
} from './cli-network.js';
import { createInstanceAuth } from './cli-instance-auth.js';
import { discoverInstanceOnPort } from './cli-lifecycle.js';
import { isPortAvailable, resolveAvailablePort } from './cli-ports.js';
import { serveInBackground } from './serve-daemon.js';
import { serveInForeground } from './serve-foreground.js';
import { askServerSettings, hasServerSettings } from './server-setup-prompts.js';
import { assertCurrentRuntimeSupported, resolveServerExecutable as findServerExecutable } from '../../server/lib/server/runtime-requirements.js';
import { isNetworkExposedBindHost, isUnsafeUnauthenticatedLanAllowed } from '../../server/lib/security/bind-host.js';
import { checkTailscaleAuthGate } from '../../server/lib/tailscale/tailscale.js';
import { persistTailscaleConfigForStartup } from '../../server/lib/tailscale/config.js';
import { resolvePiChamberDataDir } from '../../server/lib/pichamber-data-dir.js';
import {
  intro,
  outro,
  canPrompt,
  isJsonMode,
  isQuietMode,
  shouldRenderHumanOutput,
  startStep,
  printResult,
  logStatus,
} from '../cli-output.js';

const SERVER_PATH = fileURLToPath(new URL('../../server/index.js', import.meta.url));

/** Refuses flags that cannot go together, before anything is asked or written. */
function assertServeFlags(options) {
  if ((options.public || options.httpsPort) && !options.tailscale) {
    throw new TunnelCliError('Use --tailscale with --public / --https-port.', EXIT_CODE.USAGE_ERROR);
  }
  if (options.foreground && isJsonMode(options)) {
    throw new TunnelCliError(
      '--json is not supported with --foreground. Use --json with background (daemon) mode instead.',
      EXIT_CODE.USAGE_ERROR,
    );
  }
}

async function assertPortIsFree(port, host) {
  const existing = await discoverInstanceOnPort(port, { host });
  if (existing?.runtime === 'desktop') {
    throw new Error(`Port ${port} is used by PiChamber Desktop app. Choose another port or stop the desktop app.`);
  }
  if (existing?.source === 'probe') {
    throw new Error(`PiChamber is already running on port ${port}. Use \`pichamber status\` or \`pichamber stop --port ${port}\`.`);
  }
  if (existing) throw new Error(`PiChamber is already running on port ${port}${existing.pid ? ` (PID: ${existing.pid})` : ''}`);
  if (!await isPortAvailable(port, host)) throw new Error(`Port ${port} is already in use by another process.`);
}

/**
 * Saves the Tailscale settings, which the server applies once it listens.
 * The server checks the password rule again; here it fails before a start.
 */
async function saveTailscaleConfig(options, uiPasswordConfigured, notify) {
  const mode = options.public ? 'public' : 'private';
  const protection = { uiPasswordConfigured, unsafeUnauthenticatedLanAllowed: isUnsafeUnauthenticatedLanAllowed() };
  const gate = checkTailscaleAuthGate({ mode, ...protection });
  if (!gate.allowed) throw new TunnelCliError(gate.message, EXIT_CODE.AUTH_CONFIG_ERROR);
  const config = await persistTailscaleConfigForStartup({
    dataDir: resolvePiChamberDataDir(),
    patch: { enabled: true, mode, httpsPort: options.httpsPort ?? 443 },
    ...protection,
  });
  notify({
    level: 'info',
    code: 'TAILSCALE_ENABLED',
    message: `Tailscale ${mode === 'public' ? 'Funnel (public)' : 'serve (tailnet-only)'} enabled on HTTPS port ${config.httpsPort}.`,
  });
  // Approval may take minutes, so the address may not work yet.
  notify({
    level: 'info',
    code: 'TAILSCALE_STARTING',
    message: 'Tailscale applies in the background; check `pichamber status` or Settings → Remote Access for the live state.',
  });
  return config;
}

const missingPasswordNotice = (host) => ({
  level: 'warning',
  code: 'UI_PASSWORD_MISSING',
  message: 'PICHAMBER_UI_PASSWORD is not set; '
    + (isNetworkExposedBindHost(host)
      ? `server is bound to ${host} and reachable on your network with no UI auth. Set --ui-password or PICHAMBER_UI_PASSWORD before exposing it over LAN.`
      : 'browser UI is unsecured. Use --ui-password or PICHAMBER_UI_PASSWORD.'),
});

function createServeCommand({
  serverPath = SERVER_PATH,
  resolveServerExecutable = findServerExecutable,
  assertCurrentRuntime = assertCurrentRuntimeSupported,
  spawnFn = spawn,
} = {}) {
  /**
   * Starts a server and returns its port. `silent` prints nothing at all, for
   * commands that start one on the way to something else.
   */
  return async function serveCommand(options) {
    const isSetup = Boolean(options.offerInteractiveSetup) && canPrompt(options) && !hasServerSettings(options);
    assertServeFlags(options);
    if (isSetup) {
      intro('PiChamber Server Setup');
      options = await askServerSettings(options, 'serve');
    }

    const messages = [];
    const notify = (message) => {
      messages.push(message);
      if (shouldRenderHumanOutput(options)) logStatus(message.level, message.message);
    };

    const host = resolveBindHost(options.host);
    const publicUrl = resolvePublicUrlOption(options);
    const port = options.explicitPort ? options.port : await resolveAvailablePort(options.port, notify);
    if (port !== 0) {
      assertSafeBrowserPort(port, 'PiChamber serve');
      await assertPortIsFree(port, host);
    }
    // In the foreground this process becomes the server, so no other runtime can stand in.
    const { executable } = options.foreground ? assertCurrentRuntime() : resolveServerExecutable();

    const { password, generated } = resolveServeUiPassword(options);
    const auth = createInstanceAuth({ uiPassword: password, uiPasswordVerifier: options.uiPasswordVerifier });
    const isProtected = hasUiPasswordConfigured(password) || auth.uiPasswordVerifier !== null;
    assertAuthenticatedNetworkExposure({ host, publicUrl, uiPasswordConfigured: isProtected });
    const tailscale = options.tailscale ? await saveTailscaleConfig(options, isProtected, notify) : null;
    if (!isProtected) notify(missingPasswordNotice(host));

    const server = { port, host, publicUrl, password, auth, apiOnly: options.apiOnly === true };
    const quietLine = (startedPort) => (generated ? `${startedPort} pass:${password}` : `${startedPort}`);
    const showSummary = (startedPort, started, ending) => {
      logStatus('success', `port ${startedPort} (${started})`);
      if (generated) {
        logStatus('success', 'UI password', password);
        logStatus('warning', 'save this password', 'it is not shown again');
      }
      logStatus('info', `visit: ${buildLocalUrl(startedPort, '/', host)}`);
      if (publicUrl) logStatus('info', `public: ${publicUrl}/`);
      logStatus('info', `logs: pichamber logs -p ${startedPort}`);
      outro(ending);
    };

    if (options.foreground) {
      return serveInForeground(server, {
        serverPath,
        quiet: isQuietMode(options),
        notify,
        onStarted(startedPort, print) {
          if (print) {
            print(`${quietLine(startedPort)}\n`);
          } else if (isSetup) {
            showSummary(startedPort, 'foreground', 'server running; press Ctrl+C to stop');
          } else if (generated) {
            console.log(`Generated UI password: ${password}`);
            console.log('Save this password — it is not shown again.');
          }
        },
      });
    }

    const step = startStep(options, `Starting PiChamber on port ${port || 'auto'}...`);
    const started = await serveInBackground(server, { serverPath, executable, spawnFn, notify }).catch((error) => {
      step.fail('Failed to start PiChamber');
      throw error;
    });
    step.clear();
    if (options.silent) {
      // `pair` and `tunnel start` print their own result; the password is shown nowhere else.
      if (generated) process.stderr.write(`Generated UI password: ${password}\nSave this password. It is not shown again.\n`);
      return started.port;
    }

    printResult(options, {
      json: {
        port: started.port,
        pid: started.pid,
        url: buildLocalUrl(started.port, '/', host),
        logs: `pichamber logs -p ${started.port}`,
        launchMode: 'daemon',
        ...(publicUrl ? { publicUrl } : {}),
        messages,
        // Results a script needs: a password made here is shown nowhere else.
        ...(generated ? { password } : {}),
        ...(tailscale ? { tailscale } : {}),
      },
      quiet: quietLine(started.port),
      human() {
        if (!isSetup) intro('PiChamber Started');
        showSummary(started.port, `PID: ${started.pid}`, 'daemon running');
      },
    });
    return started.port;
  };
}

export { createServeCommand };
