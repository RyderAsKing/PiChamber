import React from 'react';
import { createPortal } from 'react-dom';
import { cn } from '@/lib/utils';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { ScrollableOverlay } from '@/components/ui/ScrollableOverlay';
import { DiffViewToggle } from '@/components/chat/message/DiffViewToggle';
import { Icon } from "@/components/icon/Icon";
import { ChangeScopeSelector } from './diff/ChangeScopeSelector';
import { getFileDiffSelection, getFileStageLabel, isPartlyStaged } from './diff/diffSource';
import { MultiFileDiffEntry } from './diff/MultiFileDiffEntry';
import type { DiffScope } from './diff/diffTypes';
import { useDiffViewState } from './diff/useDiffViewState';
import { WorkingMark } from '@/components/ui/WorkingMark';

/**
 * Live toolbar state a host's unified header needs when the inline diff
 * toolbar is hidden (git-embedded mode). Counts feed the scope picker;
 * the actions feed the header overflow menu so no view option is lost.
 */
export interface DiffHeaderControlsState {
  turnCount: number;
  branchCount: number;
  /** The one file the diff is narrowed to, so the scope picker names it instead of a count. */
  focusedFilePath: string | null;
  expandedCount: number;
  totalCount: number;
  loadFullFiles: boolean;
  wrapLines: boolean;
  layoutMode: 'inline' | 'side-by-side' | null;
  onExpandOrCollapseAll: () => void;
  onToggleLoadFullFiles: () => void;
  onToggleWrapLines: () => void;
  onToggleLayout: () => void;
}

interface DiffViewProps {
  showOpenInEditorAction?: boolean;
  diffScope?: DiffScope;
  branchBase?: string | null;
  branchHead?: string | null;
  /**
   * For a host that draws the scope picker and view options in its own header:
   * hides the toolbar row and reports what that header needs. Scope changes
   * that start inside (a pending file) come back through onDiffScopeChange.
   */
  hideToolbar?: boolean;
  onHeaderControlsStateChange?: (state: DiffHeaderControlsState) => void;
  onDiffScopeChange?: (scope: DiffScope) => void;
  /** Element in the host's header to draw the toolbar in, so a panel keeps a single header row. */
  toolbarSlot?: HTMLDivElement | null;
  /**
   * Show only this file (repo-relative path) in the stacked list. Ignored when
   * the scope has no changes for it, so the panel never looks empty by mistake.
   */
  onlyFilePath?: string | null;
}

const DiffMessage: React.FC<{ working?: boolean; children: React.ReactNode }> = ({ working, children }) => (
  <div className="flex flex-1 items-center justify-center gap-2 px-4 text-center text-sm text-muted-foreground">
    {working ? <WorkingMark className="size-4" /> : null}
    {children}
  </div>
);

