import { hasDesktopInvoke, invokeDesktop } from '@/lib/desktop';

/** A saved server, as the desktop app's main process keeps and checks it. */
export type DesktopHost = {
  id: string;
  label: string;
  url: string;
  apiUrl?: string;
  clientToken?: string;
  requestHeaders?: Record<string, string>;
  /**
   * Pinned server identity (trust on first use): learned at pairing or by the
   * main process on the first verified connect, and checked on later
   * probes before the bearer is sent. Older records lack it and keep working.
   */
  serverId?: string;
};

type DesktopHostsConfig = {
  hosts: DesktopHost[];
  defaultHostId: string | null;
  initialHostChoiceCompleted: boolean;
  localOrigin?: string | null;
};

const parseHostUrl = (raw: string): URL | null => {
  try {
    const url = new URL(raw.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
};

export const normalizeHostUrl = (raw: string): string | null =>
  parseHostUrl(raw) && raw.trim().split('#')[0]!;

/** A typed address to save, and the page to open when it is a tunnel's one-time connect link. */
export const resolveDesktopHostUrl = (raw: string): { persistedUrl: string; redeemUrl: string | null } | null => {
  const url = parseHostUrl(raw);
  if (!url) return null;
  url.hash = '';
  return /^\/connect\/*$/.test(url.pathname) && url.searchParams.has('t')
    ? { persistedUrl: url.origin, redeemUrl: url.toString() }
    : { persistedUrl: normalizeHostUrl(raw)!, redeemUrl: null };
};

const SENSITIVE_QUERY_KEY = /^(t|.*(?:token|auth|secret|api).*)$/i;

export const redactSensitiveUrl = (raw: string): string => {
  const url = parseHostUrl(raw);
  if (!url) return raw;
  url.hash = '';
  url.username = '';
  url.password = '';
  for (const key of new Set(url.searchParams.keys())) {
    if (SENSITIVE_QUERY_KEY.test(key)) url.searchParams.set(key, '[REDACTED]');
  }
  return url.toString();
};

export const locationMatchesHost = (locationHref: string, hostUrl: string): boolean => {
  const current = parseHostUrl(locationHref);
  const host = parseHostUrl(hostUrl);
  if (!current || !host || current.origin !== host.origin) return false;
  if (host.search && current.search !== host.search) return false;
  const hostPath = host.pathname.replace(/\/+$/, '');
  const currentPath = current.pathname.replace(/\/+$/, '');
  return currentPath === hostPath || currentPath.startsWith(`${hostPath}/`);
};

export const getDesktopHostApiUrl = (host: DesktopHost): string => host.apiUrl || host.url;

/**
 * Points a host at a manually edited URL. The pinned `serverId`
 * belongs to the old address, so it is dropped when the address changes;
 * otherwise every probe of the new server would fail as wrong-service. The
 * next verified connect pins the new identity.
 */
export const withEditedDesktopHostUrl = (host: DesktopHost, url: string): DesktopHost => {
  const next: DesktopHost = { ...host, url, apiUrl: url };
  if (normalizeHostUrl(getDesktopHostApiUrl(host)) !== normalizeHostUrl(url)) delete next.serverId;
  return next;
};

export const desktopHostsGet = async (): Promise<DesktopHostsConfig> => {
  if (!hasDesktopInvoke()) return { hosts: [], defaultHostId: 'local', initialHostChoiceCompleted: false };
  const config = await invokeDesktop<DesktopHostsConfig>('desktop_hosts_get');
  return config ?? { hosts: [], defaultHostId: null, initialHostChoiceCompleted: false };
};

/** `localClientToken: null` forgets this computer's own token; leaving it out keeps it. */
export const desktopHostsSet = async (input: {
  hosts: DesktopHost[];
  defaultHostId: string | null;
  initialHostChoiceCompleted?: boolean;
  localClientToken?: string | null;
}): Promise<void> => {
  await invokeDesktop('desktop_hosts_set', { input });
};

/**
 * Changes the saved servers. It starts from what is saved now, never from a
 * list read earlier: the main process pins identities, other windows save
 * their own changes, and a stale list would undo both.
 */
export const updateDesktopHosts = async (
  change: (saved: DesktopHostsConfig) => Partial<DesktopHostsConfig>,
): Promise<DesktopHostsConfig> => {
  const saved = await desktopHostsGet();
  const { hosts, defaultHostId, initialHostChoiceCompleted } = { ...saved, ...change(saved) };
  await desktopHostsSet({ hosts, defaultHostId, initialHostChoiceCompleted });
  return { ...saved, hosts, defaultHostId, initialHostChoiceCompleted };
};

const readDesktopText = async (command: string): Promise<string> => {
  const value = await invokeDesktop(command).catch(() => null);
  return typeof value === 'string' ? value.trim() : '';
};

export const desktopLocalClientTokenGet = (): Promise<string> => readDesktopText('desktop_local_client_token_get');

/** Identifies this install, so pairing again reuses its device record on the server. */
export const desktopInstallIdGet = (): Promise<string> => readDesktopText('desktop_install_id_get');

export const desktopOpenNewWindowAtUrl = async (
  url: string,
  options: { clientToken?: string; requestHeaders?: Record<string, string> } = {},
): Promise<void> => {
  await invokeDesktop('desktop_new_window_at_url', { url, ...options });
};
