import React from 'react';
import { runtimeFetch } from '@/lib/runtime-fetch';

import { toast } from '@/components/ui';
import { copyTextToClipboard } from '@/lib/clipboard';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { languageByExtension, loadLanguageByExtension } from '@/lib/codemirror/languageByExtension';
import { createFlexokiCodeMirrorTheme } from '@/lib/codemirror/flexokiTheme';
import { shikiHighlightExtension } from '@/lib/codemirror/shikiHighlight';
import { getResolvedShikiTheme } from '@/lib/shiki/appThemeRegistry';
import { useDeviceInfo } from '@/lib/device';
import { cn, hasModifier } from '@/lib/utils';
import { getLanguageFromExtension, getImageMimeType, isBinaryFile, isDrawioFile, isImageFile, isPdfFile, isSvgFile } from '@/lib/toolHelpers';
import { getClientPlatform } from '@/lib/platform';
import { getRuntimeUrlResolver } from '@/lib/runtime-url';
import { getOutsideFileGrant } from '@/lib/outsideFileGrants';
import { DiagramEditor } from '@/components/diagram/DiagramEditor';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { EditorView } from '@codemirror/view';
import type { Extension } from '@codemirror/state';
import { useThemeSystem } from '@/contexts/useThemeSystem';
import { useUIStore } from '@/stores/useUIStore';
import { useFilesViewTabsStore } from '@/stores/useFilesViewTabsStore';
import { useGitStatus } from '@/stores/useGitStore';
import { useFilesViewShowGitignored } from '@/lib/filesViewShowGitignored';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useTransientValue } from '@/hooks/useTransientValue';
import { Icon } from "@/components/icon/Icon";
import { ensurePierreThemeRegistered } from '@/lib/shiki/appThemeRegistry';
import { getDefaultTheme } from '@/lib/theme/themes';
import { isBrowserClientRuntime, isDesktopLocalOriginActive, isDesktopShell, openDesktopFileInApp, openDesktopPath } from '@/lib/desktop';
import { useOpenInAppsStore } from '@/stores/useOpenInAppsStore';
import { sessionEvents } from '@/lib/sessionEvents';
import { MobileFilesChrome } from './files/MobileFilesChrome';
import { Dialogs } from './files/FilesViewDialogs';
import { type FileStatus } from './files/FilesViewChrome';
import {
  MAX_VIEW_CHARS,
  getAncestorPaths,
  getDisplayPath,
  getParentDirectoryPath,
  isDirectoryReadError,
  isFileMissingError,
  isHtmlFile,
  isJsonFile,
  isMarkdownFile,
  isPathWithinRoot,
  normalizePath,
  toComparablePath,
  type FileLineEnding,
  type FileNode,
  type FileStatSnapshot,
} from './files/filesViewModel';
import { useAssetAuthRefresh } from './files/useAssetAuthRefresh';
import { FileViewerContent } from './files/FileViewerContent';
import { useFileOperations } from './files/useFileOperations';
import { loadFileDocument } from './files/loadFileDocument';
import { useDirtyFileNavigation, type DirtyFileNavigationIntent } from './files/useDirtyFileNavigation';
import { useFileEditorNavigation } from './files/useFileEditorNavigation';
import { useFileEditorSave, type FileEditorConflict } from './files/useFileEditorSave';
import { useFileStatReconciliation } from './files/useFileStatReconciliation';
import { shouldInvalidateLoadedRevision, type FileRevisionScope } from './files/fileRevisionCache';
import { FileSaveConflictDialog } from './files/FileSaveConflictDialog';
import { useFileViewerModes } from './files/useFileViewerModes';
import { useLspEditorExtension } from '@/lib/lsp/useLspEditorExtension';
import { useFilesTree, shouldEnableFilesTree } from './files/useFilesTree';
import { useFilesViewSearch } from './files/useFilesViewSearch';
import { FileTabsRow } from './files/FileTabsRow';
import { FileViewerToolbar } from './files/FileViewerToolbar';
import { UnsavedChangesDialog } from './files/UnsavedChangesDialog';
import { FilesTreePanel } from './files/FilesTreePanel';
import { FilePathBar } from './files/FilePathBar';
import { FileActionsMenu } from './files/FileActionsMenu';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { getProjectDisplayLabel } from '@/lib/projectDisplayLabel';
import { GoToLineDialog } from './GoToLineDialog';
import { wrappedLineHangingIndent } from '@/lib/codemirror/hangingIndent';
import { classifyGitFileStatus, createFileTreeStatusIndex } from './files/fileTreeStatus';

interface FilesViewProps {
  mode?: 'full' | 'editor-only';
  chrome?: 'desktop' | 'mobile';
  onClose?: () => void;
  /**
   * Whether the surface is currently visible. Hidden surfaces keep cached
   * rows and dirty drafts but issue no tree polling; they resume once on
   * reactivation. Defaults to true for callers that mount only when visible
   * (e.g. MainLayout full view).
   */
  isVisible?: boolean;
}

