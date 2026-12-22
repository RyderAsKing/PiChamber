import { piClient } from '@/lib/pi/client';
import type { PiSessionDetailResponse } from '@/lib/pi/protocol';
import { resolveCreateThinking } from '@/lib/pi/thinking';
import type { PiSessionId, PiThinkingLevel } from '@/lib/pi/types';
import { normalizePath } from '@/lib/pathNormalization';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { useConfigStore } from '@/stores/useConfigStore';
import {
  applyArchiveChange,
  applyTitleChange,
  recordFromSession,
  removeRecord,
  upsertRecord,
  type LiveSessionRecord,
  type PiSessionCatalogState,
} from '@/sync/pi-session-catalog';
import { clearRevertNavigation } from '@/sync/revert-navigation-store';
import { useSelectionStore } from '@/sync/selection-store';
import { removeSessionActivityTiming } from '@/sync/session-activity-timing';
import { cleanupPersistedSessionState } from '@/sync/session-deletion-cleanup';
import { removeSessionOrdering } from '@/sync/session-ordering';
import { withoutKey } from './core';
import type { SessionStoreModules } from './modules';
import { TOPIC_CHROME } from './types';

export interface CreateSessionOptions {
  directory?: string;
  model?: { providerId: string; modelId: string };
  thinking?: PiThinkingLevel;
  select?: boolean;
  /** The draft session to adopt (see `PiSessionCreateInput.draftSessionId`). */
  draftSessionId?: string;
}

/** A failed cleanup must not stop a deletion, which refuses the id either way. */
const bestEffort = (cleanup: () => void): void => {
  try {
    cleanup();
  } catch {
    // Only this session's leftovers stay.
  }
};

/** What a user does to a session as a whole: create, rename, archive, fork, delete. */
export class SessionChanges {
  /** Newest archive write per session; a late failure undoes only its own. */
  private readonly archiveWrites = new Map<PiSessionId, object>();

  constructor(private readonly store: Pick<SessionStoreModules, 'core' | 'tracks' | 'pendingInput' | 'transcripts'>) {}

  clear(): void {
    this.archiveWrites.clear();
  }

  async create(title: string | undefined, options: CreateSessionOptions): Promise<PiSessionId> {
    const { core } = this.store;
    const directory = options.directory || core.focusedDirectory();
    const { runtimeGeneration } = core;
    let { model, thinking } = options;
    const config = useConfigStore.getState();
    if (!model || (!thinking && !config.isInitialized)) {
      // A caller outside the composer needs the saved defaults. When they
      // cannot be read the creation fails, rather than starting on another model.
      const { pichamber } = await piClient.getSettings({ directory, runtimeKey: getRuntimeKey() });
      model ??= pichamber.defaultModel;
      thinking = resolveCreateThinking({
        thinking,
        model,
        defaultThinkingByModel: pichamber.defaultThinkingByModel,
        defaultThinking: pichamber.defaultThinking,
      });
    } else if (!thinking) {
      // The composer has read the same settings, so creation does not wait for them.
      thinking = resolveCreateThinking({
        model,
        defaultThinkingByModel: config.settingsDefaultThinkingByModel,
        defaultThinking: config.settingsDefaultThinking,
      });
    }
    const detail = await piClient.createSession({
      cwd: directory,
      ...(title ? { title } : {}),
      ...(model ? { model } : {}),
      ...(thinking ? { thinking } : {}),
      ...(options.draftSessionId ? { draftSessionId: options.draftSessionId } : {}),
    }, { directory, runtimeKey: getRuntimeKey() });
    if (runtimeGeneration === core.runtimeGeneration) await this.adopt(detail, options.select !== false);
    return detail.session.id;
  }

  /** Show a session this client just made: its row first, so it is listed before any event, then its transcript. */
  private async adopt(detail: PiSessionDetailResponse, select: boolean): Promise<void> {
    const { core, transcripts } = this.store;
    const { session } = detail;
    const { catalog } = core.state;
    core.commit({
      ...(select ? { selectedSessionId: session.id } : {}),
      catalog: upsertRecord(catalog, recordFromSession(session, catalog.byId.get(session.id))),
    });
    await transcripts.hydrate(session.id, { known: detail });
  }

  async rename(sessionId: PiSessionId, title: string): Promise<void> {
    const { core } = this.store;
    const isRuntimeCurrent = core.runtimeGuard();
    await piClient.renameSession({ sessionId, title }, core.scope());
    if (isRuntimeCurrent()) core.commit({ catalog: applyTitleChange(core.state.catalog, sessionId, title, Date.now()) });
  }

  async fork(sessionId: PiSessionId, messageId?: string): Promise<void> {
    const { core } = this.store;
    const originalTitle = core.state.catalog.byId.get(sessionId)?.title ?? '';
    const isRuntimeCurrent = core.runtimeGuard();
    const detail = await piClient.forkSession({ sessionId, ...(messageId ? { messageId } : {}) }, core.scope());
    if (!isRuntimeCurrent()) return;
    void this.adopt(detail, true);
    // A fork of a fork keeps the one mark it has.
    const title = detail.session.title?.trim() || originalTitle.trim() || 'Untitled';
    if (!title.includes('(Fork)')) void this.rename(detail.session.id, `${title} (Fork)`).catch(() => undefined);
  }

