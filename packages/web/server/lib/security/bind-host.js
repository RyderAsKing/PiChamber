import net from 'node:net';

const stripIpv6Brackets = (value) => {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().toLowerCase();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
};

const normalizeIpv4MappedAddress = (host) => {
  const normalized = stripIpv6Brackets(host);
  const match = normalized.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  return match ? match[1] : normalized;
};

const isLoopbackIpv4 = (host) => {
  if (net.isIP(host) !== 4) return false;
  const first = Number.parseInt(host.split('.')[0] || '', 10);
  return first === 127;
};

export const isLoopbackBindHost = (host) => {
  const normalized = normalizeIpv4MappedAddress(host);
  if (!normalized) return false;
  if (normalized === 'localhost') return true;
  if (isLoopbackIpv4(normalized)) return true;
  return net.isIP(normalized) === 6 && normalized === '::1';
};

export const isNetworkExposedBindHost = (host) => !isLoopbackBindHost(host);

export const isUnsafeUnauthenticatedLanAllowed = (env = process.env) => {
  const raw = env?.PICHAMBER_ALLOW_UNAUTHENTICATED_LAN;
  if (typeof raw !== 'string') return raw === true || raw === 1;
  const normalized = raw.trim().toLowerCase();
  return normalized === 'true' || normalized === '1';
};

export const getUnauthenticatedLanErrorMessage = (host) =>
  `PiChamber refuses to bind to ${host || 'a network-exposed host'} without UI authentication. `
  + 'Set --ui-password or PICHAMBER_UI_PASSWORD before exposing it over LAN, '
  + 'or set PICHAMBER_ALLOW_UNAUTHENTICATED_LAN=true to accept the risk.';

// A configured public URL (PICHAMBER_PUBLIC_URL / --public-url) means a
// reverse proxy publishes this server to other devices, even while it binds
// to loopback, so it needs UI authentication just like a network bind.
export const isNetworkExposedPublicUrl = (publicUrl) => {
  if (typeof publicUrl !== 'string' || !publicUrl) return false;
  try {
    return !isLoopbackBindHost(new URL(publicUrl).hostname);
  } catch {
    return false;
  }
};

export const getUnauthenticatedPublicUrlErrorMessage = () =>
  'PiChamber refuses to serve a public URL (PICHAMBER_PUBLIC_URL or --public-url) without UI authentication. '
  + 'Set --ui-password or PICHAMBER_UI_PASSWORD, '
  + 'or set PICHAMBER_ALLOW_UNAUTHENTICATED_LAN=true if the proxy authenticates users itself.';
