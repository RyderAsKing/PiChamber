import React from 'react';
import type { PiSessionShelfEntry } from '@/lib/pi/protocol';
import { getPiSessionStore } from '@/apps/pi-session-store';
import { normalizePath } from '@/lib/pathNormalization';
import { loadSessionCatalog } from '@/sync/session-catalog-access';
import type { LiveSessionRecord } from '@/sync/pi-session-catalog';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { isAutoArchiveCandidate } from '@/lib/sessionShelf';
import { useUIStore } from '@/stores/useUIStore';
import { isSessionPinned, useSessionPinnedStore } from '@/stores/useSessionPinnedStore';
import { useSessionShelfStore } from '@/stores/useSessionShelfStore';

/**
 * Automatic session cleanup, first archiving and then deleting:
 *
 * - Archive takes sessions idle longer than `sessionAutoArchiveAfterDays`,
 *   except those `isAutoArchiveCandidate` keeps.
 * - Delete takes sessions archived longer ago than
 *   `sessionAutoDeleteAfterDays`, never one that is not archived or whose
 *   archive time is unknown.
 *
 * A setting of 0 turns its part off. Several clients may run at once:
 * archiving twice does no harm, and every write is checked again first.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const AUTO_RUN_INTERVAL_MS = 60 * 60 * 1000;
// The first automatic run waits a moment after cleanup turns on, so typing a
// number into the setting (3, then 30) does not act on the partial value.
const AUTO_RUN_DELAY_MS = 10_000;

type Outcome = {
  completedIds: string[];
  /** Not written: its folder could not be read, the write failed, or it changed before its turn. */
  failedIds: string[];
};

type CleanupResult = {
  archive: Outcome;
  delete: Outcome;
  /** `partial`: something could not be read or written. `stale`: another server was opened meanwhile. */
  skippedReason?: 'running' | 'disabled' | 'partial' | 'stale';
};

type Rules = {
  archiveDays: number;
  deleteDays: number;
  currentSessionId: string | null;
  pinnedIds: Set<string>;
  /** Null until this server's shelf was read: any session may be snoozed. */
  shelf: Readonly<Record<string, PiSessionShelfEntry>> | null;
  now: number;
};

type IsCandidate = (record: LiveSessionRecord, rules: Rules) => boolean;

const shouldArchive: IsCandidate = (record, rules) =>
  !record.archived && rules.shelf !== null && isAutoArchiveCandidate({
    entry: rules.shelf[record.id],
    pinned: isSessionPinned(rules.pinnedIds, record.directory, record.id),
    working: record.lifecycle === 'busy' || record.lifecycle === 'retry',
    needsInput: record.pendingInput != null,
    updatedAt: record.updatedAt,
    now: rules.now,
    open: record.id === rules.currentSessionId,
  }, rules.archiveDays);

const shouldDelete: IsCandidate = (record, rules) =>
  rules.deleteDays > 0
  && record.archived
  && record.id !== rules.currentSessionId
  && Boolean(record.archivedAt)
  && record.archivedAt! < rules.now - rules.deleteDays * DAY_MS;

type ShelfState = ReturnType<typeof useSessionShelfStore.getState>;
const readShelf = (state: ShelfState) =>
  (state.status === 'ready' && state.runtimeKey === getRuntimeKey() ? state.entries : null);

const readRules = (now: number): Rules => {
  const { sessionAutoArchiveAfterDays, sessionAutoDeleteAfterDays } = useUIStore.getState();
  return {
    archiveDays: sessionAutoArchiveAfterDays,
    deleteDays: sessionAutoDeleteAfterDays,
    currentSessionId: useSessionUIStore.getState().currentSessionId,
    pinnedIds: useSessionPinnedStore.getState().ids,
    shelf: readShelf(useSessionShelfStore.getState()),
    now,
  };
};

/**
 * Writes the candidates one at a time. Each is checked again just before, so
 * one that was opened, pinned or unarchived meanwhile is left alone, and only
 * where its folder was read, so an old copy of a session never decides.
 */
