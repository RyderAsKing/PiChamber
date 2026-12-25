import type { Session } from '@/lib/chat/types';

import { resolveGlobalSessionDirectory } from '@/lib/chat/sessionDirectory';
import { getPiSessionStore } from '@/apps/pi-session-store';
import { liveSessionRecordToUiSession } from '@/sync/pi-session-catalog';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { resolveProjectForSessionDirectory } from '@/lib/projectResolution';
import { useSessionPinnedStore } from '@/stores/useSessionPinnedStore';
import { useNotificationStore } from '@/sync/notification-store';
import { createSessionLifecycleComparator, useSessionOrderingStore } from '@/sync/session-ordering';
import { getRuntimeKey } from '@/lib/runtime-switch';

/**
 * What the iOS widgets show. They cannot see the web view, so the native shell
 * asks for this when the app comes and goes and hands it on
 * (SceneDelegate.writeWidgetSnapshot).
 */

interface MobileWidgetSession {
  id: string;
  title: string;
  unread: boolean;
  /** The project's name, else the folder's. */
  project: string;
}

interface MobileWidgetSnapshot {
  /** Runtime instance that owns all session IDs and paths in this snapshot. */
  runtimeKey: string;
  /** Count of sessions needing attention — same signal that drives the app-icon badge. */
  attentionCount: number;
  /** Top-level sessions in the app's shared lifecycle order (capped for the medium widget). */
  recentSessions: MobileWidgetSession[];
}

const RECENT_LIMIT = 6;

const basename = (path: string): string => path.split('/').filter(Boolean).pop() ?? path;

export const buildMobileWidgetSnapshot = (): MobileWidgetSnapshot => {
  const { projects } = useProjectsStore.getState();
  const { homeDirectory } = useDirectoryStore.getState();
  const { unseenCount } = useNotificationStore.getState();
  const isUnread = (session: Session) => (unseenCount[session.id] ?? 0) > 0;
  const projectLabel = (session: Session): string => {
    const directory = resolveGlobalSessionDirectory(session);
    if (!directory) return '';
    const project = resolveProjectForSessionDirectory(projects, directory, null, homeDirectory);
    return project?.label?.trim() || basename(project?.path ?? directory);
  };

  // The native side cannot wait, so this reads what the catalog holds now.
  const sessions = [...getPiSessionStore().getState().catalog.byId.values()]
    .filter((record) => !record.archived)
    .map(liveSessionRecordToUiSession);
  const byAppOrder = createSessionLifecycleComparator(
    useSessionPinnedStore.getState().ids,
    useSessionOrderingStore.getState().rankById,
    (session: Session) => session,
  );
  return {
    runtimeKey: getRuntimeKey(),
    attentionCount: sessions.filter(isUnread).length,
    recentSessions: sessions
      .filter((session) => !session.parentID)
      .sort(byAppOrder)
      .slice(0, RECENT_LIMIT)
      .map((session) => ({ id: session.id, title: session.title ?? '', unread: isUnread(session), project: projectLabel(session) })),
  };
};

/**
 * The native side runs `window.__PICHAMBER_WIDGET_SNAPSHOT__()`, which must
 * return a string. On null it keeps the snapshot it has.
 */
export const installMobileWidgetSnapshotBridge = (): void => {
  Object.assign(window, {
    __PICHAMBER_WIDGET_SNAPSHOT__: () => {
      try {
        return JSON.stringify(buildMobileWidgetSnapshot());
      } catch {
        return null;
      }
    },
  });
};
