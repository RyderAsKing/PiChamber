import React from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { Icon } from "@/components/icon/Icon";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ProjectIcon } from '@/components/ui/ProjectIcon';
import { FOLDER_FILTER_ALL, FOLDER_FILTER_HOME, folderFilterLabel, type FolderFilterOption } from './sidebarFolderFilter';

/** The folder filter's state; absent in views that do not mix folders. */
export type SidebarHeaderFolderFilter = {
  options: readonly FolderFilterOption[];
  selected: string;
  onSelect: (id: string) => void;
};

type Props = {
  hideDirectoryControls: boolean;
  handleOpenDirectoryDialog: () => void;
  onOpenArchive: () => void;
  onOpenSettings?: () => void;
        onOpenInstances?: () => void;
        instanceLabel?: string | null;
        onOpenUpdate?: () => void;
  headerActionIconClass: string;
  headerActionButtonClass: string;
  isSessionSearchOpen: boolean;
  setIsSessionSearchOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
  sessionSearchInputRef: React.RefObject<HTMLInputElement | null>;
  sessionSearchQuery: string;
  setSessionSearchQuery: (value: string) => void;
  hasSessionSearchQuery: boolean;
  searchMatchCount: number;
  selectionModeEnabled: boolean;
  onToggleSelectionMode: () => void;
  /** Dedicated mobile: occupy the same header band as the chat and workspace drawers. */
  mobileVariant?: boolean;
  folderFilter?: SidebarHeaderFolderFilter | null;
};