const cleanUp = async (
  isCandidate: IsCandidate,
  write: (id: string, directory: string) => Promise<unknown>,
  now: number,
  isSameServer: () => boolean,
): Promise<Outcome> => {
  const readCatalog = () => getPiSessionStore().getState().catalog;
  const outcome: Outcome = { completedIds: [], failedIds: [] };
  // The catalog is another server's by now.
  if (!isSameServer()) return outcome;
  const firstRules = readRules(now);
  const candidates = [...readCatalog().byId.values()].filter((record) => isCandidate(record, firstRules));

  for (const { id } of candidates) {
    let isDone = false;
    if (isSameServer()) {
      const catalog = readCatalog();
      const record = catalog.byId.get(id);
      const directory = normalizePath(record?.directory);
      if (record && directory && catalog.listStatusByDirectory.get(directory) === 'ready' && isCandidate(record, readRules(now))) {
        isDone = await write(id, directory).then(isSameServer, () => false);
      }
    }
    (isDone ? outcome.completedIds : outcome.failedIds).push(id);
  }
  return outcome;
};

let isCleaning = false;

/** One run of both parts. Never rejects. */
export const runSessionAutoCleanupNow = async ({ now = Date.now() }: { now?: number } = {}): Promise<CleanupResult> => {
  const nothing = (skippedReason: CleanupResult['skippedReason']): CleanupResult => ({
    archive: { completedIds: [], failedIds: [] },
    delete: { completedIds: [], failedIds: [] },
    skippedReason,
  });
  if (isCleaning) return nothing('running');
  const { archiveDays, deleteDays } = readRules(now);
  if (!(archiveDays > 0) && !(deleteDays > 0)) return nothing('disabled');

  const store = getPiSessionStore();
  const runtimeKey = getRuntimeKey();
  const generation = store.getRuntimeGeneration();
  const isSameServer = () => getRuntimeKey() === runtimeKey && store.getRuntimeGeneration() === generation;

  isCleaning = true;
  try {
    const [{ readyDirectories, failedDirectories }] = await Promise.all([
      loadSessionCatalog(),
      archiveDays > 0 ? useSessionShelfStore.getState().load() : undefined,
    ]);
    if (!isSameServer()) return nothing('stale');
    if (readyDirectories.size === 0) return nothing('partial');

    const isShelfMissing = archiveDays > 0 && readRules(now).shelf === null;
    const archive = await cleanUp(shouldArchive, (id, directory) => store.archive(id, true, directory), now, isSameServer);
    const remove = await cleanUp(shouldDelete, (id, directory) => store.remove(id, directory), now, isSameServer);
    const isPartial = isShelfMissing || failedDirectories.size > 0 || archive.failedIds.length + remove.failedIds.length > 0;
    return { archive, delete: remove, skippedReason: !isSameServer() ? 'stale' : isPartial ? 'partial' : undefined };
  } catch {
    return nothing('partial');
  } finally {
    isCleaning = false;
  }
};

/** Runs shortly after cleanup turns on, which includes settings arriving from the server, and then hourly. */
export const useSessionAutoCleanup = (enabled: boolean): void => {
  const isOn = useUIStore((state) => state.sessionAutoArchiveAfterDays > 0 || state.sessionAutoDeleteAfterDays > 0);
  React.useEffect(() => {
    if (!enabled || !isOn) return;
    const run = () => void runSessionAutoCleanupNow();
    const first = window.setTimeout(run, AUTO_RUN_DELAY_MS);
    const interval = window.setInterval(run, AUTO_RUN_INTERVAL_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(interval);
    };
  }, [enabled, isOn]);
};

/** How many sessions a run would take now, and a button's way to start one. */
export const useManualSessionCleanup = () => {
  const archiveDays = useUIStore((state) => state.sessionAutoArchiveAfterDays);
  const deleteDays = useUIStore((state) => state.sessionAutoDeleteAfterDays);
  const currentSessionId = useSessionUIStore((state) => state.currentSessionId);
  const pinnedIds = useSessionPinnedStore((state) => state.ids);
  const shelf = useSessionShelfStore(readShelf);
  const records = usePiSessionSnapshot((state) => state.catalog.byId, undefined, 'catalog');
  const [isRunning, setIsRunning] = React.useState(false);

  React.useEffect(() => {
    void useSessionShelfStore.getState().load();
  }, []);

  const counts = React.useMemo(() => {
    const rules: Rules = { archiveDays, deleteDays, currentSessionId, pinnedIds, shelf, now: Date.now() };
    const all = [...records.values()];
    return {
      archiveCount: all.filter((record) => shouldArchive(record, rules)).length,
      deleteCount: all.filter((record) => shouldDelete(record, rules)).length,
    };
  }, [records, archiveDays, deleteDays, currentSessionId, pinnedIds, shelf]);

  const runCleanup = async (): Promise<CleanupResult> => {
    setIsRunning(true);
    const result = await runSessionAutoCleanupNow();
    setIsRunning(false);
    return result;
  };

  return { ...counts, isRunning, runCleanup };
};
