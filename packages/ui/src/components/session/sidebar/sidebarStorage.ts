import { normalizePath } from '@/lib/pathNormalization';
import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';

export const COLLAPSED_FOLDERS_STORAGE_KEY = 'oc.sessions.projectCollapse';
export const EXPANDED_SHELVES_STORAGE_KEY = 'oc.sidebar.shelves.expanded';

export const WORKSPACE_FOLDER_FIRST_PAGE = 5;
export const WORKSPACE_FOLDER_PAGE_STEP = 7;
export const SIDEBAR_LIST_FIRST_PAGE = 30;
export const SIDEBAR_LIST_PAGE_STEP = 30;
export const ARCHIVED_FIRST_PAGE = 10;
export const ARCHIVED_PAGE_STEP = 20;

export const workspaceFolderPageSlot = (directory: string): string =>
  `workspace-folder:${normalizePath(directory) ?? directory}`;

/** Per-device view state. Storage that is missing or broken reads as nothing saved. */
export const readStored = (key: string): unknown => {
  try {
    return JSON.parse(getDeferredSafeStorage().getItem(key) ?? 'null');
  } catch {
    return null;
  }
};

export const readStoredSet = (key: string): Set<string> => {
  const stored = readStored(key);
  return new Set(Array.isArray(stored) ? stored.filter((item) => typeof item === 'string') : []);
};

export const writeStored = (key: string, value: unknown): void => {
  try {
    getDeferredSafeStorage().setItem(key, JSON.stringify(value));
  } catch { /* storage unavailable */ }
};

// Live state published by the mounted sidebar in this tab so keyboard stepping
// always matches what is rendered here, even if another tab writes localStorage
// or the user expands a "Show more" page. Each registration is token-scoped so
// StrictMode / remount cleanup never clobbers a newer instance.
let mountedCollapsedFolders: { token: symbol; value: ReadonlySet<string> } | null = null;
let mountedFolderFilter: { token: symbol; value: readonly string[] } | null = null;
const mountedShelves = new Map<string, { token: symbol; opened: boolean; limit: number }>();
const mountedPageLimits = new Map<string, { token: symbol; limit: number }>();

export const setMountedCollapsedFolders = (token: symbol, value: ReadonlySet<string>): void => {
  mountedCollapsedFolders = { token, value };
};

export const clearMountedCollapsedFolders = (token: symbol): void => {
  if (mountedCollapsedFolders?.token === token) mountedCollapsedFolders = null;
};

export const getActiveCollapsedFolders = (): ReadonlySet<string> =>
  mountedCollapsedFolders ? mountedCollapsedFolders.value : readStoredSet(COLLAPSED_FOLDERS_STORAGE_KEY);

export const setMountedFolderFilter = (token: symbol, value: readonly string[]): void => {
  mountedFolderFilter = { token, value };
};

export const clearMountedFolderFilter = (token: symbol): void => {
  if (mountedFolderFilter?.token === token) mountedFolderFilter = null;
};

export const getMountedFolderFilter = (): readonly string[] | null =>
  mountedFolderFilter?.value ?? null;

export const setMountedShelfState = (id: string, token: symbol, state: { opened: boolean; limit: number }): void => {
  mountedShelves.set(id, { token, ...state });
};

export const clearMountedShelfState = (id: string, token: symbol): void => {
  if (mountedShelves.get(id)?.token === token) mountedShelves.delete(id);
};

export const isSidebarShelfExpanded = (id: string): boolean => {
  const mounted = mountedShelves.get(id);
  return mounted ? mounted.opened : readStoredSet(EXPANDED_SHELVES_STORAGE_KEY).has(id);
};

export const getSidebarShelfLimit = (id: string, fallback: number): number =>
  mountedShelves.get(id)?.limit ?? fallback;

export const setMountedPageLimit = (slot: string, token: symbol, limit: number): void => {
  mountedPageLimits.set(slot, { token, limit });
};

export const clearMountedPageLimit = (slot: string, token: symbol): void => {
  if (mountedPageLimits.get(slot)?.token === token) mountedPageLimits.delete(slot);
};

export const getSidebarPageLimit = (slot: string, fallback: number): number =>
  mountedPageLimits.get(slot)?.limit ?? fallback;
