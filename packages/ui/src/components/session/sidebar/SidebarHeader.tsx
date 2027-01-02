import React from 'react';
import { useMobileAppActions } from '@/apps/mobileAppContext';
import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ProjectIcon } from '@/components/ui/ProjectIcon';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { isIMECompositionEvent } from '@/lib/ime';
import { sessionEvents } from '@/lib/sessionEvents';
import { cn } from '@/lib/utils';
import { useSessionMultiSelectStore } from '@/stores/useSessionMultiSelectStore';
import { useUIStore } from '@/stores/useUIStore';
import { useSidebar } from './sidebarContext';
import { FOLDER_FILTER_ALL, type FolderFilterOption } from './sidebarFolderFilter';
import { HOME_PROJECT_ID } from './types';

type HeaderButtonProps = { icon: IconName; label: string; pressed?: boolean } & React.ComponentProps<'button'>;

const HeaderButton: React.FC<HeaderButtonProps> = ({ icon, label, pressed = false, className, ...props }) => {
  const { mobileVariant } = useSidebar();
  return (
    <button
      type="button"
      aria-label={label}
      className={cn(
        'inline-flex shrink-0 items-center justify-center text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
        mobileVariant ? 'size-10 rounded-full hover:bg-interactive-hover' : 'size-6 rounded-md',
        pressed && 'bg-interactive-hover text-foreground',
        className,
      )}
      {...props}
    >
      <Icon name={icon} className={mobileVariant ? 'size-5' : 'size-4'} />
    </button>
  );
};

const HeaderAction: React.FC<HeaderButtonProps> = (props) => (
  <Tooltip>
    <TooltipTrigger asChild><HeaderButton {...props} /></TooltipTrigger>
    <TooltipContent side="bottom" sideOffset={4}>{props.label}</TooltipContent>
  </Tooltip>
);

const FolderFilterIcon: React.FC<{ option: FolderFilterOption; className?: string }> = ({ option, className = 'size-4' }) => {
  if (option.directory) return <ProjectIcon directory={option.directory} label={option.label} className={className} />;
  if (option.id === HOME_PROJECT_ID) return <Icon name="folder" className={cn('shrink-0 text-muted-foreground', className)} />;
  return <span aria-hidden="true" className={cn('shrink-0', className)} />;
};

export interface SidebarFolderFilter {
  options: readonly FolderFilterOption[];
  selected: readonly FolderFilterOption[];
  onSelect: (id: string) => void;
}

