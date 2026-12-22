import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import { getSafeStorage } from './utils/safeStorage';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeKey } from '@/lib/runtime-switch';

// --- Types ---

export interface SessionFolder {
  id: string;
  name: string;
  sessionIds: string[];
  createdAt: number;
  /** If set, this folder is a sub-folder of the parent folder with this id */
  parentId?: string | null;
}

export type SessionFoldersMap = Record<string, SessionFolder[]>;

interface SessionFoldersState {
  foldersMap: SessionFoldersMap;
  collapsedFolderIds: Set<string>;
}

interface SessionFoldersActions {
  getFoldersForScope: (scopeKey: string) => SessionFolder[];
  createFolder: (scopeKey: string, name: string, parentId?: string | null) => SessionFolder;
  renameFolder: (scopeKey: string, folderId: string, name: string) => void;
  deleteFolder: (scopeKey: string, folderId: string) => void;
  addSessionToFolder: (scopeKey: string, folderId: string, sessionId: string) => void;
  addSessionsToFolder: (scopeKey: string, folderId: string, sessionIds: string[]) => void;
  removeSessionFromFolder: (scopeKey: string, sessionId: string) => void;
  removeSessionEverywhere: (runtimeKey: string, sessionId: string) => void;
  removeSessionsFromFolders: (scopeKey: string, sessionIds: string[]) => void;
  toggleFolderCollapse: (folderId: string) => void;
  getSessionFolderId: (scopeKey: string, sessionId: string) => string | null;
  resetForRuntimeSwitch: (runtimeKey: string) => void;
}

type SessionFoldersStore = SessionFoldersState & SessionFoldersActions;

// --- Storage ---

const FOLDERS_STORAGE_KEY = 'oc.sessions.folders';
const COLLAPSED_STORAGE_KEY = 'oc.sessions.folderCollapse';
const STORAGE_INDEX_KEY = 'oc.sessions.folders.v2.index';
const SESSION_FOLDERS_API_PATH = '/api/pi/session-folders';
const BROWSER_WRITE_DEBOUNCE_MS = 300;
const DISK_WRITE_DEBOUNCE_MS = 250;

const storage = getSafeStorage();
let activeRuntimeKey = getRuntimeKey();
/** Moves on with every server switch, so an answer meant for the previous one is dropped. */
let runtimeGeneration = 0;
let mutationRevision = 0;
let hydrationRun = 0;
let diskWriteTimer: ReturnType<typeof setTimeout> | undefined;
let browserWriteTimer: ReturnType<typeof setTimeout> | undefined;
let pendingBrowserWrite: (SessionFoldersState & { runtimeKey: string }) | null = null;
const lastDiskUpdatedAtByRuntime = new Map<string, number>();

type FolderStorageIndex = {
  version: 2;
  legacyClaimed: boolean;
  runtimes: Array<{ runtimeKey: string; updatedAt: number }>;
};

const runtimeStorageKey = (base: string, runtimeKey: string) => `${base}.v2:${encodeURIComponent(runtimeKey)}`;

