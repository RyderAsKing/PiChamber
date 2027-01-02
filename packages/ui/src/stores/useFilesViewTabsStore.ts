import { create } from 'zustand';
import { devtools, persist } from 'zustand/middleware';

import { isFilePathWithinDirectory, normalizeFilePath, toComparableFilePath } from '@/lib/path-utils';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { createDeferredSafeJSONStorage } from './utils/safeStorage';

type RootTabsState = {
  openPaths: string[];
  selectedPath: string | null;
  expandedPaths: string[];
  touchedAt: number;
};

type RootTabs = Record<string, RootTabsState>;

type FilesViewTabsState = {
  byRoot: RootTabs;
  activeRuntimeKey: string;
  runtimeSnapshots: Record<string, { byRoot: RootTabs; updatedAt: number }>;
  outsideWorkspaceByRoot: Record<string, boolean>;
};

type FilesViewTabsActions = {
  addOpenPath: (root: string, path: string, options?: { allowOutsideRoot?: boolean }) => void;
  removeOpenPath: (root: string, path: string) => void;
  removeOpenPathsByPrefix: (root: string, prefixPath: string) => void;
  removeExpandedPathsByPrefix: (root: string, prefixPath: string) => void;
  setSelectedPath: (root: string, path: string | null, options?: { allowOutsideRoot?: boolean }) => void;
  toggleExpandedPath: (root: string, path: string) => void;
  collapseAllExpandedPaths: (root: string) => void;
  expandPaths: (root: string, paths: string[]) => void;
  setOutsideWorkspace: (root: string, enabled: boolean) => void;
  clearOutsideWorkspace: () => void;
  resetForRuntimeSwitch: (runtimeKey: string) => void;
};

type FilesViewTabsStore = FilesViewTabsState & FilesViewTabsActions;

const MAX_ROOTS = 20;
const MAX_RUNTIME_SNAPSHOTS = 8;
const MAX_OPEN_PATHS_PER_ROOT = 50;
const MAX_EXPANDED_PATHS_PER_ROOT = 500;
const MAX_PATH_LENGTH = 4096;
const ROOT_TTL_MS = 90 * 24 * 60 * 60_000;

const NO_TABS: RootTabsState = { openPaths: [], selectedPath: null, expandedPaths: [], touchedAt: 0 };

const readPaths = (value: unknown, root: string, limit: number): string[] => {
  if (!Array.isArray(value)) return [];
  const paths = value
    .map((path) => normalizeFilePath(path))
    .filter((path) => path.length <= MAX_PATH_LENGTH && isFilePathWithinDirectory(path, root));
  return [...new Set(paths)].slice(-limit);
};

const clampRoots = (byRoot: RootTabs): RootTabs => {
  const entries = Object.entries(byRoot);
  if (entries.length <= MAX_ROOTS) return byRoot;
  return Object.fromEntries(entries
    .sort(([, left], [, right]) => right.touchedAt - left.touchedAt)
    .slice(0, MAX_ROOTS));
};

const sanitizeByRoot = (input: unknown): RootTabs => {
  if (!input || typeof input !== 'object') return {};
  const byRoot: RootTabs = {};
  for (const [rawRoot, saved] of Object.entries(input as Record<string, Partial<RootTabsState> | null>)) {
    const root = normalizeFilePath(rawRoot);
    if (!root || !saved || typeof saved !== 'object') continue;

    const touchedAt = typeof saved.touchedAt === 'number' && Number.isFinite(saved.touchedAt)
      ? saved.touchedAt
      : Date.now();
    if (Date.now() - touchedAt > ROOT_TTL_MS) continue;

    const openPaths = readPaths(saved.openPaths, root, MAX_OPEN_PATHS_PER_ROOT);
    const selectedPath = normalizeFilePath(saved.selectedPath);
    byRoot[root] = {
      openPaths,
      selectedPath: isFilePathWithinDirectory(selectedPath, root) ? selectedPath : (openPaths[0] ?? null),
      expandedPaths: readPaths(saved.expandedPaths, root, MAX_EXPANDED_PATHS_PER_ROOT),
      touchedAt,
    };
  }
  return clampRoots(byRoot);
};

