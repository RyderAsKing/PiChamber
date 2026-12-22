import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { useOpenSession } from '@/components/layout/header/useOpenSession';
import { ProjectActionsButton } from '@/components/layout/ProjectActionsButton';
import { TitlebarSpacer } from '@/components/layout/TitlebarSpacer';
import { useTitlebarMetrics } from '@/components/layout/useTitlebarMetrics';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { MobileSessionMetadataButton } from './MobileSessionMetadata';
import { getVisibleMobileWorkspaceTabs, type MobileWorkspaceTab } from './mobileWorkspaceTabs';

interface TabletHeaderProps {
  /** The workspace tab on screen, if the workspace is open. */
  openTab: MobileWorkspaceTab | null;
  onSelectTab: (tab: MobileWorkspaceTab) => void;
  /** Whether the project has a GitHub repository to show PRs and issues of. */
  githubTabsAvailable: boolean;
}

/** The tablet header: the workspace tabs, context usage and project actions. The session is named in the sidebar. */
export const TabletHeader: React.FC<TabletHeaderProps> = ({ openTab, onSelectTab, githubTabsAvailable }) => {
  const headerRef = React.useRef<HTMLElement>(null);
  useTitlebarMetrics(headerRef);
  const [metadataOpen, setMetadataOpen] = React.useState(false);
  const { isDraft, sessionId, directory, projectActions } = useOpenSession();

  return (
    <header
      ref={headerRef}
      className="header-safe-area relative z-10 border-b border-border/50 bg-background"
      style={{ ['--padding-scale' as string]: '1' }}
    >
      <div className="app-region-drag relative flex select-none items-center gap-2 px-3 py-2">
        <TitlebarSpacer controlsWidth="2.75rem" />
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <div className="flex items-center gap-0.5 rounded-lg bg-[var(--surface-muted)]/50 p-0.5" role="tablist" aria-label="Workspace">
            {getVisibleMobileWorkspaceTabs(githubTabsAvailable).map(({ id, icon, label }) => (
              <Tooltip key={id}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    role="tab"
                    aria-label={label}
                    aria-selected={openTab === id}
                    onClick={() => {
                      // Puts the on-screen keyboard away before the panel opens.
                      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
                      setMetadataOpen(false);
                      onSelectTab(id);
                    }}
                    className={cn(
                      'app-region-no-drag flex size-11 items-center justify-center rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                      openTab === id
                        ? 'bg-interactive-selection text-interactive-selection-foreground'
                        : 'text-muted-foreground hover:bg-interactive-hover hover:text-foreground',
                    )}
                  >
                    <Icon name={icon} className="h-5 w-5" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>{label}</TooltipContent>
              </Tooltip>
            ))}
          </div>
          <MobileSessionMetadataButton
            open={metadataOpen}
            onOpenChange={setMetadataOpen}
            currentSessionId={sessionId}
            effectiveDirectory={directory || null}
            isNewSessionDraftOpen={isDraft}
          />
          {projectActions ? <ProjectActionsButton {...projectActions} compact className="h-9" /> : null}
        </div>
      </div>
    </header>
  );
};