export function SidebarHeader(props: Props): React.ReactNode {
  const {
    hideDirectoryControls,
    handleOpenDirectoryDialog,
    onOpenArchive,
    onOpenSettings,
    onOpenInstances,
    instanceLabel,
    onOpenUpdate,
    headerActionIconClass,
    headerActionButtonClass,
    isSessionSearchOpen,
    setIsSessionSearchOpen,
    sessionSearchInputRef,
    sessionSearchQuery,
    setSessionSearchQuery,
    hasSessionSearchQuery,
    searchMatchCount,
    selectionModeEnabled,
    onToggleSelectionMode,
    mobileVariant = false,
    folderFilter = null,
  } = props;
  const [folderMenuOpen, setFolderMenuOpen] = React.useState(false);

  if (hideDirectoryControls) {
    return null;
  }

  // All plus a single folder would offer the same list twice.
  const showFolderFilter = Boolean(folderFilter && folderFilter.options.length > 2);
  const activeFolderLabel = folderFilter && folderFilter.selected !== FOLDER_FILTER_ALL
    ? folderFilterLabel(folderFilter.selected, folderFilter.options)
    : null;

  const activeFolderOption = activeFolderLabel && folderFilter
    ? folderFilter.options.find((option) => option.id === folderFilter.selected) ?? null
    : null;
  const folderFilterTriggerLabel = activeFolderLabel ? `Filter by folder: ${activeFolderLabel}` : "Filter by folder";
  const folderMenuContent = showFolderFilter && folderFilter ? (
    <DropdownMenuContent align="end" className="min-w-[180px]">
      {folderFilter.options.map((option) => (
        <DropdownMenuItem key={option.id} onSelect={() => folderFilter.onSelect(option.id)} className="gap-2">
          <FolderFilterIcon option={option} />
          <span className="truncate">{option.label}</span>
          {option.id === folderFilter.selected ? (
            <Icon name="check" className="ml-auto size-3.5 shrink-0" />
          ) : null}
        </DropdownMenuItem>
      ))}
    </DropdownMenuContent>
  ) : null;

  const actionClassName = cn(
    headerActionButtonClass,
    'text-muted-foreground hover:text-foreground',
    !mobileVariant && 'hover:bg-transparent',
  );

  const settingsButton = onOpenSettings ? (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={onOpenSettings}
          className={actionClassName}
          aria-label={"Settings"}
        >
          <Icon name="settings-3" className={headerActionIconClass} />
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={4}><p>{"Settings"}</p></TooltipContent>
    </Tooltip>
  ) : null;

  const updateButton = onOpenUpdate ? (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={onOpenUpdate}
          className={actionClassName}
          aria-label={"Update"}
        >
          <Icon name="download" className={headerActionIconClass} />
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={4}><p>{"Update"}</p></TooltipContent>
    </Tooltip>
  ) : null;

  return (
    <div className={cn('select-none flex-shrink-0', mobileVariant ? 'px-2' : 'px-2 py-1')}>
      <div className={cn('flex flex-col', mobileVariant ? 'gap-0' : 'h-auto min-h-8 gap-1')}>
        <div
          className={cn(
            'flex items-center justify-between',
            // Desktop px-2: with the 8px gutter and the 4px the icon sits inside its
            // button, the outer icons land on the session rows' content edges.
            mobileVariant ? 'h-[var(--oc-header-height,56px)] gap-1' : 'min-h-8 gap-2 px-2',
          )}
        >
          <div className={cn('flex min-w-0 items-center', mobileVariant ? 'gap-1 overflow-x-auto' : 'gap-1.5')} data-no-drawer-swipe={mobileVariant ? "true" : undefined}>
            {mobileVariant ? (
              // The drawer names itself, like the chat and workspace drawers' titles.
              <h2 className="truncate pl-2 typography-ui-header font-semibold text-foreground">{"Sessions"}</h2>
            ) : (
              <>
                {settingsButton}
                {updateButton}
              </>
            )}

            {!mobileVariant && onOpenInstances ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={onOpenInstances}
                    className={actionClassName}
                    aria-label={instanceLabel ? `Servers: ${instanceLabel}` : "Servers"}
                  >
                    <Icon name="server" className={headerActionIconClass} />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom" sideOffset={4}>
                  <p>{instanceLabel || "Servers"}</p>
                </TooltipContent>
              </Tooltip>
            ) : null}

            {!mobileVariant ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={handleOpenDirectoryDialog}
                    className={actionClassName}
                    aria-label={"Add folder"}
                  >
                    <Icon name="folder-add" className={headerActionIconClass} />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom" sideOffset={4}><p>{"Add folder"}</p></TooltipContent>
              </Tooltip>
            ) : null}

            {!mobileVariant ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={onOpenArchive}
                    className={actionClassName}
                    aria-label={"Archive"}
                  >
                    <Icon name="archive" className={headerActionIconClass} />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom" sideOffset={4}><p>{"Archive"}</p></TooltipContent>
              </Tooltip>
            ) : null}
          </div>

          <div className={cn('flex shrink-0 items-center', mobileVariant ? 'gap-1' : 'gap-1.5')}>
            {mobileVariant ? (
              <>
                {settingsButton}
                {updateButton}
              </>
            ) : null}
            {showFolderFilter ? (
              <DropdownMenu open={folderMenuOpen} onOpenChange={setFolderMenuOpen}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        className={cn(
                          actionClassName,
                          (folderMenuOpen || activeFolderLabel) && 'bg-interactive-hover text-foreground',
                        )}
                        aria-label={folderFilterTriggerLabel}
                      >
                        <Icon name="filter-3" className={headerActionIconClass} />
                      </button>
                    </DropdownMenuTrigger>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" sideOffset={4}><p>{"Filter by folder"}</p></TooltipContent>
                </Tooltip>
                {folderMenuContent}
              </DropdownMenu>
            ) : null}

            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() => setIsSessionSearchOpen((prev) => !prev)}
                  className={actionClassName}
                  aria-label={"Search sessions"}
                  aria-expanded={isSessionSearchOpen}
                >
                  <Icon name="search" className={headerActionIconClass} />
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom" sideOffset={4}><p>{"Search sessions"}</p></TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={onToggleSelectionMode}
                  className={cn(actionClassName, selectionModeEnabled && 'bg-interactive-hover text-primary')}
                  aria-label={selectionModeEnabled
                    ? "Exit selection"
                    : "Select sessions"}
                  aria-pressed={selectionModeEnabled}
                >
                  <Icon name="checkbox-multiple" className={headerActionIconClass} />
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom" sideOffset={4}>
                <p>{selectionModeEnabled
                  ? "Exit selection"
                  : "Select sessions"}</p>
              </TooltipContent>
            </Tooltip>
          </div>
        </div>

        {activeFolderLabel && folderFilter ? (
          <div className={cn('flex min-w-0 px-1', mobileVariant ? 'pb-2' : 'pb-1')}>
            <button
              type="button"
              onClick={() => folderFilter.onSelect(FOLDER_FILTER_ALL)}
              aria-label={`Clear folder filter: ${activeFolderLabel}`}
              className="group/pill flex h-6 min-w-0 items-center gap-1 rounded-md bg-interactive-selection pl-2 pr-1 typography-ui-label text-interactive-selection-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
            >
              {activeFolderOption ? <FolderFilterIcon option={activeFolderOption} className="size-3.5" /> : null}
              <span className="truncate">{activeFolderLabel}</span>
              <Icon name="close" className="size-3.5 shrink-0 opacity-70 group-hover/pill:opacity-100" />
            </button>
          </div>
        ) : null}

        {isSessionSearchOpen ? (
          <div className={cn(mobileVariant ? 'pb-2' : 'pb-1')}>
            <div className="mb-1 flex items-center justify-between px-0.5 typography-micro text-subtle-foreground">
              {hasSessionSearchQuery ? (
                <span>{searchMatchCount === 1
                  ? `${searchMatchCount} match`
                  : `${searchMatchCount} matches`}</span>
              ) : <span />}
            </div>
            <div className="relative">
              <Icon name="search" className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                ref={sessionSearchInputRef}
                value={sessionSearchQuery}
                onChange={(event) => setSessionSearchQuery(event.target.value)}
                placeholder={"Search sessions..."}
                className="h-8 w-full rounded-md border border-border bg-transparent pl-8 pr-8 typography-ui-label text-foreground outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.stopPropagation();
                    if (hasSessionSearchQuery) {
                      setSessionSearchQuery('');
                    } else {
                      setIsSessionSearchOpen(false);
                    }
                  }
                }}
              />
              {sessionSearchQuery.length > 0 ? (
                <button
                  type="button"
                  onClick={() => setSessionSearchQuery('')}
                  className="absolute right-1 top-1/2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-interactive-hover/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
                  aria-label={"Clear search"}
                >
                  <Icon name="close" className="h-3.5 w-3.5" />
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** A folder's project icon; No folder gets the folder outline its rows use, All folders an empty slot. */
function FolderFilterIcon({ option, className = 'size-4' }: { option: FolderFilterOption; className?: string }) {
  if (option.directory) {
    return <ProjectIcon directory={option.directory} label={option.label} className={className} />;
  }
  if (option.id === FOLDER_FILTER_HOME) {
    return <Icon name="folder" className={cn('shrink-0 text-muted-foreground', className)} />;
  }
  return <span aria-hidden="true" className={cn('shrink-0', className)} />;
}