export const useFilesViewTabsStore = create<FilesViewTabsStore>()(
  devtools(
    persist(
      (set) => {
        /** Applies what `change` returns to one root's tabs; null leaves the store as it is. */
        const updateRoot = (
          rawRoot: string,
          change: (tabs: RootTabsState, root: string) => Partial<RootTabsState> | null,
        ) => {
          const root = normalizeFilePath(rawRoot);
          if (!root) return;
          set((state) => {
            const tabs = state.byRoot[root] ?? NO_TABS;
            const changes = change(tabs, root);
            if (!changes) return state;
            return { byRoot: clampRoots({ ...state.byRoot, [root]: { ...tabs, ...changes, touchedAt: Date.now() } }) };
          });
        };

        /** Closes the matching files; a closed selection moves to the first file left open. */
        const closePaths = (tabs: RootTabsState, isClosed: (path: string) => boolean): Partial<RootTabsState> => {
          const openPaths = tabs.openPaths.filter((path) => !isClosed(path));
          return {
            openPaths,
            selectedPath: tabs.selectedPath && isClosed(tabs.selectedPath) ? (openPaths[0] ?? null) : tabs.selectedPath,
          };
        };

        return {
          byRoot: {},
          activeRuntimeKey: getRuntimeKey(),
          runtimeSnapshots: {},
          outsideWorkspaceByRoot: {},

          resetForRuntimeSwitch: (runtimeKey) => set((state) => {
            const runtimeSnapshots = {
              ...state.runtimeSnapshots,
              [state.activeRuntimeKey]: { byRoot: sanitizeByRoot(state.byRoot), updatedAt: Date.now() },
            };
            return {
              activeRuntimeKey: runtimeKey,
              runtimeSnapshots,
              byRoot: sanitizeByRoot(runtimeSnapshots[runtimeKey]?.byRoot),
              outsideWorkspaceByRoot: {},
            };
          }),

          setOutsideWorkspace: (rawRoot, enabled) => {
            const root = normalizeFilePath(rawRoot);
            if (!root) return;
            set((state) => {
              const next = { ...state.outsideWorkspaceByRoot };
              if (enabled) next[root] = true;
              else delete next[root];
              return { outsideWorkspaceByRoot: next };
            });
          },

          clearOutsideWorkspace: () => set({ outsideWorkspaceByRoot: {} }),

          addOpenPath: (rawRoot, rawPath, options) => updateRoot(rawRoot, (tabs, root) => {
            const path = normalizeFilePath(rawPath);
            if (!path || (!options?.allowOutsideRoot && !isFilePathWithinDirectory(path, root))) return null;
            const isOpen = tabs.openPaths.includes(path);
            if (isOpen && tabs.selectedPath) return null;
            return {
              openPaths: isOpen ? tabs.openPaths : [...tabs.openPaths, path],
              selectedPath: tabs.selectedPath ?? path,
            };
          }),

          removeOpenPath: (rawRoot, rawPath) => updateRoot(rawRoot, (tabs) => {
            const closed = toComparableFilePath(rawPath);
            const isClosed = (path: string) => toComparableFilePath(path) === closed;
            if (!tabs.openPaths.some(isClosed) && !(tabs.selectedPath && isClosed(tabs.selectedPath))) return null;
            return closePaths(tabs, isClosed);
          }),

          removeOpenPathsByPrefix: (rawRoot, prefix) => updateRoot(rawRoot, (tabs) => {
            const isClosed = (path: string) => isFilePathWithinDirectory(path, prefix);
            return tabs.openPaths.some(isClosed) ? closePaths(tabs, isClosed) : null;
          }),

          removeExpandedPathsByPrefix: (rawRoot, prefix) => updateRoot(rawRoot, (tabs) => {
            const expandedPaths = tabs.expandedPaths.filter((path) => !isFilePathWithinDirectory(path, prefix));
            return expandedPaths.length === tabs.expandedPaths.length ? null : { expandedPaths };
          }),

          setSelectedPath: (rawRoot, rawPath, options) => updateRoot(rawRoot, (tabs, root) => {
            const path = normalizeFilePath(rawPath) || null;
            if (path && !options?.allowOutsideRoot && !isFilePathWithinDirectory(path, root)) return null;
            const isOpen = !path || tabs.openPaths.includes(path);
            if (isOpen && tabs.selectedPath === path) return null;
            return { openPaths: isOpen ? tabs.openPaths : [...tabs.openPaths, path], selectedPath: path };
          }),

          toggleExpandedPath: (rawRoot, rawPath) => updateRoot(rawRoot, (tabs, root) => {
            const path = normalizeFilePath(rawPath);
            if (!isFilePathWithinDirectory(path, root)) return null;
            return {
              expandedPaths: tabs.expandedPaths.includes(path)
                ? tabs.expandedPaths.filter((expanded) => expanded !== path)
                : [...tabs.expandedPaths, path],
            };
          }),

          collapseAllExpandedPaths: (rawRoot) => updateRoot(rawRoot, (tabs) => (
            tabs.expandedPaths.length === 0 ? null : { expandedPaths: [] }
          )),

          expandPaths: (rawRoot, rawPaths) => updateRoot(rawRoot, (tabs, root) => {
            const added = rawPaths
              .map((path) => normalizeFilePath(path))
              .filter((path) => isFilePathWithinDirectory(path, root) && !tabs.expandedPaths.includes(path));
            return added.length === 0 ? null : { expandedPaths: [...tabs.expandedPaths, ...added] };
          }),
        };
      },
      {
        name: 'files-view-tabs-store',
        version: 3,
        storage: createDeferredSafeJSONStorage(),
        migrate: (persistedState, version) => (version < 3 ? {} : persistedState),
        partialize: (state) => {
          const runtimeSnapshots = Object.entries({
            ...state.runtimeSnapshots,
            [state.activeRuntimeKey]: { byRoot: state.byRoot, updatedAt: Date.now() },
          })
            .sort(([, left], [, right]) => right.updatedAt - left.updatedAt)
            .slice(0, MAX_RUNTIME_SNAPSHOTS)
            .map(([runtimeKey, { byRoot, updatedAt }]) => [runtimeKey, { byRoot: sanitizeByRoot(byRoot), updatedAt }]);
          return { activeRuntimeKey: state.activeRuntimeKey, runtimeSnapshots: Object.fromEntries(runtimeSnapshots) };
        },
        merge: (persistedState, currentState) => {
          const runtimeSnapshots = (persistedState as Partial<FilesViewTabsState> | null)?.runtimeSnapshots ?? {};
          const activeRuntimeKey = getRuntimeKey();
          return {
            ...currentState,
            activeRuntimeKey,
            runtimeSnapshots,
            byRoot: sanitizeByRoot(runtimeSnapshots[activeRuntimeKey]?.byRoot),
          };
        },
      },
    ),
    { name: 'files-view-tabs-store' },
  ),
);
