import { readRunSettings } from './cli-process.js';
import { discoverLifecycleInstances, discoverDesktopInstance } from './cli-lifecycle.js';
import { requestJson } from './cli-http.js';
import { hasUiPasswordConfigured } from './cli-network.js';
import { intro, outro, printResult, logStatus } from '../cli-output.js';

/** A server's Tailscale state, or null when it does not say, as an older one does not. */
async function readTailscaleStatus(port) {
  try {
    const { response, body } = await requestJson(port, '/api/pichamber/tailscale/status', { timeoutMs: 1500 });
    if (!response.ok || typeof body?.state !== 'string') return null;
    const text = (value) => (typeof value === 'string' ? value : undefined);
    return { state: body.state, url: text(body.url), mode: text(body.config?.mode), publicDns: text(body.publicDns) };
  } catch {
    return null;
  }
}

async function describeServer({ port, pid, source, launchMode }) {
  const settings = readRunSettings(port) ?? {};
  const isManaged = source !== 'probe';
  const tailscale = await readTailscaleStatus(port);
  return {
    runtime: isManaged ? 'cli' : 'unmanaged',
    port,
    pid,
    launchMode,
    // Older run files hold the password itself.
    passwordProtected: isManaged ? settings.hasUiPassword === true || hasUiPasswordConfigured(settings.uiPassword) : null,
    ...(settings.publicUrl ? { publicUrl: settings.publicUrl } : {}),
    ...(tailscale ? { tailscale } : {}),
  };
}

const passwordLabel = ({ passwordProtected }) => ({ true: 'yes', false: 'no' })[passwordProtected] ?? 'unknown';
const activeTailscale = ({ tailscale }) => (tailscale && tailscale.state !== 'off' ? tailscale : null);

function quietLine(instance) {
  const tailscale = activeTailscale(instance);
  return [
    `port ${instance.port}`,
    `mode:${instance.launchMode ?? 'n/a'}`,
    `pass:${passwordLabel(instance)}`,
    instance.publicUrl && `public-url:${instance.publicUrl}`,
    tailscale && `tailscale:${tailscale.state}`,
    tailscale?.url && `tailscale-url:${tailscale.url}`,
    tailscale?.publicDns && `tailscale-public-dns:${tailscale.publicDns}`,
  ].filter(Boolean).join(' ');
}

function showInstance(instance) {
  const tailscale = activeTailscale(instance);
  const waitsForDns = ['pending', 'unknown'].includes(tailscale?.publicDns);
  const isDesktop = instance.runtime === 'desktop';
  logStatus(
    isDesktop ? 'info' : 'success',
    `${isDesktop ? 'desktop app on ' : ''}port ${instance.port}${instance.pid ? ` (PID: ${instance.pid})` : ''}`,
    [
      instance.launchMode && `mode: ${instance.launchMode}`,
      `password: ${passwordLabel(instance)}`,
      instance.publicUrl && `public: ${instance.publicUrl}`,
      tailscale && `tailscale: ${tailscale.state}${tailscale.url ? ` (${tailscale.url})` : ''}`,
      waitsForDns && `public DNS ${tailscale.publicDns}`,
    ].filter(Boolean).join('; '),
  );
}

async function statusCommand(options = {}) {
  const found = await discoverLifecycleInstances(options);
  const servers = found.filter((entry) => entry.runtime !== 'desktop');
  const desktop = options.explicitPort ? found.find((entry) => entry.runtime === 'desktop') : await discoverDesktopInstance();
  const instances = await Promise.all(servers.map(describeServer));
  if (desktop && !instances.some((entry) => entry.port === desktop.port)) {
    instances.push({ runtime: 'desktop', port: desktop.port, pid: desktop.pid, launchMode: null, passwordProtected: null });
  }

  const isRunning = instances.length > 0;
  printResult(options, {
    json: { state: isRunning ? 'running' : 'stopped', runningCount: instances.length, instances },
    quiet: isRunning ? instances.map(quietLine) : 'stopped',
    human() {
      intro('PiChamber Status');
      if (!isRunning) logStatus('warning', 'stopped');
      instances.forEach(showInstance);
      outro(isRunning ? `${instances.length} running runtime(s)` : 'no running instances');
    },
  });
}

export { statusCommand };
