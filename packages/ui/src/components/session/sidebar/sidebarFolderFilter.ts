import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';
import { HOME_PROJECT_ID, type ProjectSection } from './types';

/**
 * Which folders the Threads, By folder and Timeline lists show. It is strict:
 * every section, shelf and search result keeps only the selected folders' sessions.
 * The choices are kept per device.
 */

export const FOLDER_FILTER_ALL = 'all';

const STORAGE_KEY = 'oc.sidebar.folderFilter';

export interface FolderFilterOption {
  id: string;
  label: string;
  /** For the folder's icon; All folders and No folder have none. */
  directory?: string;
}

const cleanIds = (ids: readonly string[]): string[] => [
  ...new Set(ids.filter((id) => id && id !== FOLDER_FILTER_ALL)),
];

export const readFolderFilter = (): string[] => {
  const raw = getDeferredSafeStorage().getItem(STORAGE_KEY);
  if (!raw || raw === FOLDER_FILTER_ALL) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return cleanIds(parsed.filter((id): id is string => typeof id === 'string'));
    }
    if (typeof parsed === 'string') return cleanIds([parsed]);
    return [];
  } catch {
    return cleanIds([raw]);
  }
};

export const writeFolderFilter = (ids: readonly string[]): void => {
  const storage = getDeferredSafeStorage();
  const next = cleanIds(ids);
  if (next.length === 0) storage.removeItem(STORAGE_KEY);
  else storage.setItem(STORAGE_KEY, JSON.stringify(next));
};

/** All folders, then those with a session in one of the lists, so no choice is an empty page. */
export const folderFilterOptions = (...lists: ReadonlyArray<readonly ProjectSection[]>): FolderFilterOption[] => {
  const folders = new Map<string, FolderFilterOption>();
  for (const { project, sessions } of lists.flat()) {
    if (sessions.length === 0) continue;
    const directory = project.id === HOME_PROJECT_ID ? undefined : project.normalizedPath;
    folders.set(project.id, { id: project.id, label: project.label, directory });
  }
  const order = lists.flat().map((section) => section.project.id);
  const rank = (id: string) => (id === HOME_PROJECT_ID ? -1 : order.indexOf(id));
  return [
    { id: FOLDER_FILTER_ALL, label: 'All folders' },
    ...[...folders.values()].sort((left, right) => rank(left.id) - rank(right.id)),
  ];
};

/** Missing folders and folders without sessions fall back to All. */
export const resolveFolderFilter = (selected: readonly string[], options: readonly FolderFilterOption[]): FolderFilterOption[] => {
  const selectedIds = new Set(selected);
  return options.filter((option) => option.id !== FOLDER_FILTER_ALL && selectedIds.has(option.id));
};
