import { create } from 'zustand';
import { getRegisteredRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import { useUIStore } from '@/stores/useUIStore';

/** A turn that ended in a session other than the open one. */
export type TurnNotice = {
  type: 'turn-complete' | 'error';
  session: string;
  directory?: string;
  time: number;
};

const MAX_NOTICES = 500;

type NotificationStore = {
  /** Newest last. */
  list: TurnNotice[];
  /** 1 for a session with an ended turn nobody has looked at yet; later turns do not add to it. */
  unseenCount: Record<string, number>;
};

export const useNotificationStore = create<NotificationStore>(() => ({ list: [], unseenCount: {} }));

export function markSessionViewed(sessionId: string): void {
  const { unseenCount } = useNotificationStore.getState();
  if (!unseenCount[sessionId]) return;
  const next = { ...unseenCount };
  delete next[sessionId];
  useNotificationStore.setState({ unseenCount: next });
}

export function notifySessionTurnComplete(session: string, directory: string | undefined, type: TurnNotice['type']): void {
  const { list, unseenCount } = useNotificationStore.getState();
  if (unseenCount[session]) return;
  useNotificationStore.setState({
    list: [...list, { type, session, directory, time: Date.now() }].slice(-MAX_NOTICES),
    unseenCount: { ...unseenCount, [session]: 1 },
  });
}

export function useSessionUnseenCount(sessionId: string): number {
  return useNotificationStore((state) => state.unseenCount[sessionId] ?? 0);
}

/** Shows an OS notification when the settings ask for this kind. Its body is the session title, never what was said. */
const notify = (
  kind: 'completion' | 'error' | 'input',
  session: { sessionId: string; directory?: string; title?: string },
  text: { title: string; fallbackBody: string; tag: string },
): void => {
  const settings = useUIStore.getState();
  const isKindEnabled = {
    completion: settings.notifyOnCompletion,
    error: settings.notifyOnError,
    input: settings.notifyOnInputNeeded !== false,
  }[kind];
  if (!settings.nativeNotificationsEnabled || !isKindEnabled) return;
  void getRegisteredRuntimeAPIs()?.notifications?.notify({
    title: text.title,
    body: session.title?.trim() || text.fallbackBody,
    tag: text.tag,
    kind,
    sessionId: session.sessionId,
    directory: session.directory,
    requireHidden: settings.notificationMode !== 'always',
  });
};

export function dispatchSessionNotification({ kind, sequence, ...session }: {
  sessionId: string;
  directory?: string;
  sequence: number;
  title?: string;
  kind: 'completion' | 'error';
}): void {
  notify(kind, session, {
    title: kind === 'error' ? 'Work failed' : 'Work completed',
    fallbackBody: 'Open PiChamber to review the session.',
    tag: `pichamber:${kind}:${session.sessionId}:${sequence}`,
  });
}

/**
 * The tag of one wait for an answer. `since` keeps the 5 s transport dedupe from swallowing the next wait, and closing
 * the notification needs the same tag.
 */
export const inputNeededNotificationTag = (sessionId: string, since: number): string =>
  `pichamber:input:${sessionId}:${since}`;

export function dispatchInputNeededNotification({ kind, since, ...session }: {
  sessionId: string;
  directory?: string;
  since: number;
  kind: 'input' | 'approval';
  title?: string;
}): void {
  notify('input', session, {
    title: kind === 'approval' ? 'Approval needed' : 'Input needed',
    fallbackBody: 'Open PiChamber to answer.',
    tag: inputNeededNotificationTag(session.sessionId, since),
  });
}
