import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { toast } from '@/components/ui';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { useThemeSystem } from '@/contexts/useThemeSystem';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { useDeviceInfo } from '@/lib/device';
import { errorMessage } from '@/lib/errorMessage';
import { getProjectActions, type ProjectAction, type ProjectRef } from '@/lib/pichamberConfig';
import { actionRunKey, AUTO_DISCOVER, startProjectAction, stopProjectAction } from '@/lib/projectActionRuns';
import { projectActionIcon, PROJECT_ACTIONS_UPDATED_EVENT } from '@/lib/projectActions';
import { terminalAppearance } from '@/lib/terminalTheme';
import { cn } from '@/lib/utils';
import { useTerminalStore } from '@/stores/useTerminalStore';
import { useUIStore } from '@/stores/useUIStore';

const NO_ACTIONS: ProjectAction[] = [];

/** The project's actions; null until they were read. A failed read keeps the last ones. */
const useProjectActions = (project: ProjectRef): ProjectAction[] | null => {
  const [actions, setActions] = React.useState<ProjectAction[] | null>(null);
  React.useEffect(() => {
    let isCurrent = true;
    const load = () => getProjectActions(project).then(
      (next) => { if (isCurrent) setActions(next); },
      () => { if (isCurrent) setActions((last) => last ?? NO_ACTIONS); },
    );
    const reload = (event: Event) => {
      if ((event as CustomEvent<{ projectId: string }>).detail.projectId === project.id) void load();
    };
    setActions(null);
    void load();
    window.addEventListener(PROJECT_ACTIONS_UPDATED_EVENT, reload);
    return () => {
      isCurrent = false;
      window.removeEventListener(PROJECT_ACTIONS_UPDATED_EVENT, reload);
    };
  }, [project]);
  return actions;
};

type RunStatus = 'running' | 'waiting-for-preview' | 'stopping';

const ActionIcon = ({ action, status, className }: { action: ProjectAction; status?: RunStatus; className: string }) => {
  const running = cn(className, 'text-[var(--status-warning)]');
  if (!status) return <Icon name={projectActionIcon(action.icon)} className={className} />;
  return status === 'running' ? <Icon name="stop" className={running} /> : <WorkingMark className={running} />;
};

const FOCUS = 'inline-flex items-center justify-center hover:bg-interactive-hover transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary';
const LOOKS = {
  /** One bordered control in the desktop header. */
  joined: {
    group: 'app-region-no-drag mr-1 inline-flex h-7 shrink-0 items-center self-center overflow-hidden rounded-[9px] border border-border/60 bg-[var(--surface-elevated)] [corner-shape:squircle] supports-[corner-shape:squircle]:rounded-[50px]',
    run: 'h-full px-2.5 text-foreground',
    side: 'h-full w-7 border-l border-[var(--interactive-border)] text-foreground',
    menu: 'h-full w-7 border-l border-[var(--interactive-border)] text-muted-foreground hover:text-foreground',
    icon: 'h-4 w-4',
  },
  /** Bare icon buttons beside the others in a touch header. */
  compact: {
    group: 'app-region-no-drag inline-flex items-center',
    run: 'h-9 w-9 rounded-[10px] text-muted-foreground hover:text-foreground [corner-shape:squircle] supports-[corner-shape:squircle]:rounded-[50px]',
    side: '-ml-1 h-9 w-7 rounded-[10px] text-muted-foreground hover:text-foreground',
    menu: '-ml-1 h-9 w-5 rounded-[10px] text-muted-foreground hover:text-foreground',
    icon: 'h-5 w-5',
  },
};

type ProjectActionsButtonProps = {
  projectRef: ProjectRef;
  directory: string;
  compact?: boolean;
};

/** Runs and stops a project action, with a menu to choose another. */
export const ProjectActionsButton = ({ projectRef, directory, compact = false }: ProjectActionsButtonProps) => {
  const saved = useProjectActions(projectRef);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const { isMobile } = useDeviceInfo();
  const { terminal } = useRuntimeAPIs();
  const { currentTheme } = useThemeSystem();
  const runs = useTerminalStore((state) => state.projectActionRuns);

  const actions = saved ?? NO_ACTIONS;
  const shown = isMobile ? actions : [AUTO_DISCOVER, ...actions];
  const selected = shown.find(({ id }) => id === selectedId) ?? shown[0];
  const runOf = (action: ProjectAction | undefined) => (action ? runs[actionRunKey(directory, action.id)] : undefined);
  const selectedRun = runOf(selected);
  const previewUrl = useTerminalStore((state) => (
    selectedRun && state.sessions.get(selectedRun.directory)?.tabs.find(({ id }) => id === selectedRun.tabId)?.previewUrl
  ));
  if (!selected) return null;

  const toggle = (action: ProjectAction) => {
    const run = runOf(action);
    if (run) {
      void stopProjectAction(run.key, terminal);
      return;
    }
    const { terminalLoginShells, terminalShell } = useUIStore.getState();
    startProjectAction(action, {
      actions,
      directory,
      terminal,
      shell: { shell: terminalShell, loginShell: terminalLoginShells.includes(terminalShell), ...terminalAppearance(currentTheme) },
    }).catch((error) => toast.error(errorMessage(error, 'Failed to run action')));
  };
  const openSettings = () => {
    const ui = useUIStore.getState();
    ui.setSettingsProjectsSelectedId(projectRef.id);
    ui.setSettingsPage('projects');
    ui.setSettingsDialogOpen(true);
  };

  const look = LOOKS[compact ? 'compact' : 'joined'];
  return (
    <div className={look.group}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            disabled={!saved || selectedRun?.status === 'stopping'}
            className={cn(FOCUS, look.run, 'disabled:cursor-not-allowed')}
            onClick={() => toggle(selected)}
            aria-label={`${selectedRun ? 'Stop' : 'Run'} ${selected.name}`}
          >
            <ActionIcon action={selected} status={selectedRun?.status} className={look.icon} />
          </button>
        </TooltipTrigger>
        {selected === AUTO_DISCOVER ? (
          <TooltipContent sideOffset={6}>Automatically discover and run the development server</TooltipContent>
        ) : null}
      </Tooltip>
      {selectedRun && previewUrl ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className={cn(FOCUS, look.side)}
              onClick={() => useUIStore.getState().openContextPreview(selectedRun.directory, previewUrl)}
              aria-label="Open preview"
            >
              <Icon name="global" className="h-4 w-4" />
            </button>
          </TooltipTrigger>
          <TooltipContent sideOffset={6}>Open preview</TooltipContent>
        </Tooltip>
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className={cn(FOCUS, look.menu)} aria-label="Choose project action">
            <Icon name="arrow-down-s" className="h-4 w-4" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align={compact ? 'end' : 'start'} className="w-52 max-h-[70vh] overflow-y-auto">
          <DropdownMenuItem onClick={openSettings}>
            <Icon name="add" className="h-4 w-4" />
            Add new action
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {shown.map((action) => {
            const run = runOf(action);
            return (
              <DropdownMenuItem
                key={action.id}
                onClick={() => {
                  setSelectedId(action.id);
                  toggle(action);
                }}
              >
                <Icon name={projectActionIcon(action.icon)} className="h-4 w-4" />
                <span className="min-w-0 truncate">{action.name}</span>
                {run ? <ActionIcon action={action} status={run.status} className="ml-auto h-4 w-4" /> : null}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
};
