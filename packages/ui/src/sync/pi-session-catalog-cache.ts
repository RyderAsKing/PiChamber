import { normalizePath } from '@/lib/pathNormalization';
import { getSafeStorage, onPageEnd, type SafeStorage } from '@/stores/utils/safeStorage';
import type { PiSessionId } from '@/lib/pi/types';
import type { LiveSessionRecord, PiSessionCatalogState } from '@/sync/pi-session-catalog';

const STORAGE_KEY = 'pichamber.piSessionCatalog.v1';
const CACHE_VERSION = 1;
const FLUSH_DELAY_MS = 250;
const MAX_RUNTIME_ENTRIES = 4;
const MAX_DIRECTORIES = 512;
const MAX_SESSIONS = 2_000;
const MAX_ID_LENGTH = 512;
const MAX_DIRECTORY_LENGTH = 8_192;
const MAX_TITLE_LENGTH = 4_096;
const MAX_PREVIEW_LENGTH = 16_384;

type CachedSession = {
  id: PiSessionId;
  parentId: PiSessionId | null;
  title: string;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  preview?: string;
  messageCount?: number;
};

type CachedDirectory = {
  directory: string;
  sessions: CachedSession[];
};

type CachedRuntimeSnapshot = {
  updatedAt: number;
  directories: CachedDirectory[];
};

type CachedEnvelope = {
  version: 1;
  runtimes: Record<string, CachedRuntimeSnapshot>;
};

export interface PiSessionCatalogCache {
  read(runtimeKey: string): PiSessionCatalogState | null;
  schedule(runtimeKey: string, catalog: PiSessionCatalogState): void;
  flush(): void;
  dispose(): void;
}

const isBoundedString = (value: unknown, maxLength: number): value is string => (
  typeof value === 'string' && value.length <= maxLength
);

const isId = (value: unknown): value is PiSessionId => isBoundedString(value, MAX_ID_LENGTH) && value.length > 0;

const isFiniteTimestamp = (value: unknown): value is number => (
  typeof value === 'number' && Number.isFinite(value) && value >= 0
);

const isCachedSession = (value: unknown): value is CachedSession => {
  if (!value || typeof value !== 'object') return false;
  const session = value as Partial<CachedSession>;
  return isId(session.id)
    && (session.parentId === null || isId(session.parentId))
    && isBoundedString(session.title, MAX_TITLE_LENGTH)
    && typeof session.archived === 'boolean'
    && isFiniteTimestamp(session.createdAt)
    && isFiniteTimestamp(session.updatedAt)
    && (session.preview === undefined || isBoundedString(session.preview, MAX_PREVIEW_LENGTH))
    && (session.messageCount === undefined
      || (Number.isSafeInteger(session.messageCount) && session.messageCount >= 0));
};

/** One damaged entry makes the whole snapshot unusable, so a list is never shown partly right. */
const decodeSnapshot = (value: unknown): PiSessionCatalogState | null => {
  const snapshot = value as Partial<CachedRuntimeSnapshot> | null | undefined;
  if (!isFiniteTimestamp(snapshot?.updatedAt) || !Array.isArray(snapshot.directories)) return null;
  if (snapshot.directories.length > MAX_DIRECTORIES) return null;

  const byId = new Map<PiSessionId, LiveSessionRecord>();
  const byDirectory = new Map<string, readonly PiSessionId[]>();
  const listStatusByDirectory = new Map<string, 'idle'>();

  for (const candidate of snapshot.directories as Array<Partial<CachedDirectory> | null>) {
    if (!isBoundedString(candidate?.directory, MAX_DIRECTORY_LENGTH) || !Array.isArray(candidate.sessions)) return null;
    const directory = normalizePath(candidate.directory);
    if (!directory || byDirectory.has(directory)) return null;
    if (byId.size + candidate.sessions.length > MAX_SESSIONS) return null;

    for (const session of candidate.sessions as unknown[]) {
      if (!isCachedSession(session) || byId.has(session.id)) return null;
      const { id, parentId, title, archived, createdAt, updatedAt, preview, messageCount } = session;
      byId.set(id, {
        id,
        directory,
        parentId,
        title,
        archived,
        createdAt,
        updatedAt,
        ...(preview !== undefined ? { preview } : {}),
        ...(messageCount !== undefined ? { messageCount } : {}),
        lifecycle: 'idle',
        hydrated: false,
      });
    }
    byDirectory.set(directory, candidate.sessions.map((session) => session.id));
    // Cached data is startup continuity, never live authority. The feeder
    // revalidates every restored directory because its status remains idle.
    listStatusByDirectory.set(directory, 'idle');
  }

  return { byId, byDirectory, listStatusByDirectory };
};

