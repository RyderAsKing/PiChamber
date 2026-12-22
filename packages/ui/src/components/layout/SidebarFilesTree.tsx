import React from 'react';

import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { ScrollableOverlay } from '@/components/ui/ScrollableOverlay';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { FileListRow } from '@/components/views/files/FileListRow';
import { FileOperationDialog, type FileOperation } from '@/components/views/files/FileOperationDialog';
import { createFileTreeStatusIndex } from '@/components/views/files/fileTreeStatus';
import { getAncestorPaths, getDisplayPath } from '@/components/views/files/filesViewModel';
import { useFilesViewSearch } from '@/components/views/files/useFilesViewSearch';
import { useFolders } from '@/components/views/files/useFolders';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useFilesViewShowGitignored } from '@/lib/filesViewShowGitignored';
import { isFilePathWithinDirectory, normalizeFilePath } from '@/lib/path-utils';
import { useFilesViewTabsStore } from '@/stores/useFilesViewTabsStore';
import { useGitStatus } from '@/stores/useGitStore';
import { useUIStore } from '@/stores/useUIStore';
import { useOpenContextEditorFile } from './context-panel/useOpenContextEditorFile';
import { SidebarFileRow } from './sidebar/SidebarFileRow';
import { dragFile } from './sidebar/dragFile';

/** Narrower than this, the toolbar's actions share one menu so the search keeps its room. */
const FOLD_WIDTH = 280;
const NO_PATHS: string[] = [];

type ToolbarAction = { label: string; icon: IconName; run: () => void };

const ToolbarButton = React.forwardRef<HTMLButtonElement, { label: string; icon: IconName } & React.ComponentProps<typeof Button>>(
  ({ label, icon, ...button }, ref) => (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex shrink-0">
          <Button ref={ref} variant="ghost" size="sm" className="size-7 p-0" aria-label={label} {...button}>
            <Icon name={icon} className="size-4" />
          </Button>
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={6}>{label}</TooltipContent>
    </Tooltip>
  ),
);

const ToolbarMenu: React.FC<{ label: string; icon: IconName; groups: ToolbarAction[][] }> = ({ label, icon, groups }) => (
  <DropdownMenu>
    <DropdownMenuTrigger asChild><ToolbarButton label={label} icon={icon} /></DropdownMenuTrigger>
    <DropdownMenuContent align="end" side="bottom">
      {groups.map((group, index) => (
        <React.Fragment key={group[0].label}>
          {index > 0 ? <DropdownMenuSeparator /> : null}
          {group.map((action) => (
            <DropdownMenuItem key={action.label} onClick={action.run}>
              <Icon name={action.icon} className="mr-2 size-4" /> {action.label}
            </DropdownMenuItem>
          ))}
        </React.Fragment>
      ))}
    </DropdownMenuContent>
  </DropdownMenu>
);

const useIsNarrow = (ref: React.RefObject<HTMLElement | null>) => {
  const [isNarrow, setIsNarrow] = React.useState(false);
  React.useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => setIsNarrow(node.clientWidth < FOLD_WIDTH);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref]);
  return isNarrow;
};

const LoadError: React.FC<{ message: string; onRetry: () => void }> = ({ message, onRetry }) => (
  <li className="flex items-center gap-2 px-2 py-1 typography-meta">
    <span className="min-w-0 flex-1 truncate text-[var(--status-error)]" title={message}>{message}</span>
    <Button variant="ghost" size="xs" className="h-6 gap-1" onClick={onRetry}>
      <Icon name="refresh" className="size-3.5" />
      Refresh
    </Button>
  </li>
);