const readJson = (key: string): unknown => {
  try {
    return JSON.parse(storage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
};

const readStorageIndex = (): FolderStorageIndex => {
  const saved = readJson(STORAGE_INDEX_KEY) as Partial<FolderStorageIndex> | null;
  return saved?.version === 2 && Array.isArray(saved.runtimes)
    ? { version: 2, legacyClaimed: Boolean(saved.legacyClaimed), runtimes: saved.runtimes }
    : { version: 2, legacyClaimed: false, runtimes: [] };
};

const touchRuntimeStorage = (runtimeKey: string, updatedAt = Date.now()): void => {
  const index = readStorageIndex();
  const runtimes = [{ runtimeKey, updatedAt }, ...index.runtimes.filter((entry) => entry.runtimeKey !== runtimeKey)];
  storage.setItem(STORAGE_INDEX_KEY, JSON.stringify({ ...index, runtimes }));
};

/** Folders saved before they were kept per server go to the first server that asks. */
const claimLegacyStorage = (runtimeKey: string): void => {
  const index = readStorageIndex();
  if (index.legacyClaimed) return;
  const legacyKeys = [FOLDERS_STORAGE_KEY, COLLAPSED_STORAGE_KEY];
  for (const key of legacyKeys) {
    const legacy = storage.getItem(key);
    if (legacy) storage.setItem(runtimeStorageKey(key, runtimeKey), legacy);
  }
  storage.setItem(STORAGE_INDEX_KEY, JSON.stringify({ ...index, legacyClaimed: true }));
  for (const key of legacyKeys) storage.removeItem(key);
  touchRuntimeStorage(runtimeKey, 0);
};

const scheduleDiskWrite = ({ foldersMap, collapsedFolderIds }: SessionFoldersState): void => {
  if (typeof window === 'undefined') return;
  clearTimeout(diskWriteTimer);
  const runtimeKey = activeRuntimeKey;
  const generation = runtimeGeneration;
  const isCurrent = () => runtimeKey === getRuntimeKey() && generation === runtimeGeneration;

  diskWriteTimer = setTimeout(() => {
    if (!isCurrent()) return;
    const updatedAt = Math.max(Date.now(), (lastDiskUpdatedAtByRuntime.get(runtimeKey) ?? 0) + 1);
    lastDiskUpdatedAtByRuntime.set(runtimeKey, updatedAt);
    void runtimeFetch(SESSION_FOLDERS_API_PATH, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 1, foldersMap, collapsedFolderIds: [...collapsedFolderIds], updatedAt }),
    }).then((response) => {
      // Another server committed the authoritative revision first. Re-read it
      // instead of leaving this browser on a snapshot the server rejected.
      if (response.status === 409 && isCurrent()) void hydrateSessionFoldersFromDisk();
    }).catch(() => { /* best-effort */ });
  }, DISK_WRITE_DEBOUNCE_MS);
};

const readSavedFolder = (value: unknown): SessionFolder | null => {
  if (!value || typeof value !== 'object') return null;
  const saved = value as Record<string, unknown>;
  const id = typeof saved.id === 'string' ? saved.id.trim() : '';
  const name = typeof saved.name === 'string' ? saved.name.trim() : '';
  if (!id || !name) return null;
  return {
    id,
    name,
    sessionIds: Array.isArray(saved.sessionIds)
      ? saved.sessionIds.filter((sessionId): sessionId is string => typeof sessionId === 'string' && sessionId.trim().length > 0)
      : [],
    createdAt: typeof saved.createdAt === 'number' ? saved.createdAt : 0,
    parentId: typeof saved.parentId === 'string' ? saved.parentId : null,
  };
};

const readBrowserState = (runtimeKey: string): SessionFoldersState => {
  claimLegacyStorage(runtimeKey);
  const savedFolders = readJson(runtimeStorageKey(FOLDERS_STORAGE_KEY, runtimeKey));
  const savedCollapsed = readJson(runtimeStorageKey(COLLAPSED_STORAGE_KEY, runtimeKey));
  const foldersMap: SessionFoldersMap = {};
  for (const [scopeKey, saved] of Object.entries(savedFolders ?? {})) {
    const folders = Array.isArray(saved) ? saved.map(readSavedFolder).filter((folder) => folder !== null) : [];
    if (folders.length > 0) foldersMap[scopeKey] = folders;
  }
  return {
    foldersMap,
    collapsedFolderIds: new Set(Array.isArray(savedCollapsed)
      ? savedCollapsed.filter((id): id is string => typeof id === 'string')
      : []),
  };
};

