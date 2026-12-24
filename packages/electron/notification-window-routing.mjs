// Pure window-selection and target-tracking helpers for OS notification
// click routing across multiple Electron windows (main, secondary, and
// mini-chat). Kept free of Electron imports so it stays unit-testable.

const MAX_STRING_LENGTH = 512;

const trimBounded = (value, maxLength = MAX_STRING_LENGTH) => {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return '';
  return trimmed;
};

export const normalizeHostKey = (value) => {
  const trimmed = trimBounded(value);
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'pichamber-ui:') {
      return parsed.origin.toLowerCase();
    }
  } catch {
    // Non-URL host identifier (e.g. a saved relay host id or "local").
  }
  return trimmed.toLowerCase();
};

export const normalizeDirectoryKey = (value, platform = process.platform) => {
  const trimmed = trimBounded(value, 2048);
  if (!trimmed) return '';
  let normalized = trimmed.replaceAll('\\', '/');
  // Collapse trailing slashes while preserving POSIX root ("/") and Windows drive root ("C:/").
  while (normalized.length > 1 && normalized.endsWith('/')) {
    if (normalized.length === 3 && /^[a-zA-Z]:\/$/.test(normalized)) break;
    normalized = normalized.slice(0, -1);
  }
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
};

const normalizeWindowTarget = (raw, platform = process.platform) => ({
  sessionId: trimBounded(raw?.sessionId),
  directory: normalizeDirectoryKey(raw?.directory, platform),
  hostKey: normalizeHostKey(raw?.hostKey),
  isMiniChat: raw?.isMiniChat === true,
});

export const createWindowTargetRegistry = ({ platform = process.platform } = {}) => {
  // webContentsId -> { sessionId, directory, hostKey, isMiniChat }
  const byWebContentsId = new Map();

  const set = (webContentsId, raw) => {
    if (!Number.isInteger(webContentsId) && (typeof webContentsId !== 'string' || webContentsId === '')) {
      return null;
    }
    const entry = normalizeWindowTarget(raw, platform);
    byWebContentsId.set(webContentsId, entry);
    return entry;
  };

  const get = (webContentsId) => byWebContentsId.get(webContentsId);

  const remove = (webContentsId) => byWebContentsId.delete(webContentsId);

  const clear = () => {
    byWebContentsId.clear();
  };

  const size = () => byWebContentsId.size;

  return { set, get, remove, clear, size };
};

const isWindowLive = (win) => {
  if (!win) return false;
  try {
    return typeof win.isDestroyed === 'function' ? !win.isDestroyed() : true;
  } catch {
    return false;
  }
};

const isWindowVisible = (win) => {
  try {
    return typeof win.isVisible === 'function' ? Boolean(win.isVisible()) : false;
  } catch {
    return false;
  }
};

const getWindowWebContentsId = (win) => {
  if (typeof win?.webContentsId === 'number' || typeof win?.webContentsId === 'string') {
    return win.webContentsId;
  }
  try {
    const id = win?.webContents?.id;
    return typeof id === 'number' || typeof id === 'string' ? id : null;
  } catch {
    return null;
  }
};

const getWindowHostKey = (win, tracked) => {
  if (tracked?.hostKey) return tracked.hostKey;
  return normalizeHostKey(win?.hostKey)
    || normalizeHostKey(win?.__ocRuntimeConfig?.relayHostId)
    || normalizeHostKey(win?.__ocRuntimeConfig?.apiBaseUrl)
    || '';
};

const hostsMatch = (targetHostKey, candidateHostKey) => {
  if (!targetHostKey) return true;
  return Boolean(candidateHostKey) && candidateHostKey === targetHostKey;
};

const pickPreferred = (candidates, { lastFocusedWindowId, mainWindowId, preferMiniChat = false, preferNonMiniChat = false } = {}) => {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  const pool = (() => {
    if (preferMiniChat) {
      const mini = candidates.filter((item) => item.isMiniChat);
      if (mini.length > 0) return mini;
    }
    if (preferNonMiniChat) {
      const full = candidates.filter((item) => !item.isMiniChat);
      if (full.length > 0) return full;
    }
    return candidates;
  })();

  if (lastFocusedWindowId != null) {
    const lastFocused = pool.find((item) => item.window.id === lastFocusedWindowId);
    if (lastFocused) return lastFocused;
  }
  if (mainWindowId != null) {
    const main = pool.find((item) => item.window.id === mainWindowId);
    if (main) return main;
  }
  const visible = pool.find((item) => isWindowVisible(item.window));
  return visible || pool[0];
};

