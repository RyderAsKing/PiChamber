import { getPiSessionStore } from '@/apps/pi-session-store';
import type { Session } from '@/lib/chat/types';
import { resolveDraftDefaultDirectory } from '@/sync/draft-default-directory';
import { liveSessionRecordToUiSession } from '@/sync/pi-session-catalog';
import type { NewSessionFields } from '@/sync/session-ui-types';
import { useInputStore } from '@/sync/input-store';
import { getRevertNavigation } from '@/sync/revert-navigation-store';

const store = () => getPiSessionStore();

/** Null when the server answered for a session that is no longer listed here. */
export async function createSession(fields: NewSessionFields = {}): Promise<Session | null> {
  const { title, directory, ...rest } = fields;
  const newId = await store().create(title, {
    ...rest,
    directory: directory ?? resolveDraftDefaultDirectory(store().getState().directory),
  });
  // After a server switch the new session is not listed here. Falling back to
  // the selected session would send the draft's message to that one instead.
  const created = store().getState().catalog.byId.get(newId);
  return created ? liveSessionRecordToUiSession(created) : null;
}

/** Loads the session the chat shows, selecting it first when the store shows another. */
export async function showSession(sessionId: string): Promise<void> {
  if (store().getState().selectedSessionId === sessionId) await store().ensureHydrated(sessionId);
  else await store().select(sessionId);
}

export async function deleteSession(id: string): Promise<boolean> {
  await store().remove(id);
  return true;
}

export async function deleteSessions(ids: string[]): Promise<{ deletedIds: string[]; failedIds: string[] }> {
  const deletedIds: string[] = [];
  const failedIds: string[] = [];
  for (const id of ids) {
    try {
      await store().remove(id);
      deletedIds.push(id);
    } catch {
      failedIds.push(id);
    }
  }
  return { deletedIds, failedIds };
}

export async function archiveSession(id: string): Promise<boolean> {
  try {
    await store().archive(id, true);
    return true;
  } catch {
    return false;
  }
}

/**
 * Archives or unarchives every id at once (each row changes optimistically
 * when its call starts; the server serializes the writes) and reports each
 * failure, so one failed session does not hide the rest.
 */
const setArchivedMany = async (ids: string[], archived: boolean): Promise<{ done: string[]; failed: string[] }> => {
  const results = await Promise.allSettled(ids.map((id) => store().archive(id, archived)));
  const done: string[] = [];
  const failed: string[] = [];
  results.forEach((result, index) => (result.status === 'fulfilled' ? done : failed).push(ids[index]!));
  return { done, failed };
};

export async function archiveSessions(ids: string[]): Promise<{ archivedIds: string[]; failedIds: string[] }> {
  const { done, failed } = await setArchivedMany(ids, true);
  return { archivedIds: done, failedIds: failed };
}

export async function unarchiveSession(id: string): Promise<boolean> {
  try {
    await store().archive(id, false);
    return true;
  } catch {
    return false;
  }
}

export async function unarchiveSessions(ids: string[]): Promise<{ restoredIds: string[]; failedIds: string[] }> {
  const { done, failed } = await setArchivedMany(ids, false);
  return { restoredIds: done, failedIds: failed };
}

export async function updateSessionTitle(sessionId: string, title: string): Promise<void> {
  await store().rename(sessionId, title);
}

export async function revertToMessage(sessionId: string, messageId: string): Promise<void> {
  const detail = await store().navigate(sessionId, messageId) as unknown as { navigation?: { editorText?: string } } | undefined;
  const editorText = detail?.navigation?.editorText;
  if (typeof editorText === 'string' && editorText.length > 0) {
    try {
      useInputStore.getState().setPendingRevertText(editorText);
    } catch {
      // ignore: input store may be unavailable during hydration
    }
  }
}

export async function restoreRevertedMessage(sessionId: string, messageId: string): Promise<void> {
  if (!getRevertNavigation(sessionId)) throw new Error('No reverted conversation is available to restore.');
  await store().navigate(sessionId, messageId);
}

export async function unrevertSession(sessionId: string): Promise<void> {
  const target = getRevertNavigation(sessionId)?.previousLeafId;
  if (!target) throw new Error('No reverted conversation is available to restore.');
  await store().navigate(sessionId, target);
}

export async function forkFromMessage(sessionId: string, messageId?: string): Promise<void> {
  await store().fork(sessionId, messageId);
}

export async function waitForConnectionOrThrow(): Promise<void> {
  const snapshot = store().getState();
  if (snapshot.connection === 'ready') return;
  throw snapshot.error ?? new Error('Pi runtime is unavailable');
}

export async function compactSession(sessionId: string, customInstructions?: string): Promise<void> {
  await store().compact(sessionId, customInstructions);
}

export async function abortShellCommand(sessionId: string): Promise<void> {
  await store().abortBash(sessionId);
}

export function abortCurrentOperation(sessionId?: string): void {
  if (sessionId) void store().abort(sessionId);
}