  /**
   * Archive or restore at once, before the server answers. A failed write puts
   * the previous value back, unless a newer one replaced it, and rethrows.
   */
  async archive(sessionId: PiSessionId, archived: boolean, directory?: string): Promise<void> {
    const { core } = this.store;
    const isRuntimeCurrent = core.runtimeGuard();
    const scope = core.scope(directory ?? core.directoryOf(sessionId));
    const row = core.state.catalog.byId.get(sessionId);
    const write = {};
    this.archiveWrites.set(sessionId, write);
    this.markArchived(sessionId, archived, archived ? Date.now() : undefined);
    try {
      await piClient.archiveSession({ sessionId, archived }, scope);
    } catch (error) {
      if (isRuntimeCurrent() && row && this.archiveWrites.get(sessionId) === write) this.restoreArchived(row);
      throw error;
    } finally {
      if (this.archiveWrites.get(sessionId) === write) this.archiveWrites.delete(sessionId);
    }
  }

  markArchived(sessionId: PiSessionId, archived: boolean, archivedAt?: number): void {
    const { core } = this.store;
    core.commit({ catalog: applyArchiveChange(core.state.catalog, sessionId, archived, archivedAt) });
  }

  restoreArchived({ id, archived, archivedAt }: LiveSessionRecord): void {
    this.markArchived(id, archived, archivedAt);
  }

  async remove(sessionId: PiSessionId, directory?: string): Promise<void> {
    const { core, transcripts } = this.store;
    const isRuntimeCurrent = core.runtimeGuard();
    const owner = directory ?? core.directoryOf(sessionId);
    await piClient.deleteSession({ sessionId, ignoreMissing: true }, core.scope(owner));
    if (!isRuntimeCurrent()) return;
    const selectedBefore = core.state.selectedSessionId;
    this.commitDeletion(sessionId, owner);
    const { selectedSessionId } = core.state;
    if (selectedSessionId && selectedSessionId !== selectedBefore) await transcripts.hydrate(selectedSessionId);
  }

  /**
   * The one place where a session is deleted, however this client learned of
   * it: an action here, an event, a refused read, or a list it is missing from.
   * The id is refused from then on, so nothing that started earlier brings it
   * back. A selected session hands over to the folder's most recent one.
   * Returns false when there was nothing left to delete.
   */
  commitDeletion(sessionId: PiSessionId, directory?: string): boolean {
    if (!sessionId) return false;
    const { core, tracks, pendingInput } = this.store;
    const { state } = core;
    const wasDeleted = core.isDeleted(sessionId);
    const forgottenId = core.markDeleted(sessionId);
    const owner = directory ?? core.directoryOf(sessionId) ?? state.reducer.bySession.get(sessionId)?.directory;
    if (owner && owner !== 'global') {
      bestEffort(() => cleanupPersistedSessionState({ runtimeKey: getRuntimeKey(), directory: owner, sessionId }));
    }
    // Kept by session id alone, so it goes even when the folder is unknown.
    bestEffort(() => useSelectionStore.getState().forgetSession(sessionId));
    removeSessionActivityTiming(sessionId);
    removeSessionOrdering(sessionId);
    clearRevertNavigation(sessionId);
    tracks.forget(sessionId);
    const isKnown = state.reducer.bySession.has(sessionId)
      || core.isHydrated(sessionId)
      || state.catalog.byId.has(sessionId)
      || state.sessionLoadErrorById.has(sessionId)
      || state.selectedSessionId === sessionId;
    if (wasDeleted && !isKnown) return false;
    const cleared = pendingInput.clearedFor([sessionId]);
    const catalog = removeRecord(state.catalog, sessionId);
    const hydratedSessionIds = new Set(state.hydratedSessionIds);
    hydratedSessionIds.delete(sessionId);
    core.commit({
      selectedSessionId: state.selectedSessionId === sessionId ? this.mostRecentInFocus(catalog) : state.selectedSessionId,
      hydratedSessionIds,
      reducer: {
        bySession: new Map(withoutKey(state.reducer.bySession, sessionId)),
        // Its position stays as long as the id is refused.
        lastSequence: new Map(forgottenId ? withoutKey(state.reducer.lastSequence, forgottenId) : state.reducer.lastSequence),
      },
      catalog,
      sessionLoadErrorById: withoutKey(state.sessionLoadErrorById, sessionId),
    }, [`session:${sessionId}`, TOPIC_CHROME]);
    pendingInput.notify(cleared);
    return true;
  }

  private mostRecentInFocus({ byId, byDirectory }: PiSessionCatalogState): PiSessionId | null {
    const { directory } = this.store.core.state;
    let recent: LiveSessionRecord | undefined;
    for (const id of byDirectory.get(normalizePath(directory) ?? '') ?? []) {
      const row = byId.get(id);
      if (row && !row.archived && (!recent || row.updatedAt > recent.updatedAt)) recent = row;
    }
    return recent?.id ?? null;
  }
}
