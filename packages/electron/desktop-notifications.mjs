// OS notifications and the dock badge, and which window each belongs to.

import { app, BrowserWindow, Notification } from 'electron';

import { isMac, liveMainWindow, state } from './desktop-context.mjs';
import { createDockBadgeAggregator, originOfUrl } from './dock-badge.mjs';
import { text } from './host-records.mjs';
import { createNotificationTagRegistry, isCloseableInputNotification } from './notification-tags.mjs';
import {
  createWindowTargetRegistry,
  normalizeHostKey,
  selectNotificationTargetWindow,
} from './notification-window-routing.mjs';
import { emitToWindow, showWindow } from './window-utils.mjs';

const DEDUPE_TTL_MS = 5000;

// The `{ sessionId, directory, hostKey, isMiniChat }` each window shows, by
// webContents id, so a notification click focuses the matching window.
const windowTargets = createWindowTargetRegistry();
// Per-sender dock-badge counts: last-writer-wins would let an idle window
// hide another window's count.
const dockBadge = createDockBadgeAggregator();
// Live notifications by tag, so `desktop_notification_close` can dismiss one.
const notificationTags = createNotificationTagRegistry();
// Keep references to live notifications so they aren't garbage-collected
// before the OS fires click/close. On macOS, losing the JS reference causes
// click events to silently stop firing after ~1 min.
// See https://blog.bloomca.me/2025/02/22/electron-mac-notifications
const activeNotifications = new Set();
const recentClaims = new Map();
const trackedSenders = new WeakSet();

/** Forget a page's window target and badge count once it is gone. */
const trackSender = (contents) => {
  if (trackedSenders.has(contents)) return;
  trackedSenders.add(contents);
  const { id } = contents;
  contents.once('destroyed', () => {
    windowTargets.remove(id);
    app.setBadgeCount(dockBadge.remove(id));
  });
};

/** Host a page works on: the runtime its window was given, else its own origin. */
const windowHostKey = (contents, isLocal) => {
  const runtime = BrowserWindow.fromWebContents(contents)?.__ocRuntimeConfig;
  return normalizeHostKey(runtime?.relayHostId || runtime?.apiBaseUrl)
    || normalizeHostKey(isLocal ? state.localUrl : originOfUrl(contents.getURL()));
};

export const setWindowTarget = (contents, { sessionId, directory, hostKey, isMiniChat, isLocal }) => {
  trackSender(contents);
  windowTargets.set(contents.id, {
    sessionId,
    directory,
    hostKey: (isLocal && normalizeHostKey(hostKey)) || windowHostKey(contents, isLocal),
    isMiniChat,
  });
};

export const notificationHostKey = (contents) => (
  windowTargets.get(contents.id)?.hostKey || windowHostKey(contents, true)
);

/** Badge count of sessions needing input: the max per origin, summed over origins. */
export const setDockBadge = (contents, count) => {
  trackSender(contents);
  app.setBadgeCount(dockBadge.set(contents.id, originOfUrl(contents.getURL()), count));
};

export const isAnyWindowFocused = () => Boolean(BrowserWindow.getFocusedWindow());

/** Every window and the server may report the same event; show it once. */
const claimNotification = (payload) => {
  const key = text(payload.tag)
    || [payload.sessionId, payload.kind, payload.title, payload.body].map(text).filter(Boolean).join('|');
  if (!key) return true;
  const now = Date.now();
  for (const [claimKey, claimedAt] of recentClaims) {
    if (now - claimedAt >= DEDUPE_TTL_MS) recentClaims.delete(claimKey);
  }
  if (recentClaims.has(key)) return false;
  recentClaims.set(key, now);
  return true;
};

/** Bring back the main window, else a visible one, else any. */
export const focusForegroundWindow = () => {
  const windows = BrowserWindow.getAllWindows();
  showWindow(liveMainWindow() || windows.find((window) => window.isVisible()) || windows[0]);
};

const openNotificationTarget = ({ sessionId, directory, hostKey }) => {
  const selection = selectNotificationTargetWindow({
    windows: BrowserWindow.getAllWindows(),
    targetRegistry: windowTargets,
    miniChatWindowsBySession: state.miniChatWindowsBySession,
    mainWindowId: liveMainWindow()?.id ?? null,
    lastFocusedWindowId: state.lastFocusedWindowId,
    sessionId,
    directory,
    hostKey,
  });
  if (!selection) return;
  showWindow(selection.window);
  if (sessionId && selection.emitSession) {
    emitToWindow(selection.window, 'pichamber:open-session', { sessionId, directory: directory || null });
  }
};

export const showDesktopNotification = (input, { hostKey }) => {
  // The UI wraps the notification in `payload`; the server passes it flat.
  const payload = { ...input, ...input?.payload };
  if ((payload.requireHidden ?? payload.require_hidden) && isAnyWindowFocused()) return;
  if (!Notification.isSupported() || !claimNotification(payload)) return;

  const target = {
    sessionId: text(payload.sessionId),
    directory: text(payload.directory),
    hostKey: normalizeHostKey(hostKey || payload.hostKey),
  };
  const notification = new Notification({
    title: text(payload.title) || 'PiChamber',
    body: typeof payload.body === 'string' ? payload.body : '',
    silent: false,
    ...(isMac ? { sound: 'Glass' } : {}),
  });

  activeNotifications.add(notification);
  // Only needs-input notifications are tracked for programmatic close.
  // Completion/error notifications carry unique tags; tracking them would
  // evict (and force-close) the oldest still-unread notification.
  const tag = isCloseableInputNotification(payload.tag, payload.kind) ? text(payload.tag) : '';
  if (tag) notificationTags.set(tag, notification);
  const release = () => {
    activeNotifications.delete(notification);
    if (tag) notificationTags.release(tag, notification);
  };
  notification.on('click', () => {
    openNotificationTarget(target);
    release();
  });
  notification.on('close', release);
  notification.on('failed', release);
  notification.show();
};

export const closeDesktopNotification = (tag) => {
  notificationTags.take(tag)?.close();
};
