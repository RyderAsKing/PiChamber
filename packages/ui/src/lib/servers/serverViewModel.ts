/**
 * A saved server as every server list draws it, on desktop and on phones.
 * Each runtime turns its own saved record into a `ServerListItem` with
 * `serverListItem`; addresses must be safe to show by then.
 */

export type ServerStatus =
  | 'checking'
  | 'connected'
  | 'offline'
  | 'sign-in-required'
  | 'update-recommended'
  | 'incompatible'
  | 'wrong-service'
  | 'unknown';

export type ServerRouteKind = 'local' | 'lan' | 'tailscale' | 'relay' | 'tunnel' | 'direct';

/** One way to reach a server. The relay has no address of its own to show. */
export type ServerRoute = { kind: ServerRouteKind; address: string | null };

export type ServerListItem = {
  id: string;
  label: string;
  isCurrent: boolean;
  isDefault: boolean;
  isLocal: boolean;
  routes: ServerRoute[];
  /** The route in use, or that last answered. */
  activeRoute: ServerRoute | null;
  status: ServerStatus;
  latencyMs: number | null;
};

const PRIVATE_IPV4 = /^(10|172\.(1[6-9]|2\d|3[01])|192\.168|169\.254)\./;

const routeKindOf = (address: string): ServerRouteKind => {
  let hostname: string;
  try {
    hostname = new URL(address).hostname;
  } catch {
    return 'direct';
  }
  if (hostname.endsWith('.ts.net')) return 'tailscale';
  if (/\.(trycloudflare|cfargotunnel)\.com$/.test(hostname)) return 'tunnel';
  return PRIVATE_IPV4.test(hostname) || /\.(local|lan|home|internal)$/.test(hostname) ? 'lan' : 'direct';
};

type ServerListItemInput = Pick<ServerListItem, 'id' | 'label' | 'isCurrent' | 'status'> & {
  isDefault?: boolean;
  isLocal?: boolean;
  /** Direct addresses, best first. The first of a kind stands for that kind. */
  addresses: string[];
  hasRelay: boolean;
  /** How the server was reached, once it was. */
  via?: 'direct' | 'relay';
  latencyMs?: number;
};

export const serverListItem = ({
  addresses, hasRelay, via, latencyMs, isDefault = false, isLocal = false, ...server
}: ServerListItemInput): ServerListItem => {
  const routes: ServerRoute[] = [];
  for (const address of addresses) {
    const kind = isLocal ? 'local' : routeKindOf(address);
    if (!routes.some((route) => route.kind === kind)) routes.push({ kind, address });
  }
  if (hasRelay) routes.push({ kind: 'relay', address: null });
  return {
    ...server,
    isDefault,
    isLocal,
    routes,
    activeRoute: (via && routes.find((route) => (route.kind === 'relay') === (via === 'relay'))) ?? null,
    latencyMs: latencyMs === undefined ? null : Math.max(0, Math.round(latencyMs)),
  };
};

/** Current first, then default, then by label. */
export const sortServerListItems = (items: ServerListItem[]): ServerListItem[] =>
  [...items].sort(
    (a, b) =>
      Number(b.isCurrent) - Number(a.isCurrent) ||
      Number(b.isDefault) - Number(a.isDefault) ||
      a.label.localeCompare(b.label),
  );
