import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import { createOpenUrlIntake } from '../../open-url/intake.js';
import { createSandboxedPiSessionDaemonSupervisor } from '../session-daemon/supervisor.js';
import { isAllowedSandboxHost } from './launcher.js';
import { sandboxUnavailable } from './launcher-state.js';
import { listWorktreeDirs } from './project-plans.js';
import { PI_CONFIG_FILES, prepareProjectSandbox } from './project-sandbox.js';

// How long a token must stay valid after the main daemon's refresh before
// a sandbox daemon starts or keeps running (Pi itself refreshes inside the
// last five minutes, which a sandbox cannot do: auth.json is read-only).
// Deliberate deviation from #242, which only asks that refreshes keep
// sandboxed sessions working: refreshing ahead of time means a sandbox
// rarely meets an expiring token mid-turn. See ./DOCUMENTATION.md, "OAuth".
const OAUTH_MIN_VALIDITY_MS = 30 * 60_000;

/**
 * Starts the sandbox daemon of one project, and tells when a running one no
 * longer matches what it was started from. `sandboxedFolders()` are the
 * folders the main daemon must not start a runtime in to answer.
 */
export const createSandboxLaunch = ({
  getMainDaemon,
  sandboxedFolders,
  launcher,
  dataDir,
  resolveAgentDir,
  getServerPort,
  hasConnectedDevices,
  supervisorOptions,
  readRoots,
  tmpParent,
  createSupervisor = createSandboxedPiSessionDaemonSupervisor,
  createIntake = createOpenUrlIntake,
  log,
}) => {
  const exclude = () => sandboxedFolders().slice(0, 4096);

  // Ask the main daemon to refresh OAuth tokens near expiry. Shared by
  // concurrent callers.
  let refreshing = null;
  const refreshOAuth = () => {
    refreshing ??= (async () => {
      try {
        await getMainDaemon()?.request('providers.oauth.refresh', { minValidityMs: OAUTH_MIN_VALIDITY_MS, exclude: exclude() });
      } catch (error) {
        // Not fatal, on purpose: the sandbox may use API keys or tokens
        // that are still valid, and a turn that needs an expired token
        // fails visibly in its chat (Pi's own error), which also triggers
        // another refresh. Only the error code is logged, never a token or
        // Pi's message.
        log('OAuth refresh in the main daemon failed; the sandbox starts anyway', error?.code);
      }
    })().finally(() => { refreshing = null; });
    return refreshing;
  };

  // A sandbox reads Pi's config files through single-file grants. Replacing
  // one (write temp file, rename) leaves it reading nothing, so a replaced,
  // rewritten, added or removed file changes this.
  const configFingerprint = async () => {
    const dir = await resolveAgentDir();
    const parts = await Promise.all(PI_CONFIG_FILES.map((name) => stat(join(dir, name)).then(
      (info) => `${name}:${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`,
      () => `${name}:-`,
    )));
    return parts.join('|');
  };

  /** What a daemon of `plan` would be started from now, besides its setting. */
  const readInputs = async ({ worktreeRoot }) => {
    const [config, worktrees, profile] = await Promise.all([
      configFingerprint(),
      listWorktreeDirs(worktreeRoot),
      // It changes when the owner saves, resets or hand-edits the custom profile.
      launcher.profile().then((active) => active?.hash ?? null, () => null),
    ]);
    return { config, worktrees, profile };
  };

  // Hosts of the signed-in providers. One served from the server machine or
  // the local network (`localhost`, a bare name, `*.local`) is not a host the
  // proxy may open; it is left out instead of failing the start, and is
  // reached through an allowed local port.
  const readProviderHosts = async () => {
    const result = await getMainDaemon()?.request('providers.hosts', { exclude: exclude() }).catch(() => null);
    const { hosts } = result ?? {};
    if (!Array.isArray(hosts) || hosts.some((host) => typeof host !== 'string')) throw sandboxUnavailable('PROVIDER_HOSTS_UNAVAILABLE');
    const allowed = hosts.filter(isAllowedSandboxHost);
    if (allowed.length !== hosts.length) log('Left local provider hosts out of the sandbox', String(hosts.length - allowed.length));
    return allowed;
  };

  return {
    refreshOAuth,
    /**
     * Start a daemon for `plan` (project-plans.js). Answers `{ supervisor,
     * plan, inputs, stop }`, or throws `SANDBOX_UNAVAILABLE`.
     */
    async start(plan) {
      // auth.json is read-only in the sandbox: tokens are refreshed by the
      // main daemon first, and the inputs are read afterwards so that
      // refresh does not make the new daemon stale at once. They are read
      // before the launch uses them: a file edited meanwhile makes this
      // daemon stale rather than current.
      await refreshOAuth();
      const { setting } = plan;
      const inputs = await readInputs(plan);
      const providerHosts = await readProviderHosts();
      let supervisor;
      let intake;
      const stop = () => Promise.allSettled([supervisor?.stop(), intake?.stop()]);
      try {
        const sandbox = await prepareProjectSandbox({
          dataDir,
          agentDir: await resolveAgentDir(),
          projectRoot: plan.projectRoot,
          projectId: plan.gitProjectId,
          worktreeDirs: inputs.worktrees,
          serverPort: getServerPort(),
          readRoots,
          tmpParent,
          extraFolders: setting.extraFolders,
          allowHosts: [...providerHosts, ...setting.allowHosts],
          allowLocalPorts: setting.allowLocalPorts,
        });
        supervisor = await createSupervisor({ ...supervisorOptions({ roots: [...plan.directories] }), dataDir, launcher, sandbox });
        // Bound before the daemon starts so its first `$BROWSER` call reaches it.
        intake = createIntake({
          socketPath: supervisor.paths.openUrlSocket,
          publish: (payload) => supervisor.request('openUrl.publish', payload),
          hasConnectedDevices,
        });
        await intake.start().catch((error) => log('Open request intake unavailable', error?.code));
        await supervisor.start();
      } catch (error) {
        await stop();
        throw sandboxUnavailable(error?.code === 'SANDBOX_UNAVAILABLE' ? error.reason : error?.code);
      }
      return { supervisor, plan, inputs, stop };
    },
    /** Whether the Pi config files, worktrees or launcher profile changed since `launched` started. */
    async isStale({ inputs }, plan) {
      return JSON.stringify(await readInputs(plan)) !== JSON.stringify(inputs);
    },
  };
};