export const FilesView: React.FC<FilesViewProps> = ({ mode = 'full', chrome = 'desktop', onClose, isVisible = true }) => {
  const { files, runtime } = useRuntimeAPIs();
  const mobileChrome = chrome === 'mobile';
  const { currentTheme, availableThemes, lightThemeId, darkThemeId } = useThemeSystem();
  const { isMobile, isTablet, screenWidth } = useDeviceInfo();
  const isBrowserClient = isBrowserClientRuntime(runtime.platform);
  const alwaysShowActions = isMobile || isTablet;
  const showGitignored = useFilesViewShowGitignored();

  const currentDirectory = useEffectiveDirectory() ?? '';
  const root = normalizePath(currentDirectory.trim());
  // Needs-tree policy: mobile (`chrome="mobile"`, always `editor-only`
  // today) browses directories through this hook, and `full` renders
  // `FilesTreePanel` from it. Desktop `editor-only` renders only the file
  // viewer — its tree column is the separate `SidebarFilesTree` — so the
  // tree is unused and stays disabled. Dirty drafts live in local editor
  // state, so gating the tree never discards unsaved content.
  const needsTree = shouldEnableFilesTree(chrome, mode);
  // editor-only hosts (desktop context panel, the mobile Files surface) bring
  // their own chrome — the open-file tabs row is redundant there.
  const showEditorTabsRow = mode !== 'editor-only';
  const suppressFileLoadingIndicator = mode === 'editor-only' && !isMobile;
  const gitStatus = useGitStatus(currentDirectory);

  const [searchQuery, setSearchQuery] = React.useState('');
  const searchInputRef = React.useRef<HTMLInputElement>(null);

  const [showMobilePageContent, setShowMobilePageContent] = React.useState(false);
  const [mobileDirectory, setMobileDirectory] = React.useState(root);
  const [mobileRefreshing, setMobileRefreshing] = React.useState(false);
  const [wrapLinesOverride, setWrapLinesOverride] = React.useState<boolean | null>(null);
  const wrapLinesByDefault = useUIStore((state) => state.wrapLinesByDefault);
  const wrapLines = wrapLinesOverride ?? wrapLinesByDefault;
  const setWrapLines = React.useCallback((value: boolean) => {
    setWrapLinesOverride(value);
  }, []);
  const [isFullscreen, setIsFullscreen] = React.useState(false);
  const [isSearchOpen, setIsSearchOpen] = React.useState(false);

  React.useEffect(() => {
    if (!mobileChrome) return;
    setMobileDirectory(root);
    setSearchQuery('');
    setShowMobilePageContent(false);
  }, [mobileChrome, root]);
  const toolbarDropdownOpenCountRef = React.useRef(0);

  const handleToolbarDropdownOpenChange = React.useCallback((open: boolean) => {
    toolbarDropdownOpenCountRef.current = Math.max(
      0,
      toolbarDropdownOpenCountRef.current + (open ? 1 : -1),
    );
  }, []);

  const lightTheme = React.useMemo(
    () => availableThemes.find((theme) => theme.metadata.id === lightThemeId) ?? getDefaultTheme(false),
    [availableThemes, lightThemeId],
  );
  const darkTheme = React.useMemo(
    () => availableThemes.find((theme) => theme.metadata.id === darkThemeId) ?? getDefaultTheme(true),
    [availableThemes, darkThemeId],
  );

  React.useEffect(() => {
    ensurePierreThemeRegistered(lightTheme);
    ensurePierreThemeRegistered(darkTheme);
  }, [lightTheme, darkTheme]);

  const EMPTY_PATHS: string[] = React.useMemo(() => [], []);
  const openPaths = useFilesViewTabsStore((state) => (root ? (state.byRoot[root]?.openPaths ?? EMPTY_PATHS) : EMPTY_PATHS));
  const selectedPath = useFilesViewTabsStore((state) => (root ? (state.byRoot[root]?.selectedPath ?? null) : null));
  const expandedPaths = useFilesViewTabsStore((state) => (root ? (state.byRoot[root]?.expandedPaths ?? EMPTY_PATHS) : EMPTY_PATHS));
  const removeOpenPath = useFilesViewTabsStore((state) => state.removeOpenPath);
  const removeOpenPathsByPrefix = useFilesViewTabsStore((state) => state.removeOpenPathsByPrefix);
  const removeExpandedPathsByPrefix = useFilesViewTabsStore((state) => state.removeExpandedPathsByPrefix);
  const setSelectedPath = useFilesViewTabsStore((state) => state.setSelectedPath);
  const toggleExpandedPath = useFilesViewTabsStore((state) => state.toggleExpandedPath);
  const expandPaths = useFilesViewTabsStore((state) => state.expandPaths);
  const {
    childrenByDir,
    loadErrorsByDir,
    isLoaded: isDirectoryLoaded,
    loadDirectory,
    refreshDirectory,
    refreshRoot,
  } = useFilesTree({
    files,
    root,
    activeDirectory: mobileChrome ? mobileDirectory : undefined,
    expandedPaths,
    chrome,
    showGitignored,
    removeExpandedPathsByPrefix,
    enabled: needsTree,
    visible: isVisible,
  });

  const toFileNode = React.useCallback((path: string): FileNode => {
    const normalized = normalizePath(path);
    const parts = normalized.split('/');
    const name = parts[parts.length - 1] || normalized;
    const extension = name.includes('.') ? name.split('.').pop()?.toLowerCase() : undefined;
    return {
      name,
      path: normalized,
      type: 'file',
      extension,
    };
  }, []);

  const openFiles = React.useMemo(() => openPaths.map(toFileNode), [openPaths, toFileNode]);
  const effectiveSelectedPath = React.useMemo(() => {
    if (selectedPath) {
      const comparableSelected = toComparablePath(selectedPath);
      if (openPaths.some((path) => toComparablePath(path) === comparableSelected)) {
        return selectedPath;
      }
    }
    return openPaths[0] ?? null;
  }, [openPaths, selectedPath]);
  const selectedFile = React.useMemo(() => (effectiveSelectedPath ? toFileNode(effectiveSelectedPath) : null), [effectiveSelectedPath, toFileNode]);
  const selectedFilePath = selectedFile?.path ?? '';

  React.useEffect(() => {
    if (!root || !selectedPath) return;
    const comparableSelected = toComparablePath(selectedPath);
    const selectedIsOpen = openPaths.some((path) => toComparablePath(path) === comparableSelected);
    if (!selectedIsOpen) {
      setSelectedPath(root, openPaths[0] ?? null);
    }
  }, [openPaths, root, selectedPath, setSelectedPath]);

  const selectedFileIsOutsideWorkspace = Boolean(root && selectedFilePath && !isPathWithinRoot(selectedFilePath, root));
  const selectedOutsideFileGrant = selectedFileIsOutsideWorkspace ? getOutsideFileGrant(selectedFilePath) : undefined;
  const selectedFileReadOptions = React.useMemo(
    () => ({
      allowOutsideWorkspace: mode === 'editor-only' && selectedFileIsOutsideWorkspace,
      outsideFileGrant: selectedOutsideFileGrant,
      directory: root || undefined,
    }),
    [mode, selectedFileIsOutsideWorkspace, selectedOutsideFileGrant, root],
  );

  // Editor tabs horizontal scroll fades
  const editorTabsScrollRef = React.useRef<HTMLDivElement>(null);
  const [editorTabsOverflow, setEditorTabsOverflow] = React.useState<{ left: boolean; right: boolean }>({ left: false, right: false });
  const updateEditorTabsOverflow = React.useCallback(() => {
    const el = editorTabsScrollRef.current;
    if (!el) return;
    setEditorTabsOverflow({
      left: el.scrollLeft > 2,
      right: el.scrollLeft + el.clientWidth < el.scrollWidth - 2,
    });
  }, []);
  const updateEditorTabsOverflowRef = React.useRef(updateEditorTabsOverflow);
  updateEditorTabsOverflowRef.current = updateEditorTabsOverflow;
  React.useEffect(() => {
    const el = editorTabsScrollRef.current;
    if (!el) return;
    const handler = () => updateEditorTabsOverflowRef.current();
    handler();
    el.addEventListener('scroll', handler, { passive: true });
    const ro = new ResizeObserver(handler);
    ro.observe(el);
    return () => {
      el.removeEventListener('scroll', handler);
      ro.disconnect();
    };
  }, [openFiles.length]);

  const [fileContent, setFileContent] = React.useState<string>('');
  const [fileLoading, setFileLoading] = React.useState(false);
  const [fileError, setFileError] = React.useState<string | null>(null);
  const [desktopImageSrc, setDesktopImageSrc] = React.useState<string>('');
  const desktopImageBlobUrlRef = React.useRef<string>('');

  const [loadedFilePath, setLoadedFilePath] = React.useState<string | null>(null);
  // Opaque read-content revision retained exact with buffer/runtime/path/
  // generation. `undefined` = unknown/legacy (no guard), `null` = missing.
  const [loadedFileRevision, setLoadedFileRevision] = React.useState<string | null | undefined>(undefined);
  const [loadedRevisionScope, setLoadedRevisionScope] = React.useState<{ runtimeKey: string; root: string; path: string; generation: number } | null>(null);
  const activeRuntimeKey = useFilesViewTabsStore((state) => state.activeRuntimeKey);
  const [saveConflictDetails, setSaveConflictDetails] = React.useState<{
    path: string;
    displayPath: string;
    exists: boolean;
    currentRevision: string | null;
    currentContent: string | null;
    /** Non-null when the conflict came from a Draw.io diagram save; the
     *  preserved diagram XML the Overwrite action must re-attempt. */
    diagramXml: string | null;
  } | null>(null);
  const [isResolvingConflict, setIsResolvingConflict] = React.useState(false);
  const [showConflictCompare, setShowConflictCompare] = React.useState(false);

  const [draftContent, setDraftContent] = React.useState('');
  const [loadedFileLineEnding, setLoadedFileLineEnding] = React.useState<FileLineEnding>('\n');
  const diagramEditorRef = React.useRef<React.ComponentRef<typeof DiagramEditor>>(null);
  const activeFileLoadIdRef = React.useRef(0);
  const loadingFilePathRef = React.useRef<string | null>(null);
  const [contentDetectedBinary, setContentDetectedBinary] = React.useState(false);
  const autoSaveEnabled = useUIStore((state) => state.autoSaveEnabled);
  const setAutoSaveEnabled = useUIStore((state) => state.setAutoSaveEnabled);

  const editorWrapperRef = React.useRef<HTMLDivElement | null>(null);

  const [contextMenuPath, setContextMenuPath] = React.useState<string | null>(null);
  const [rightClickMenuPath, setRightClickMenuPath] = React.useState<string | null>(null);
  const { value: copiedContent, show: showCopiedContent } = useTransientValue(false, 1200);
  const { value: copiedPath, show: showCopiedPath } = useTransientValue(false, 1200);
  const [isGoToLineOpen, setIsGoToLineOpen] = React.useState(false);

  const clearSelectedFile = React.useCallback(() => {
    if (root) setSelectedPath(root, null);
    setFileContent('');
    setFileError(null);
    setDesktopImageSrc('');
    setLoadedFilePath(null);
    setLoadedFileRevision(undefined);
    setLoadedRevisionScope(null);
    setSaveConflictDetails(null);
    setShowConflictCompare(false);
    if (isMobile) setShowMobilePageContent(false);
  }, [isMobile, root, setSelectedPath]);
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
    selectedPath: selectedFile?.path ?? '',
    refreshDirectory,
    removeOpenPathsByPrefix,
    clearSelectedPath: clearSelectedFile,
  });
  const canReveal = Boolean(files.revealPath);
  const canOpenInDesktopApp = isDesktopShell() && isDesktopLocalOriginActive();
  const openInApps = useOpenInAppsStore((state) => state.availableApps);
  const openInCacheStale = useOpenInAppsStore((state) => state.isCacheStale);
  const initializeOpenInApps = useOpenInAppsStore((state) => state.initialize);
  const loadOpenInApps = useOpenInAppsStore((state) => state.loadInstalledApps);

  React.useEffect(() => {
    if (!canOpenInDesktopApp) return;
    initializeOpenInApps();
  }, [canOpenInDesktopApp, initializeOpenInApps]);

  const handleRevealPath = React.useCallback((targetPath: string) => {
    if (!files.revealPath) return;
    void files.revealPath(targetPath).catch(() => {
      toast.error("Failed to reveal path");
    });
  }, [files]);

  const handleOpenInApp = React.useCallback(async (app: { id: string; appName: string }) => {
    if (!selectedFile?.path) {
      return;
    }

    const openedInApp = await openDesktopFileInApp(selectedFile.path, app.id, app.appName);
    if (openedInApp) {
      return;
    }

    const openedFile = await openDesktopPath(selectedFile.path, app.appName);
    if (openedFile) {
      return;
    }

    const fileDirectory = getParentDirectoryPath(selectedFile.path) || root;
    if (fileDirectory) {
      const openedDirectory = await openDesktopPath(fileDirectory, app.appName);
      if (openedDirectory) {
        return;
      }
    }
    toast.error(`Failed to open in ${app.appName}`);
  }, [root, selectedFile?.path]);

  // File navigation/editor state
  const fileEditorKeymap = useUIStore((state) => state.fileEditorKeymap);
  const settingsExpandedEditorToolbar = useUIStore((state) => state.expandedEditorToolbar);

  React.useEffect(() => {
    setDraftContent('');
  }, [selectedFile?.path]);

  const lastFilesViewDirRef = React.useRef<string>('');
  React.useEffect(() => {
    if (!root || lastFilesViewDirRef.current === root) return;
    lastFilesViewDirRef.current = root;
    setFileContent('');
    setFileError(null);
    setDesktopImageSrc('');
    setLoadedFilePath(null);
    setLoadedFileRevision(undefined);
    setLoadedRevisionScope(null);
    setSaveConflictDetails(null);
    setShowConflictCompare(false);
    setShowMobilePageContent(false);
  }, [root]);

  // Runtime switch with an identical path must never reuse the previous
  // runtime's bytes or revision. Tabs already reset per runtime; local
  // content/revision follows the same boundary.
  const lastFilesViewRuntimeRef = React.useRef<string>(activeRuntimeKey);
  React.useEffect(() => {
    if (lastFilesViewRuntimeRef.current === activeRuntimeKey) return;
    lastFilesViewRuntimeRef.current = activeRuntimeKey;
    activeFileLoadIdRef.current += 1;
    loadingFilePathRef.current = null;
    setFileContent('');
    setDraftContent('');
    setFileError(null);
    setFileLoading(false);
    setDesktopImageSrc('');
    setLoadedFilePath(null);
    setLoadedFileRevision(undefined);
    setLoadedRevisionScope(null);
    setSaveConflictDetails(null);
    setShowConflictCompare(false);
    setContentDetectedBinary(false);
  }, [activeRuntimeKey]);

  const searchDirectory = mobileChrome ? mobileDirectory : currentDirectory;
  const { results: searchResults, searching, failed: searchFailed } = useFilesViewSearch({
    directory: searchDirectory,
    query: searchQuery,
    chrome,
    showGitignored,
  });

  const readFileEntry = React.useCallback(async (path: string, options?: { allowOutsideWorkspace?: boolean; outsideFileGrant?: string; optional?: boolean }): Promise<{ content: string; revision?: string | null; exists?: boolean }> => {
    if (files.readFile) {
      const result = await files.readFile(path, { ...(options ?? {}), directory: root || undefined });
      return { content: result.content ?? '', revision: result.revision, exists: result.exists };
    }

    const params = new URLSearchParams({ path });
    if (options?.allowOutsideWorkspace) {
      params.set('allowOutsideWorkspace', 'true');
    }
    if (options?.outsideFileGrant) {
      params.set('outsideFileGrant', options.outsideFileGrant);
    }
    if (options?.optional) {
      params.set('optional', 'true');
    }
    if (root) {
      params.set('directory', root);
    }
    const response = await runtimeFetch(`/api/fs/read?${params.toString()}`, {
      cache: options?.optional ? 'no-store' : 'default',
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: response.statusText }));
      throw new Error((error as { error?: string }).error || "Failed to read file");
    }
    const content = await response.text();
    const rawRevision = response.headers?.get?.('x-pichamber-file-revision');
    const existsHeader = response.headers?.get?.('x-pichamber-file-exists');
    const exists = existsHeader === 'false' ? false : true;
    return {
      content,
      revision: typeof rawRevision === 'string' && rawRevision.length > 0 ? rawRevision : (exists ? undefined : null),
      exists,
    };
  }, [files, root]);

  const readFileStat = React.useCallback(async (path: string, options?: { allowOutsideWorkspace?: boolean; outsideFileGrant?: string; knownRevision?: string | null }): Promise<FileStatSnapshot | null> => {
    if (files.statFile) {
      const result = await files.statFile(path, { ...(options ?? {}), directory: root || undefined });
      return {
        path: result.path,
        size: result.size,
        mtimeMs: result.mtimeMs,
        revision: result.revision,
      };
    }
    return null;
  }, [files, root]);

  React.useEffect(() => {
    if (!root || !files.statFile || openPaths.length === 0) {
      return;
    }

    let cancelled = false;
    const paths = [...openPaths];

    void Promise.all(paths.map(async (path) => {
      try {
        const stat = await files.statFile?.(path, { directory: root || undefined });
        if (!cancelled && stat && !stat.isFile) {
          removeOpenPathsByPrefix(root, path);
        }
      } catch (error) {
        if (!cancelled && isFileMissingError(error)) {
          removeOpenPathsByPrefix(root, path);
        }
      }
    }));

    return () => {
      cancelled = true;
    };
  }, [files, openPaths, removeOpenPathsByPrefix, root]);

  const displayedContent = React.useMemo(() =>
    fileContent.length > MAX_VIEW_CHARS
      ? `${fileContent.slice(0, MAX_VIEW_CHARS)}\n\n… truncated …`
      : fileContent,
    [fileContent]
  );

  const isDirty = draftContent !== displayedContent;
  const readSelectedFileStat = React.useCallback(
    (path: string, options?: { knownRevision?: string | null }) => readFileStat(path, { ...selectedFileReadOptions, ...options }),
    [readFileStat, selectedFileReadOptions],
  );
  const reloadExternallyChangedFile = React.useCallback(() => {
    // The selection effect observes this reset and performs exactly one reload.
    // Dirty drafts never reach here (the reconciler skips them), so clearing
    // the revision is safe: the reload captures a fresh one.
    setLoadedFilePath(null);
    setLoadedFileRevision(undefined);
    setLoadedRevisionScope(null);
  }, []);
  const { recordStat: recordLoadedFileStat } = useFileStatReconciliation({
    selectedPath: selectedFile?.path ?? null,
    loadedPath: loadedFilePath,
    isDirty,
    readStat: readSelectedFileStat,
    onExternalChange: reloadExternallyChangedFile,
  });
  // Assigned right after useFileViewerModes resolves; lets handleFileSaved
  // keep the diagram buffers in sync without a hook-order dependency cycle.
  const recordDiagramContentRef = React.useRef<((content: string) => void) | null>(null);

  const handleFileSaved = React.useCallback((path: string, content: string, revision?: string | null, scope?: FileRevisionScope | null) => {
    setFileContent(content);
    // Bind the saved revision to the save's captured authority (runtime/root/
    // path/generation), not to whatever is current at completion time; the
    // save hook has already dropped stale completions.
    const savedGeneration = scope?.generation ?? activeFileLoadIdRef.current;
    if (typeof revision !== 'undefined') {
      setLoadedFileRevision(revision);
      setLoadedRevisionScope({
        runtimeKey: scope?.runtimeKey ?? activeRuntimeKey,
        root: scope?.root ?? root,
        path,
        generation: savedGeneration,
      });
    }
    if (root && isPathWithinRoot(path, root)) {
      const relativePath = getDisplayPath(root, path);
      if (relativePath) {
        sessionEvents.requestGitRefresh({ directory: root, paths: [relativePath] });
      }
    }
    if (isDrawioFile(path)) recordDiagramContentRef.current?.(content);
    // Refresh stat after write so polling does not observe our own stale
    // metadata. A stat completing after a selection/runtime switch is stale
    // and must not poison the reconciliation baseline.
    void readFileStat(path)
      .then((stat) => {
        if (!stat) return;
        if (activeFileLoadIdRef.current !== savedGeneration) return;
        recordLoadedFileStat(stat);
      })
      .catch(() => {});
  }, [activeRuntimeKey, readFileStat, recordLoadedFileStat, root]);

  const captureSaveScope = React.useCallback((): FileRevisionScope | null => {
    if (!selectedFile?.path) return null;
    return {
      runtimeKey: activeRuntimeKey,
      root,
      path: selectedFile.path,
      generation: activeFileLoadIdRef.current,
    };
  }, [activeRuntimeKey, root, selectedFile?.path]);
  const currentSaveScope = captureSaveScope;

  const handleSaveConflict = React.useCallback(async (conflict: FileEditorConflict, diagramXml: string | null = null) => {
    // The conflict dialog belongs to the file the save was started for; a
    // selection/reload/runtime switch (generation bump) during the fetch
    // must not open it over the now-selected document.
    const capturedGeneration = activeFileLoadIdRef.current;
    const targetPath = conflict.path;
    // Fetch the current version without touching the dirty draft or the
    // preserved diagram XML. A failed fetch still opens the dialog (reload
    // then retries the read).
    let currentContent: string | null = null;
    let currentRevision: string | null = conflict.currentRevision;
    let exists = conflict.exists;
    try {
      if (exists) {
        const entry = await readFileEntry(targetPath, selectedFileReadOptions);
        currentContent = entry.content;
        if (typeof entry.revision === 'string') currentRevision = entry.revision;
        exists = entry.exists !== false;
      }
    } catch {
      // Keep the server-advertised revision; Reload will surface the error.
    }
    if (activeFileLoadIdRef.current !== capturedGeneration) return;
    setSaveConflictDetails({
      path: targetPath,
      displayPath: getDisplayPath(root, targetPath) || targetPath,
      exists,
      currentRevision,
      currentContent,
      diagramXml,
    });
    setShowConflictCompare(false);
    // Preserve dirty text and diagram XML: nothing here writes to buffers.
  }, [readFileEntry, root, selectedFileReadOptions]);

  const guardedExpectedRevision = React.useMemo(() => {
    if (!selectedFile?.path || loadedFilePath !== selectedFile.path) return undefined;
    const scope = loadedRevisionScope;
    if (!scope) return undefined;
    if (shouldInvalidateLoadedRevision(
      { ...scope, revision: loadedFileRevision },
      { runtimeKey: activeRuntimeKey, root, path: selectedFile.path, generation: activeFileLoadIdRef.current },
    )) {
      // Stale scope with a known base must never degrade to an unguarded
      // legacy write. Force a typed conflict so dirty text is preserved and
      // the explicit reload/overwrite/compare workflow runs.
      if (typeof loadedFileRevision === 'string' || loadedFileRevision === null) return '__stale__';
      return undefined;
    }
    if (typeof loadedFileRevision === 'string' || loadedFileRevision === null) return loadedFileRevision;
    return undefined;
  }, [activeRuntimeKey, loadedFilePath, loadedFileRevision, loadedRevisionScope, root, selectedFile?.path]);
  const {
    clearDiagramContent,
    diagramEditorXml,
    diagramSaved,
    drawioRemountNonce,
    drawioViewMode,
    handleDiagramChange,
    htmlViewMode,
    jsonViewMode,
    mdViewMode,
    recordDiagramContent,
    saveDiagramNow,
    saveDrawioViewMode,
    saveJsonViewMode,
    saveMdViewMode,
    saveTextViewMode,
    setTextViewMode,
    textViewMode,
  } = useFileViewerModes({
    root,
    selectedPath: selectedFile?.path ?? null,
    fileContent,
    draftContent,
    setDraftContent,
    autoSaveEnabled,
    writeFile: files.writeFile,
    expectedRevision: guardedExpectedRevision,
    captureSaveScope,
    currentSaveScope,
    onSaved: handleFileSaved,
    onConflict: (conflict) => { void handleSaveConflict(conflict, conflict.xml); },
  });
  recordDiagramContentRef.current = recordDiagramContent;
  const getMdViewMode = React.useCallback(() => mdViewMode, [mdViewMode]);

  const {
    autoSaveStatus,
    isSaving,
    clearSaveConflict,
    saveDraft,
    saveNow,
  } = useFileEditorSave({
    autoSaveEnabled,
    selectedPath: selectedFile?.path ?? null,
    loadedPath: loadedFilePath,
    fileLoading,
    isDirty,
    draftContent,
    fileContent,
    lineEnding: loadedFileLineEnding,
    isNonEditableBinary: Boolean(selectedFile?.path && (isBinaryFile(selectedFile.path) || contentDetectedBinary)),
    writeFile: files.writeFile,
    expectedRevision: guardedExpectedRevision,
    onSaved: handleFileSaved,
    captureSaveScope,
    currentSaveScope,
    onConflict: (conflict) => { void handleSaveConflict(conflict); },
  });
  const {
    confirmOpen: confirmDiscardOpen,
    discardAndTakeIntent,
    keepModalOpen: keepDiscardModalOpen,
    requestNavigation,
    saveAndTakeIntent,
  } = useDirtyFileNavigation({ isDirty, saveDraft });

  React.useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!hasModifier(e)) {
        return;
      }

      if (e.key.toLowerCase() === 's') {
        e.preventDefault();
        void saveNow();
      } else if (e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setIsSearchOpen(true);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [saveNow]);

  const loadSelectedFile = React.useCallback(async (node: FileNode) => {
    const loadId = activeFileLoadIdRef.current + 1;
    activeFileLoadIdRef.current = loadId;
    const loadRuntimeKey = activeRuntimeKey;
    const loadRoot = root;
    const isCurrentLoad = () => {
      if (!root) return false;
      if (loadRuntimeKey !== activeRuntimeKey || loadRoot !== root) return false;
      const rootState = useFilesViewTabsStore.getState().byRoot[root];
      const currentPath = rootState?.selectedPath ?? rootState?.openPaths[0] ?? null;
      return activeFileLoadIdRef.current === loadId && currentPath === node.path;
    };

    setFileError(null);
    setDesktopImageSrc('');
    setLoadedFilePath(null);
    setLoadedFileRevision(undefined);
    setLoadedRevisionScope(null);
    setSaveConflictDetails(null);
    setShowConflictCompare(false);
    clearSaveConflict();
    setContentDetectedBinary(false);

    if (isMobile) {
      setShowMobilePageContent(true);
    }

    const outsideFileGrant = getOutsideFileGrant(node.path);
    const readOptions = {
      allowOutsideWorkspace: mode === 'editor-only' && Boolean(root) && !isPathWithinRoot(node.path, root),
      outsideFileGrant,
    };
    let keepDesktopImageLoading = false;
    setFileLoading(true);
    let entryRevision: string | null | undefined;

    await loadFileDocument(
      node.path,
      runtime.isDesktop,
      (path) => readFileEntry(path, readOptions).then((entry) => {
        entryRevision = entry.revision;
        return entry.content;
      }),
    )
      .then((result) => {
        if (!isCurrentLoad()) return;

        if (result.kind !== 'text') {
          setFileContent('');
          setDraftContent('');
          if (result.kind === 'desktop-image') {
            keepDesktopImageLoading = true;
            return;
          }
          if (result.kind === 'binary') {
            setContentDetectedBinary(result.detectedFromContent);
          }
          setLoadedFilePath(node.path);
          return;
        }

        setLoadedFileLineEnding(result.lineEnding);
        setFileContent(result.content);
        recordDiagramContent(result.content);
        setDraftContent(result.draft);
        setLoadedFilePath(node.path);
        setLoadedFileRevision(entryRevision);
        setLoadedRevisionScope({ runtimeKey: loadRuntimeKey, root: loadRoot, path: node.path, generation: loadId });
        void readFileStat(node.path, readOptions)
          .then((stat) => {
            if (stat && isCurrentLoad()) {
              recordLoadedFileStat(stat);
            }
          })
          .catch(() => {});
      })
      .catch((error) => {
        if (!isCurrentLoad()) {
          return;
        }
        if (isDirectoryReadError(error)) {
          setFileLoading(false);
          if (root) {
            setSelectedPath(root, null);
          }
          setFileError(null);
          setFileContent('');
          setDraftContent('');
          setLoadedFilePath(null);
          setLoadedFileRevision(undefined);
          setLoadedRevisionScope(null);
          recordLoadedFileStat(null);
          if (searchQuery.trim().length > 0) {
            setSearchQuery('');
          }
          if (isMobile) {
            setShowMobilePageContent(false);
          }
          if (root) {
            const ancestors = getAncestorPaths(node.path, root);
            const pathsToExpand = [...ancestors, node.path];
            if (pathsToExpand.length > 0) {
              expandPaths(root, pathsToExpand);
            }
            for (const path of pathsToExpand) {
              if (!isDirectoryLoaded(path)) {
                void loadDirectory(path);
              }
            }
          }
          return;
        }
        if (isFileMissingError(error)) {
          if (root) {
            removeOpenPathsByPrefix(root, node.path);
          }
          setFileContent('');
          setDraftContent('');
          setFileError(null);
          setLoadedFileRevision(undefined);
          setLoadedRevisionScope(null);
          recordLoadedFileStat(null);
          if (isMobile) {
            setShowMobilePageContent(false);
          }
          return;
        }
        setFileContent('');
        setDraftContent('');
        setFileError(error instanceof Error ? error.message : "Failed to read file");
        setLoadedFileRevision(undefined);
        setLoadedRevisionScope(null);
        recordLoadedFileStat(null);
      })
      .finally(() => {
        if (isCurrentLoad() && !keepDesktopImageLoading) {
          setFileLoading(false);
        }
      });
  }, [activeRuntimeKey, clearSaveConflict, expandPaths, isDirectoryLoaded, isMobile, loadDirectory, mode, readFileEntry, readFileStat, recordDiagramContent, recordLoadedFileStat, removeOpenPathsByPrefix, root, runtime.isDesktop, searchQuery, setSelectedPath]);

  const ensurePathVisible = React.useCallback(async (targetPath: string, includeTarget: boolean) => {
    if (!root || !needsTree) {
      return;
    }

    const ancestors = getAncestorPaths(targetPath, root);
    const pathsToExpand = includeTarget ? [...ancestors, targetPath] : ancestors;

    if (pathsToExpand.length > 0) {
      expandPaths(root, pathsToExpand);
    }

    const loadPromises = pathsToExpand.map((path) => {
      if (!isDirectoryLoaded(path)) {
        return loadDirectory(path);
      }
      return undefined;
    }).filter(Boolean);
    await Promise.all(loadPromises);
  }, [expandPaths, isDirectoryLoaded, loadDirectory, needsTree, root]);

  const getNextOpenFile = React.useCallback((path: string, filesList: FileNode[]) => {
    const index = filesList.findIndex((file) => file.path === path);
    if (index === -1 || filesList.length <= 1) {
      return null;
    }
    return filesList[index + 1] ?? filesList[index - 1] ?? null;
  }, []);

  const handleSelectFile = React.useCallback(async (node: FileNode) => {
    if (requestNavigation({ kind: 'select', file: node })) return;

    if (root) {
      setSelectedPath(root, node.path);
      void ensurePathVisible(node.path, false);
    }

    setFileError(null);
    setDesktopImageSrc('');
    setFileContent('');
    clearDiagramContent();
    setDraftContent('');
    setLoadedFilePath(null);
    setLoadedFileRevision(undefined);
    setLoadedRevisionScope(null);
    setSaveConflictDetails(null);
    setShowConflictCompare(false);
    clearSaveConflict();
    if (isMobile) {
      setShowMobilePageContent(true);
    }
  }, [clearDiagramContent, clearSaveConflict, ensurePathVisible, isMobile, requestNavigation, root, setSelectedPath]);

  const handleSelectFilePath = React.useCallback((path: string) => {
    void handleSelectFile(toFileNode(path));
  }, [handleSelectFile, toFileNode]);

  const handleMobileOpenDirectory = React.useCallback((directory: string) => {
    const normalized = normalizePath(directory);
    if (!normalized) return;
    setSearchQuery('');
    setMobileDirectory(normalized);
    setShowMobilePageContent(false);
  }, []);

  const handleMobileOpenFile = React.useCallback((path: string) => {
    const normalized = normalizePath(path);
    if (!normalized) return;
    setShowMobilePageContent(true);
    void handleSelectFile(toFileNode(normalized));
  }, [handleSelectFile, toFileNode]);

  const handleMobileRefresh = React.useCallback(async () => {
    if (!mobileDirectory || mobileRefreshing) return;
    setMobileRefreshing(true);
    try {
      await refreshDirectory(mobileDirectory);
    } finally {
      setMobileRefreshing(false);
    }
  }, [mobileDirectory, mobileRefreshing, refreshDirectory]);

  const handleConflictReload = React.useCallback(() => {
    const details = saveConflictDetails;
    // Explicit reload discards the dirty draft and loads the current
    // version (or closes the deleted file). Dirty text is preserved until
    // this explicit action.
    if (!details) return;
    if (!details.exists) {
      if (root) removeOpenPath(root, details.path);
      clearSelectedFile();
      setSaveConflictDetails(null);
      setShowConflictCompare(false);
      clearSaveConflict();
      return;
    }
    setDraftContent('');
    setLoadedFilePath(null);
    setLoadedFileRevision(undefined);
    setLoadedRevisionScope(null);
    setSaveConflictDetails(null);
    setShowConflictCompare(false);
    clearSaveConflict();
  }, [clearSaveConflict, clearSelectedFile, removeOpenPath, root, saveConflictDetails]);

  const handleConflictOverwrite = React.useCallback(async () => {
    if (!saveConflictDetails || isResolvingConflict) return;
    setIsResolvingConflict(true);
    try {
      // Diagram conflicts re-attempt the preserved diagram write; text
      // conflicts force the preserved draft through the guarded text save.
      const overwritten = saveConflictDetails.diagramXml !== null
        ? await saveDiagramNow(saveConflictDetails.path, saveConflictDetails.diagramXml, { overwrite: true })
        : await saveNow({ overwrite: true });
      if (overwritten) {
        setSaveConflictDetails(null);
        setShowConflictCompare(false);
      }
    } finally {
      setIsResolvingConflict(false);
    }
  }, [isResolvingConflict, saveConflictDetails, saveDiagramNow, saveNow]);

  const handleConflictClose = React.useCallback(() => {
    // Closing keeps the dirty draft intact for a later explicit choice.
    setSaveConflictDetails(null);
    setShowConflictCompare(false);
  }, []);

  React.useEffect(() => {
    if (!selectedFile?.path || !needsTree || !isVisible) {
      return;
    }

    void ensurePathVisible(selectedFile.path, false);
  }, [ensurePathVisible, isVisible, needsTree, selectedFile?.path]);

  React.useEffect(() => {
    if (!selectedFile) {
      activeFileLoadIdRef.current += 1;
      loadingFilePathRef.current = null;
      setFileLoading(false);
      return;
    }

    if (loadedFilePath === selectedFile.path || loadingFilePathRef.current === selectedFile.path) {
      return;
    }

    // Selection changes are guarded; this effect is also what restores persisted tabs on mount.
    const loadingPath = selectedFile.path;
    loadingFilePathRef.current = loadingPath;
    void loadSelectedFile(selectedFile).finally(() => {
      if (loadingFilePathRef.current === loadingPath) {
        loadingFilePathRef.current = null;
      }
    });
  }, [loadSelectedFile, loadedFilePath, selectedFile]);

  const continueNavigation = React.useCallback(async (intent: DirtyFileNavigationIntent) => {
    if (intent.kind === 'select') {
      await handleSelectFile(intent.file);
      return;
    }
    if (intent.kind === 'tab') {
      useUIStore.getState().setActiveMainTab(intent.tab);
      return;
    }

    if (root) removeOpenPath(root, intent.path);
    if (selectedFile?.path !== intent.path) return;
    if (intent.nextFile) {
      await handleSelectFile(intent.nextFile);
    } else {
      clearSelectedFile();
    }
  }, [clearSelectedFile, handleSelectFile, removeOpenPath, root, selectedFile?.path]);

  const discardAndContinue = React.useCallback(() => {
    const intent = discardAndTakeIntent();
    // Discard the draft by reverting to the last loaded content.
    setDraftContent(displayedContent);
    if (intent) void continueNavigation(intent);
  }, [continueNavigation, discardAndTakeIntent, displayedContent]);

  const saveAndContinue = React.useCallback(async () => {
    const intent = await saveAndTakeIntent();
    if (intent) await continueNavigation(intent);
  }, [continueNavigation, saveAndTakeIntent]);

  const handleCloseFile = React.useCallback((path: string) => {
    const isActive = selectedFile?.path === path;
    const intent: DirtyFileNavigationIntent = {
      kind: 'close',
      path,
      nextFile: getNextOpenFile(path, openFiles),
    };
    if (isActive && requestNavigation(intent)) return;
    void continueNavigation(intent);
  }, [continueNavigation, getNextOpenFile, openFiles, requestNavigation, selectedFile?.path]);

  // Shared per-snapshot status index: one O(changed x depth) build per
  // gitStatus snapshot, then O(1) lookups per row. Preserves the previous
  // precedence (open beats git, first duplicate wins, M/A/D/? codes) and
  // root-relative/outside-workspace behavior via fileTreeStatus helpers.
  const fileTreeStatusIndex = React.useMemo(
    () => createFileTreeStatusIndex({ root, openPaths, gitFiles: gitStatus?.files }),
    [root, openPaths, gitStatus],
  );

  const getFileStatus = React.useCallback((path: string): FileStatus | null =>
    fileTreeStatusIndex.getFileStatus(path), [fileTreeStatusIndex]);

  const getFolderBadge = React.useCallback((dirPath: string): { modified: number; added: number } | null =>
    fileTreeStatusIndex.getFolderBadge(dirPath), [fileTreeStatusIndex]);

  const toggleDirectory = React.useCallback(async (dirPath: string) => {
    const normalized = normalizePath(dirPath);
    if (!root || !needsTree) return;

    toggleExpandedPath(root, normalized);

    if (!isDirectoryLoaded(normalized)) {
      await loadDirectory(normalized);
    }
  }, [isDirectoryLoaded, loadDirectory, needsTree, root, toggleExpandedPath]);

  const fileRowPermissions = React.useMemo(
    () => ({ canRename, canCreateFile, canCreateFolder, canDelete, canReveal }),
    [canRename, canCreateFile, canCreateFolder, canDelete, canReveal]
  );

  const isSelectedImage = Boolean(selectedFile?.path && isImageFile(selectedFile.path));
  const isSelectedSvg = Boolean(selectedFile?.path && isSvgFile(selectedFile.path));
  // The Android app's WebView has no PDF viewer, so an inline frame stays
  // blank there; PDFs fall through to the binary card and its Save action.
  const isSelectedPdf = Boolean(selectedFile?.path && isPdfFile(selectedFile.path))
    && getClientPlatform() !== 'android';
  const isSelectedBinary = Boolean(
    selectedFile?.path
    && (isBinaryFile(selectedFile.path) || contentDetectedBinary)
  );
  const isUnsupportedBinary = isSelectedBinary && !isSelectedImage && !isSelectedPdf;

  const displaySelectedPath = React.useMemo(() => {
    return getDisplayPath(root, selectedFilePath);
  }, [selectedFilePath, root]);

  const selectedGitFile = React.useMemo(
    () => (displaySelectedPath && gitStatus?.files?.find((entry) => entry.path === displaySelectedPath)) || null,
    [displaySelectedPath, gitStatus?.files],
  );
  const selectedFileChange = selectedGitFile ? classifyGitFileStatus(selectedGitFile) : null;
  const handleShowSelectedFileChanges = React.useCallback(() => {
    if (!selectedGitFile || !root) return;
    // Staged-only changes have an empty working diff; open the staged one.
    const stagedOnly = selectedGitFile.index !== ' ' && selectedGitFile.index !== '?' && selectedGitFile.working_dir === ' ';
    useUIStore.getState().openContextDiff(root, selectedGitFile.path, stagedOnly);
  }, [root, selectedGitFile]);

  const canCopy = Boolean(selectedFile && (!isSelectedImage || isSelectedSvg) && !isSelectedPdf && !isUnsupportedBinary && fileContent.length > 0);
  const canCopyPath = Boolean(selectedFile && displaySelectedPath.length > 0);
  // Keep image/SVG on the preview path: `isBinaryFile` excludes `.svg`, so binary
  // alone would flip canEdit/isTextFile true and show a dead edit toggle + no-op Save.
  const canEdit = Boolean(selectedFile && !selectedFileIsOutsideWorkspace && !isSelectedBinary && !isSelectedImage && files.writeFile && fileContent.length <= MAX_VIEW_CHARS);
  const isMarkdown = Boolean(selectedFile?.path && isMarkdownFile(selectedFile.path));
  const isJson = Boolean(selectedFile?.path && isJsonFile(selectedFile.path));
  const isHtml = Boolean(selectedFile?.path && isHtmlFile(selectedFile.path));
  const isDrawio = Boolean(selectedFile?.path && isDrawioFile(selectedFile.path));
  const isTextFile = Boolean(selectedFile && !isSelectedBinary && !isSelectedImage);
  const {
    editorViewRef,
    notifyEditorViewChanged,
    shouldMaskEditor: shouldMaskEditorForPendingNavigation,
  } = useFileEditorNavigation({
    root,
    selectedPath: selectedFilePath || null,
    loadedPath: loadedFilePath,
    fileLoading,
    fileError,
    isImage: isSelectedImage,
    isPdf: isSelectedPdf,
    isUnsupportedBinary,
    canEdit,
    textViewMode,
    setTextViewMode,
    draftContent,
    confirmDiscardOpen,
    selectFilePath: handleSelectFilePath,
  });
  const canUseShikiFileView = isTextFile && !isMarkdown && !isDrawio && !(isHtml && htmlViewMode === 'preview');
  const isEditingFile = (isMarkdown && mdViewMode === 'edit')
    || (isHtml && htmlViewMode === 'edit')
    || (isJson && jsonViewMode === 'text')
    || (!isMarkdown && !isHtml && !isJson && textViewMode === 'edit');
  // Attach the language server only while this file is actually loaded into the
  // editor, so the plugin always opens against the current document.
  const lspEditorExtension = useLspEditorExtension({
    directory: root || null,
    filePath: selectedFile?.path ?? null,
    active: Boolean(
      isEditingFile
      && canEdit
      && !selectedFileIsOutsideWorkspace
      && selectedFile?.path
      && loadedFilePath === selectedFile.path,
    ),
  });
  const staticLanguageExtension = React.useMemo(
    () => (selectedFilePath ? languageByExtension(selectedFilePath) : null),
    [selectedFilePath],
  );
  const [dynamicLanguageExtension, setDynamicLanguageExtension] = React.useState<Extension | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    const selectedPath = selectedFile?.path;

    if (!selectedPath || staticLanguageExtension) {
      setDynamicLanguageExtension(null);
      return;
    }

    setDynamicLanguageExtension(null);
    void loadLanguageByExtension(selectedPath).then((extension) => {
      if (!cancelled) {
        setDynamicLanguageExtension(extension);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [selectedFile?.path, staticLanguageExtension]);

  React.useEffect(() => {
    if (!canEdit && textViewMode === 'edit') {
      setTextViewMode('view');
    }
  }, [canEdit, setTextViewMode, textViewMode]);

  const nudgeEditorSelectionAboveKeyboard = React.useCallback((view: EditorView | null) => {
    if (!isMobile || !view || !view.hasFocus || typeof window === 'undefined') {
      return;
    }

    const viewport = window.visualViewport;
    if (!viewport) {
      return;
    }

    const layoutHeight = document.documentElement.clientHeight || window.innerHeight;
    const occludedBottom = Math.max(0, layoutHeight - (viewport.offsetTop + viewport.height));
    if (occludedBottom <= 0) {
      return;
    }

    const head = view.state.selection.main.head;
    const cursorRect = view.coordsAtPos(head);
    if (!cursorRect) {
      return;
    }

    const visibleBottom = Math.round(viewport.offsetTop + viewport.height);
    const clearance = 20;
    const overlap = cursorRect.bottom + clearance - visibleBottom;
    if (overlap <= 0) {
      return;
    }

    view.scrollDOM.scrollTop += overlap;
  }, [isMobile]);

  React.useEffect(() => {
    if (!isMobile || typeof window === 'undefined') {
      return;
    }

    const runNudge = () => {
      window.requestAnimationFrame(() => {
        nudgeEditorSelectionAboveKeyboard(editorViewRef.current);
      });
    };

    const viewport = window.visualViewport;
    viewport?.addEventListener('resize', runNudge);
    viewport?.addEventListener('scroll', runNudge, { passive: true });
    document.addEventListener('selectionchange', runNudge);

    return () => {
      viewport?.removeEventListener('resize', runNudge);
      viewport?.removeEventListener('scroll', runNudge);
      document.removeEventListener('selectionchange', runNudge);
    };
  }, [editorViewRef, isMobile, nudgeEditorSelectionAboveKeyboard]);

  const editorFontSize = useUIStore((state) => state.editorFontSize);

  const editorExtensions = React.useMemo(() => {
    if (!selectedFile?.path) {
      return [createFlexokiCodeMirrorTheme(currentTheme, { fontSize: editorFontSize })];
    }

    // Shiki token colors (worker-backed) match the Shiki file view exactly.
    // Same language resolver as the view, so both agree on the language. When
    // Shiki is the color source, drop the lezer token colors to avoid a
    // competing highlighter (Keep the lezer language for indentation/folding).
    const shikiLanguage = getLanguageFromExtension(selectedFile.path);
    const extensions = [createFlexokiCodeMirrorTheme(currentTheme, shikiLanguage ? { syntaxColors: false, fontSize: editorFontSize } : { fontSize: editorFontSize })];
    const language = staticLanguageExtension ?? dynamicLanguageExtension;
    if (language) {
      extensions.push(language);
    }
    if (shikiLanguage) {
      extensions.push(shikiHighlightExtension({
        language: shikiLanguage,
        themeName: currentTheme.metadata.id,
        theme: getResolvedShikiTheme(currentTheme),
      }));
    }
    if (wrapLines) {
      extensions.push(EditorView.lineWrapping, wrappedLineHangingIndent);
    }
    if (isMobile) {
      extensions.push(EditorView.updateListener.of((update) => {
        if (!update.view.hasFocus) {
          return;
        }
        if (!(update.selectionSet || update.focusChanged || update.viewportChanged || update.geometryChanged)) {
          return;
        }

        window.requestAnimationFrame(() => {
          nudgeEditorSelectionAboveKeyboard(update.view);
        });
      }));
    }
    if (lspEditorExtension) {
      extensions.push(lspEditorExtension);
    }
    return extensions;
  }, [currentTheme, selectedFile?.path, staticLanguageExtension, dynamicLanguageExtension, wrapLines, isMobile, nudgeEditorSelectionAboveKeyboard, editorFontSize, lspEditorExtension]);

  const pierreTheme = React.useMemo(
    () => ({ light: lightTheme.metadata.id, dark: darkTheme.metadata.id }),
    [lightTheme.metadata.id, darkTheme.metadata.id],
  );

  const imageAssetAuthKey = selectedFile?.path && isSelectedImage && !runtime.isDesktop && !isSelectedSvg
    ? `${selectedFile.path}|${selectedFileReadOptions.allowOutsideWorkspace ? 'outside' : 'workspace'}|${selectedFileReadOptions.outsideFileGrant ?? ''}`
    : '';

  const pdfAssetAuthKey = selectedFile?.path && isSelectedPdf
    ? `${selectedFile.path}|${selectedFileReadOptions.allowOutsideWorkspace ? 'outside' : 'workspace'}|${selectedFileReadOptions.outsideFileGrant ?? ''}`
    : '';

  const htmlAssetAuthKey = selectedFile?.path && isHtml && htmlViewMode === 'preview'
    ? selectedFile.path
    : '';

  const assetAuthErrorFallback = "Failed to read file";
  const { readyKey: imageAssetAuthReadyKey, nonce: imagePreviewNonce } =
    useAssetAuthRefresh(imageAssetAuthKey, setFileError, assetAuthErrorFallback);
  const { readyKey: htmlAssetAuthReadyKey, nonce: htmlPreviewNonce } =
    useAssetAuthRefresh(htmlAssetAuthKey, setFileError, assetAuthErrorFallback);
  const { readyKey: pdfAssetAuthReadyKey, nonce: pdfPreviewNonce } =
    useAssetAuthRefresh(pdfAssetAuthKey, setFileError, assetAuthErrorFallback);

  const isImageAssetAuthLoading = Boolean(imageAssetAuthKey && imageAssetAuthReadyKey !== imageAssetAuthKey);
  const isHtmlAssetAuthLoading = Boolean(htmlAssetAuthKey && htmlAssetAuthReadyKey !== htmlAssetAuthKey);
  const isPdfAssetAuthLoading = Boolean(pdfAssetAuthKey && pdfAssetAuthReadyKey !== pdfAssetAuthKey);

  const imageSrc = selectedFile?.path && isSelectedImage
    ? (runtime.isDesktop
      ? (isSelectedSvg
        ? `data:${getImageMimeType(selectedFile.path)};utf8,${encodeURIComponent(fileContent)}`
        : desktopImageSrc)
      : (isSelectedSvg
        ? `data:${getImageMimeType(selectedFile.path)};utf8,${encodeURIComponent(fileContent)}`
        : imageAssetAuthReadyKey === imageAssetAuthKey ? getRuntimeUrlResolver().authenticatedAsset('/api/fs/raw', {
          path: selectedFile.path,
          allowOutsideWorkspace: selectedFileReadOptions.allowOutsideWorkspace ? 'true' : undefined,
          outsideFileGrant: selectedFileReadOptions.outsideFileGrant,
          directory: root || undefined,
        }) : ''))
    : '';

  const pdfSrc = selectedFile?.path && isSelectedPdf && pdfAssetAuthReadyKey === pdfAssetAuthKey
    ? getRuntimeUrlResolver().authenticatedAsset('/api/fs/raw', {
      path: selectedFile.path,
      allowOutsideWorkspace: selectedFileReadOptions.allowOutsideWorkspace ? 'true' : undefined,
      outsideFileGrant: selectedFileReadOptions.outsideFileGrant,
      directory: root || undefined,
    })
    : '';

  const htmlPreviewSrc = htmlAssetAuthKey && htmlAssetAuthReadyKey === htmlAssetAuthKey && selectedFile?.path
    ? (() => {
      const encoded = selectedFile.path.split('/').map((segment) => encodeURIComponent(segment)).join('/');
      return getRuntimeUrlResolver().authenticatedAsset(`/api/fs/serve${encoded.startsWith('/') ? encoded : `/${encoded}`}`);
    })()
    : undefined;

  React.useEffect(() => {
    let cancelled = false;

    const resolveDesktopImage = async () => {
      if (!runtime.isDesktop || !selectedFile?.path || !isSelectedImage || isSelectedSvg) {
        if (desktopImageBlobUrlRef.current) {
          URL.revokeObjectURL(desktopImageBlobUrlRef.current);
          desktopImageBlobUrlRef.current = '';
        }
        setDesktopImageSrc('');
        return;
      }

      setFileError(null);

      if (desktopImageBlobUrlRef.current) {
        URL.revokeObjectURL(desktopImageBlobUrlRef.current);
        desktopImageBlobUrlRef.current = '';
      }

      const srcPromise = files.readFileBinary
        ? files.readFileBinary(selectedFile.path, selectedFileReadOptions).then((result) => result.dataUrl)
        : (async () => {
          const response = await runtimeFetch('/api/fs/raw', {
            query: {
              path: selectedFile.path,
              allowOutsideWorkspace: selectedFileReadOptions.allowOutsideWorkspace ? 'true' : undefined,
              outsideFileGrant: selectedFileReadOptions.outsideFileGrant,
              directory: root || undefined,
            },
          });
          if (!response.ok) {
            throw new Error("Failed to read file");
          }
          const blob = await response.blob();
          const url = URL.createObjectURL(blob);
          if (cancelled) {
            URL.revokeObjectURL(url);
            return '';
          }
          desktopImageBlobUrlRef.current = url;
          return url;
        })();

      await srcPromise
        .then((src) => {
          if (!cancelled) {
            setDesktopImageSrc(src);
            setLoadedFilePath(selectedFile.path);
          }
        })
        .catch((error) => {
          if (desktopImageBlobUrlRef.current) {
            URL.revokeObjectURL(desktopImageBlobUrlRef.current);
            desktopImageBlobUrlRef.current = '';
          }
          if (!cancelled) {
            setDesktopImageSrc('');
            setFileError(error instanceof Error ? error.message : "Failed to read file");
            setLoadedFilePath(null);
          }
        })
        .finally(() => {
          if (!cancelled) {
            setFileLoading(false);
          }
        });
    };

    void resolveDesktopImage();

    return () => {
      cancelled = true;
    };
  }, [files, isSelectedImage, isSelectedSvg, root, runtime.isDesktop, selectedFile?.path, selectedFileReadOptions]);

  React.useEffect(() => {
    return () => {
      if (desktopImageBlobUrlRef.current) {
        URL.revokeObjectURL(desktopImageBlobUrlRef.current);
        desktopImageBlobUrlRef.current = '';
      }
    };
  }, []);

  const handleDownloadSelectedFile = React.useCallback(() => {
    const downloadFile = files.downloadFile;
    const path = selectedFile?.path;
    if (!downloadFile || !path) return;
    void downloadFile(path).catch((error) => {
      console.error('Download failed:', error);
      toast.error("Operation failed");
    });
  }, [files.downloadFile, selectedFile?.path]);

  // Only the Android app saves and shares differently; elsewhere Download
  // already is the platform's save or share, so a second action would repeat it.
  const canShareFile = getClientPlatform() === 'android';
  const handleShareSelectedFile = React.useCallback(() => {
    const downloadFile = files.downloadFile;
    const path = selectedFile?.path;
    if (!downloadFile || !path) return;
    void downloadFile(path, { intent: 'share' }).catch((error) => {
      console.error('Share failed:', error);
      toast.error('Could not share the file');
    });
  }, [files.downloadFile, selectedFile?.path]);

  // One set of file controls, shown as the docked icon row (a setting, and on
  // phones) or as the labeled File actions menu in the path bar.
  const usesFileActionsMenu = !isMobile && !settingsExpandedEditorToolbar;
  // The path bar's folders lead back to the tree: beside the editor it is the
  // context panel's tree (shown on request), on the Files page its own.
  // The project's name when the root is a project, else the folder's own name
  // (a worktree, say), as the sidebar and header name it.
  const rootProject = useProjectsStore(
    React.useCallback((state) => state.projects.find((project) => normalizePath(project.path) === root) ?? null, [root]),
  );
  const rootFolderLabel = rootProject
    ? getProjectDisplayLabel(rootProject)
    : root ? (root.split('/').filter(Boolean).pop() ?? root) : undefined;
  const revealInFileTree = useUIStore((state) => state.revealInFileTree);
  const handleRevealFolder = React.useCallback((relativeFolder: string) => {
    if (!root) return;
    const target = relativeFolder ? `${root.replace(/\/+$/, '')}/${relativeFolder}` : root;
    if (mode === 'editor-only') {
      revealInFileTree(target);
      return;
    }
    if (relativeFolder) void ensurePathVisible(target, true);
  }, [ensurePathVisible, mode, revealInFileTree, root]);
  const fileControlProps = {
    selectedFile,
    displaySelectedPath,
    canEdit,
    isEditingFile,
    isSaving,
    autoSaveEnabled,
    autoSaveStatus,
    isDirty,
    onSaveDraft: saveDraft,
    onToggleAutoSave: () => setAutoSaveEnabled(!autoSaveEnabled),
    canOpenInDesktopApp,
    openInApps,
    openInCacheStale,
    onOpenInApp: handleOpenInApp,
    onRefreshOpenInApps: () => loadOpenInApps(true),
    onToolbarDropdownOpenChange: handleToolbarDropdownOpenChange,
    isSelectedImage,
    isSelectedPdf,
    isUnsupportedBinary,
    wrapLines,
    onToggleWrapLines: () => setWrapLines(!wrapLines),
    textViewMode,
    onToggleSearch: () => setIsSearchOpen(!isSearchOpen),
    isGoToLineOpen,
    onOpenGoToLineChange: setIsGoToLineOpen,
    editorView: editorViewRef.current,
    canUseShikiFileView,
    isJson,
    isHtml,
    onToggleTextViewMode: () => {
      saveTextViewMode(textViewMode === 'view' ? 'edit' : 'view');
    },
    isMarkdown,
    mdViewMode: getMdViewMode(),
    onToggleMdViewMode: () => saveMdViewMode(getMdViewMode() === 'preview' ? 'edit' : 'preview'),
    isDrawio,
    drawioViewMode,
    onToggleDrawioViewMode: () => saveDrawioViewMode(drawioViewMode === 'preview' ? 'edit' : 'preview'),
    diagramSaved,
    onSaveDiagram: async () => {
      const xml = diagramEditorRef.current?.getXml();
      if (selectedFile?.path && xml) {
        await saveDiagramNow(selectedFile.path, xml);
      }
    },
    jsonViewMode,
    onToggleJsonViewMode: () => saveJsonViewMode(jsonViewMode === 'tree' ? 'text' : 'tree'),
    canCopy,
    copiedContent,
    onCopyContent: async () => {
      const result = await copyTextToClipboard(fileContent);
      if (result.ok) {
        showCopiedContent(true);
        // The menu closes on select, so it says so instead of a check icon.
        if (usesFileActionsMenu) toast.success("Contents copied");
      } else {
        toast.error("Copy failed");
      }
    },
    canCopyPath,
    copiedPath,
    onCopyPath: async () => {
      const result = await copyTextToClipboard(displaySelectedPath);
      if (result.ok) {
        showCopiedPath(true);
        if (usesFileActionsMenu) toast.success("Path copied");
      } else {
        toast.error("Copy failed");
      }
    },
    onDownloadFile: files.downloadFile && selectedFile ? handleDownloadSelectedFile : undefined,
    onShareFile: canShareFile && files.downloadFile && selectedFile ? handleShareSelectedFile : undefined,
    isMobile,
    mode,
    isFullscreen,
    onToggleFullscreen: () => setIsFullscreen(!isFullscreen),
    onExitFullscreen: () => setIsFullscreen(false),
  };
  const renderFloatingFileControls = ({
    exitFullscreenOnly = false,
    layout = 'floating',
  }: { exitFullscreenOnly?: boolean; layout?: 'floating' | 'docked' } = {}) => (
    <FileViewerToolbar {...fileControlProps} layout={layout} exitFullscreenOnly={exitFullscreenOnly} />
  );

  const handleEmbeddedEditorViewReady = React.useCallback((view: EditorView) => {
    editorViewRef.current = view;
    notifyEditorViewChanged();
    window.requestAnimationFrame(() => {
      nudgeEditorSelectionAboveKeyboard(view);
    });
  }, [editorViewRef, notifyEditorViewChanged, nudgeEditorSelectionAboveKeyboard]);

  const handleEmbeddedEditorViewDestroy = React.useCallback(() => {
    if (editorViewRef.current) editorViewRef.current = null;
    notifyEditorViewChanged();
  }, [editorViewRef, notifyEditorViewChanged]);

  const handleFullscreenEditorViewReady = React.useCallback((view: EditorView) => {
    editorViewRef.current = view;
    window.requestAnimationFrame(() => {
      nudgeEditorSelectionAboveKeyboard(view);
    });
  }, [editorViewRef, nudgeEditorSelectionAboveKeyboard]);

  const handleFullscreenEditorViewDestroy = React.useCallback(() => {
    if (editorViewRef.current) editorViewRef.current = null;
  }, [editorViewRef]);

  const fileViewerContentProps = {
    selectedFile,
    loading: fileLoading || isImageAssetAuthLoading || isPdfAssetAuthLoading,
    suppressLoadingIndicator: suppressFileLoadingIndicator,
    fileError,
    isSelectedImage,
    imageSrc,
    imagePreviewNonce,
    isSelectedPdf,
    pdfSrc,
    pdfPreviewNonce,
    isUnsupportedBinary,
    onDownload: files.downloadFile && selectedFile ? handleDownloadSelectedFile : undefined,
    onShare: canShareFile && files.downloadFile && selectedFile ? handleShareSelectedFile : undefined,
    drawioViewMode,
    drawioRemountNonce,
    diagramEditorRef,
    diagramEditorXml,
    onDiagramChange: handleDiagramChange,
    jsonViewMode,
    markdownViewMode: mdViewMode,
    htmlViewMode,
    htmlLoading: isHtmlAssetAuthLoading,
    htmlPreviewNonce,
    htmlPreviewSrc,
    fileContent,
    canUseShikiFileView,
    textViewMode,
    draftContent,
    onDraftChange: setDraftContent,
    canEdit,
    vimMode: fileEditorKeymap === 'vim',
    editorExtensions,
    shouldMaskEditorForPendingNavigation,
    pierreTheme,
    shikiThemeType: currentTheme.metadata.variant === 'dark' ? 'dark' as const : 'light' as const,
    wrapLines,
  };

  const fileViewer = (
    <div
      className="relative flex h-full min-h-0 min-w-0 w-full flex-col overflow-hidden"
    >
      <UnsavedChangesDialog
        open={confirmDiscardOpen}
        onOpenChange={keepDiscardModalOpen}
        isSaving={isSaving}
        onSaveAndContinue={() => void saveAndContinue()}
        onDiscardAndContinue={discardAndContinue}
      />
      <FileSaveConflictDialog
        open={Boolean(saveConflictDetails)}
        conflict={saveConflictDetails ? {
          path: saveConflictDetails.path,
          displayPath: saveConflictDetails.displayPath,
          exists: saveConflictDetails.exists,
          currentRevision: saveConflictDetails.currentRevision,
          currentContent: saveConflictDetails.currentContent,
          dirtyContent: saveConflictDetails.diagramXml ?? draftContent,
        } : null}
        isResolving={isResolvingConflict || isSaving}
        showCompare={showConflictCompare}
        onToggleCompare={() => setShowConflictCompare((value) => !value)}
        onReload={handleConflictReload}
        onOverwrite={() => { void handleConflictOverwrite(); }}
        onClose={handleConflictClose}
      />
      <div className={cn('flex flex-col flex-shrink-0', (showEditorTabsRow || (!isMobile && selectedFile)) && 'border-b border-border/60')}>
        {/* Row 1: Tabs */}
        <FileTabsRow
          showEditorTabsRow={showEditorTabsRow}
          isMobile={isMobile}
          showMobilePageContent={showMobilePageContent}
          onBackMobile={() => setShowMobilePageContent(false)}
          selectedFile={selectedFile}
          openFiles={openFiles}
          root={root}
          alwaysShowActions={alwaysShowActions}
          editorTabsOverflow={editorTabsOverflow}
          editorTabsScrollRef={editorTabsScrollRef}
          onSelectFile={handleSelectFile}
          onCloseFile={handleCloseFile}
        />

        {/* Row 2, mobile: the docked toolbar. Hover controls don't work with
            touch, and the host header already shows the file name. */}
        {isMobile && selectedFile ? (
          <div className="flex min-w-0 items-center gap-3 border-t border-border/40 bg-[var(--surface-subtle)] px-3 py-1">
            <div className="ml-auto min-w-0 shrink-0 overflow-x-auto">
              {renderFloatingFileControls({ layout: 'docked' })}
            </div>
          </div>
        ) : null}

        {/* Row 2, desktop: where the file lives and its git change, with the
            editor controls docked (a setting) or behind a hover button. */}
        {!isMobile && selectedFile ? (
          <FilePathBar
            path={displaySelectedPath}
            status={selectedFileChange}
            rootLabel={rootFolderLabel}
            onRevealFolder={handleRevealFolder}
            // Diffs open in the context panel, which only sits beside the editor-only host.
            onShowChanges={mode === 'editor-only' && selectedFileChange !== 'git-deleted' ? handleShowSelectedFileChanges : undefined}
            className={cn(showEditorTabsRow && 'border-t border-border/40')}
          >
            {settingsExpandedEditorToolbar ? (
              <div className="min-w-0 overflow-x-auto">
                {renderFloatingFileControls({ layout: 'docked' })}
              </div>
            ) : (
              <div className="flex items-center gap-0.5">
                {isSaving ? (
                  <span className="px-1 typography-micro text-muted-foreground">{"Saving…"}</span>
                ) : null}
                {isMarkdown ? (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="inline-flex">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => saveMdViewMode(getMdViewMode() === 'preview' ? 'edit' : 'preview')}
                          className={cn(
                            'size-7 p-0',
                            getMdViewMode() === 'preview'
                              ? 'bg-[var(--interactive-selection)] text-[var(--interactive-selection-foreground)] hover:bg-[var(--interactive-selection)]'
                              : 'text-muted-foreground hover:text-foreground'
                          )}
                          aria-label={(getMdViewMode() === 'preview' ? "Switch to edit mode" : "Switch to preview mode")}
                        >
                          <Icon name={getMdViewMode() === 'preview' ? 'eye' : 'eye-off'} className="size-4" />
                        </Button>
                      </span>
                    </TooltipTrigger>
                    <TooltipContent side="bottom" sideOffset={6}>
                      {(getMdViewMode() === 'preview' ? "Switch to edit mode" : "Switch to preview mode")}
                    </TooltipContent>
                  </Tooltip>
                ) : null}
                <FileActionsMenu {...fileControlProps} />
              </div>
            )}
          </FilePathBar>
        ) : null}
      </div>

      <div className="flex-1 min-h-0 min-w-0 relative">
        {/* Go to line from the File actions menu opens over the file. */}
        {usesFileActionsMenu && selectedFile ? (
          <GoToLineDialog open={isGoToLineOpen} onOpenChange={setIsGoToLineOpen} view={editorViewRef.current} />
        ) : null}
        <FileViewerContent
          variant="embedded"
          {...fileViewerContentProps}
          enableRichPreviews
          editorWrapperRef={editorWrapperRef}
          onEditorViewReady={handleEmbeddedEditorViewReady}
          onEditorViewDestroy={handleEmbeddedEditorViewDestroy}
          enableSearch
          searchOpen={isSearchOpen}
          onSearchOpenChange={setIsSearchOpen}
        />
      </div>
    </div>
  );

  const treePanel = (
    <FilesTreePanel
      root={root}
      isMobile={isMobile}
      searchQuery={searchQuery}
      onSearchQueryChange={setSearchQuery}
      searchInputRef={searchInputRef}
      searching={searching}
      searchFailed={searchFailed}
      searchResults={searchResults}
      selectedFile={selectedFile}
      onSelectFile={handleSelectFile}
      onOpenDialog={handleOpenDialog}
      currentDirectory={currentDirectory}
      refreshRoot={refreshRoot}
      childrenByDir={childrenByDir}
      loadErrorsByDir={loadErrorsByDir}
      expandedPaths={expandedPaths}
      isBrowserClient={isBrowserClient}
      alwaysShowActions={alwaysShowActions}
      getFileStatus={getFileStatus}
      getFolderBadge={getFolderBadge}
      fileRowPermissions={fileRowPermissions}
      downloadFile={files.downloadFile}
      contextMenuPath={contextMenuPath}
      setContextMenuPath={setContextMenuPath}
      rightClickMenuPath={rightClickMenuPath}
      setRightClickMenuPath={setRightClickMenuPath}
      toggleDirectory={toggleDirectory}
      handleRevealPath={handleRevealPath}
      refreshDirectory={refreshDirectory}
    />
  );

  // Fullscreen file viewer overlay
  const fullscreenViewer = mode === 'full' && isFullscreen && selectedFile && (
    <div className="absolute inset-0 z-50 flex flex-col bg-background">
      {/* Fullscreen content */}
      <div className="flex-1 min-h-0 min-w-0 relative">
        <div className="absolute right-4 top-4 z-30">
          {renderFloatingFileControls({ exitFullscreenOnly: true })}
        </div>
        <FileViewerContent
          variant="fullscreen"
          {...fileViewerContentProps}
          enableRichPreviews={false}
          onEditorViewReady={handleFullscreenEditorViewReady}
          onEditorViewDestroy={handleFullscreenEditorViewDestroy}
        />
      </div>
    </div>
  );

  if (mobileChrome) {
    return (
      <MobileFilesChrome
        root={root}
        directory={mobileDirectory || root}
        entries={(mobileDirectory || root) ? childrenByDir[mobileDirectory || root] : undefined}
        query={searchQuery}
        searchResults={searchResults}
        isSearching={searching}
        searchFailed={searchFailed}
        directoryError={(mobileDirectory || root) ? loadErrorsByDir[mobileDirectory || root] ?? null : null}
        refreshing={mobileRefreshing}
        editorPath={showMobilePageContent ? selectedFile?.path ?? null : null}
        editor={fileViewer}
        onClose={onClose}
        onQueryChange={setSearchQuery}
        onOpenDirectory={handleMobileOpenDirectory}
        onOpenFile={handleMobileOpenFile}
        onBackFromEditor={() => setShowMobilePageContent(false)}
        onRefresh={() => void handleMobileRefresh()}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 overflow-hidden bg-background relative">
      <Dialogs
        activeDialog={activeDialog}
        dialogData={dialogData}
        dialogInputValue={dialogInputValue}
        onDialogInputChange={setDialogInputValue}
        isDialogSubmitting={isDialogSubmitting}
        onDialogSubmit={handleDialogSubmit}
        onClose={handleCloseDialog}
        inputRef={dialogInputRef}
      />
      {fullscreenViewer}
      {isMobile ? (
        showMobilePageContent ? (
          fileViewer
        ) : (
          treePanel
        )
       ) : mode === 'editor-only' ? (
         <div className="flex flex-1 min-h-0 min-w-0 overflow-hidden">
            <div className="flex-1 min-h-0 min-w-0 overflow-hidden bg-background">
             {fileViewer}
            </div>
          </div>
       ) : (
         <div className="flex flex-1 min-h-0 min-w-0 gap-3 px-3 pb-3 pt-2">
            {screenWidth >= 700 && (
              <div className="w-72 flex-shrink-0 min-h-0 overflow-hidden">
               {treePanel}
             </div>
           )}
           <div className="flex-1 min-h-0 min-w-0 overflow-hidden rounded-xl border border-border/60 bg-background">
             {fileViewer}
           </div>
         </div>
       )}
    </div>
  );
};
