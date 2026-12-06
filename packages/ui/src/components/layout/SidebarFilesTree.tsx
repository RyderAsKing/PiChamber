import React from 'react';

import { toast } from '@/components/ui';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ScrollableOverlay } from '@/components/ui/ScrollableOverlay';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useFilesViewTabsStore } from '@/stores/useFilesViewTabsStore';
import { useUIStore } from '@/stores/useUIStore';
import { useGitStatus } from '@/stores/useGitStore';
import { useFilesViewShowGitignored } from '@/lib/filesViewShowGitignored';
import { listLocalDirectory } from '@/lib/fsApi';
import { Icon } from "@/components/icon/Icon";
import { isBrowserClientRuntime } from '@/lib/desktop';
import { normalizeDirectoryPathKey } from '@/lib/directoryPathKey';
import { useFileOperations } from '@/components/views/files/useFileOperations';
import { useFilesViewSearch } from '@/components/views/files/useFilesViewSearch';
import {
  getAncestorPaths,
  getDisplayPath,
  isAbsolutePath,
  isAlwaysHiddenEntryName,
  shouldIgnoreEntryName,
  sortNodes,
  type FileNode,
} from '@/components/views/files/filesViewModel';

import {
  touchCache,
  getOrCreateCache,
  dropCacheForRoot,
} from './sidebar/fileTreeCache';
import { MemoizedFileRow } from './sidebar/SidebarFileRow';
import { FileListRow } from '@/components/views/files/FileListRow';
import { useOpenContextEditorFile } from './context-panel/useOpenContextEditorFile';
import type { FileStatus } from './sidebar/sidebarFileRowHelpers';
import { WorkingMark } from '@/components/ui/WorkingMark';


// --- Main component ---

/** Tree width under which New, Refresh, and Collapse all share one menu. */
const TREE_TOOLBAR_FOLD_WIDTH = 280;

type SidebarFilesTreeProps = {
  /** Set while the tree covers the open file: offers the way back to it. */
  onBackToFile?: () => void;
};

