import fs from 'fs';
import path from 'path';
import { getRunDir, readDesktopLocalPortFromSettings } from './cli-paths.js';
import { assertAuthenticatedNetworkExposure, isWildcardHost, resolveApiHost, resolvePublicUrlOption } from './cli-network.js';
import { fetchSystemInfoFromPort, isServerHealthReady, requestServerShutdown } from './cli-http.js';
import { hasRelaunchUiAuth, resolveRelaunchUiAuth } from './cli-instance-auth.js';
import { isPortAvailable } from './cli-ports.js';
import {
  getRunFiles,
  getServerProcessState,
  readPidFile,
  readRunSettings,
  removeRunFiles,
  terminateProcessTree,
  waitForProcessExit,
} from './cli-process.js';
import { isLoopbackBindHost } from '../../server/lib/security/bind-host.js';

const SHUTDOWN_WAIT_MS = 5000;

/** A server the CLI found. `source` says how, and `found` is what its answer or run files say beyond its settings. */
const describeInstance = (port, settings, { host, ...found }) => ({
  port,
  ...getRunFiles(port),
  startedAt: settings?.startedAt ?? 0,
  launchMode: settings?.launchMode === 'foreground' ? 'foreground' : 'daemon',
  profileKey: settings?.profileKey || undefined,
  host: host || settings?.host || undefined,
  ...found,
});

/**
 * The hosts to ask for a server, in order. Another server can answer on
 * loopback when ours is bound to one address, so there its pid must match.
 */
function getProbeHosts(...hosts) {
  const named = hosts.filter(Boolean);
  const mustMatchPid = named.some((host) => !isWildcardHost(host) && !isLoopbackBindHost(host));
  const asked = new Set();
  return [
    ...named.map((host) => ({ host, mustMatchPid: false })),
    { host: undefined, mustMatchPid },
    { host: '127.0.0.1', mustMatchPid },
  ].filter(({ host }) => {
    const address = resolveApiHost(host);
    return !asked.has(address) && asked.add(address);
  });
}

/**
 * The server a pid file stands for, or null. The port must answer as
 * PiChamber: a pid alone can belong to another program, or to a PiChamber on
 * another port. The files stay when it does not answer but may still run.
 */
async function confirmRecordedInstance(port, host, getProcessState) {
  const files = getRunFiles(port);
  const pid = readPidFile(files.pidFilePath);
  const settings = readRunSettings(port);
  const processState = pid ? getProcessState(pid) : 'dead';
  if (processState === 'dead') {
    removeRunFiles(files);
    return null;
  }

  for (const probe of getProbeHosts(settings?.host, host)) {
    const info = await fetchSystemInfoFromPort(port, probe.host);
    if (!info || (probe.mustMatchPid && info.pid !== pid)) continue;
    if (info.runtime === 'desktop') {
      removeRunFiles(files);
      return null;
    }
    return describeInstance(port, settings, {
      host: probe.host,
      pid: info.pid || (processState === 'matched' ? pid : null),
      runtime: info.runtime,
      source: 'registry+probe',
    });
  }
  if (processState === 'mismatched') removeRunFiles(files);
  return null;
}

/** Every server that has run files and answers, by port. Files that stand for nothing are removed. */
async function discoverRunningInstances({ host } = {}, { getProcessState = getServerProcessState } = {}) {
  const ports = fs.readdirSync(getRunDir())
    .map((file) => Number(/^pichamber-(\d+)\.pid$/.exec(path.basename(file))?.[1]))
    .filter((port) => port > 0)
    .sort((a, b) => a - b);
  const instances = [];
  for (const port of ports) instances.push(await confirmRecordedInstance(port, host, getProcessState));
  return instances.filter(Boolean);
}

/** The desktop app answers on one port. Another server that calls itself `desktop` is not it. */
function isDesktopRuntimeForPort(info, port) {
  if (info?.runtime !== 'desktop') return false;
  const desktopPort = readDesktopLocalPortFromSettings();
  return !desktopPort || desktopPort === port;
}

/** The server on a port, also one the CLI did not start. */
async function discoverInstanceOnPort(port, { host } = {}, deps) {
  const recorded = (await discoverRunningInstances({ host }, deps)).find((entry) => entry.port === port);
  if (recorded) return recorded;
  const info = await fetchSystemInfoFromPort(port, host);
  if (!info || (info.runtime === 'desktop' && !isDesktopRuntimeForPort(info, port))) return null;
  return describeInstance(port, null, { host, ...info, source: 'probe' });
}

