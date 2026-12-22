import React from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { useAnimatedOpen } from '@/hooks/useAnimatedOpen';
import { useDialogPresence } from '@/hooks/useDialogPresence';
import type { Session } from '@/lib/chat/types';
import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { toast } from '@/components/ui';
import { cn, formatDirectoryName } from '@/lib/utils';
import { deleteSessionsAndTell } from '@/components/session/sidebar/sessionDelete';
import { SessionDeleteDialog } from '@/components/session/sidebar/SessionDeleteDialog';
import type { DeleteRequest } from '@/components/session/sidebar/sidebarContext';
import { useUIStore } from '@/stores/useUIStore';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useCatalogUiSessions } from '@/sync/sync-context';
import { resolveGlobalSessionDirectory } from '@/lib/chat/sessionDirectory';
import { formatSessionDateLabel } from '@/components/session/sidebar/utils';
import { formatSessionCount } from '@/lib/sessionRetention';
import { getSessionDisplayTitle } from '@/lib/chat/sessionTitle';
import { normalizePath } from '@/lib/pathNormalization';

type DirectoryBucket = {
  directory: string;
  label: string;
  sessions: Session[];
};

// Bound the mounted DOM: archives grow into the hundreds; batch rendering
// keeps the list responsive without a virtualizer.
const PAGE_SIZE = 100;

const RowAction: React.FC<{ icon: IconName; label: string; className: string; onClick: () => void }> = ({ icon, label, className, onClick }) => (
  <button
    type="button"
    aria-label={label}
    onClick={(event) => {
      event.stopPropagation();
      onClick();
    }}
    className={cn(
      'absolute top-1/2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto focus-visible:opacity-100 focus-visible:pointer-events-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
      className,
    )}
  >
    <Icon name={icon} className="h-3.5 w-3.5" />
  </button>
);

export function ArchiveView(): React.ReactNode {
  const open = useUIStore((state) => state.isArchivePageOpen);
  const { isPresent, onOpenChangeComplete } = useDialogPresence(open);
  return isPresent ? <ArchiveDialog onOpenChangeComplete={onOpenChangeComplete} /> : null;
}

