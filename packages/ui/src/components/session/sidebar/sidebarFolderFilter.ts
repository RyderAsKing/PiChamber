import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';

/**
 * The sidebar folder filter: which folder the Threads, By folder, and Timeline
 * lists show. It is strict: Pinned, Working, Recent, the Snoozed and Archived
 * shelves, and search results all keep only the chosen folder's sessions. The
 * selection is a per-device view preference stored in localStorage.
 */

export const FOLDER_FILTER_ALL = 'all';
export const FOLDER_FILTER_HOME = '__home__';
const FOLDER_FILTER_LABEL_ALL = 'All folders';
const FOLDER_FILTER_LABEL_HOME = 'No folder';

const FOLDER_FILTER_STORAGE_KEY = 'oc.sidebar.folderFilter';

export interface FolderFilterOption {
  id: string;
  label: string;
  /** The folder's path, for its project icon; All folders and No folder have none. */
  directory?: string;
}

export const readFolderFilter = (): string => {
  try {
    const raw = getDeferredSafeStorage().getItem(FOLDER_FILTER_STORAGE_KEY);
    return typeof raw === 'string' && raw.length > 0 ? raw : FOLDER_FILTER_ALL;
  } catch {
    return FOLDER_FILTER_ALL;
  }
};

export const writeFolderFilter = (id: string): void => {
  try {
    getDeferredSafeStorage().setItem(FOLDER_FILTER_STORAGE_KEY, id);
  } catch { /* storage unavailable */ }
};

/**
 * The option list: All folders, No folder when home holds sessions, then the
 * given folders in sidebar order. Callers pass only folders that hold
 * sessions, live or archived, so the list never offers an empty page.
 */
export const buildFolderFilterOptions = (
  folders: readonly FolderFilterOption[],
  hasHomeSessions: boolean,
): FolderFilterOption[] => [
  { id: FOLDER_FILTER_ALL, label: FOLDER_FILTER_LABEL_ALL },
  ...(hasHomeSessions ? [{ id: FOLDER_FILTER_HOME, label: FOLDER_FILTER_LABEL_HOME }] : []),
  ...folders,
];

/**
 * A stored selection whose option disappeared (the folder was closed or its
 * last session deleted) falls back to All, so the list never filters on a
 * folder it cannot show.
 */
export const resolveFolderFilter = (
  selected: string,
  options: readonly FolderFilterOption[],
): string => (
  options.some((option) => option.id === selected) ? selected : FOLDER_FILTER_ALL
);

export const folderFilterLabel = (
  selected: string,
  options: readonly FolderFilterOption[],
): string => (
  options.find((option) => option.id === selected)?.label ?? FOLDER_FILTER_LABEL_ALL
);

/** What the filter narrows: folder sections, the No folder section, and the Archived shelf rows. */
interface FolderFilterInput<
  TSection extends { project: { id: string } },
  THome,
  TArchived extends { project: { id: string }; globalSession: boolean },
> {
  sections: TSection[];
  homeSection: THome | null;
  archived: TArchived[];
}

export const applyFolderFilter = <
  TSection extends { project: { id: string } },
  THome,
  TArchived extends { project: { id: string }; globalSession: boolean },
>(
  input: FolderFilterInput<TSection, THome, TArchived>,
  selected: string,
): FolderFilterInput<TSection, THome, TArchived> => {
  if (selected === FOLDER_FILTER_ALL) return input;
  if (selected === FOLDER_FILTER_HOME) {
    return {
      sections: [],
      homeSection: input.homeSection,
      archived: input.archived.filter((row) => row.globalSession),
    };
  }
  return {
    sections: input.sections.filter((section) => section.project.id === selected),
    homeSection: null,
    archived: input.archived.filter((row) => !row.globalSession && row.project.id === selected),
  };
};