const FolderFilterMenu: React.FC<{ filter: SidebarFolderFilter }> = ({ filter: { options, selected, onSelect } }) => {
  const [open, setOpen] = React.useState(false);
  const selectedIds = React.useMemo(() => new Set(selected.map((option) => option.id)), [selected]);
  const active = selected.length > 0;
  const label = active
    ? `Filter by folder: ${selected.length === 1 ? selected[0]!.label : `${selected.length} folders`}`
    : 'Filter by folder';
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <HeaderButton icon="filter-3" label={label} pressed={open || active} />
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom" sideOffset={4}>Filter by folder</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="min-w-[180px]">
        {options.map((option) => {
          const checked = option.id === FOLDER_FILTER_ALL ? !active : selectedIds.has(option.id);
          return (
            <DropdownMenuItem
              key={option.id}
              onSelect={() => onSelect(option.id)}
              closeOnClick={false}
              role="menuitemcheckbox"
              aria-checked={checked}
              className="gap-2"
            >
              <FolderFilterIcon option={option} />
              <span className="truncate">{option.label}</span>
              {checked ? <Icon name="check" className="ml-auto size-3.5 shrink-0" /> : null}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

export interface SidebarSearch {
  /** The typed text, or null while the field is closed. */
  text: string | null;
  setText: (text: string | null) => void;
  /** Sessions the list shows for it; null while there is nothing to search for. */
  matches: number | null;
}

const SearchField: React.FC<{ search: SidebarSearch; className: string }> = ({ search: { text, setText, matches }, className }) => {
  const inputRef = React.useRef<HTMLInputElement>(null);
  React.useEffect(() => {
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);
  // A press outside the sidebar puts an empty field away; one with text stays,
  // because the list is filtered by it.
  React.useEffect(() => {
    if (text) return;
    const onMouseDown = (event: MouseEvent) => {
      if (!inputRef.current?.closest('[data-session-sidebar]')?.contains(event.target as Node)) setText(null);
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [setText, text]);
  return (
    <div className={className}>
      <div className="mb-1 min-h-4 px-0.5 typography-micro text-subtle-foreground">
        {matches === null ? null : `${matches} ${matches === 1 ? 'match' : 'matches'}`}
      </div>
      <div className="relative">
        <Icon name="search" className="pointer-events-none absolute left-2 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <input
          ref={inputRef}
          value={text ?? ''}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || isIMECompositionEvent(event)) return;
            event.stopPropagation();
            setText(text ? '' : null);
          }}
          placeholder="Search sessions..."
          className="h-8 w-full rounded-md border border-border bg-transparent pl-8 pr-8 typography-ui-label text-foreground outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
        />
        {text ? (
          <button
            type="button"
            onClick={() => setText('')}
            className="absolute right-1 top-1/2 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-interactive-hover/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
            aria-label="Clear search"
          >
            <Icon name="close" className="size-3.5" />
          </button>
        ) : null}
      </div>
    </div>
  );
};

interface SidebarHeaderProps {
  search: SidebarSearch;
  /** Absent in the view that picks its folder another way. */
  folderFilter: SidebarFolderFilter | null;
  /** False in Workspace, whose folder list right under the header ends with an Add folder row. */
  offerAddFolder: boolean;
  onOpenSettings: (page?: string) => void;
}

/** The sidebar's actions, search and folder filter; on phones also its title. */
export const SidebarHeader: React.FC<SidebarHeaderProps> = ({ search, folderFilter, offerAddFolder, onOpenSettings }) => {
  const { mobileVariant, isOneFolder } = useSidebar();
  const openUpdate = useMobileAppActions()?.openUpdate;
  const selecting = useSessionMultiSelectStore((state) => state.enabled);
  const toggleSelecting = useSessionMultiSelectStore((state) => state.toggleMode);
  const setArchivePageOpen = useUIStore((state) => state.setArchivePageOpen);
  const filtered = folderFilter && folderFilter.selected.length > 0 ? folderFilter.selected : null;
  const lineClassName = mobileVariant ? 'pb-2' : 'pb-1';

  return (
    <div className={cn('shrink-0 select-none px-2', !mobileVariant && 'py-1')}>
      <div className={cn('flex flex-col', !mobileVariant && 'min-h-8 gap-1')}>
        {/* Desktop px-3 and pr-2 put the label and the last icon on the session rows' content edges. */}
        <div className={cn('flex items-center justify-between', mobileVariant ? 'h-[var(--oc-header-height,56px)] gap-1' : 'min-h-8 gap-2 pl-3 pr-2')}>
          {mobileVariant ? (
            <h2 className="truncate pl-2 typography-ui-header font-semibold text-foreground">Sessions</h2>
          ) : (
            <h2 className="truncate typography-ui-label font-medium text-muted-foreground">{offerAddFolder ? 'Sessions' : 'Folders'}</h2>
          )}
          <div className="flex shrink-0 items-center gap-1">
            {mobileVariant ? <HeaderAction icon="settings-3" label="Settings" onClick={() => onOpenSettings()} /> : null}
            {mobileVariant && openUpdate ? <HeaderAction icon="download" label="Update" onClick={openUpdate} /> : null}
            {!mobileVariant && offerAddFolder && !isOneFolder ? <HeaderAction icon="folder-add" label="Add folder" onClick={() => sessionEvents.requestDirectoryDialog()} /> : null}
            {/* All folders and one more would offer the same list twice. */}
            {folderFilter && folderFilter.options.length > 2 ? <FolderFilterMenu filter={folderFilter} /> : null}
            {mobileVariant || isOneFolder ? null : <HeaderAction icon="archive" label="Archive" onClick={() => setArchivePageOpen(true)} />}
            <HeaderAction
              icon="search"
              label="Search sessions"
              aria-expanded={search.text !== null}
              onClick={() => search.setText(search.text === null ? '' : null)}
            />
            <HeaderAction
              icon="checkbox-multiple"
              label={selecting ? 'Exit selection' : 'Select sessions'}
              aria-pressed={selecting}
              pressed={selecting}
              className={selecting ? 'text-primary' : undefined}
              onClick={toggleSelecting}
            />
          </div>
        </div>

        {filtered ? (
          <div className={cn('flex min-w-0 flex-wrap gap-1 px-1', lineClassName)}>
            {filtered.map((option) => (
              <button
                key={option.id}
                type="button"
                onClick={() => folderFilter?.onSelect(option.id)}
                aria-label={`Clear folder filter: ${option.label}`}
                className="group/pill flex h-6 min-w-0 items-center gap-1 rounded-md bg-interactive-selection pl-2 pr-1 typography-ui-label text-interactive-selection-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
              >
                <FolderFilterIcon option={option} className="size-3.5" />
                <span className="truncate">{option.label}</span>
                <Icon name="close" className="size-3.5 shrink-0 opacity-70 group-hover/pill:opacity-100" />
              </button>
            ))}
          </div>
        ) : null}

        {search.text !== null ? <SearchField search={search} className={lineClassName} /> : null}
      </div>
    </div>
  );
};