const flushBrowserWrite = (): void => {
  clearTimeout(browserWriteTimer);
  if (!pendingBrowserWrite) return;
  const { runtimeKey, foldersMap, collapsedFolderIds } = pendingBrowserWrite;
  pendingBrowserWrite = null;
  storage.setItem(runtimeStorageKey(FOLDERS_STORAGE_KEY, runtimeKey), JSON.stringify(foldersMap));
  storage.setItem(runtimeStorageKey(COLLAPSED_STORAGE_KEY, runtimeKey), JSON.stringify([...collapsedFolderIds]));
  touchRuntimeStorage(runtimeKey);
};

const scheduleBrowserWrite = (state: SessionFoldersState): void => {
  pendingBrowserWrite = { ...state, runtimeKey: activeRuntimeKey };
  clearTimeout(browserWriteTimer);
  browserWriteTimer = setTimeout(flushBrowserWrite, BROWSER_WRITE_DEBOUNCE_MS);
};

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushBrowserWrite, { capture: true });
  window.addEventListener('beforeunload', flushBrowserWrite, { capture: true });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushBrowserWrite();
  });
  document.addEventListener('freeze', flushBrowserWrite);
}

const createFolderId = (): string => (
  // Without HTTPS a browser has no randomUUID.
  crypto.randomUUID?.() ?? `folder_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
);

/** Moves the sessions into `targetId`, or out of every folder when it is null. Null when nothing would change. */
const moveSessions = (
  folders: SessionFolder[],
  sessionIds: string[],
  targetId: string | null,
): SessionFolder[] | null => {
  const moved = new Set(sessionIds.filter(Boolean));
  if (moved.size === 0 || (targetId && !folders.some((folder) => folder.id === targetId))) return null;
  const isInPlace = folders.every((folder) => (
    folder.id === targetId
      ? [...moved].every((id) => folder.sessionIds.includes(id))
      : !folder.sessionIds.some((id) => moved.has(id))
  ));
  if (isInPlace) return null;
  return folders.map((folder) => {
    const kept = folder.sessionIds.filter((id) => !moved.has(id));
    if (folder.id === targetId) return { ...folder, sessionIds: [...kept, ...moved] };
    return kept.length === folder.sessionIds.length ? folder : { ...folder, sessionIds: kept };
  });
};

// --- Store ---

export const useSessionFoldersStore = create<SessionFoldersStore>()(
  devtools(
    (set, get) => {
      const commit = (changes: Partial<SessionFoldersState>): void => {
        mutationRevision += 1;
        set(changes);
        scheduleBrowserWrite(get());
        scheduleDiskWrite(get());
      };

      const updateScope = (scopeKey: string, change: (folders: SessionFolder[]) => SessionFolder[] | null): void => {
        const folders = get().foldersMap[scopeKey];
        const next = folders && change(folders);
        if (next) commit({ foldersMap: { ...get().foldersMap, [scopeKey]: next } });
      };

      return {
        ...readBrowserState(activeRuntimeKey),

        resetForRuntimeSwitch: (runtimeKey) => {
          flushBrowserWrite();
          clearTimeout(diskWriteTimer);
          activeRuntimeKey = runtimeKey;
          runtimeGeneration += 1;
          set(readBrowserState(runtimeKey));
          queueMicrotask(() => void hydrateSessionFoldersFromDisk());
        },

        getFoldersForScope: (scopeKey) => get().foldersMap[scopeKey] ?? [],

        createFolder: (scopeKey, name, parentId) => {
          const folder: SessionFolder = {
            id: createFolderId(),
            name: name.trim() || 'New folder',
            sessionIds: [],
            createdAt: Date.now(),
            parentId: parentId ?? null,
          };
          commit({ foldersMap: { ...get().foldersMap, [scopeKey]: [...get().getFoldersForScope(scopeKey), folder] } });
          return folder;
        },

        renameFolder: (scopeKey, folderId, rawName) => {
          const name = rawName.trim();
          if (!name) return;
          updateScope(scopeKey, (folders) => folders.map((folder) => (folder.id === folderId ? { ...folder, name } : folder)));
        },

        deleteFolder: (scopeKey, folderId) => {
          const folders = get().foldersMap[scopeKey];
          if (!folders) return;
          // A Set visits what is added while it is walked, so this reaches folders at any depth.
          const deleted = new Set([folderId]);
          for (const parentId of deleted) {
            for (const folder of folders) {
              if (folder.parentId === parentId) deleted.add(folder.id);
            }
          }
          commit({
            foldersMap: { ...get().foldersMap, [scopeKey]: folders.filter((folder) => !deleted.has(folder.id)) },
            collapsedFolderIds: new Set([...get().collapsedFolderIds].filter((id) => !deleted.has(id))),
          });
        },

        addSessionToFolder: (scopeKey, folderId, sessionId) => get().addSessionsToFolder(scopeKey, folderId, [sessionId]),

        addSessionsToFolder: (scopeKey, folderId, sessionIds) => {
          if (folderId) updateScope(scopeKey, (folders) => moveSessions(folders, sessionIds, folderId));
        },

        removeSessionFromFolder: (scopeKey, sessionId) => get().removeSessionsFromFolders(scopeKey, [sessionId]),

        removeSessionsFromFolders: (scopeKey, sessionIds) => {
          updateScope(scopeKey, (folders) => moveSessions(folders, sessionIds, null));
        },

        removeSessionEverywhere: (runtimeKey, sessionId) => {
          if (runtimeKey !== activeRuntimeKey || runtimeKey !== getRuntimeKey()) return;
          const changed = Object.entries(get().foldersMap).flatMap(([scopeKey, folders]) => {
            const next = moveSessions(folders, [sessionId], null);
            return next ? [[scopeKey, next] as const] : [];
          });
          if (changed.length > 0) commit({ foldersMap: { ...get().foldersMap, ...Object.fromEntries(changed) } });
        },

        toggleFolderCollapse: (folderId) => {
          const collapsedFolderIds = new Set(get().collapsedFolderIds);
          if (!collapsedFolderIds.delete(folderId)) collapsedFolderIds.add(folderId);
          commit({ collapsedFolderIds });
        },

        getSessionFolderId: (scopeKey, sessionId) => (
          get().getFoldersForScope(scopeKey).find((folder) => folder.sessionIds.includes(sessionId))?.id ?? null
        ),
      };
    },
    { name: 'session-folders-store' },
  ),
);

/** Takes the server's folders unless this browser changed its own meanwhile or already holds newer ones. */
const hydrateSessionFoldersFromDisk = async (): Promise<void> => {
  if (typeof window === 'undefined') return;
  const run = (hydrationRun += 1);
  const runtimeKey = activeRuntimeKey;
  const generation = runtimeGeneration;
  const baselineRevision = mutationRevision;
  try {
    const response = await runtimeFetch(SESSION_FOLDERS_API_PATH);
    if (!response.ok) return;
    const saved = await response.json() as {
      exists?: boolean;
      foldersMap?: SessionFoldersMap;
      collapsedFolderIds?: string[];
      updatedAt?: number;
    };
    if (run !== hydrationRun || generation !== runtimeGeneration || runtimeKey !== getRuntimeKey()) return;
    if (!saved.exists) return;

    const diskUpdatedAt = saved.updatedAt ?? 0;
    lastDiskUpdatedAtByRuntime.set(runtimeKey, Math.max(lastDiskUpdatedAtByRuntime.get(runtimeKey) ?? 0, diskUpdatedAt));
    const browserUpdatedAt = readStorageIndex().runtimes.find((entry) => entry.runtimeKey === runtimeKey)?.updatedAt ?? 0;
    if (mutationRevision !== baselineRevision || diskUpdatedAt < browserUpdatedAt) return;
    const state = {
      foldersMap: saved.foldersMap ?? {},
      collapsedFolderIds: new Set(saved.collapsedFolderIds ?? []),
    };
    useSessionFoldersStore.setState(state);
    scheduleBrowserWrite(state);
  } catch {
    // The browser's copy stays; the next switch or conflict reads again.
  }
};

void hydrateSessionFoldersFromDisk();
