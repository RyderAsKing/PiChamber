/* eslint-disable react-refresh/only-export-components */
import React from 'react';

import { getPiSessionStore, subscribePendingInputTransitions } from '@/apps/pi-session-store';
import { toast } from '@/components/ui';
import { getRegisteredRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import { isDesktopShell } from '@/lib/desktop';
import { reportDesktopWindowSession } from '@/lib/desktopNative';
import { isCapacitorApp } from '@/lib/platform';
import { getSessionDisplayTitle } from '@/lib/chat/sessionTitle';
import { toClientTimestamp } from '@/lib/pi/server-clock';
import { getRuntimeApiBaseUrl, getRuntimeKey, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { useUIStore } from '@/stores/useUIStore';
import { dispatchInputNeededNotification, inputNeededNotificationTag } from '@/sync/notification-store';
import { liveSessionRecordToUiSession, selectSessionsNeedingInput } from '@/sync/pi-session-catalog';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import { useSessionsNeedingInput } from '@/sync/sync-context';
import { useSessionUIStore } from '@/sync/session-ui-store';
import type { PiPendingInputSummary } from '@/lib/pi/protocol';
import { TOPIC_CATALOG } from '@/sync/pi-session-store-types';

/**
 * Needs-input alerts and attention badges.
 *
 * A daemon `session.input` transition (`opened`) surfaces a shared warning
 * toast, plus a local OS notification when the app is hidden/unfocused (or
 * the user asked to always be notified). Only the fixed title plus the
 * session title are ever sent — never dialog titles, fields, or notice
 * text. `cleared` (and opening the session) dismisses both surfaces.
 *
 * Mounted once in the full app shell (`App.tsx`) and in `MobileApp.tsx`;
 * never in `ElectronMiniChatApp` (it would duplicate alerts). On native
 * Capacitor the notifications API is a deliberate no-op, so only toasts
 * happen there.
 */

const toastId = (sessionId: string): string => `pending-input:${sessionId}`;

/** A request older than this is a replay after a reconnect, not news. */
const MAX_ALERT_AGE_MS = 10 * 60 * 1000;

/** The alerts up for one session. */
interface RaisedAlert {
  directory: string;
  pending: PiPendingInputSummary;
  /** The session title the toast shows. */
  label: string;
  /** False once the user closed the toast; the notification may still be up. */
  toastOpen: boolean;
  /** Tag of the operating system's notification, when one was sent. */
  tag?: string;
}

const sessionLabel = (sessionId: string): string => {
  const record = getPiSessionStore().getState().catalog.byId.get(sessionId);
  return record ? getSessionDisplayTitle(liveSessionRecordToUiSession(record), 'Untitled session') : 'Untitled session';
};

/**
 * Which alerts a new request gets. None for the session on screen, where the
 * dock shows it; a toast in a focused app; a notification too when the app is
 * out of sight or the user asked for one always.
 */
const alertsFor = (sessionId: string, pending: PiPendingInputSummary, serverNow?: number) => {
  const now = Date.now();
  // `since` is server time. Without the event's own server clock a client
  // that runs behind gives a negative age, which is still a fresh request.
  const age = now - (toClientTimestamp(pending.since, serverNow, now) ?? pending.since);
  const isCurrent = useSessionUIStore.getState().currentSessionId === sessionId;
  const inFront = document.visibilityState === 'visible' && document.hasFocus();
  const toastWanted = age <= MAX_ALERT_AGE_MS && !(isCurrent && inFront);
  return {
    toastWanted,
    notifyWanted: toastWanted && (!inFront || (useUIStore.getState().notificationMode === 'always' && !isCurrent)),
  };
};

const navigateToSession = (sessionId: string, directory: string | null): void => {
  void useSessionUIStore.getState().setCurrentSession(sessionId, directory);
};

export const NeedsInputAlerts: React.FC = () => {
  const currentSessionId = useSessionUIStore((state) => state.currentSessionId);
  const alerts = React.useRef(new Map<string, RaisedAlert>()).current;

  const dismiss = React.useCallback((sessionId: string) => {
    const alert = alerts.get(sessionId);
    if (!alert) return;
    alerts.delete(sessionId);
    toast.dismiss(toastId(sessionId));
    if (alert.tag) void getRegisteredRuntimeAPIs()?.notifications?.close?.(alert.tag).catch(() => undefined);
  }, [alerts]);

  /** Shows the toast, or updates the one already up: it keeps its id. */
  const showToast = React.useCallback((sessionId: string, alert: RaisedAlert) => {
    const onClosed = () => { alert.toastOpen = false; };
    toast.warning(alert.pending.kind === 'approval' ? 'Approval needed' : 'Input needed', {
      id: toastId(sessionId),
      description: alert.label,
      duration: Infinity,
      onDismiss: onClosed,
      onAutoClose: onClosed,
      action: { label: 'Open session', onClick: () => navigateToSession(sessionId, alert.directory || null) },
    });
  }, []);

  // Only live events announce a request; lists and snapshots never do.
  React.useEffect(() => subscribePendingInputTransitions(({ type, sessionId, directory, pending, serverNow }) => {
    dismiss(sessionId);
    if (type === 'cleared' || !pending) return;
    const { toastWanted, notifyWanted } = alertsFor(sessionId, pending, serverNow);
    if (!toastWanted) return;
    const alert: RaisedAlert = { directory, pending, label: sessionLabel(sessionId), toastOpen: true };
    alerts.set(sessionId, alert);
    showToast(sessionId, alert);
    if (!notifyWanted) return;
    alert.tag = inputNeededNotificationTag(sessionId, pending.since);
    dispatchInputNeededNotification({ sessionId, directory, since: pending.since, kind: pending.kind, title: alert.label });
  }), [alerts, dismiss, showToast]);

  // The catalog can learn from a list or snapshot that a request was
  // answered, and a session first heard of from its request gets its title
  // later. Only a known `null` clears: an absent row or an unknown state
  // says nothing about the request.
  React.useEffect(() => getPiSessionStore().subscribe(() => {
    for (const [sessionId, alert] of alerts) {
      if (getPiSessionStore().getState().catalog.byId.get(sessionId)?.pendingInput === null) {
        dismiss(sessionId);
        continue;
      }
      const label = sessionLabel(sessionId);
      if (!alert.toastOpen || label === alert.label) continue;
      alert.label = label;
      showToast(sessionId, alert);
    }
  }, TOPIC_CATALOG), [alerts, dismiss, showToast]);

  // An open session shows its request itself.
  React.useEffect(() => {
    if (currentSessionId) dismiss(currentSessionId);
  }, [currentSessionId, dismiss]);

  // Alerts belong to the server they came from.
  React.useEffect(() => {
    const dismissAll = () => [...alerts.keys()].forEach(dismiss);
    const unsubscribe = subscribeRuntimeEndpointChanged(dismissAll);
    return () => {
      unsubscribe();
      dismissAll();
    };
  }, [alerts, dismiss]);

  return null;
};

/**
 * Drives the attention badge surfaces from the needing-input count:
 * the runtime badge (`NotificationsAPI.setAttentionCount` — web app badge,
 * Electron dock badge) and, for non-desktop browsers, the `(N)` document
 * title prefix. Electron's dock badge covers the desktop case and native
 * Capacitor has no badge surface, so the title prefix skips both.
 *
 * Mount alongside `NeedsInputAlerts` in the full app and `MobileApp`.
 */
export const NeedsInputBadge: React.FC = () => {
  const needing = useSessionsNeedingInput();
  const count = needing.length;
  const dockBadgeEnabled = useUIStore((state) => state.dockBadgeEnabled);

  React.useEffect(() => {
    // The dock-badge setting gates the desktop surface (send 0 when
    // disabled); other runtimes always reflect the true count.
    const effective = isDesktopShell() && !dockBadgeEnabled ? 0 : count;
    try {
      getRegisteredRuntimeAPIs()?.notifications?.setAttentionCount?.(effective);
    } catch {
      // Badge APIs are best-effort; never break the app.
    }
  }, [count, dockBadgeEnabled]);

  // Reset only on unmount so count changes do not flash the badge to 0.
  React.useEffect(() => () => {
    try {
      getRegisteredRuntimeAPIs()?.notifications?.setAttentionCount?.(0);
    } catch {
      // Best-effort reset so the badge does not stick after unmount.
    }
  }, []);

  return null;
};

/** Document-title `(N)` prefix for non-desktop browser runtimes. */
export const useNeedsInputTitlePrefix = (): string => {
  const count = usePiSessionSnapshot(
    (state) => selectSessionsNeedingInput(state.catalog).length,
    Object.is,
    'catalog',
  );
  if (count <= 0) return '';
  if (isDesktopShell() || isCapacitorApp()) return '';
  return `(${count}) `;
};

/**
 * Full-app bridge for `pichamber:open-session` (emitted to the matching window
 * by Electron on notification click, and dispatched by web page-notification
 * clicks). Also reports the active session, directory, and runtime host to
 * Electron so multi-window notification clicks target this window accurately.
 * Mount once in the main app shell.
 */
export const NotificationOpenSessionBridge: React.FC = () => {
  const currentSessionId = useSessionUIStore((state) => state.currentSessionId);
  const currentSessionDirectory = useSessionUIStore((state) => state.currentSessionDirectory);
  const draftDirectory = useSessionUIStore((state) => state.newSessionDraft.directoryOverride ?? null);

  React.useEffect(() => {
    const onOpenSession = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string; directory?: string }>).detail;
      const sessionId = typeof detail?.sessionId === 'string' ? detail.sessionId.trim() : '';
      if (!sessionId) return;
      const directory = typeof detail?.directory === 'string' && detail.directory.trim().length > 0
        ? detail.directory.trim()
        : null;
      navigateToSession(sessionId, directory);
    };
    window.addEventListener('pichamber:open-session', onOpenSession);
    return () => window.removeEventListener('pichamber:open-session', onOpenSession);
  }, []);

  React.useEffect(() => {
    if (!isDesktopShell()) return;
    const sendReport = () => {
      const hostKey = getRuntimeApiBaseUrl() || getRuntimeKey();
      void reportDesktopWindowSession({
        sessionId: currentSessionId,
        directory: currentSessionId ? currentSessionDirectory : draftDirectory,
        hostKey,
      });
    };
    sendReport();
    return subscribeRuntimeEndpointChanged(sendReport);
  }, [currentSessionId, currentSessionDirectory, draftDirectory]);

  return null;
};