const parseRuntimes = (raw: string | null): Map<string, CachedRuntimeSnapshot> => {
  try {
    const { version, runtimes } = JSON.parse(raw ?? '{}') as Partial<CachedEnvelope>;
    return new Map(version === CACHE_VERSION ? Object.entries(runtimes ?? {}) : []);
  } catch {
    return new Map();
  }
};

const serializeCatalog = (catalog: PiSessionCatalogState, updatedAt: number): CachedRuntimeSnapshot => {
  const directories: CachedDirectory[] = [];
  let sessionCount = 0;
  const directoryKeys = new Set([
    ...catalog.byDirectory.keys(),
    ...catalog.listStatusByDirectory.keys(),
  ]);
  for (const rawDirectory of directoryKeys) {
    if (directories.length >= MAX_DIRECTORIES || sessionCount >= MAX_SESSIONS) break;
    const directory = normalizePath(rawDirectory);
    if (!directory) continue;
    const sessions: CachedSession[] = [];
    for (const id of catalog.byDirectory.get(rawDirectory) ?? []) {
      if (sessionCount >= MAX_SESSIONS) break;
      const record = catalog.byId.get(id);
      if (!record || normalizePath(record.directory) !== directory) continue;
      sessions.push({
        id: record.id,
        parentId: record.parentId,
        title: record.title,
        archived: record.archived,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        ...(record.preview !== undefined ? { preview: record.preview } : {}),
        ...(record.messageCount !== undefined ? { messageCount: record.messageCount } : {}),
      });
      sessionCount += 1;
    }
    directories.push({ directory, sessions });
  }
  return { updatedAt, directories };
};

export const createPiSessionCatalogCache = (storage: SafeStorage = getSafeStorage()): PiSessionCatalogCache => {
  const pending = new Map<string, PiSessionCatalogState>();
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const readRuntimes = () => parseRuntimes(storage.getItem(STORAGE_KEY));

  const flush = () => {
    clearTimeout(flushTimer);
    flushTimer = undefined;
    if (pending.size === 0) return;

    const runtimes = new Map([...readRuntimes()].filter(([, snapshot]) => decodeSnapshot(snapshot) !== null));
    // Two saves in one millisecond still have an order, which decides what is dropped first.
    let updatedAt = Math.max(0, ...[...runtimes.values()].map((snapshot) => snapshot.updatedAt));
    for (const [runtimeKey, catalog] of pending) {
      updatedAt = Math.max(Date.now(), updatedAt + 1);
      runtimes.set(runtimeKey, serializeCatalog(catalog, updatedAt));
    }
    pending.clear();

    const retained = [...runtimes]
      .sort(([, left], [, right]) => right.updatedAt - left.updatedAt)
      .slice(0, MAX_RUNTIME_ENTRIES);
    storage.setItem(STORAGE_KEY, JSON.stringify({
      version: CACHE_VERSION,
      runtimes: Object.fromEntries(retained),
    } satisfies CachedEnvelope));
  };

  const stopListening = onPageEnd(flush);

  return {
    read: (runtimeKey) => decodeSnapshot(readRuntimes().get(runtimeKey)),
    schedule: (runtimeKey, catalog) => {
      if (disposed || !runtimeKey) return;
      pending.set(runtimeKey, catalog);
      flushTimer ??= setTimeout(flush, FLUSH_DELAY_MS);
    },
    flush,
    dispose: () => {
      flush();
      disposed = true;
      stopListening();
    },
  };
};

let defaultCache: PiSessionCatalogCache | null = null;

export const getPiSessionCatalogCache = (): PiSessionCatalogCache => (
  defaultCache ??= createPiSessionCatalogCache()
);