/** The servers a command is about: the one on --port, or every one the CLI started. */
async function discoverLifecycleInstances(options, deps) {
  if (!options.explicitPort) return discoverRunningInstances(options, deps);
  const instance = await discoverInstanceOnPort(options.port, options, deps);
  return instance ? [instance] : [];
}

/** A recorded server that does not answer although its process runs and its port is taken. */
async function discoverUnconfirmedRegistryInstanceOnPort(port, options = {}) {
  const files = getRunFiles(port);
  const pid = readPidFile(files.pidFilePath);
  if (!pid) return null;
  const settings = readRunSettings(port);
  const host = settings?.host || options.host;
  const processState = getServerProcessState(pid);
  if (processState === 'dead' || (processState === 'matched' && await isPortAvailable(port, host))) {
    removeRunFiles(files);
    return null;
  }
  if (processState !== 'matched') return null;
  return describeInstance(port, settings, { host, pid, runtime: 'cli', source: 'registry-unconfirmed' });
}

function getLatestInstance(instances) {
  return [...instances].sort((a, b) => b.startedAt - a.startedAt || b.port - a.port)[0] ?? null;
}

async function discoverDesktopInstance() {
  const port = readDesktopLocalPortFromSettings();
  const info = port ? await fetchSystemInfoFromPort(port) : null;
  return info?.runtime === 'desktop' ? { port, ...info } : null;
}

/** Whether a tunnel can use the server on a port: `ok`, `unreachable`, `desktop`, or `unhealthy`. */
async function checkTunnelTarget(port) {
  const info = await fetchSystemInfoFromPort(port, readRunSettings(port)?.host);
  if (!info) return 'unreachable';
  if (isDesktopRuntimeForPort(info, port)) return 'desktop';
  return await isServerHealthReady(port, 1200) ? 'ok' : 'unhealthy';
}

/** The ports a tunnel could use. `kind` is `cli` (it can), `desktop`, or `none` (nothing runs there). */
async function resolveDoctorPorts(options) {
  const running = await discoverRunningInstances();
  const desktop = await discoverDesktopInstance();
  if (options.explicitPort) {
    if (running.some((entry) => entry.port === options.port)) return [{ port: options.port, kind: 'cli' }];
    return [{ port: options.port, kind: desktop?.port === options.port ? 'desktop' : 'none' }];
  }
  const ports = running.sort((a, b) => b.startedAt - a.startedAt).map((entry) => ({ port: entry.port, kind: 'cli' }));
  if (desktop && !ports.some((entry) => entry.port === desktop.port)) ports.push({ port: desktop.port, kind: 'desktop' });
  return ports;
}

/** Asks a server to shut down, then makes sure its process ends. `stopped` is false while it still runs. */
async function stopServer({ port, pid }, host) {
  const requested = await requestServerShutdown(port, host);
  const exited = !pid || await waitForProcessExit(pid, requested ? SHUTDOWN_WAIT_MS : 0);
  return { requested, stopped: exited || await terminateProcessTree(pid) };
}

/**
 * What `serve` needs to start a server again as it was. Call it before the
 * server is stopped: it throws when the server could not come back, or would
 * come back open to others without its password.
 */
function getRelaunchOptions(instance, options = {}) {
  const settings = readRunSettings(instance.port) ?? {};
  const host = settings.host || instance.host || options.host;
  const publicUrl = options.publicUrl || settings.publicUrl || resolvePublicUrlOption({});
  const { uiPassword, uiPasswordVerifier } = resolveRelaunchUiAuth(settings, options, { port: instance.port });
  assertAuthenticatedNetworkExposure({ host, publicUrl, uiPasswordConfigured: hasRelaunchUiAuth({ uiPassword, uiPasswordVerifier }) });
  return {
    port: instance.port,
    explicitPort: true,
    host,
    uiPassword,
    uiPasswordVerifier,
    apiOnly: settings.apiOnly === true || options.apiOnly === true,
    publicUrl,
    quiet: true,
    silent: true,
  };
}

export {
  checkTunnelTarget,
  discoverDesktopInstance,
  discoverInstanceOnPort,
  discoverLifecycleInstances,
  discoverRunningInstances,
  discoverUnconfirmedRegistryInstanceOnPort,
  getLatestInstance,
  getRelaunchOptions,
  isDesktopRuntimeForPort,
  resolveDoctorPorts,
  stopServer,
};
