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

export const createWindowTargetRegistry = ({ platform = process.platform } = {}) => {
  // webContentsId -> { sessionId, directory, hostKey, isMiniChat }
  const byWebContentsId = new Map();
  return {
    set: (webContentsId, { sessionId, directory, hostKey, isMiniChat }) => {
      byWebContentsId.set(webContentsId, {
        sessionId: trimBounded(sessionId),
        directory: normalizeDirectoryKey(directory, platform),
        hostKey: normalizeHostKey(hostKey),
        isMiniChat: isMiniChat === true,
      });
    },
    get: (webContentsId) => byWebContentsId.get(webContentsId),
    remove: (webContentsId) => byWebContentsId.delete(webContentsId),
  };
};

/** Session a Mini Chat was opened for, from its `<host>\n<session>` key. */
const openedMiniChatSession = (miniChatWindowsBySession, window) => {
  for (const [key, miniChat] of miniChatWindowsBySession) {
    if (miniChat === window) return key.slice(key.indexOf('\n') + 1);
  }
  return '';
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
  targetRegistry = createWindowTargetRegistry(),
  miniChatWindowsBySession = new Map(),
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

  const live = windows.filter((window) => !window.isDestroyed()).map((window) => {
    const tracked = targetRegistry.get(window.webContents.id);
    const runtime = window.__ocRuntimeConfig;
    return {
      window,
      // What the page reported wins: a Mini Chat can move on to another session.
      sessionId: tracked ? tracked.sessionId : openedMiniChatSession(miniChatWindowsBySession, window),
      directory: tracked?.directory || '',
      hostKey: tracked?.hostKey || normalizeHostKey(runtime?.relayHostId) || normalizeHostKey(runtime?.apiBaseUrl),
      isMiniChat: tracked?.isMiniChat || window.__ocMiniChat === true,
    };
  });
  const onHost = live.filter((item) => !targetHostKey || item.hostKey === targetHostKey);

  /** The last-active, main, visible or first candidate, from the preferred ones if any. */
  const pick = (candidates, isPreferred) => {
    const preferred = candidates.filter(isPreferred);
    const pool = preferred.length > 0 ? preferred : candidates;
    return pool.find((item) => item.window.id === lastFocusedWindowId)
      || pool.find((item) => item.window.id === mainWindowId)
      || pool.find((item) => item.window.isVisible())
      || pool[0];
  };
  const isFullWindow = (item) => !item.isMiniChat;

  const tiers = [
    ['session', () => targetSessionId && pick(
      onHost.filter((item) => item.sessionId === targetSessionId),
      (item) => item.isMiniChat,
    )],
    // Mini Chats only match by session: one showing another session in this
    // directory must not be switched away from it.
    ['directory', () => targetDirectory && pick(
      onHost.filter((item) => isFullWindow(item) && item.directory === targetDirectory),
      isFullWindow,
    )],
    ['host', () => targetHostKey && pick(onHost, isFullWindow)],
    ['fallback', () => pick(live, isFullWindow)],
  ];
  for (const [reason, choose] of tiers) {
    const chosen = choose();
    if (chosen) return { window: chosen.window, reason, emitSession: onHost.includes(chosen) };
  }
  return null;
};