export const DiffView: React.FC<DiffViewProps> = ({
  showOpenInEditorAction = false,
  diffScope = 'all',
  onDiffScopeChange,
  branchBase = null,
  branchHead = null,
  hideToolbar = false,
  onHeaderControlsStateChange,
  toolbarSlot = null,
  onlyFilePath = null,
}) => {
  const {
    effectiveDirectory,
    isGitRepo,
    status,
    isLoadingStatus,
    activeDiffScope,
    setActiveDiffScope,
    branchDiffError,
    branchDiffLoading,
    diffWrapLines,
    setDiffWrapLines,
    displayFileStaged,
    displayFile,
    expandedFiles,
    mountedStackedFiles,
    loadFullFiles,
    setLoadFullFiles,
    fileDiffRefreshNonce,
    diffScrollRef,
    lastTurnDiffData,
    branchDiffData,
    changedFiles,
    workingFileCount,
    stagedFileCount,
    turnFileCount,
    allFileCount,
    branchFileCount,
    currentLayoutForAllFiles,
    openingEditorFilePath,
    registerSectionRef,
    handleStackedEntryExpandedChange,
    handleExpandOrCollapseAll,
    handleHeaderLayoutChange,
    openFileInEditorAtChange,
    getLayoutForFile,
  } = useDiffViewState({ diffScope, branchBase, branchHead });

  React.useEffect(() => {
    onDiffScopeChange?.(activeDiffScope);
  }, [activeDiffScope, onDiffScopeChange]);

  const handleToggleLoadFullFiles = React.useCallback(() => {
    setLoadFullFiles((value) => !value);
  }, [setLoadFullFiles]);

  const handleToggleWrapLines = React.useCallback(() => {
    setDiffWrapLines(!diffWrapLines);
  }, [diffWrapLines, setDiffWrapLines]);

  const handleToggleLayout = React.useCallback(() => {
    handleHeaderLayoutChange(currentLayoutForAllFiles === 'side-by-side' ? 'unified' : 'side-by-side');
  }, [currentLayoutForAllFiles, handleHeaderLayoutChange]);

  const expandedCount = expandedFiles.size;

  // A turn or a branch diff is history: nothing in it can be staged, reverted or edited in place.
  const isWorkingTreeScope = activeDiffScope !== 'turn' && activeDiffScope !== 'branch';
  const onlyFile = onlyFilePath && isWorkingTreeScope
    ? changedFiles.find((file) => file.path === onlyFilePath) ?? null
    : null;
  const visibleChangedFiles = onlyFile ? [onlyFile] : changedFiles;


  const headerControlsState = React.useMemo<DiffHeaderControlsState>(() => ({
    turnCount: turnFileCount,
    branchCount: branchFileCount,
    focusedFilePath: onlyFile?.path ?? null,
    expandedCount,
    totalCount: changedFiles.length,
    loadFullFiles,
    wrapLines: diffWrapLines,
    layoutMode: currentLayoutForAllFiles,
    onExpandOrCollapseAll: handleExpandOrCollapseAll,
    onToggleLoadFullFiles: handleToggleLoadFullFiles,
    onToggleWrapLines: handleToggleWrapLines,
    onToggleLayout: handleToggleLayout,
  }), [
    turnFileCount,
    branchFileCount,
    onlyFile,
    expandedCount,
    changedFiles.length,
    loadFullFiles,
    diffWrapLines,
    currentLayoutForAllFiles,
    handleExpandOrCollapseAll,
    handleToggleLoadFullFiles,
    handleToggleWrapLines,
    handleToggleLayout,
  ]);

  React.useEffect(() => {
    onHeaderControlsStateChange?.(headerControlsState);
  }, [headerControlsState, onHeaderControlsStateChange]);

  const renderStackedDiffView = (directory: string) => {
    const focusedFile = { path: displayFile, staged: displayFileStaged };

    return (
      <div className="relative h-full min-h-0 min-w-0 flex-1">
          <ScrollableOverlay
            ref={diffScrollRef}
            outerClassName="min-h-0 h-full"
            className="[overflow-anchor:none]"
            disableHorizontal
            observeMutations={false}
            preventOverscroll
            data-diff-virtual-root
          >
            <div className="flex flex-col [overflow-anchor:none]" data-diff-virtual-content>
              {visibleChangedFiles.map((file) => {
                const diffSelection = getFileDiffSelection(activeDiffScope, file, focusedFile);
                return (
                <MultiFileDiffEntry
                  key={`${file.path}:${fileDiffRefreshNonce.get(file.path) ?? 0}`}
                  directory={directory}
                  file={file}
                  layout={getLayoutForFile(file)}
                  wrapLines={diffWrapLines}
                  isExpanded={expandedFiles.has(file.path)}
                  isMounted={mountedStackedFiles.has(file.path)}
                  onExpandedChange={handleStackedEntryExpandedChange}
                  registerSectionRef={registerSectionRef}
                  showOpenInEditorAction={showOpenInEditorAction && isWorkingTreeScope}
                  isOpeningInEditor={openingEditorFilePath === file.path}
                  onOpenInEditor={(filePath, diffData) => {
                    void openFileInEditorAtChange(filePath, diffData);
                  }}
                  diffSource={diffSelection.source}
                  staged={diffSelection.staged}
                  stageLabel={getFileStageLabel(activeDiffScope, file)}
                  partlyStaged={isPartlyStaged(activeDiffScope, file)}
                  showFileActions={isWorkingTreeScope}
                  loadFullFiles={loadFullFiles}
                  initialDiffData={
                    activeDiffScope === 'turn'
                      ? lastTurnDiffData.get(file.path) ?? null
                      : activeDiffScope === 'branch'
                      ? branchDiffData.get(file.path) ?? null
                      : null
                  }
                />
                );
              })}
            </div>
            {/* Trailing space as a spacer, not padding: sticky bottom insets
                respect scroll-container padding, which would float each
                file's sticky horizontal scrollbar above the pane edge. */}
            <div aria-hidden="true" className="h-16 shrink-0" />
          </ScrollableOverlay>
      </div>
    );
  };

  const renderContent = () => {
    if (!effectiveDirectory) return <DiffMessage>Select a session directory to view diffs</DiffMessage>;
    if (activeDiffScope !== 'turn' && isLoadingStatus && !status) {
      return <DiffMessage working>Loading repository status...</DiffMessage>;
    }
    if (isWorkingTreeScope && isGitRepo === false) {
      return <DiffMessage>Not a git repository. Use the Git tab to initialize or change directories.</DiffMessage>;
    }
    if (activeDiffScope === 'branch' && branchDiffLoading) {
      return <DiffMessage working>Loading branch changes...</DiffMessage>;
    }
    if (activeDiffScope === 'branch' && branchDiffError) {
      return <DiffMessage>{`Failed to load branch changes: ${branchDiffError}`}</DiffMessage>;
    }
    if (changedFiles.length === 0) {
      return (
        <DiffMessage>
          {activeDiffScope === 'turn' ? 'No last turn changes to display' : 'Working tree clean, no changes to display'}
        </DiffMessage>
      );
    }
    return renderStackedDiffView(effectiveDirectory);
  };

  // Single header row: the scope picker plus view actions. Hosts with their
  // own chrome (ContextPanel) portal this row into their header via
  // toolbarSlot instead of rendering it inline (terminal/git pattern).
  const toolbarRow = (
      <div
        className={
          toolbarSlot
            ? 'flex min-w-0 flex-1 items-center gap-1.5'
            : '@container/diff-toolbar flex min-w-0 items-center gap-2 px-3 py-2 bg-background'
        }
      >
        <ChangeScopeSelector
          scope={activeDiffScope}
          isGitRepo={isGitRepo}
          branchAvailable={Boolean(branchBase && branchHead)}
          allCount={allFileCount}
          workingCount={workingFileCount}
          stagedCount={stagedFileCount}
          turnCount={turnFileCount}
          branchCount={branchFileCount}
          focusedFilePath={onlyFile?.path ?? null}
          onScopeChange={setActiveDiffScope}
        />
        {changedFiles.length > 0 && (
          <Button
            variant="ghost"
            size="sm"
            onClick={handleExpandOrCollapseAll}
            className="diff-toolbar__expand-button ml-auto h-7 flex-shrink-0 gap-1 px-1.5 text-muted-foreground hover:text-foreground"
            title={expandedFiles.size > 0 ? "Collapse all" : "Expand all"}
          >
            <Icon name="expand-up-down" className="size-4" />
            <span className="diff-toolbar__expand-label typography-ui-label">
              {expandedFiles.size > 0 ? "Collapse all" : "Expand all"}
            </span>
          </Button>
        )}
        {changedFiles.length > 0 && isWorkingTreeScope && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                onClick={handleToggleLoadFullFiles}
                aria-pressed={loadFullFiles}
                aria-label={loadFullFiles ? "Unload full files" : "Load full files"}
                className={cn(
                  'h-7 w-7 flex-shrink-0 p-0 text-muted-foreground hover:text-foreground',
                  loadFullFiles && 'bg-interactive-selection text-interactive-selection-foreground'
                )}
              >
                <Icon name="file-download" className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              <p>{loadFullFiles ? "Unload full files" : "Load full files"}</p>
            </TooltipContent>
          </Tooltip>
        )}
        {changedFiles.length > 0 && (
          <Button
            variant="ghost"
            size="sm"
            onClick={handleToggleWrapLines}
            className={cn(
              'h-5 w-5 p-0 transition-opacity',
              diffWrapLines ? 'text-foreground opacity-100' : 'text-muted-foreground opacity-60 hover:opacity-100'
            )}
            title={diffWrapLines ? "Disable line wrap" : "Enable line wrap"}
          >
            <Icon name="text-wrap" className="size-4" />
          </Button>
        )}
        {currentLayoutForAllFiles && (
          <DiffViewToggle
            mode={currentLayoutForAllFiles === 'side-by-side' ? 'side-by-side' : 'unified'}
            onModeChange={handleHeaderLayoutChange}
          />
        )}
      </div>
  );

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background">
      {toolbarSlot ? createPortal(toolbarRow, toolbarSlot) : hideToolbar ? null : toolbarRow}

      {renderContent()}
    </div>
  );
};
