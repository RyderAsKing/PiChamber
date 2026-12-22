import React from 'react';

import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { AppIcon } from '@/components/desktop/OpenInAppButton';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { isDesktopLocalOriginActive, isDesktopShell, openDesktopFileInApp, openDesktopPath } from '@/lib/desktop';
import { cn } from '@/lib/utils';
import { useOpenInAppsStore, type OpenInAppOption } from '@/stores/useOpenInAppsStore';
import { getParentFolder } from './filesViewModel';

export type FileAction = {
  label: string;
  icon: IconName;
  run: () => void;
  hint?: string;
  /** Set on a switch: whether it is on. */
  on?: boolean;
};

/** Opens the file in a desktop app; an app that cannot take the file gets its folder. */
const openInApp = async (path: string, app: OpenInAppOption) => {
  const opened = await openDesktopFileInApp(path, app.id, app.appName)
    || await openDesktopPath(path, app.appName)
    || await openDesktopPath(getParentFolder(path), app.appName);
  if (!opened) toast.error(`Failed to open in ${app.appName}`);
};

const OpenInItems: React.FC<{ path: string }> = ({ path }) => {
  const apps = useOpenInAppsStore((state) => state.availableApps);
  const isStale = useOpenInAppsStore((state) => state.isCacheStale);
  return (
    <>
      {apps.map((app) => (
        <DropdownMenuItem key={app.id} className="flex items-center gap-2" onSelect={() => void openInApp(path, app)}>
          <AppIcon label={app.label} iconDataUrl={app.iconDataUrl} />
          <span className="typography-ui-label text-foreground">{app.label}</span>
        </DropdownMenuItem>
      ))}
      {isStale ? (
        <DropdownMenuItem onSelect={() => void useOpenInAppsStore.getState().loadInstalledApps(true)}>Refresh apps</DropdownMenuItem>
      ) : null}
    </>
  );
};

/** Apps on this computer can open the file only when the server is this computer too. */
const useCanOpenInApp = () => {
  const hasApps = useOpenInAppsStore((state) => state.availableApps.length > 0);
  const isLocal = isDesktopShell() && isDesktopLocalOriginActive();
  React.useEffect(() => {
    if (isLocal) useOpenInAppsStore.getState().initialize();
  }, [isLocal]);
  return isLocal && hasApps;
};

type FileActionsProps = {
  path: string;
  /** Related actions together: saving, how it is shown, getting it elsewhere. */
  groups: FileAction[][];
};

/** The open file's actions behind one button, each with a written label. */
export const FileActionsMenu: React.FC<FileActionsProps & { large?: boolean }> = ({ path, groups, large = false }) => {
  const canOpenInApp = useCanOpenInApp();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size={large ? 'icon' : 'sm'}
          className={cn(!large && 'size-7 p-0', 'text-muted-foreground hover:text-foreground data-[popup-open]:bg-interactive-active data-[popup-open]:text-foreground')}
          aria-label="File actions"
          title="File actions"
        >
          <Icon name="more-fill" className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[13rem]" aria-label={`Actions for ${path}`}>
        {groups.filter((group) => group.length > 0).map((group, index) => (
          <React.Fragment key={group[0].label}>
            {index > 0 ? <DropdownMenuSeparator /> : null}
            {group.map((action) => (
              <DropdownMenuItem key={action.label} onSelect={action.run}>
                <span className="flex-1">{action.label}</span>
                {action.hint ? <span className="ml-4 typography-micro text-muted-foreground">{action.hint}</span> : null}
                {action.on ? <Icon name="check" className="ml-4 size-4 text-foreground" /> : null}
              </DropdownMenuItem>
            ))}
          </React.Fragment>
        ))}
        {canOpenInApp ? (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>Open in</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-[70vh] w-56 overflow-y-auto"><OpenInItems path={path} /></DropdownMenuSubContent>
          </DropdownMenuSub>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

/** The same actions as a row of icons, for those who set the editor toolbar to stay open. */
export const FileActionsToolbar: React.FC<FileActionsProps> = ({ path, groups }) => {
  const canOpenInApp = useCanOpenInApp();
  return (
    <div className="flex min-w-0 items-center gap-0.5 overflow-x-auto">
      {groups.flat().map((action) => {
        const label = action.hint ? `${action.label} (${action.hint})` : action.label;
        return (
          <Tooltip key={action.label}>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className={cn('size-7 shrink-0 p-0', action.on ? 'text-foreground' : 'text-muted-foreground hover:text-foreground')}
                aria-label={label}
                aria-pressed={action.on}
                onClick={action.run}
              >
                <Icon name={action.icon} className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={6}>{label}</TooltipContent>
          </Tooltip>
        );
      })}
      {canOpenInApp ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" className="size-7 shrink-0 p-0 text-muted-foreground hover:text-foreground" aria-label="Open in" title="Open in">
              <Icon name="file-transfer" className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-h-[70vh] w-56 overflow-y-auto"><OpenInItems path={path} /></DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  );
};