/** The project's files as a tree with its git changes, or a list of those that match a search. */
export const SidebarFilesTree: React.FC<{
  /** Set while the tree covers the open file: offers the way back to it. */
  onBackToFile?: () => void;
}> = ({ onBackToFile }) => {
  const root = normalizeFilePath(useEffectiveDirectory());
  const gitStatus = useGitStatus(root);
  const { folders, load } = useFolders(root, useFilesViewShowGitignored());
  const [query, setQuery] = React.useState('');
  const isSearch = query.trim() !== '';
  const search = useFilesViewSearch({ directory: root, query });
  const searchRef = React.useRef<HTMLInputElement>(null);
  const toolbarRef = React.useRef<HTMLDivElement>(null);
  const isNarrow = useIsNarrow(toolbarRef);
  const [operation, setOperation] = React.useState<FileOperation | null>(null);
  const [isAsking, setIsAsking] = React.useState(false);
  const ask = React.useCallback((kind: FileOperation['kind'], path: string) => {
    setOperation({ kind, path });
    setIsAsking(true);
  }, []);

  const expandedPaths = useFilesViewTabsStore((state) => state.byRoot[root]?.expandedPaths ?? NO_PATHS);
  const selectedPath = useFilesViewTabsStore((state) => state.byRoot[root]?.selectedPath ?? null);
  const expanded = React.useMemo(() => new Set(expandedPaths), [expandedPaths]);
  /** Outer folders first, so the tree fills from the top. */
  const listed = React.useMemo(() => (root ? [root, ...expandedPaths
    .filter((path) => path !== root && isFilePathWithinDirectory(path, root))
    .sort((a, b) => a.split('/').length - b.split('/').length)] : []), [expandedPaths, root]);

  // Everything is read again when the tree opens and when git sees a change,
  // which is also when a session added or removed files. Opening a folder
  // reads just that one.
  const lastRead = React.useRef<{ gitStatus?: typeof gitStatus; load?: typeof load; paths: string[] }>({ paths: NO_PATHS });
  React.useEffect(() => {
    const last = lastRead.current;
    lastRead.current = { gitStatus, load, paths: listed };
    const isSame = last.gitStatus === gitStatus && last.load === load;
    void load(isSame ? listed.filter((path) => !last.paths.includes(path)) : listed);
  }, [gitStatus, listed, load]);

  // A git change beats "open in a tab": open files already show as tabs. The
  // selected file's row is highlighted, so it needs no dot either.
  const contextTabs = useUIStore((state) => state.contextPanelByDirectory[root]?.tabs);
  const status = React.useMemo(() => createFileTreeStatusIndex({
    root,
    gitFiles: gitStatus?.files,
    openPaths: (contextTabs ?? []).flatMap((tab) => (
      tab.mode === 'file' && tab.targetPath && normalizeFilePath(tab.targetPath) !== selectedPath ? [normalizeFilePath(tab.targetPath)] : []
    )),
  }), [contextTabs, gitStatus, root, selectedPath]);

  // Brings a row into view once it is there. A newly selected file does this
  // wherever it was opened from; folders closed afterwards stay closed. A
  // folder named in the path bar goes to the top, in place of any search.
  const listRef = React.useRef<HTMLUListElement>(null);
  const revealRef = React.useRef<{ path: string; block: ScrollLogicalPosition } | null>(null);
  React.useEffect(() => {
    if (!root || !selectedPath) return;
    revealRef.current = { path: selectedPath, block: 'nearest' };
    useFilesViewTabsStore.getState().expandPaths(root, getAncestorPaths(selectedPath, root));
  }, [root, selectedPath]);
  const asked = useUIStore((state) => state.fileTreeReveal);
  React.useEffect(() => {
    if (!root || !asked) return;
    const path = normalizeFilePath(asked.path);
    useUIStore.getState().clearFileTreeReveal();
    setQuery('');
    if (path === root) {
      listRef.current?.firstElementChild?.scrollIntoView({ block: 'start' });
    } else if (isFilePathWithinDirectory(path, root)) {
      revealRef.current = { path, block: 'start' };
      useFilesViewTabsStore.getState().expandPaths(root, [...getAncestorPaths(path, root), path]);
    }
  }, [asked, root]);
  React.useEffect(() => {
    const reveal = revealRef.current;
    const row = reveal && listRef.current?.querySelector(`[data-tree-path="${CSS.escape(reveal.path)}"]`);
    if (!row) return;
    revealRef.current = null;
    row.scrollIntoView({ block: reveal.block });
  }, [asked, expandedPaths, folders, isSearch, selectedPath]);

  const openFile = useOpenContextEditorFile(root);
  const activate = React.useCallback((path: string, isFolder: boolean) => {
    if (isFolder) useFilesViewTabsStore.getState().toggleExpandedPath(root, path);
    else void openFile(path);
  }, [openFile, root]);

  const createActions: ToolbarAction[] = [
    { label: 'New file', icon: 'file-add', run: () => ask('createFile', root) },
    { label: 'New folder', icon: 'folder-add', run: () => ask('createFolder', root) },
  ];
  const treeActions: ToolbarAction[] = [
    { label: 'Refresh', icon: 'refresh', run: () => void load(listed) },
    { label: 'Collapse all folders', icon: 'collapse-vertical', run: () => useFilesViewTabsStore.getState().collapseAllExpandedPaths(root) },
  ];

  const renderFolder = (folder: string): React.ReactNode => {
    const { nodes, error } = folders[folder] ?? {};
    return (
      <>
        {error ? <LoadError message={error} onRetry={() => void load([folder])} /> : null}
        {nodes?.map((node) => {
          const isFolder = node.type === 'directory';
          const isExpanded = isFolder && expanded.has(node.path);
          const badge = isFolder ? status.getFolderBadge(node.path) : null;
          return (
            <li key={node.path} className="relative" data-tree-path={node.path}>
              <SidebarFileRow
                root={root}
                path={node.path}
                isFolder={isFolder}
                isExpanded={isExpanded}
                isActive={selectedPath === node.path}
                status={isFolder ? null : status.getFileStatus(node.path)}
                modified={badge?.modified}
                added={badge?.added}
                onActivate={activate}
                onAsk={ask}
              />
              {isExpanded ? (
                <ul className="relative ml-[15px] flex flex-col border-l border-border/50 pl-1.5">{renderFolder(node.path)}</ul>
              ) : null}
            </li>
          );
        })}
      </>
    );
  };

  const renderResults = () => {
    if (search.searching) {
      return (
        <li className="flex items-center gap-1.5 px-2 py-1 typography-meta text-muted-foreground">
          <WorkingMark className="size-4" />
          Searching...
        </li>
      );
    }
    if (search.failed) {
      return <li className="px-2 py-1 typography-meta text-[var(--status-error)]">Search failed. Edit the search to try again.</li>;
    }
    if (search.results.length === 0) {
      return <li className="px-2 py-1 typography-meta text-pretty text-muted-foreground">{`No files match “${query.trim()}”.`}</li>;
    }
    return search.results.map(({ path, relativePath }) => (
      <li key={path}>
        <FileListRow
          path={relativePath || getDisplayPath(root, path)}
          status={status.getFileStatus(path)}
          active={selectedPath === path}
          match={query}
          onClick={() => void openFile(path)}
          onDragStart={(event) => dragFile(event, root, path)}
        />
      </li>
    ));
  };

  const isListed = Boolean(folders[root]?.nodes || folders[root]?.error);

  return (
    <section className="flex h-full min-h-0 flex-col overflow-hidden">
      {/* Same height as the editor's path bar beside it, so the rules line up. */}
      <div ref={toolbarRef} className="flex h-9 shrink-0 items-center gap-0.5 border-b border-border/60 pl-1.5 pr-1">
        {onBackToFile ? (
          // Labelled: an arrow alone does not say the file is behind the tree.
          <Button variant="ghost" size="xs" onClick={onBackToFile} className="mr-1 shrink-0 text-muted-foreground hover:text-foreground">
            <Icon name="arrow-left" className="size-3.5" />
            Back to file
          </Button>
        ) : null}
        <div className="relative min-w-0 flex-1">
          <Icon name="search" className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-subtle-foreground" />
          <Input
            ref={searchRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || !query) return;
              event.preventDefault();
              setQuery('');
            }}
            // The column can be narrow; the label says what is searched.
            placeholder="Search"
            aria-label="Search files"
            className="h-7 rounded-md bg-transparent pl-7 pr-7 typography-meta ring-0 md:typography-meta placeholder:text-subtle-foreground focus:ring-1"
          />
          {isSearch ? (
            <button
              type="button"
              aria-label="Clear search"
              title="Clear search"
              className="absolute right-1.5 top-1/2 inline-flex size-4 -translate-y-1/2 items-center justify-center text-muted-foreground hover:text-foreground"
              onClick={() => {
                setQuery('');
                searchRef.current?.focus();
              }}
            >
              <Icon name="close" className="size-3.5" />
            </button>
          ) : null}
        </div>
        {isNarrow ? <ToolbarMenu label="File actions" icon="more-fill" groups={[createActions, treeActions]} /> : (
          <>
            <ToolbarMenu label="New file or folder" icon="add" groups={[createActions]} />
            {treeActions.map(({ label, icon, run }) => <ToolbarButton key={label} label={label} icon={icon} onClick={run} />)}
          </>
        )}
      </div>

      <ScrollableOverlay outerClassName="flex-1 min-h-0" className="px-1 py-2">
        <ul ref={listRef} className="flex flex-col">
          {isSearch ? renderResults() : isListed ? renderFolder(root) : (
            <li className="px-2 py-1 typography-meta text-muted-foreground">Loading...</li>
          )}
        </ul>
      </ScrollableOverlay>

      <FileOperationDialog
        root={root}
        open={isAsking}
        operation={operation}
        onChanged={(folder) => void load([folder])}
        onClose={() => setIsAsking(false)}
      />
    </section>
  );
};
