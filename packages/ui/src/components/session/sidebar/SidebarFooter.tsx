import React from 'react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Icon } from "@/components/icon/Icon";
import { cn } from '@/lib/utils';

type Props = {
  onOpenSettings: () => void;
  onOpenShortcuts: () => void;
  onOpenAbout: () => void;
  onOpenUpdate: () => void;
  showAllAgentResponses: boolean;
  onToggleShowAllAgentResponses: () => void;
  showRuntimeButtons?: boolean;
  showUpdateButton?: boolean;
};

const footerButtonClassName = 'inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-interactive-hover/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50';

export function SidebarFooter({
  onOpenSettings,
  onOpenShortcuts,
  onOpenAbout,
  onOpenUpdate,
  showAllAgentResponses,
  onToggleShowAllAgentResponses,
  showRuntimeButtons = true,
  showUpdateButton = true,
}: Props): React.ReactNode {
  

  if (!showRuntimeButtons && !showUpdateButton) {
    return null;
  }

  return (
    <div className="flex shrink-0 items-center justify-start gap-1 px-3 py-2">
      {showRuntimeButtons ? (
        <>
          <Tooltip>
            <TooltipTrigger asChild>
              <button type="button" onClick={onOpenSettings} className={footerButtonClassName} aria-label={"Settings"}>
                <Icon name="settings-3" className="size-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={4}><p>{"Settings"}</p></TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <button type="button" onClick={onOpenShortcuts} className={footerButtonClassName} aria-label={"Shortcuts"}>
                <Icon name="command" className="size-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={4}><p>{"Shortcuts"}</p></TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <button type="button" onClick={onOpenAbout} className={footerButtonClassName} aria-label={"About PiChamber"}>
                <Icon name="information" className="size-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={4}><p>{"About PiChamber"}</p></TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={onToggleShowAllAgentResponses}
                className={cn(
                  footerButtonClassName,
                  showAllAgentResponses && 'bg-interactive-active text-foreground',
                )}
                aria-label={"Show all agent responses"}
                aria-pressed={showAllAgentResponses}
              >
                <Icon name="text" className="size-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={4}><p>{"Show all agent responses"}</p></TooltipContent>
          </Tooltip>
        </>
      ) : null}
      {showUpdateButton ? (
        <Button
          type="button"
          variant="default"
          size="xs"
          className="ml-auto border-[var(--status-info-border)] bg-[var(--status-info-background)] text-[var(--status-info)] hover:bg-[var(--status-info-background)]/80 hover:text-[var(--status-info)] dark:border-[var(--status-info-border)] dark:bg-[var(--status-info-background)] dark:hover:bg-[var(--status-info-background)]/80"
          onClick={onOpenUpdate}
        >
          {"Update"}
        </Button>
      ) : null}
    </div>
  );
}
