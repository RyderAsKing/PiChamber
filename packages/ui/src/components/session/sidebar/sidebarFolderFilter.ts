import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';
import { HOME_PROJECT_ID, type ProjectSection } from './types';

/**
 * Which folder the Threads, By folder and Timeline lists show. It is strict:
 * every section, shelf and search result keeps only that folder's sessions.
 * The choice is kept per device.
 */

export const FOLDER_FILTER_ALL = 'all';

const STORAGE_KEY = 'oc.sidebar.folderFilter';

export interface FolderFilterOption {
  id: string;
  label: string;
  /** For the folder's icon; All folders and No folder have none. */
  directory?: string;
}

export const readFolderFilter = (): string => getDeferredSafeStorage().getItem(STORAGE_KEY) || FOLDER_FILTER_ALL;

export const writeFolderFilter = (id: string): void => getDeferredSafeStorage().setItem(STORAGE_KEY, id);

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

/** A choice whose folder is gone, or has no sessions left, falls back to All. */
export const resolveFolderFilter = (selected: string, options: readonly FolderFilterOption[]): FolderFilterOption => (
  options.find((option) => option.id === selected) ?? options[0]
);
