// What Tailscale's output and our own settings mean. Nothing here runs a
// command or touches a file.

const MODES = ['private', 'public'];
// The only ports Funnel allows.
const HTTPS_PORTS = [443, 8443, 10000];

const CONFIG_RULES = {
  enabled: { isValid: (value) => typeof value === 'boolean', fallback: false, expected: 'a boolean' },
  mode: { isValid: (value) => MODES.includes(value), fallback: 'private', expected: `one of: ${MODES.join(', ')}` },
  httpsPort: { isValid: (value) => HTTPS_PORTS.includes(value), fallback: 443, expected: `one of: ${HTTPS_PORTS.join(', ')}` },
};

/** What is wrong with the settings given. One left out is fine. */
export const validateTailscaleConfig = (config) => Object.entries(CONFIG_RULES)
  .filter(([key, { isValid }]) => Object.hasOwn(config, key) && !isValid(config[key]))
  .map(([key, { expected }]) => `${key} must be ${expected}`);

/** Stored settings, with the default for each that is missing or unusable. */
export const normalizeTailscaleConfig = (config) => Object.fromEntries(
  Object.entries(CONFIG_RULES).map(([key, { isValid, fallback }]) => [key, isValid(config?.[key]) ? config[key] : fallback]),
);

/**
 * Tailscale connects to loopback, so the rule that a server open to the
 * network needs a UI password does not see it. This is that rule for
 * Tailscale. Only `private` can be waived, with the variable a LAN bind uses.
 */
export const checkTailscaleAuthGate = ({ mode, uiPasswordConfigured, unsafeUnauthenticatedLanAllowed }) => {
  if (uiPasswordConfigured === true) return { allowed: true };
  if (mode === 'private' && unsafeUnauthenticatedLanAllowed === true) return { allowed: true };
  return {
    allowed: false,
    code: 'auth_required',
    message: mode === 'public'
      ? 'Tailscale public (Funnel) access requires a UI password. Set --ui-password or PICHAMBER_UI_PASSWORD.'
      : 'Tailscale private access requires a UI password. Set --ui-password or PICHAMBER_UI_PASSWORD, '
        + 'or set PICHAMBER_ALLOW_UNAUTHENTICATED_LAN=true to accept the risk.',
  };
};

export const buildTailscaleUrl = (magicDnsName, httpsPort) => `https://${magicDnsName}${httpsPort === 443 ? '' : `:${httpsPort}`}`;

const withoutTrailingDot = (name) => (typeof name === 'string' ? name.trim().replace(/\.$/, '') : '');

/** What `tailscale status --json` says about this machine. Output that is no JSON counts as signed out. */
export const parseTailscaleStatus = (output) => {
  let status = null;
  try {
    status = JSON.parse(output);
  } catch {
    // Some versions print only text when signed out.
  }
  const magicDnsName = withoutTrailingDot(status?.Self?.DNSName) || null;
  // Older versions do not list the names that have a certificate.
  const names = Array.isArray(status?.CertDomains) ? status.CertDomains.map(withoutTrailingDot) : null;
  return {
    running: status?.BackendState === 'Running',
    loggedIn: magicDnsName !== null,
    magicDnsName,
    httpsCertsAvailable: names && magicDnsName !== null && names.includes(magicDnsName),
  };
};

/** The entry for an HTTPS port in `tailscale serve status --json`, or undefined. The keys are `<host>:<port>`, or only the port. */
export const findServeMappingForPort = (serveStatus, httpsPort) => Object.entries(serveStatus?.Web ?? {})
  .find(([key]) => key.split(':').at(-1) === String(httpsPort))?.[1];

/** A mapping is `ours` only when every target in it is our own local port. */
export const classifyServeMapping = (mapping, localPort) => {
  if (!mapping) return 'absent';
  const targets = Object.values(mapping.Handlers ?? {})
    .flatMap((handler) => (typeof handler === 'string' ? handler : Object.values(handler ?? {})))
    .filter((target) => typeof target === 'string')
    .map((target) => target.trim().replace(/\/+$/, ''));
  return targets.length > 0 && targets.every((target) => target === `http://127.0.0.1:${localPort}`) ? 'ours' : 'foreign';
};

export const conflictMessageForPort = (httpsPort) => `Port ${httpsPort} already serves another destination in Tailscale. `
  + 'PiChamber will not overwrite a mapping it did not create. '
  + `Choose another HTTPS port (${HTTPS_PORTS.filter((port) => port !== httpsPort).join(' or ')}).`;

/** The page where a tailnet admin allows HTTPS or Funnel. Tailscale prints it, and waits. */
export const extractApprovalUrl = (output) => output.match(/https:\/\/login\.tailscale\.com\/[^\s"'<>]*/)?.[0].replace(/[.,;:!?)\]]+$/, '') ?? null;

const PERMISSION_DENIED = /access\s*denied|permission\s*denied|serve config denied|operator|must be root|operation not permitted/i;

/** Why mapping a port failed, from what Tailscale printed, or null when that does not say. */
export const classifyApplyFailure = (output) => {
  if (PERMISSION_DENIED.test(output)) {
    return {
      errorCode: 'permission_denied',
      errorMessage: 'Tailscale denied the serve configuration (missing operator rights). Run: sudo tailscale set --operator=$USER',
    };
  }
  if (/not logged in|logged out|needs login/i.test(output)) {
    return { errorCode: 'not_logged_in', errorMessage: 'Tailscale is not logged in. Run: tailscale up' };
  }
  return null;
};
