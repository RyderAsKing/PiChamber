import React from 'react';
import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { GeneratedSessionTitle } from '@/components/session/GeneratedSessionTitle';
import { SessionRenameForm } from '@/components/session/SessionRenameForm';
import { SessionSandboxMark } from '@/components/session/SessionSandboxMark';
import { archiveSessionWithUndo } from '@/components/session/sidebar/sessionArchive';
import { sessionDeleteRequest } from '@/components/session/sidebar/sessionDelete';
import { SessionDeleteDialog } from '@/components/session/sidebar/SessionDeleteDialog';
import type { DeleteRequest } from '@/components/session/sidebar/sidebarContext';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { getSessionDisplayTitle } from '@/lib/chat/sessionTitle';
import type { Session } from '@/lib/chat/types';
import { copyWithToast } from '@/lib/copyWithToast';
import { exportSession } from '@/lib/exportSession';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useGitBranchLabel } from '@/stores/useGitStore';
import { useUIStore } from '@/stores/useUIStore';
import { getAllSyncSessions } from '@/sync/sync-refs';
import { getHeaderLocationLabel } from './headerLocation';
import { RegenerateSessionTitleButton } from './RegenerateSessionTitleButton';
import type { useOpenSession } from './useOpenSession';

const MenuItem: React.FC<{ icon: IconName; label: string; disabled?: boolean; danger?: boolean; onClick: () => void }> = ({ icon, label, danger, ...props }) => (
  <DropdownMenuItem {...props} className={danger ? 'text-destructive focus:text-destructive' : undefined}>
    <Icon name={icon} className="mr-2 size-4" />
    {label}
  </DropdownMenuItem>
);

const SessionMenu: React.FC<{
  sessionId: string;
  session: Session | null;
  directory: string;
  workingDirectory: string;
  branch: string | null;
  onRename: () => void;
}> = ({ sessionId, session, directory, workingDirectory, branch, onRename }) => {
  const [deleteRequest, setDeleteRequest] = React.useState<DeleteRequest | null>(null);
  // Renaming waits for the menu to close: closing gives the focus back to its
  // button, which would take it from the name field.
  const renameRef = React.useRef(false);

  const remove = () => {
    if (!session) return;
    const request = sessionDeleteRequest(session, getAllSyncSessions());
    if (useUIStore.getState().showDeletionDialog) setDeleteRequest(request);
    else request.run();
  };

  return (
    <>
      <DropdownMenu
        onOpenChangeComplete={(open) => {
          if (open || !renameRef.current) return;
          renameRef.current = false;
          onRename();
        }}
      >
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="xs" className="h-[18px] w-6 shrink-0 px-0 text-muted-foreground hover:bg-transparent hover:text-foreground" aria-label="Open session actions">
            <Icon name="more" className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[190px]">
          <MenuItem icon="pencil-ai" label="Rename" onClick={() => { renameRef.current = true; }} />
          <MenuItem icon="file-copy" label="Copy session ID" onClick={() => void copyWithToast(sessionId, 'session ID')} />
          <MenuItem icon="folder" label="Copy working directory" disabled={!workingDirectory} onClick={() => void copyWithToast(workingDirectory, 'working directory')} />
          {branch ? <MenuItem icon="git-branch" label="Copy branch name" onClick={() => void copyWithToast(branch, 'branch name')} /> : null}
          <DropdownMenuSeparator />
          <MenuItem icon="download" label="Export Markdown" disabled={!directory} onClick={() => void exportSession({ id: sessionId, title: session?.title, directory })} />
          <DropdownMenuSeparator />
          <MenuItem icon="inbox-archive" label="Archive" disabled={!session} onClick={() => { if (session) void archiveSessionWithUndo(session, getAllSyncSessions()); }} />
          <MenuItem icon="delete-bin" label="Delete" danger disabled={!session} onClick={remove} />
        </DropdownMenuContent>
      </DropdownMenu>
      <SessionDeleteDialog request={deleteRequest} onClose={() => setDeleteRequest(null)} />
    </>
  );
};

/** The open session's name, where it lives, and what can be done with it. */
export const HeaderSession: React.FC<{ open: ReturnType<typeof useOpenSession>; showPlace?: boolean }> = ({ open, showPlace = true }) => {
  const { isDraft, session, project, directory, workingDirectory } = open;
  const sessionId = isDraft ? null : open.sessionId;
  const homeDirectory = useDirectoryStore((state) => state.homeDirectory);
  const branch = useGitBranchLabel(directory || null);
  const [renamingId, setRenamingId] = React.useState<string | null>(null);
  const isRenaming = sessionId !== null && renamingId === sessionId;

  const location = getHeaderLocationLabel(project, directory, homeDirectory);
  const title = sessionId ? getSessionDisplayTitle(session, 'Untitled session') : isDraft ? 'New session' : location ?? 'PiChamber';
  const titleClassName = 'min-w-0 truncate typography-ui-label font-medium text-foreground';

  return (
    <>
      <div className="flex min-w-0 items-center gap-2.5 px-1 leading-tight">
        {isRenaming ? (
          <SessionRenameForm sessionId={sessionId} title={session?.title?.trim() || title} onDone={() => setRenamingId(null)} />
        ) : sessionId ? (
          <span className="flex min-w-0 items-center gap-1.5">
            <GeneratedSessionTitle sessionId={sessionId} title={title} className={titleClassName} />
            <RegenerateSessionTitleButton sessionId={sessionId} {...(directory ? { directory } : {})} />
            <SessionSandboxMark sessionId={sessionId} />
          </span>
        ) : <span className={titleClassName}>{title}</span>}
        {showPlace && (location || branch) ? (
          // Gives up room before the title, and its branch before its folder.
          <span className="flex min-w-0 shrink-[2] items-center gap-2.5 truncate typography-meta text-muted-foreground">
            {location ? <span className="max-w-48 shrink-0 truncate">{location}</span> : null}
            {branch ? (
              <span className="inline-flex min-w-0 items-center gap-1">
                <Icon name="git-branch" className="size-3.5 shrink-0" />
                <span className="truncate">{branch}</span>
              </span>
            ) : null}
          </span>
        ) : null}
      </div>
      {sessionId && !isRenaming ? (
        <SessionMenu
          key={sessionId}
          sessionId={sessionId}
          session={session}
          directory={directory}
          workingDirectory={workingDirectory}
          branch={branch}
          onRename={() => setRenamingId(sessionId)}
        />
      ) : null}
    </>
  );
};