export const SidebarFilesTree: React.FC<SidebarFilesTreeProps> = ({ onBackToFile }) => {
  const { files, runtime } = useRuntimeAPIs();
  const isBrowserClient = isBrowserClientRuntime(runtime.platform);
  const currentDirectory = useEffectiveDirectory() ?? '';
  const root = normalizeDirectoryPathKey(currentDirectory.trim());
  const showGitignored = useFilesViewShowGitignored();
  const gitStatus = useGitStatus(currentDirectory);

  const [searchQuery, setSearchQuery] = React.useState('');
  const searchInputRef = React.useRef<HTMLInputElement>(null);
  // Below this width the toolbar's actions fold into one menu so search keeps its room.
  const toolbarRef = React.useRef<HTMLDivElement | null>(null);
  const [toolbarNarrow, setToolbarNarrow] = React.useState(false);
  React.useLayoutEffect(() => {
    const node = toolbarRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const measure = () => setToolbarNarrow(node.clientWidth < TREE_TOOLBAR_FOLD_WIDTH);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const searchActive = searchQuery.trim().length > 0;
  const { results: searchResults, searching, failed: searchFailed } = useFilesViewSearch({
    directory: currentDirectory,
    query: searchQuery,
    chrome: 'desktop',
    showGitignored,
  });

  const [childrenByDir, setChildrenByDir] = React.useState<Record<string, FileNode[]>>({});
  const [loadErrorsByDir, setLoadErrorsByDir] = React.useState<Record<string, string>>({});
  const loadedDirsRef = React.useRef<Set<string>>(new Set());
  const inFlightDirsRef = React.useRef<Set<string>>(new Set());
  const refreshAbortRef = React.useRef<AbortController | null>(null);

  // Hydrate the per-root cache on mount or root change. The cache is
  // module-scoped so it survives close-and-reopen of the right sidebar;
  // expanded paths are already persisted via useFilesViewTabsStore, so
  // combining the two means the tree re-paints with cached data instead
  // of blanking out and re-listing every directory.
  React.useEffect(() => {
    if (!root) {
      setChildrenByDir({});
      setLoadErrorsByDir({});
      loadedDirsRef.current = new Set();
      return;
    }
    const cached = touchCache(root);
    if (cached) {
      // Shallow-clone so the state and cache hold independent references.
      // This protects the cache from accidental in-place mutation of state
      // (a future contributor could otherwise break the contract silently).
      setChildrenByDir({ ...cached.childrenByDir });
      setLoadErrorsByDir({ ...cached.loadErrorsByDir });
      loadedDirsRef.current = new Set(cached.loadedDirs);
    } else {
      setChildrenByDir({});
      setLoadErrorsByDir({});
      loadedDirsRef.current = new Set();
    }
  }, [root]);

  // Mirror local state into the per-root cache. Don't bump touchedAt here:
  // writes are frequent and the LRU should reflect user attention, not
  // background re-renders.
  React.useEffect(() => {
    if (!root) return;
    const cache = getOrCreateCache(root);
    cache.childrenByDir = childrenByDir;
  }, [root, childrenByDir]);

  React.useEffect(() => {
    if (!root) return;
    const cache = getOrCreateCache(root);
    cache.loadErrorsByDir = loadErrorsByDir;
  }, [root, loadErrorsByDir]);

  // The ref's contents must be persisted to the cache so a remount (e.g.
  // close-and-reopen of the right sidebar) skips re-listing already-known
  // directories. Mirror on every change of `root` so the ref → cache sync
  // happens once per directory; the ref itself updates synchronously inside
  // `loadDirectory` and isn't tracked by React otherwise.
  React.useEffect(() => {
    if (!root) return;
    const cache = getOrCreateCache(root);
    cache.loadedDirs = new Set(loadedDirsRef.current);
  }, [root, childrenByDir, loadErrorsByDir]);

  // Drop the cache entry for this root on unmount when no data was loaded
  // (e.g. user opened the tab and immediately switched projects before any
  // listDirectory round-trip). A populated entry stays so the next mount
  // rehydrates instantly.
  React.useEffect(() => () => {
    if (!root) return;
    const cache = touchCache(root);
    if (cache && cache.loadedDirs.size === 0 && Object.keys(cache.childrenByDir).length === 0) {
      dropCacheForRoot(root);
    }
  }, [root]);

  const EMPTY_PATHS: string[] = React.useMemo(() => [], []);
  const EMPTY_CONTEXT_TABS: Array<{ mode: string; targetPath: string | null }> = React.useMemo(() => [], []);
  const expandedPaths = useFilesViewTabsStore((state) => (root ? (state.byRoot[root]?.expandedPaths ?? EMPTY_PATHS) : EMPTY_PATHS));
  const selectedPath = useFilesViewTabsStore((state) => (root ? (state.byRoot[root]?.selectedPath ?? null) : null));
  const setSelectedPath = useFilesViewTabsStore((state) => state.setSelectedPath);
  const removeOpenPathsByPrefix = useFilesViewTabsStore((state) => state.removeOpenPathsByPrefix);
  const toggleExpandedPath = useFilesViewTabsStore((state) => state.toggleExpandedPath);
  const collapseAllExpandedPaths = useFilesViewTabsStore((state) => state.collapseAllExpandedPaths);
  const contextTabs = useUIStore((state) => (root ? (state.contextPanelByDirectory[root]?.tabs ?? EMPTY_CONTEXT_TABS) : EMPTY_CONTEXT_TABS));
  const openContextFilePaths = React.useMemo(() => new Set(
    contextTabs
      .map((tab) => (tab.mode === 'file' ? tab.targetPath : null))
      .filter((targetPath): targetPath is string => typeof targetPath === 'string' && targetPath.length > 0)
      .map((targetPath) => normalizeDirectoryPathKey(targetPath))
  ), [contextTabs]);

  const handleRevealPath = React.useCallback((targetPath: string) => {
    if (!files.revealPath) return;
    void files.revealPath(targetPath).catch(() => {
      toast.error("Failed to reveal path");
    });
  }, [files]);

  const mapDirectoryEntries = React.useCallback((dirPath: string, entries: Array<{ name: string; path: string; isDirectory: boolean }>): FileNode[] => {
    const nodes = entries
      .filter((entry) => entry && typeof entry.name === 'string' && entry.name.length > 0)
      .filter((entry) => !isAlwaysHiddenEntryName(entry.name) && (showGitignored || !shouldIgnoreEntryName(entry.name)))
      .map<FileNode>((entry) => {
        const name = entry.name;
        const normalizedEntryPath = normalizeDirectoryPathKey(entry.path || '');
        const path = normalizedEntryPath
          ? (isAbsolutePath(normalizedEntryPath)
            ? normalizedEntryPath
            : normalizeDirectoryPathKey(`${dirPath}/${normalizedEntryPath}`))
          : normalizeDirectoryPathKey(`${dirPath}/${name}`);
        const type = entry.isDirectory ? 'directory' : 'file';
        const extension = type === 'file' && name.includes('.') ? name.split('.').pop()?.toLowerCase() : undefined;
        return { name, path, type, extension };
      });

    return sortNodes(nodes);
  }, [showGitignored]);

  const loadDirectory = React.useCallback(async (dirPath: string, isCancelled?: () => boolean) => {
    const normalizedDir = normalizeDirectoryPathKey(dirPath.trim());
    if (!normalizedDir) return;

    if (loadedDirsRef.current.has(normalizedDir) || inFlightDirsRef.current.has(normalizedDir)) return;

    inFlightDirsRef.current = new Set(inFlightDirsRef.current);
    inFlightDirsRef.current.add(normalizedDir);

    const listPromise = files.listDirectory
      ? files.listDirectory(normalizedDir).then((result) => result.entries.map((entry) => ({
        name: entry.name,
        path: entry.path,
        isDirectory: entry.isDirectory,
      })))
      : listLocalDirectory(normalizedDir).then((result) => result.map((entry) => ({
        name: entry.name,
        path: entry.path,
        isDirectory: entry.isDirectory,
      })));

    try {
      const entries = await listPromise;
      if (isCancelled?.()) return;
      const mapped = mapDirectoryEntries(normalizedDir, entries);

      loadedDirsRef.current = new Set(loadedDirsRef.current);
      loadedDirsRef.current.add(normalizedDir);
      setLoadErrorsByDir((prev) => {
        if (!prev[normalizedDir]) return prev;
        const next = { ...prev };
        delete next[normalizedDir];
        return next;
      });
      setChildrenByDir((prev) => ({ ...prev, [normalizedDir]: mapped }));
    } catch (error) {
      if (isCancelled?.()) return;
      const message = error instanceof Error ? error.message : String(error ?? '');
      console.error('Failed to load sidebar directory:', error);
      setLoadErrorsByDir((prev) => ({
        ...prev,
        [normalizedDir]: message,
      }));
    } finally {
      inFlightDirsRef.current = new Set(inFlightDirsRef.current);
      inFlightDirsRef.current.delete(normalizedDir);
    }
  }, [files, mapDirectoryEntries]);

  const refreshRoot = React.useCallback(async () => {
    if (!root) return;

    // Cancel any previous refresh so stale results for the old root don't
    // land after the user switches projects.
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;

    try {
      // Refresh root and every expanded directory under it, but keep the
      // cached children visible while re-fetching so the tree stays expanded
      // and does not flash/collapse. Read expanded paths from the store at
      // call time so this callback stays stable when directories are toggled.
      const currentExpanded = useFilesViewTabsStore.getState().byRoot[root]?.expandedPaths ?? [];
      const rootPrefix = root.endsWith('/') ? root : `${root}/`;
      const normalizedExpanded = currentExpanded
        .map((p) => normalizeDirectoryPathKey(p))
        .filter((normalized): normalized is string =>
          Boolean(normalized) && normalized !== root && normalized.startsWith(rootPrefix),
        );
      const pathsToRefresh = [root, ...normalizedExpanded];

      loadedDirsRef.current = new Set(loadedDirsRef.current);
      for (const dirPath of pathsToRefresh) {
        loadedDirsRef.current.delete(dirPath);
      }

      setLoadErrorsByDir((prev) => {
        if (Object.keys(prev).length === 0) return prev;
        const next = { ...prev };
        let changed = false;
        for (const dirPath of pathsToRefresh) {
          if (dirPath in next) {
            delete next[dirPath];
            changed = true;
          }
        }
        return changed ? next : prev;
      });

      const isCancelled = () => controller.signal.aborted;

      // Load root first, then expanded children with the same 3-at-a-time
      // concurrency limit used on startup to avoid API stampede.
      await loadDirectory(root, isCancelled);
      for (let i = 0; i < normalizedExpanded.length && !controller.signal.aborted; i += 3) {
        const batch = normalizedExpanded.slice(i, i + 3);
        await Promise.all(batch.map((dirPath) => loadDirectory(dirPath, isCancelled)));
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      console.error('Failed to refresh sidebar tree:', error);
    } finally {
      if (refreshAbortRef.current === controller) {
        refreshAbortRef.current = null;
      }
    }
  }, [loadDirectory, root]);

  /**
   * Incrementally refresh a single directory without nuking the rest of the
   * tree.  Only the given directory is reloaded in-place; every other expanded
   * directory keeps its cached children so the UI does not flash/reset.
   */
  const refreshDirectory = React.useCallback(async (dirPath: string) => {
    if (!dirPath) {
      await refreshRoot();
      return;
    }
    const normalized = normalizeDirectoryPathKey(dirPath);
    loadedDirsRef.current = new Set(loadedDirsRef.current);
    loadedDirsRef.current.delete(normalized);
    inFlightDirsRef.current = new Set(inFlightDirsRef.current);
    inFlightDirsRef.current.delete(normalized);
    await loadDirectory(normalized);
  }, [loadDirectory, refreshRoot]);

  const clearSelectedPath = React.useCallback(() => {
    if (root) setSelectedPath(root, null);
  }, [root, setSelectedPath]);
  const {
    operation: activeDialog,
    target: dialogData,
    inputValue: dialogInputValue,
    setInputValue: setDialogInputValue,
    submitting: isDialogSubmitting,
    inputRef: dialogInputRef,
    open: handleOpenDialog,
    close: handleCloseDialog,
    submit: handleDialogSubmit,
    capabilities: { canCreateFile, canCreateFolder, canRename, canDelete },
  } = useFileOperations({
    files,
    root,
    selectedPath: selectedPath ?? '',
    refreshDirectory,
    removeOpenPathsByPrefix,
    clearSelectedPath,
  });
  const canReveal = Boolean(files.revealPath);
  const fileRowPermissions = React.useMemo(
    () => ({ canRename, canCreateFile, canCreateFolder, canDelete, canReveal }),
    [canRename, canCreateFile, canCreateFolder, canDelete, canReveal],
  );

  React.useEffect(() => {
    if (!root) return;

    // Cancel any pending refresh so stale directory listings don't land after
    // the user switches projects or toggles showGitignored.
    refreshAbortRef.current?.abort();
    loadedDirsRef.current = new Set();
    inFlightDirsRef.current = new Set();
    setLoadErrorsByDir({});
    setChildrenByDir((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    void loadDirectory(root);
  }, [loadDirectory, root, showGitignored]);

  React.useEffect(() => {
    if (!root || expandedPaths.length === 0) return;

    // Sort by depth so parent dirs load before children
    const rootPrefix = root.endsWith('/') ? root : `${root}/`;
    const toLoad = expandedPaths
      .map((p) => normalizeDirectoryPathKey(p))
      .filter((normalized): normalized is string =>
        !!normalized &&
        normalized !== root &&
        normalized.startsWith(rootPrefix) &&
        !loadedDirsRef.current.has(normalized) &&
        !inFlightDirsRef.current.has(normalized),
      )
      .sort((a, b) => a.split('/').length - b.split('/').length);

    if (toLoad.length === 0) return;

    // Load with concurrency limit to avoid API stampede on startup.
    // Each per-dir fetch gets a cancellation predicate so the load stops
    // touching state once the effect tears down (e.g. user collapses the
    // directory or the directory list changes mid-flight).
    let cancelled = false;
    const isCancelled = () => cancelled;
    void (async () => {
      for (let i = 0; i < toLoad.length && !cancelled; i += 3) {
        const batch = toLoad.slice(i, i + 3);
        await Promise.all(batch.map((dir) => loadDirectory(dir, isCancelled)));
      }
    })();
    return () => { cancelled = true; };
  }, [expandedPaths, loadDirectory, root]);

  // --- Git status helpers (matching FilesView) ---
  //
  // statusByPath / badgeByDir are precomputed once per gitStatus change so the
  // tree render is O(1) per node instead of O(N) per node. Without these
  // maps, a deep tree with 200 files and 40 directories would do ~8000
  // string comparisons on every render.

  const statusByPath = React.useMemo(() => {
    const map = new Map<string, FileStatus>();
    if (!gitStatus?.files) return map;
    for (const file of gitStatus.files) {
      if (file.index === 'A' || file.working_dir === '?') {
        map.set(file.path, 'git-added');
      } else if (file.index === 'D') {
        map.set(file.path, 'git-deleted');
      } else if (file.index === 'M' || file.working_dir === 'M') {
        map.set(file.path, 'git-modified');
      }
    }
    return map;
  }, [gitStatus]);

  const badgeByDir = React.useMemo(() => {
    const map = new Map<string, { modified: number; added: number }>();
    if (!gitStatus?.files || !root) return map;
    for (const file of gitStatus.files) {
      const isModified = file.index === 'M' || file.working_dir === 'M';
      const isAdded = file.index === 'A' || file.working_dir === '?';
      if (!isModified && !isAdded) continue;
      const segments = file.path.split('/');
      if (segments.length <= 1) continue;
      let currentDir = root;
      for (let i = 0; i < segments.length - 1; i++) {
        currentDir = currentDir.endsWith('/') ? `${currentDir}${segments[i]}` : `${currentDir}/${segments[i]}`;
        let entry = map.get(currentDir);
        if (!entry) {
          entry = { modified: 0, added: 0 };
          map.set(currentDir, entry);
        }
        if (isModified) entry.modified++;
        if (isAdded) entry.added++;
      }
    }
    return map;
  }, [gitStatus, root]);

  // A git change beats "open in a tab": open files already show as tabs. The
  // selected file's row is highlighted already, so it needs no open dot.
  const getFileStatus = React.useCallback((path: string): FileStatus | null => {
    const rootPrefix = root.endsWith('/') ? root : `${root}/`;
    const relative = path.startsWith(rootPrefix) ? path.slice(rootPrefix.length) : path;
    const change = statusByPath.get(relative);
    if (change) return change;
    return openContextFilePaths.has(path) && path !== selectedPath ? 'open' : null;
  }, [openContextFilePaths, statusByPath, root, selectedPath]);

  const getFolderBadge = React.useCallback((dirPath: string): { modified: number; added: number } | null => {
    if (badgeByDir.size === 0) return null;
    const entry = badgeByDir.get(dirPath);
    if (!entry) return null;
    return entry.modified + entry.added > 0 ? entry : null;
  }, [badgeByDir]);

  // --- File operations ---

  const openEditorFile = useOpenContextEditorFile(root);
  const handleOpenFile = React.useCallback((node: FileNode) => openEditorFile(node.path), [openEditorFile]);

  // Reveal the selected file wherever it was opened from (search, the changed
  // files list, a link in chat): expand its folders, then bring its row into
  // view once it renders. Only a new selection reveals, so folders the user
  // collapses afterwards stay collapsed.
  const expandPaths = useFilesViewTabsStore((state) => state.expandPaths);
  const treeListRef = React.useRef<HTMLUListElement | null>(null);
  const pendingRevealRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (!root || !selectedPath) return;
    pendingRevealRef.current = selectedPath;
    const ancestors = getAncestorPaths(selectedPath, root);
    if (ancestors.length === 0) return;
    expandPaths(root, ancestors);
    for (const path of ancestors) void loadDirectory(path);
    // loadDirectory changes with the gitignored setting; that is not a new selection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expandPaths, root, selectedPath]);
  // A folder named in the open file's path bar: open the tree to it and bring
  // it to the top, clearing any search so the tree itself shows.
  const fileTreeReveal = useUIStore((state) => state.fileTreeReveal);
  const clearFileTreeReveal = useUIStore((state) => state.clearFileTreeReveal);
  const revealBlockRef = React.useRef<ScrollLogicalPosition>('nearest');
  React.useEffect(() => {
    if (!root || !fileTreeReveal) return;
    const target = fileTreeReveal.path;
    clearFileTreeReveal();
    setSearchQuery('');
    if (normalizeDirectoryPathKey(target) === normalizeDirectoryPathKey(root)) {
      treeListRef.current?.firstElementChild?.scrollIntoView({ block: 'start' });
      return;
    }
    // The folder's own path counts as an ancestor of a child inside it.
    const folders = getAncestorPaths(`${target}/_`, root);
    if (folders.length === 0) return;
    pendingRevealRef.current = target;
    revealBlockRef.current = 'start';
    expandPaths(root, folders);
    for (const path of folders) void loadDirectory(path);
    // loadDirectory changes with the gitignored setting; that is not a new request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clearFileTreeReveal, expandPaths, fileTreeReveal, root]);
  React.useEffect(() => {
    const target = pendingRevealRef.current;
    const list = treeListRef.current;
    if (!target || !list) return;
    const row = list.querySelector<HTMLElement>(`[data-tree-path="${CSS.escape(target)}"]`);
    if (!row) return;
    pendingRevealRef.current = null;
    row.scrollIntoView({ block: revealBlockRef.current });
    revealBlockRef.current = 'nearest';
  }, [childrenByDir, expandedPaths, searchActive]);

  const toggleDirectory = React.useCallback(async (dirPath: string) => {
    const normalized = normalizeDirectoryPathKey(dirPath);
    if (!root) return;

    toggleExpandedPath(root, normalized);
    if (!loadedDirsRef.current.has(normalized)) {
      await loadDirectory(normalized);
    }
  }, [loadDirectory, root, toggleExpandedPath]);

  // --- Tree rendering (matching FilesView with indent guides) ---

  function renderTree(dirPath: string, depth: number): React.ReactNode {
    const nodes = childrenByDir[dirPath] ?? [];

    return nodes.map((node) => {
      const isDir = node.type === 'directory';
      const isExpanded = isDir && expandedPaths.includes(node.path);
      const isActive = selectedPath === node.path;

      return (
        <li key={node.path} className="relative" data-tree-path={node.path}>
          <MemoizedFileRow
            node={node}
            root={root}
            isExpanded={isExpanded}
            isActive={isActive}
            isBrowserClient={isBrowserClient}
            status={!isDir ? getFileStatus(node.path) : undefined}
            badge={isDir ? getFolderBadge(node.path) : undefined}
            permissions={fileRowPermissions}
            downloadFile={files.downloadFile}
            onSelect={handleOpenFile}
            onToggle={toggleDirectory}
            onRevealPath={handleRevealPath}
            onOpenDialog={handleOpenDialog}
          />
          {isDir && isExpanded && (
            <ul className="relative ml-[15px] flex flex-col border-l border-border/50 pl-1.5">
              {loadErrorsByDir[node.path] ? (
                <li className="flex items-center gap-2 px-2 py-1 typography-meta text-muted-foreground">
                  <span className="min-w-0 flex-1 truncate text-[var(--status-error)]" title={loadErrorsByDir[node.path]}>{loadErrorsByDir[node.path]}</span>
                  <Button variant="ghost" size="xs" className="h-6 gap-1" onClick={() => void refreshDirectory(node.path)}>
                    <Icon name="refresh" className="h-3.5 w-3.5" />
                    {"Refresh"}
                  </Button>
                </li>
              ) : null}
              {renderTree(node.path, depth + 1)}
            </ul>
          )}
        </li>
      );
    });
  }

  const hasTree = Boolean(root && childrenByDir[root]);
  const rootLoadError = root ? loadErrorsByDir[root] : null;

  return (
    <section className="flex h-full min-h-0 flex-col overflow-hidden">
      {/* Same height as the editor's path bar beside it, so the rules line up. */}
      <div ref={toolbarRef} className="flex h-9 shrink-0 items-center gap-0.5 border-b border-border/60 pl-1.5 pr-1">
        {onBackToFile ? (
          // Labelled: an arrow alone does not say the file is behind the tree.
          <Button variant="ghost" size="xs" onClick={onBackToFile} className="mr-1 shrink-0 text-muted-foreground hover:text-foreground">
            <Icon name="arrow-left" className="size-3.5" />
            {"Back to file"}
          </Button>
        ) : null}
        <div className="relative min-w-0 flex-1">
          <Icon name="search" className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-subtle-foreground" />
          <Input
            ref={searchInputRef}
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || !searchQuery) return;
              event.preventDefault();
              setSearchQuery('');
            }}
            // The column can be narrow; the label says what is searched.
            placeholder={"Search"}
            aria-label={"Search files"}
            className="h-7 rounded-md bg-transparent pl-7 pr-7 typography-meta ring-0 md:typography-meta placeholder:text-subtle-foreground focus:ring-1"
          />
          {searchQuery.trim().length > 0 ? (
            <button
              type="button"
              aria-label={"Clear search"}
              title={"Clear search"}
              className="absolute right-1.5 top-1/2 inline-flex size-4 -translate-y-1/2 items-center justify-center text-muted-foreground hover:text-foreground"
              onClick={() => {
                setSearchQuery('');
                searchInputRef.current?.focus();
              }}
            >
              <Icon name="close" className="size-3.5" />
            </button>
          ) : null}
        </div>
        {toolbarNarrow ? (
          // A narrow tree keeps the search wide: its actions share one menu.
          <DropdownMenu>
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex shrink-0">
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="sm" className="size-7 p-0" aria-label={"File actions"}>
                      <Icon name="more-fill" className="size-4" />
                    </Button>
                  </DropdownMenuTrigger>
                </span>
              </TooltipTrigger>
              <TooltipContent side="bottom" sideOffset={6}>{"File actions"}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="end" side="bottom">
              {canCreateFile ? (
                <DropdownMenuItem onClick={() => handleOpenDialog('createFile', { path: currentDirectory, type: 'directory' })}>
                  <Icon name="file-add" className="mr-2 size-4" /> {"New file"}
                </DropdownMenuItem>
              ) : null}
              {canCreateFolder ? (
                <DropdownMenuItem onClick={() => handleOpenDialog('createFolder', { path: currentDirectory, type: 'directory' })}>
                  <Icon name="folder-add" className="mr-2 size-4" /> {"New folder"}
                </DropdownMenuItem>
              ) : null}
              {canCreateFile || canCreateFolder ? <DropdownMenuSeparator /> : null}
              <DropdownMenuItem onClick={() => void refreshRoot()}>
                <Icon name="refresh" className="mr-2 size-4" /> {"Refresh"}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => {
                  if (root) collapseAllExpandedPaths(root);
                }}
              >
                <Icon name="collapse-vertical" className="mr-2 size-4" /> {"Collapse all folders"}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <>
          {canCreateFile || canCreateFolder ? (
            <DropdownMenu>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex shrink-0">
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="sm" className="size-7 p-0" aria-label={"New file or folder"}>
                        <Icon name="add" className="size-4" />
                      </Button>
                    </DropdownMenuTrigger>
                  </span>
                </TooltipTrigger>
                <TooltipContent side="bottom" sideOffset={6}>{"New file or folder"}</TooltipContent>
              </Tooltip>
              <DropdownMenuContent align="end" side="bottom">
                {canCreateFile ? (
                  <DropdownMenuItem onClick={() => handleOpenDialog('createFile', { path: currentDirectory, type: 'directory' })}>
                    <Icon name="file-add" className="mr-2 size-4" /> {"New file"}
                  </DropdownMenuItem>
                ) : null}
                {canCreateFolder ? (
                  <DropdownMenuItem onClick={() => handleOpenDialog('createFolder', { path: currentDirectory, type: 'directory' })}>
                    <Icon name="folder-add" className="mr-2 size-4" /> {"New folder"}
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="inline-flex shrink-0">
                <Button variant="ghost" size="sm" onClick={() => void refreshRoot()} className="size-7 p-0" aria-label={"Refresh"}>
                  <Icon name="refresh" className="size-4" />
                </Button>
              </span>
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={6}>{"Refresh"}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="inline-flex shrink-0">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    if (root) collapseAllExpandedPaths(root);
                  }}
                  className="size-7 p-0"
                  aria-label={"Collapse all folders"}
                >
                  <Icon name="collapse-vertical" className="size-4" />
                </Button>
              </span>
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={6}>{"Collapse all folders"}</TooltipContent>
          </Tooltip>
          </>
        )}
      </div>

      <ScrollableOverlay outerClassName="flex-1 min-h-0" className="px-1 py-2">
        <ul ref={treeListRef} className="flex flex-col">
          {searchActive && searching ? (
            <li className="flex items-center gap-1.5 px-2 py-1 typography-meta text-muted-foreground">
              <WorkingMark className="size-4" />
              {"Searching..."}
            </li>
          ) : searchActive && searchFailed ? (
            <li className="px-2 py-1 typography-meta text-[var(--status-error)]">{"Search failed. Edit the search to try again."}</li>
          ) : searchActive && searchResults.length === 0 ? (
            <li className="px-2 py-1 typography-meta text-muted-foreground text-pretty">{`No files match “${searchQuery.trim()}”.`}</li>
          ) : searchActive ? (
            searchResults.map((node) => {
              const relativePath = node.relativePath || getDisplayPath(root ?? '', node.path);
              return (
                <li key={node.path}>
                  <FileListRow
                    path={relativePath || node.path}
                    status={getFileStatus(node.path)}
                    active={selectedPath === node.path}
                    match={searchQuery}
                    onClick={() => void handleOpenFile(node)}
                    onDragStart={(e) => {
                      if (!relativePath || relativePath === '.') return;
                      e.dataTransfer.setData('application/x-pichamber-file-path', relativePath);
                      e.dataTransfer.effectAllowed = 'copy';
                    }}
                  />
                </li>
              );
            })
          ) : rootLoadError ? (
            <li className="flex flex-col gap-2 px-2 py-1 typography-meta text-muted-foreground">
              <span>{rootLoadError}</span>
              <Button variant="outline" size="xs" className="w-fit gap-1.5" onClick={() => void refreshRoot()}>
                <Icon name="refresh" className="h-3.5 w-3.5" />
                {"Refresh"}
              </Button>
            </li>
          ) : hasTree && root ? (
            renderTree(root, 0)
          ) : (
            <li className="px-2 py-1 typography-meta text-muted-foreground">{"Loading..."}</li>
          )}
        </ul>
      </ScrollableOverlay>

      {/* CRUD dialogs (matching FilesView) */}
      <Dialog open={!!activeDialog} onOpenChange={(open) => !open && handleCloseDialog()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {activeDialog === 'createFile' && "Create file"}
              {activeDialog === 'createFolder' && "Create folder"}
              {activeDialog === 'rename' && "Rename"}
              {activeDialog === 'delete' && "Delete"}
            </DialogTitle>
            <DialogDescription>
              {activeDialog === 'createFile' && `Create a new file in ${dialogData?.path ?? 'root'}`}
              {activeDialog === 'createFolder' && `Create a new folder in ${dialogData?.path ?? 'root'}`}
              {activeDialog === 'rename' && `Rename ${dialogData?.name ?? ''}`}
              {activeDialog === 'delete' && `Are you sure you want to delete ${dialogData?.name ?? ''}? This action cannot be undone.`}
            </DialogDescription>
          </DialogHeader>

          {activeDialog !== 'delete' && (
            <div className="py-4">
              <Input
                ref={dialogInputRef}
                value={dialogInputValue}
                onChange={(e) => setDialogInputValue(e.target.value)}
                placeholder={activeDialog === 'rename' ? "New name" : "Name"}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    void handleDialogSubmit();
                  }
                }}
                autoFocus
              />
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={handleCloseDialog} disabled={isDialogSubmitting}>
              {"Cancel"}
            </Button>
            <Button
              variant={activeDialog === 'delete' ? 'destructive' : 'default'}
              onClick={() => void handleDialogSubmit()}
              disabled={isDialogSubmitting || (activeDialog !== 'delete' && !dialogInputValue.trim())}
            >
              {isDialogSubmitting ? <WorkingMark className="size-4" /> : (
                activeDialog === 'delete' ? "Delete" : "Confirm"
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
};
