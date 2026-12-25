import { createTailscaleCommand, resolveTailscaleExecutable } from './command.js';
import { changeTailscaleConfig, loadTailscaleConfig, saveTailscaleConfig } from './config.js';
import { STATUS_QUERY_FAILED, createTailscaleMappings } from './mappings.js';
import { createPublicDnsCheck, createPublicDnsWatcher } from './public-dns.js';
import { createServerCheck, createTailnetHealthFetch } from './server-check.js';
import {
  buildTailscaleUrl,
  checkTailscaleAuthGate,
  classifyApplyFailure,
  conflictMessageForPort,
  extractApprovalUrl,
  normalizeTailscaleConfig,
  parseTailscaleStatus,
} from './tailscale.js';

const STATUS_TIMEOUT_MS = 10_000;
const APPROVAL_WAIT_MS = 5 * 60_000;
// A first HTTPS certificate can take minutes.
const URL_CHECK_DELAYS_MS = [5_000, 10_000, 30_000, ...Array(7).fill(60_000)];

// How long a changed setting may keep its request waiting. Clients then poll
// the status until it is final.
const RESPONSE_GRACE_MS = 3_000;

// Together shorter than QUIT_SERVER_STOP_TIMEOUT_MS in
// packages/electron/quit-server-stop.mjs, or the app quits halfway.
const SHUTDOWN_TIMEOUTS = { statusTimeoutMs: 3_000, removeTimeoutMs: 4_000 };

const failure = (errorCode, errorMessage, state = 'error') => ({ state, errorCode, errorMessage });
const NOT_INSTALLED = failure('not_installed', 'The tailscale executable was not found. Install Tailscale to use remote access.', 'unavailable');
const needsApproval = (approvalUrl, rest) => ({
  ...failure('needs_approval', `Tailscale ${rest}`, 'needs-approval'),
  approvalUrl,
});

const NO_HOST = { installed: false, running: false, loggedIn: false, magicDnsName: null, httpsCertsAvailable: null };

const wait = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
  signal?.addEventListener('abort', () => {
    clearTimeout(timer);
    reject(signal.reason);
  }, { once: true });
});

/**
 * Remote access through Tailscale while PiChamber runs: `tailscale serve` for
 * the tailnet, or `tailscale funnel` for the internet, in front of this
 * server's loopback port. A failure becomes a status and never stops the
 * server. See DOCUMENTATION.md.
 */
