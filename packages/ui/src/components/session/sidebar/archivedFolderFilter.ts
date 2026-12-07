import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';

/**
 * The Archived shelf folder filter: which folder's archived sessions the
 * shelf body lists. The selection is a per-device view preference stored in
 * localStorage, the same family as the shelf expanded state.
 */

export const ARCHIVED_FOLDER_FILTER_ALL = 'all';
export const ARCHIVED_FOLDER_FILTER_HOME = '__home__';
export const ARCHIVED_FOLDER_FILTER_LABEL_ALL = 'All sessions';
export const ARCHIVED_FOLDER_FILTER_LABEL_HOME = 'No folder';

const ARCHIVED_FOLDER_FILTER_STORAGE_KEY = 'oc.sidebar.archivedFolderFilter';

export interface ArchivedFolderFilterOption {
  id: string;
  label: string;
}

/** The row shape the filter reads: folder identity, display label, and home. */
export interface ArchivedFolderFilterRow {
  project: { id: string };
  projectLabel: string;
  globalSession: boolean;
}

export const readArchivedFolderFilter = (): string => {
  try {
    const raw = getDeferredSafeStorage().getItem(ARCHIVED_FOLDER_FILTER_STORAGE_KEY);
    return typeof raw === 'string' && raw.length > 0 ? raw : ARCHIVED_FOLDER_FILTER_ALL;
  } catch {
    return ARCHIVED_FOLDER_FILTER_ALL;
  }
};

export const writeArchivedFolderFilter = (id: string): void => {
  try {
    getDeferredSafeStorage().setItem(ARCHIVED_FOLDER_FILTER_STORAGE_KEY, id);
  } catch { /* storage unavailable */ }
};

/**
 * The option list: All, then No folder when home holds archived sessions,
 * then the folders that hold archived sessions, sidebar order first and any
 * folder the store has not caught up with after it. Folders without archived
 * sessions stay out, so the list never offers an empty page.
 */
export const buildArchivedFolderFilterOptions = <T extends ArchivedFolderFilterRow>(
  rows: readonly T[],
  projectOrder: readonly string[],
): ArchivedFolderFilterOption[] => {
  const options: ArchivedFolderFilterOption[] = [
    { id: ARCHIVED_FOLDER_FILTER_ALL, label: ARCHIVED_FOLDER_FILTER_LABEL_ALL },
  ];
  if (rows.some((row) => row.globalSession)) {
    options.push({ id: ARCHIVED_FOLDER_FILTER_HOME, label: ARCHIVED_FOLDER_FILTER_LABEL_HOME });
  }
  const labelById = new Map<string, string>();
  rows.forEach((row) => {
    if (row.globalSession) return;
    if (!labelById.has(row.project.id)) labelById.set(row.project.id, row.projectLabel);
  });
  const pushed = new Set<string>();
  const pushFolder = (id: string) => {
    const label = labelById.get(id);
    if (label && !pushed.has(id)) {
      pushed.add(id);
      options.push({ id, label });
    }
  };
  projectOrder.forEach(pushFolder);
  rows.forEach((row) => {
    if (!row.globalSession) pushFolder(row.project.id);
  });
  return options;
};

/**
 * A stored selection whose option disappeared falls back to All, so the shelf
 * never filters on a folder it cannot show.
 */
export const resolveArchivedFolderFilter = (
  selected: string,
  options: readonly ArchivedFolderFilterOption[],
): string => (
  options.some((option) => option.id === selected) ? selected : ARCHIVED_FOLDER_FILTER_ALL
);

export const filterArchivedRows = <T extends ArchivedFolderFilterRow>(
  rows: readonly T[],
  selected: string,
): readonly T[] => {
  if (selected === ARCHIVED_FOLDER_FILTER_ALL) return rows;
  if (selected === ARCHIVED_FOLDER_FILTER_HOME) return rows.filter((row) => row.globalSession);
  return rows.filter((row) => !row.globalSession && row.project.id === selected);
};

export const archivedFolderFilterLabel = (
  selected: string,
  options: readonly ArchivedFolderFilterOption[],
): string => (
  options.find((option) => option.id === selected)?.label ?? ARCHIVED_FOLDER_FILTER_LABEL_ALL
);
