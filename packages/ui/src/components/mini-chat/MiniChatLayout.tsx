import React from 'react';

import { ChatContainer } from '@/components/chat/ChatContainer';
import { MiniChatContext } from '@/components/chat/chatSurfaceContext';
import { WindowsWindowControls } from '@/components/desktop/WindowsWindowControls';
import { Icon } from '@/components/icon/Icon';
import { SessionSwitcherDropdown } from '@/components/session/SessionSwitcherDropdown';
import { Button } from '@/components/ui/button';
import { ContextGauge, ContextUsageDetails } from '@/components/ui/ContextUsageDisplay';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useContextUsage } from '@/hooks/useContextUsage';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { invokeDesktop, isElectronShell, usesFramelessElectronChrome } from '@/lib/desktop';
import { isFilePathWithinDirectory } from '@/lib/path-utils';
import { normalizePath } from '@/lib/pathNormalization';
import { getProjectDisplayLabel } from '@/lib/projectDisplayLabel';
import { cn, formatPathForDisplay } from '@/lib/utils';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useGitBranchLabel, useGitStore } from '@/stores/useGitStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSession } from '@/sync/sync-context';

const noDrag = { WebkitAppRegion: 'no-drag' } as React.CSSProperties;

/** Room for the traffic lights, and the title bar height of each macOS. */
const macHeaderClass = (): string | null => {
  const major = window.__PICHAMBER_MACOS_MAJOR__ ?? 0;
  if (!(major > 0)) return null;
  return cn('pl-[5.5rem]', major >= 26 ? 'h-12' : major <= 15 ? 'h-14' : 'min-h-14');
};

const ContextUsage: React.FC<{ sessionId: string | null }> = ({ sessionId }) => {
  const usage = useContextUsage(sessionId);
  if (!usage || usage.percentage === null) return null;
  const { percentage } = usage;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div
          className="flex h-9 shrink-0 select-none items-center gap-1.5 px-1 typography-ui-label font-semibold leading-none text-foreground"
          aria-label="Context usage"
          style={noDrag}
        >
          <ContextGauge percentage={percentage} />
          {percentage.toFixed(1)}%
        </div>
      </TooltipTrigger>
      <TooltipContent><ContextUsageDetails usage={{ ...usage, percentage }} className="w-48 py-1" /></TooltipContent>
    </Tooltip>
  );
};

const MiniChatHeader: React.FC<{ mode: 'session' | 'draft' }> = ({ mode }) => {
  const sessionId = useSessionUIStore((state) => state.currentSessionId);
  const session = useSession(sessionId);
  const draft = useSessionUIStore((state) => (state.newSessionDraft?.open ? state.newSessionDraft : null));
  const currentDirectory = useDirectoryStore((state) => state.currentDirectory);
  const homeDirectory = useDirectoryStore((state) => state.homeDirectory);
  const directory = normalizePath(session?.directory || draft?.directoryOverride || currentDirectory) ?? '';
  const project = useProjectsStore((state) => (
    state.projects
      .filter((entry) => isFilePathWithinDirectory(directory, entry.path))
      .sort((left, right) => right.path.length - left.path.length)[0]
    ?? state.getActiveProject()
  ));
  const branch = useGitBranchLabel(directory || null);
  const { git } = useRuntimeAPIs();
  const [pinned, setPinned] = React.useState(false);
  const frameless = usesFramelessElectronChrome();

  React.useEffect(() => {
    if (directory) void useGitStore.getState().ensureStatus(directory, git).catch(() => {});
  }, [directory, git]);

  React.useEffect(() => {
    if (!isElectronShell()) return;
    void invokeDesktop<{ pinned?: boolean }>('desktop_get_window_pinned')
      .then((result) => setPinned(result?.pinned === true))
      .catch(() => {});
  }, []);

  const togglePinned = () => {
    setPinned(!pinned);
    void invokeDesktop('desktop_set_window_pinned', { pinned: !pinned }).catch(() => setPinned(pinned));
  };

  const openInMainWindow = async () => {
    const result = await invokeDesktop<{ focused?: boolean }>('desktop_focus_main_window', sessionId
      ? { sessionId, directory }
      : { mode: 'draft', directory, projectId: draft?.selectedProjectId ?? null });
    if (result?.focused) await invokeDesktop('desktop_close_current_window');
  };

  return (
    <header
      className={cn('flex items-center gap-3 bg-background pr-3', frameless ? 'h-12 pl-3' : macHeaderClass() ?? 'min-h-14 pl-3')}
      style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
    >
      <SessionSwitcherDropdown>
        <button
          type="button"
          aria-label="Open session switcher"
          style={noDrag}
          className="flex min-w-0 max-w-full flex-col items-start rounded-md px-1 py-0.5 text-left transition-colors hover:bg-interactive-hover/60 focus-visible:outline-none focus-visible:bg-interactive-hover/60"
        >
          <span className="max-w-full truncate typography-ui-label font-normal leading-tight text-foreground">
            {session?.title?.trim() || (draft || mode === 'draft' ? 'New session' : 'Session')}
          </span>
          <span className="flex min-w-0 max-w-full items-center gap-1.5 truncate typography-micro font-normal leading-tight text-subtle-foreground">
            <span className="truncate">
              {project ? getProjectDisplayLabel(project, homeDirectory) : formatPathForDisplay(directory, homeDirectory) || 'PiChamber'}
            </span>
            {branch && branch !== 'HEAD' ? (
              <span className="inline-flex min-w-0 items-center gap-0.5">
                <Icon name="git-branch" className="h-3 w-3 flex-shrink-0" />
                <span className="truncate">{branch}</span>
              </span>
            ) : null}
          </span>
        </button>
      </SessionSwitcherDropdown>
      <div className="min-w-0 flex-1" />
      <ContextUsage sessionId={draft ? null : sessionId} />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        onClick={togglePinned}
        aria-label={pinned ? 'Unpin Mini Chat window' : 'Pin Mini Chat window'}
        title={pinned ? 'Unpin window' : 'Pin above other windows'}
        style={noDrag}
      >
        <Icon name={pinned ? 'pushpin-2-fill' : 'pushpin-2'} className="h-4 w-4" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        onClick={() => { void openInMainWindow().catch(() => {}); }}
        aria-label="Open session in main window"
        title="Open in main window"
        style={noDrag}
      >
        <Icon name="external-link" className="h-4 w-4" />
      </Button>
      {frameless ? <WindowsWindowControls /> : null}
    </header>
  );
};

/** The Mini Chat window: one conversation under a header that can pin the window or hand it to the main one. */
export const MiniChatLayout: React.FC<{
  mode: 'session' | 'draft';
  /** The session asked for could not be loaded. */
  unavailable: boolean;
}> = ({ mode, unavailable }) => {
  const sessionId = useSessionUIStore((state) => state.currentSessionId);
  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <MiniChatHeader mode={mode} />
      <main className="min-h-0 flex-1">
        {unavailable ? (
          <div className="flex h-full items-center justify-center px-6 text-center">
            <div className="max-w-sm text-pretty">
              <div className="typography-ui-label font-medium text-foreground">Session unavailable</div>
              <div className="mt-1 typography-small text-muted-foreground">
                This session could not be loaded. It may have been deleted, archived, or opened from a different project context.
              </div>
            </div>
          </div>
        ) : (
          <MiniChatContext value>
            <ChatContainer key={sessionId ?? 'no-session'} autoOpenDraft={mode === 'draft'} />
          </MiniChatContext>
        )}
      </main>
    </div>
  );
};