const findMatchingMiniChat = ({ miniChatWindowsBySession, hostKey, sessionId, liveById, targetRegistry }) => {
  if (!miniChatWindowsBySession || !sessionId) return null;
  for (const [key, win] of miniChatWindowsBySession.entries()) {
    if (!isWindowLive(win)) continue;
    const separator = key.indexOf('\n');
    const keyHost = separator >= 0 ? normalizeHostKey(key.slice(0, separator)) : '';
    const keySession = separator >= 0 ? key.slice(separator + 1).trim() : '';
    if (keySession !== sessionId) continue;
    if (!hostsMatch(hostKey, keyHost)) continue;
    const webContentsId = getWindowWebContentsId(win);
    const tracked = webContentsId != null ? targetRegistry?.get?.(webContentsId) : undefined;
    // Skip a mini-chat that has since switched to another session or cleared to a draft.
    if (tracked && tracked.sessionId !== sessionId) continue;
    const existing = liveById.get(win.id);
    if (existing) {
      if (!hostsMatch(hostKey, existing.hostKey)) continue;
      return existing;
    }
    return {
      window: win,
      webContentsId,
      sessionId: tracked?.sessionId || sessionId,
      directory: tracked?.directory || '',
      hostKey: keyHost,
      isMiniChat: true,
    };
  }
  return null;
};

/**
 * Select the single best live window for an OS notification click.
 *
 * Priority:
 *   1. Window or Mini Chat matching hostKey + sessionId
 *   2. Full (non-mini-chat) window matching hostKey + directory
 *   3. Main / last-active window matching hostKey
 *   4. Fallback to main / last-active / visible / first live window
 *
 * Returns `{ window, reason, emitSession }` or `null` when no live windows exist.
 * When falling back across mismatched hosts (`reason === 'fallback'`), `emitSession`
 * is `false` so a Host A session ID is never dispatched into a Host B renderer.
 */
export const selectNotificationTargetWindow = ({
  windows = [],
  targetRegistry = null,
  miniChatWindowsBySession = null,
  mainWindowId = null,
  lastFocusedWindowId = null,
  sessionId = '',
  directory = '',
  hostKey = '',
  platform = process.platform,
} = {}) => {
  const targetSessionId = trimBounded(sessionId);
  const targetDirectory = normalizeDirectoryKey(directory, platform);
  const targetHostKey = normalizeHostKey(hostKey);

  const live = [];
  const liveById = new Map();
  for (const win of windows) {
    if (!isWindowLive(win)) continue;
    const webContentsId = getWindowWebContentsId(win);
    const tracked = webContentsId != null ? targetRegistry?.get?.(webContentsId) : undefined;
    const item = {
      window: win,
      webContentsId,
      sessionId: tracked?.sessionId || '',
      directory: tracked?.directory || '',
      hostKey: getWindowHostKey(win, tracked),
      isMiniChat: tracked?.isMiniChat === true || win?.__ocMiniChat === true,
    };
    live.push(item);
    if (win.id != null) liveById.set(win.id, item);
  }

  // Also consider a live mini-chat window tracked only in miniChatWindowsBySession.
  const miniChatMatch = findMatchingMiniChat({
    miniChatWindowsBySession,
    hostKey: targetHostKey,
    sessionId: targetSessionId,
    liveById,
    targetRegistry,
  });

  if (live.length === 0 && !miniChatMatch) return null;

  // (1) Exact host + sessionId match.
  if (targetSessionId) {
    const sessionMatches = live.filter(
      (item) => hostsMatch(targetHostKey, item.hostKey) && item.sessionId === targetSessionId,
    );
    if (miniChatMatch && !sessionMatches.some((item) => item.window.id === miniChatMatch.window.id)) {
      sessionMatches.push(miniChatMatch);
    }
    const chosen = pickPreferred(sessionMatches, {
      lastFocusedWindowId,
      mainWindowId,
      preferMiniChat: true,
    });
    if (chosen) {
      return { window: chosen.window, reason: 'session', emitSession: true };
    }
  }

  // (2) Host + directory match. Mini chats only match by session: one showing
  // another session in this directory must not be switched away from it.
  if (targetDirectory) {
    const directoryMatches = live.filter(
      (item) => !item.isMiniChat
        && hostsMatch(targetHostKey, item.hostKey)
        && item.directory === targetDirectory,
    );
    const chosen = pickPreferred(directoryMatches, { lastFocusedWindowId, mainWindowId });
    if (chosen) {
      return { window: chosen.window, reason: 'directory', emitSession: true };
    }
  }

  // (3) Same-host main / last-active window.
  if (targetHostKey) {
    const hostMatches = live.filter((item) => hostsMatch(targetHostKey, item.hostKey));
    const chosen = pickPreferred(hostMatches, {
      lastFocusedWindowId,
      mainWindowId,
      preferNonMiniChat: true,
    });
    if (chosen) {
      return { window: chosen.window, reason: 'host', emitSession: true };
    }
  }

  // (4) Fallback when no window is connected to that host.
  const fallback = pickPreferred(live, {
    lastFocusedWindowId,
    mainWindowId,
    preferNonMiniChat: true,
  });
  if (!fallback) return null;

  const sameHost = !targetHostKey || fallback.hostKey === targetHostKey;
  return {
    window: fallback.window,
    reason: 'fallback',
    emitSession: sameHost,
  };
};
