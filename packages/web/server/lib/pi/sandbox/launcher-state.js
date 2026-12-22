const REASON_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
const reasonOr = (value, fallback) => (typeof value === 'string' && REASON_PATTERN.test(value) ? value : fallback);

/** A sandbox that cannot run, with a stable reason code and nothing else. */
export const sandboxUnavailable = (reason) => Object.assign(new Error('The project sandbox is unavailable.'), {
  code: 'SANDBOX_UNAVAILABLE',
  reason: reasonOr(reason, 'SANDBOX_LAUNCH_FAILED'),
});

/**
 * Whether the sandbox launcher can run on this host: its probe, remembered
 * until it is asked for again, and which of the host's limits the owner
 * accepted (`sandboxDefaults.acceptedLimits`).
 */
export const createLauncherState = (launcher) => {
  let status = null;
  let probing = null;
  let accepted = [];

  const probe = async () => {
    const result = await launcher.probe().catch(() => null);
    status = result?.available === true
      ? {
        available: true,
        version: result.version,
        // A limit outside the known codes can never be accepted, so the
        // host stays unavailable rather than run with it unannounced.
        limits: [...new Set((result.limits ?? []).map((limit) => reasonOr(limit, 'UNKNOWN_LIMIT')))],
      }
      : { available: false, code: reasonOr(result?.code, 'SETUP_CHECK_FAILED') };
    return status;
  };

  return {
    /** The last status, or null before the first probe. */
    get status() { return status; },
    async probe({ recheck = false } = {}) {
      if (status && !recheck) return status;
      probing ??= probe().finally(() => { probing = null; });
      return probing;
    },
    acceptLimits: (limits) => { accepted = limits; },
    /** Why no sandbox can run on this host, or null (also before the first probe). */
    get unavailableReason() {
      if (!status) return null;
      if (!status.available) return status.code;
      return status.limits.every((limit) => accepted.includes(limit)) ? null : 'SANDBOX_LIMITS_NOT_ACCEPTED';
    },
  };
};