export const createTailscaleService = ({
  dataDir,
  getPort,
  getServerId,
  isUiAuthEnabled,
  isUnsafeUnauthenticatedLanAllowed = () => false,
  run = createTailscaleCommand(resolveTailscaleExecutable()),
  fetchImpl = globalThis.fetch,
  tailnetHealthFetch = createTailnetHealthFetch(resolveTailscaleExecutable()),
  checkPublicDns = createPublicDnsCheck(),
  logWarn = (message) => console.warn(message),
  responseGraceMs = RESPONSE_GRACE_MS,
}) => {
  const mappings = createTailscaleMappings({ run, dataDir, logWarn });
  const isThisServer = createServerCheck({ fetchImpl, tailnetHealthFetch, getServerId });
  const publicDns = createPublicDnsWatcher(checkPublicDns);

  let config = normalizeTailscaleConfig(null);
  let host = NO_HOST;
  let status;
  const setStatus = ({ state, url = null, approvalUrl = null, errorCode = null, errorMessage = null }) => {
    status = { state, url, approvalUrl, errorCode, errorMessage };
  };
  setStatus({ state: 'off' });

  // Aborted by every change of the settings: whatever still works for the
  // ones before must not touch the status or a mapping any more.
  let current = new AbortController();
  const supersede = () => {
    current.abort();
    current = new AbortController();
    publicDns.stop();
  };

  const protection = () => ({ uiPasswordConfigured: isUiAuthEnabled(), unsafeUnauthenticatedLanAllowed: isUnsafeUnauthenticatedLanAllowed() });
  const checkGate = (mode) => checkTailscaleAuthGate({ mode, ...protection() });

  const readHost = async () => {
    const { reason, stdout } = await run(['status', '--json'], { timeoutMs: STATUS_TIMEOUT_MS });
    // It may fail when signed out, and still print the status.
    return reason === 'missing' ? NO_HOST : { installed: true, ...parseTailscaleStatus(stdout) };
  };

  /** Maps the port. Returns null, or the status to report. */
  const applyMapping = async (target, signal) => {
    const { ok, reason, code, output } = await mappings.apply(target, {
      timeoutMs: APPROVAL_WAIT_MS,
      signal,
      onOutput(printed) {
        const approvalUrl = extractApprovalUrl(printed);
        if (approvalUrl && !signal.aborted) setStatus(needsApproval(approvalUrl, 'needs tailnet approval before the mapping goes live.'));
      },
    });
    if (signal.aborted) {
      await mappings.removeUnrecorded(target);
      signal.throwIfAborted();
    }
    if (ok) return null;
    if (reason === 'missing') return NOT_INSTALLED;
    const approvalUrl = extractApprovalUrl(output);
    if (approvalUrl) return needsApproval(approvalUrl, 'is still waiting for tailnet approval. Approve, then retry.');
    if (reason === 'timeout') return failure('timeout', 'Applying the Tailscale mapping timed out.');
    if (reason === 'spawn') return failure('apply_failed', 'Failed to start the Tailscale process.');
    return { state: 'error', ...(classifyApplyFailure(output) ?? failure('apply_failed', `tailscale ${target.mode} exited with code ${code}.`)) };
  };

  const setActive = (url) => {
    setStatus({ state: 'active', url });
    if (config.mode === 'public') publicDns.start(host.magicDnsName);
  };

  const checkUrlUntilActive = async (url, signal) => {
    for (const delay of URL_CHECK_DELAYS_MS) {
      await wait(delay, signal);
      const isReached = await isThisServer(url);
      signal.throwIfAborted();
      if (isReached) {
        setActive(url);
        return;
      }
    }
    setStatus(failure('probe_failed', 'The Tailscale URL never answered as this server. Check that MagicDNS and HTTPS certificates are enabled for your tailnet, then retry.'));
  };

  /** Brings the mapping in line with the settings. Returns the status to report, unless that is set already. */
  const settle = async (signal) => {
    const { enabled, mode, httpsPort } = config;
    const target = { mode, httpsPort, localPort: getPort() };
    /** Waits for a step, and ends here when the settings changed meanwhile. */
    const step = async (promise) => {
      const value = await promise;
      signal.throwIfAborted();
      return value;
    };

    const gate = checkGate(mode);
    if (!enabled || !gate.allowed) {
      // Tailscale keeps a mapping, so one from before would still be open.
      const problem = await step(mappings.removeRecorded({ signal }));
      host = await step(readHost());
      return problem ?? (enabled ? failure(gate.code, gate.message, 'blocked') : { state: 'off' });
    }

    setStatus({ state: 'starting' });
    host = await step(readHost());
    if (!host.installed) return NOT_INSTALLED;
    if (!host.running) return failure('not_running', 'The Tailscale daemon is not running. Start it, then retry.', 'unavailable');
    if (!host.loggedIn) return failure('not_logged_in', 'Tailscale is not logged in. Run: tailscale up', 'unavailable');

    let record = await step(mappings.readRecord());
    if (record && (record.mode !== mode || record.httpsPort !== httpsPort)) {
      const problem = await step(mappings.removeRecorded({ signal }));
      if (problem) return problem;
      record = null;
    }

    const owner = await step(mappings.findOwner(target));
    if (owner === 'unknown') return STATUS_QUERY_FAILED;
    // After a crash the port can be another one. The mapping is still ours
    // when it leads to the port in the record.
    if (owner === 'foreign' && (!record || await step(mappings.findOwner(record)) !== 'ours')) {
      return failure('conflict', conflictMessageForPort(httpsPort), 'conflict');
    }
    if (owner !== 'ours' || record?.localPort !== target.localPort) {
      const problem = await applyMapping(target, signal);
      if (problem) return problem;
      setStatus({ state: 'starting' });
      await step(mappings.record(target));
    }

    const url = buildTailscaleUrl(host.magicDnsName, httpsPort);
    if (await step(isThisServer(url))) setActive(url);
    else checkUrlUntilActive(url, signal).catch(() => {});
    return null;
  };

  const getStatus = () => ({
    ...host,
    ...status,
    config: { ...config },
    // How far the public name of a Funnel is. Devices in the tailnet do not need it.
    publicDns: config.mode === 'public' && status.state === 'active' ? publicDns.getState() : null,
    authGate: { privateAllowed: checkGate('private').allowed, publicAllowed: checkGate('public').allowed },
  });

  let queue = Promise.resolve();
  /** Applies the settings, after whatever is still at it. Never rejects. */
  const reconcile = () => {
    const { signal } = current;
    queue = queue.then(async () => {
      if (signal.aborted) return;
      try {
        const outcome = await settle(signal);
        if (outcome && !signal.aborted) setStatus(outcome);
      } catch (error) {
        if (signal.aborted) return;
        logWarn(`[tailscale] Reconcile failed: ${error?.message || error}`);
        setStatus(failure('unknown', 'Tailscale reconcile failed unexpectedly.'));
      }
    });
    return queue.then(getStatus);
  };

  const reconcileWithGrace = async () => {
    await Promise.race([reconcile(), wait(responseGraceMs)]);
    return getStatus();
  };

  return {
    async loadConfig() {
      config = await loadTailscaleConfig(dataDir);
      await mappings.readRecord();
    },
    getStatus,
    reconcile,

    async setConfig(patch) {
      const next = changeTailscaleConfig(config, patch, protection());
      supersede();
      config = next;
      await saveTailscaleConfig(dataDir, next);
      return reconcileWithGrace();
    },

    retry() {
      supersede();
      return reconcileWithGrace();
    },

    async shutdown() {
      supersede();
      setStatus({ state: 'off' });
      const problem = await mappings.removeRecorded(SHUTDOWN_TIMEOUTS).catch((error) => ({ errorMessage: error?.message || error }));
      if (problem) logWarn(`[tailscale] Shutdown: left the mapping for next-start cleanup. ${problem.errorMessage}`);
    },

    getPairingCandidate: () => (status.state === 'active'
      ? { type: 'tailscale', url: status.url, mode: config.mode, priority: 20 }
      : null),

    /** What the desktop app asks before it quits: whether a mapping would be left behind. */
    getTransports: () => ({
      available: status.state === 'active' || (['starting', 'needs-approval'].includes(status.state) && mappings.hasRecord()),
      url: status.url,
      mode: config.mode,
    }),
  };
};
