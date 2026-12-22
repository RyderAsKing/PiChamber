// Decides what the app opens: starts the local server unless told not to, then
// picks the local runtime or a reachable remote one.

import log from 'electron-log/main.js';

import { hmrUiUrl, isDev, shouldUsePackagedUi, state, packagedUiUrl } from './desktop-context.mjs';
import {
  computeBootOutcome,
  envServerUrl,
  localRuntime,
  pinHostServerId,
  probeHost,
  readHostsConfig,
  waitForHealth,
} from './desktop-hosts.mjs';
import { defaultRemoteHost, hostRuntime, sameOrigin } from './host-records.mjs';
import { shouldSkipLocalServer, spawnLocalServer } from './local-server.mjs';
import { resolveStartupUrlProbePlan } from './startup-url-selection.mjs';

/** Page that shows a runtime: the local UI, or without a bundled UI the remote server's own. */
export const uiUrlFor = ({ apiBaseUrl }) => {
  const usesLocalUi = shouldUsePackagedUi() || !apiBaseUrl || sameOrigin(apiBaseUrl, state.localUrl);
  return usesLocalUi ? state.localUiUrl : apiBaseUrl;
};

const startLocalOnce = async () => {
  const skipLocalServer = shouldSkipLocalServer();
  const { probeHmrApi, probeHmrUi } = resolveStartupUrlProbePlan({
    development: isDev,
    packagedUi: shouldUsePackagedUi(),
    skipLocalServer,
  });
  const hmrApiUrl = `http://127.0.0.1:${process.env.PICHAMBER_HMR_API_PORT || '3901'}`;
  if (skipLocalServer) state.localUrl = null;
  else if (probeHmrApi && await waitForHealth(hmrApiUrl, 5_000)) state.localUrl = hmrApiUrl;
  else state.localUrl = await spawnLocalServer();

  if (shouldUsePackagedUi()) state.localUiUrl = packagedUiUrl();
  else if (probeHmrUi && await waitForHealth(hmrUiUrl(), 8_000)) state.localUiUrl = hmrUiUrl();
  else state.localUiUrl = state.localUrl;
};

let localStart = null;

// A window opened while a background start is still running must not start a
// second server.
const startLocal = () => localStart ??= startLocalOnce().catch((error) => {
  localStart = null;
  throw error;
});

/** The remote runtime the app should open, or null for the local one. */
const configuredRemote = (config) => {
  const envTarget = envServerUrl();
  if (envTarget) return { runtime: { apiBaseUrl: envTarget, clientToken: '', requestHeaders: {} } };
  const host = defaultRemoteHost(config);
  return host ? { host, runtime: hostRuntime(host) } : null;
};

const probeRemote = async ({ host, runtime }) => {
  if (!runtime.apiBaseUrl) return { status: 'unreachable' };
  const target = {
    ...runtime,
    url: runtime.apiBaseUrl,
    // The stored bearer must not leave this machine before the stored host's
    // pinned identity is verified.
    expectedServerId: host?.serverId || host?.relay?.serverId,
  };
  const probe = await probeHost(target);
  return probe.status === 'unreachable' ? probeHost({ ...target, timeoutMs: 10_000 }) : probe;
};

const withPage = (startup) => {
  const url = uiUrlFor(startup.runtime);
  if (url) return { ...startup, url };
  throw new Error(
    'PICHAMBER_SKIP_LOCAL_SERVER=1 requires bundled UI, a running desktop HMR UI, or a reachable remote instance.',
  );
};

/** Resolve the runtime, page and boot outcome of a fresh start. */
export const resolveStartup = async () => {
  await startLocal();
  const config = readHostsConfig();
  const remote = configuredRemote(config);
  if (!remote) {
    return withPage({ runtime: localRuntime(), bootOutcome: computeBootOutcome(config) });
  }

  const probe = await probeRemote(remote);
  if (remote.host && !remote.host.relay?.serverId) {
    await pinHostServerId(remote.host.id, probe)
      .catch((error) => log.warn('[electron] failed to pin boot host serverId:', error));
  }
  const reachable = probe.status !== 'unreachable';
  if (!reachable) state.unreachableHosts.add(remote.runtime.apiBaseUrl);
  return withPage({
    runtime: reachable ? remote.runtime : localRuntime(),
    bootOutcome: computeBootOutcome(config, probe),
  });
};