function ArchiveDialog({ onOpenChangeComplete }: { onOpenChangeComplete: (open: boolean) => void }): React.ReactNode {
  const open = useAnimatedOpen(useUIStore((state) => state.isArchivePageOpen));
  const setOpen = useUIStore((state) => state.setArchivePageOpen);
  const setActiveMainTab = useUIStore((state) => state.setActiveMainTab);
  const setCurrentSession = useSessionUIStore((state) => state.setCurrentSession);
  const unarchiveSession = useSessionUIStore((state) => state.unarchiveSession);
  const homeDirectory = useDirectoryStore((state) => state.homeDirectory);
  const archivedSessions = useCatalogUiSessions({ archived: true });
  const [query, setQuery] = React.useState('');
  const [selectedDirectory, setSelectedDirectory] = React.useState<string | null>(null);
  const [deleteRequest, setDeleteRequest] = React.useState<DeleteRequest | null>(null);
  const [visibleCount, setVisibleCount] = React.useState(PAGE_SIZE);

  const normalizedQuery = query.trim().toLowerCase();

  const sortedSessions = React.useMemo(() => {
    return [...archivedSessions].sort((a, b) => (b.time?.archived ?? 0) - (a.time?.archived ?? 0));
  }, [archivedSessions]);

  const buckets = React.useMemo<DirectoryBucket[]>(() => {
    const byDirectory = new Map<string, DirectoryBucket>();
    for (const session of sortedSessions) {
      const directory = normalizePath(resolveGlobalSessionDirectory(session)) ?? '';
      const existing = byDirectory.get(directory);
      if (existing) {
        existing.sessions.push(session);
        continue;
      }
      byDirectory.set(directory, {
        directory,
        label: directory
          ? (formatDirectoryName(directory, homeDirectory) || directory)
          : "other projects",
        sessions: [session],
      });
    }
    return [...byDirectory.values()].sort((a, b) => b.sessions.length - a.sessions.length);
  }, [homeDirectory, sortedSessions]);

  // Search spans every archived session; the directory filter applies only
  // while not searching.
  const filteredSessions = React.useMemo(() => {
    if (normalizedQuery) {
      return sortedSessions.filter((session) => (session.title ?? '').toLowerCase().includes(normalizedQuery));
    }
    if (selectedDirectory === null) return sortedSessions;
    return buckets.find((bucket) => bucket.directory === selectedDirectory)?.sessions ?? [];
  }, [buckets, normalizedQuery, selectedDirectory, sortedSessions]);

  const visibleSessions = filteredSessions.slice(0, visibleCount);
  const remainingCount = filteredSessions.length - visibleSessions.length;
  const totalCount = archivedSessions.length;

  const selectDirectory = React.useCallback((directory: string | null) => {
    setSelectedDirectory(directory);
    setVisibleCount(PAGE_SIZE);
  }, []);

  const openSession = React.useCallback((session: Session) => {
    const directory = normalizePath(resolveGlobalSessionDirectory(session));
    setCurrentSession(session.id, directory ?? undefined);
    setActiveMainTab('chat');
    setOpen(false);
  }, [setActiveMainTab, setCurrentSession, setOpen]);

  const restoreSession = (session: Session) => {
    void unarchiveSession(session.id).then((success) => {
      if (success) toast.success('Session restored');
      else toast.error('Failed to restore session');
    });
  };

  const requestDelete = (sessions: Session[], what: string) => {
    const run = () => void deleteSessionsAndTell(sessions.map((session) => session.id));
    if (!useUIStore.getState().showDeletionDialog) {
      run();
      return;
    }
    setDeleteRequest({
      title: sessions.length === 1 ? 'Delete session?' : 'Delete sessions?',
      description: `${what} will be permanently deleted.`,
      run,
    });
  };

  const renderDirectoryItem = (
    key: string,
    label: string,
    count: number,
    isSelected: boolean,
    onSelect: () => void,
    fullPath?: string,
    sessionsForDelete?: Session[],
  ) => (
    <div key={key} className="group/dir relative">
      <button
        type="button"
        onClick={onSelect}
        title={fullPath}
        className={cn(
          'flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left typography-ui-label transition-[padding] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
          sessionsForDelete ? 'group-hover/dir:pr-8 group-focus-within/dir:pr-8' : '',
          isSelected
            ? 'bg-interactive-selection text-foreground'
            : 'text-muted-foreground hover:bg-interactive-hover/50 hover:text-foreground',
        )}
      >
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <span className="flex-shrink-0 typography-micro text-subtle-foreground">{count}</span>
      </button>
      {sessionsForDelete ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={() => requestDelete(sessionsForDelete, `${formatSessionCount(sessionsForDelete.length)} archived in ${label}`)}
              className="absolute right-1 top-1/2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:text-destructive group-hover/dir:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
              aria-label={`Delete all archived sessions in ${label}`}
            >
              <Icon name="delete-bin" className="h-3.5 w-3.5" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom" sideOffset={4}>{"Delete all archived sessions in this project"}</TooltipContent>
        </Tooltip>
      ) : null}
    </div>
  );

  return (
    <Dialog.Root open={open} onOpenChange={setOpen} onOpenChangeComplete={onOpenChangeComplete}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/25 dark:bg-black/40 transition-opacity duration-150 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0" />
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 max-[640px]:p-2 pointer-events-none">
          <Dialog.Popup className="pointer-events-auto relative flex h-[min(84vh,720px)] max-h-[calc(100dvh-2rem)] w-[min(92vw,960px)] flex-col overflow-hidden rounded-2xl border border-border/80 bg-background shadow-2xl transition-[opacity,scale] duration-150 data-[starting-style]:scale-[0.98] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.98] data-[ending-style]:opacity-0 max-[640px]:h-[calc(100dvh-1rem)] max-[640px]:max-h-none max-[640px]:w-[calc(100vw-1rem)] max-[640px]:rounded-xl">
            <Dialog.Title className="sr-only">{"Archived sessions"}</Dialog.Title>
            <Dialog.Description className="sr-only">
              {"Browse and restore archived sessions."}
            </Dialog.Description>
            <Dialog.Close
              aria-label="Close archived sessions"
              className="absolute right-3 top-3 z-10 inline-flex size-8 items-center justify-center rounded-md bg-background/80 text-muted-foreground backdrop-blur-sm hover:bg-interactive-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
            >
              <Icon name="close" className="size-4" />
            </Dialog.Close>
            <div className="flex min-h-0 flex-1">
        {/* Directory filter panel */}
        <div className="flex w-64 flex-shrink-0 flex-col border-r border-border/50 max-[640px]:w-40">
          <div className="flex-1 space-y-0.5 overflow-y-auto p-2">
            {renderDirectoryItem(
              '__all__',
              "All directories",
              totalCount,
              selectedDirectory === null,
              () => selectDirectory(null),
            )}
            {buckets.map((bucket) => renderDirectoryItem(
              bucket.directory || '__none__',
              bucket.label,
              bucket.sessions.length,
              selectedDirectory === bucket.directory,
              () => selectDirectory(bucket.directory),
              bucket.directory || undefined,
              bucket.sessions,
            ))}
          </div>
        </div>

        {/* Session list */}
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center gap-3 px-6 pr-12 pt-3">
            <div className="relative min-w-0 flex-1">
              <Icon name="search" className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setVisibleCount(PAGE_SIZE);
                }}
                placeholder={"Search archived sessions"}
                className="h-8 w-full rounded-md border border-border bg-transparent pl-8 pr-3 typography-ui-label text-foreground outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
              />
            </div>
            <span className="flex-shrink-0 typography-micro text-muted-foreground">
              {filteredSessions.length === 1
                ? `${filteredSessions.length} archived session`
                : `${filteredSessions.length} archived sessions`}
            </span>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-3">
            <div className="mx-auto w-full max-w-3xl space-y-0.5">
              {visibleSessions.length === 0 ? (
                <div className="py-10 text-center text-muted-foreground">
                  <p className="typography-ui-label font-semibold">
                    {normalizedQuery ? "No matching archived sessions" : "No archived sessions"}
                  </p>
                </div>
              ) : visibleSessions.map((session) => {
                const sessionDirectory = normalizePath(resolveGlobalSessionDirectory(session)) ?? '';
                const directoryLabel = sessionDirectory
                  ? (formatDirectoryName(sessionDirectory, homeDirectory) || sessionDirectory)
                  : null;
                return (
                  <div
                    key={session.id}
                    className="group relative flex cursor-pointer items-center gap-3 rounded-md py-1 pl-2 pr-2 transition-[padding] hover:bg-interactive-hover/40 hover:pr-14 focus-within:pr-14"
                    onClick={() => openSession(session)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) return;
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        openSession(session);
                      }
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate typography-ui-label text-foreground">
                      {getSessionDisplayTitle(session)}
                    </span>
                    {normalizedQuery && directoryLabel ? (
                      <span className="max-w-40 flex-shrink-0 truncate typography-micro text-subtle-foreground" title={sessionDirectory}>
                        {directoryLabel}
                      </span>
                    ) : null}
                    <span className="flex-shrink-0 typography-micro text-subtle-foreground">
                      {formatSessionDateLabel(session.time?.archived ?? session.time?.updated ?? session.time?.created ?? Date.now())}
                    </span>
                    <RowAction icon="inbox-unarchive" label={`Restore ${getSessionDisplayTitle(session)}`} className="right-7 hover:text-foreground" onClick={() => restoreSession(session)} />
                    <RowAction icon="delete-bin" label={`Delete ${getSessionDisplayTitle(session)}`} className="right-1 hover:text-destructive" onClick={() => requestDelete([session], `"${getSessionDisplayTitle(session)}"`)} />
                  </div>
                );
              })}
              {remainingCount > 0 ? (
                <button
                  type="button"
                  onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}
                  className="mt-1 flex items-center justify-start rounded-md px-2 py-1 text-left text-xs text-subtle-foreground leading-tight hover:text-foreground hover:underline"
                >
                  {"Show more sessions"}
                </button>
              ) : null}
            </div>
          </div>
        </div>
            </div>
          </Dialog.Popup>
        </div>
      </Dialog.Portal>
      <SessionDeleteDialog request={deleteRequest} onClose={() => setDeleteRequest(null)} />
    </Dialog.Root>
  );
}
