import React from 'react';
import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { toast } from '@/components/ui';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { formatSessionCount } from '@/lib/sessionRetention';
import { cn } from '@/lib/utils';
import { useSessionMultiSelectStore } from '@/stores/useSessionMultiSelectStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useCatalogUiSessions } from '@/sync/sync-context';
import { archiveSessionsWithUndo } from './sessionArchive';
import { deleteSessionsAndTell } from './sessionDelete';
import { useSidebar } from './sidebarContext';

const Action: React.FC<{ icon: IconName; label: string; danger?: boolean; onClick: () => void }> = ({ icon, label, danger = false, onClick }) => (
  <Tooltip>
    <TooltipTrigger asChild>
      <button
        type="button"
        onClick={onClick}
        aria-label={label}
        className={cn(
          'inline-flex size-7 items-center justify-center rounded-md focus-visible:outline-none focus-visible:ring-2',
          danger
            ? 'text-destructive hover:bg-destructive/10 focus-visible:ring-destructive/50'
            : 'text-muted-foreground hover:bg-interactive-hover/50 hover:text-foreground focus-visible:ring-primary/50',
        )}
      >
        <Icon name={icon} className="size-4" />
      </button>
    </TooltipTrigger>
    <TooltipContent side="top" sideOffset={4}>{label}</TooltipContent>
  </Tooltip>
);

const isMac = /Macintosh|Mac OS X/.test(navigator.userAgent);
const { disable, replaceAll } = useSessionMultiSelectStore.getState();

const unarchive = async (ids: string[]) => {
  const { restoredIds, failedIds } = await useSessionUIStore.getState().unarchiveSessions(ids);
  if (restoredIds.length > 0) toast.success(`Unarchived ${formatSessionCount(restoredIds.length)}`);
  if (failedIds.length > 0) toast.error(`Could not unarchive ${formatSessionCount(failedIds.length)}`);
};

/**
 * What can be done with the selected sessions, and the keys of selection
 * mode. A selection with any open session archives those; one of archived
 * sessions only is deleted or brought back.
 */
export const BulkActionBar: React.FC<{ isEditingFolder: boolean }> = ({ isEditingFolder }) => {
  const { confirmDelete } = useSidebar();
  const selectedIds = useSessionMultiSelectStore((state) => state.selectedIds);
  const openSessions = useCatalogUiSessions({ archived: false });
  const selectedOpen = openSessions.filter((session) => selectedIds.has(session.id));
  const areArchived = selectedOpen.length === 0;

  const remove = () => {
    if (selectedIds.size === 0) return;
    if (!areArchived) {
      replaceAll([]);
      // The selection holds the forks the user meant, so none are added.
      void archiveSessionsWithUndo(selectedOpen.map((session) => ({ sessionId: session.id, directory: session.directory ?? null, forkIds: [] })));
      return;
    }
    const ids = [...selectedIds];
    confirmDelete({
      title: ids.length === 1 ? 'Delete session?' : 'Delete sessions?',
      description: `${formatSessionCount(ids.length)} will be permanently deleted.`,
      run: () => { void deleteSessionsAndTell(ids).then(() => replaceAll([])); },
    });
  };
  const removeRef = React.useRef(remove);
  removeRef.current = remove;

  React.useEffect(() => {
    // The keys pressed then are for the Edit folder dialog.
    if (isEditingFolder) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.isContentEditable || target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA') return;
      const modified = isMac ? event.metaKey : event.ctrlKey;
      if (event.key === 'Escape') disable();
      else if (modified && event.key === 'Backspace') removeRef.current();
      else if (modified && event.key.toLowerCase() === 'a') {
        const rows = [...document.querySelectorAll<HTMLElement>('[data-session-row]')];
        if (rows.length === 0) return;
        replaceAll(rows.map((row) => row.dataset.sessionRow!));
      } else return;
      event.preventDefault();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isEditingFolder]);

  if (selectedIds.size === 0) return null;
  return (
    <div className="pi-surface-fade flex shrink-0 items-center gap-1 border-t border-border py-1.5 pl-5 pr-3.5">
      <span className="whitespace-nowrap typography-ui-label text-muted-foreground">{`${selectedIds.size} selected`}</span>
      <div className="ml-auto flex items-center gap-0.5">
        {areArchived ? (
          <Action icon="inbox-unarchive" label="Unarchive" onClick={() => void unarchive([...selectedIds]).then(() => replaceAll([]))} />
        ) : null}
        {areArchived
          ? <Action icon="delete-bin" label="Delete" danger onClick={remove} />
          : <Action icon="inbox-archive" label="Archive" onClick={remove} />}
        <Action icon="close" label="Exit selection" onClick={disable} />
      </div>
    </div>
  );
};
