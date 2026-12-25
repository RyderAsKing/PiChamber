/**
 * What the address names: `?session=<id>` (also `?s=`, `/session/<id>` and
 * `/s/<id>`) and `?settings=<page>`, which opens Settings over the session.
 */
export interface AppRoute {
  sessionId: string | null;
  /** The open settings page; null while Settings is closed. */
  settingsPage: string | null;
}

const SESSION_PATH = /^\/(?:session|s)\/([^/?#]+)/i;
const HOME_ALIASES = ['pichamber', 'general', 'preferences'];

const decode = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

export const parseRoute = (): AppRoute => {
  if (typeof window === 'undefined') return { sessionId: null, settingsPage: null };
  const params = new URLSearchParams(window.location.search);
  const inPath = window.location.pathname.match(SESSION_PATH)?.[1];
  const settings = params.get('settings')?.trim().toLowerCase();
  return {
    sessionId: (params.get('session') ?? params.get('s'))?.trim() || (inPath && decode(inPath).trim()) || null,
    settingsPage: settings ? (HOME_ALIASES.includes(settings) ? 'home' : settings) : null,
  };
};

/** Writes the route to the address bar unless the address already is it. */
export const updateBrowserURL = ({ sessionId, settingsPage }: AppRoute, { replace = false } = {}): void => {
  if (typeof window === 'undefined') return;
  const { pathname, search } = window.location;
  const params = new URLSearchParams();
  if (sessionId) params.set('session', sessionId);
  if (settingsPage !== null) params.set('settings', settingsPage || 'home');
  const query = params.toString();
  const url = `${SESSION_PATH.test(pathname) ? '/' : pathname}${query && `?${query}`}`;
  if (url === `${pathname}${search}`) return;
  try {
    if (replace) window.history.replaceState(window.history.state, '', url);
    else window.history.pushState(null, '', url);
  } catch {
    // The browser limits how often a page may do this; the address catches up with the next change.
  }
};
