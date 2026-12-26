import React from 'react';

import { DesktopHostSwitcherDialog } from '@/components/desktop/DesktopHostSwitcher';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { UpdateDialog } from '@/components/ui/UpdateDialog';
import { formatShortcutForDisplay, getEffectiveShortcutCombo } from '@/lib/shortcuts';
import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';
import { HEADER_BUTTON_CLASS } from './headerButton';
import { useDesktopInstance, useRemoteInstanceUpdate } from './useDesktopInstance';

const noop = () => {};

interface DesktopServicesMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** In the desktop app: the instance this window talks to, its updates, and the others to switch to. */
export const DesktopServicesMenu: React.FC<DesktopServicesMenuProps> = ({ open, onOpenChange }) => {
  const instance = useDesktopInstance(open);
  const update = useRemoteInstanceUpdate(instance);
  const [updateDialogOpen, setUpdateDialogOpen] = React.useState(false);
  const shortcut = useUIStore((state) => formatShortcutForDisplay(getEffectiveShortcutCombo('toggle_services_menu', state.shortcutOverrides)));
  const { label, isLocal, platform } = instance;
  const { info, checking, error } = update;

  let remoteUpdateStatus = error || 'This instance is up to date.';
  if (info?.available) {
    remoteUpdateStatus = info.version
      ? `Version ${info.version} is available for this instance.`
      : 'An update is available for this instance.';
  } else if (checking) {
    remoteUpdateStatus = 'Looking for updates...';
  } else if (info?.offline) {
    remoteUpdateStatus = 'Offline mode — update checks are unavailable.';
  }

  return (
    <>
      <DropdownMenu open={open} onOpenChange={onOpenChange}>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={`Switch instance (current: ${label})`}
                className={cn(HEADER_BUTTON_CLASS, 'w-auto max-w-[11rem] justify-start gap-1.5 px-2.5')}
              >
                <Icon name={platform.icon} className="h-[18px] w-[18px] shrink-0" style={platform.color ? { color: platform.color } : undefined} />
                <span className="truncate">{label}</span>
              </button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent>{`Current instance: ${label} (${shortcut})`}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent align="end" className="max-h-[75vh] w-[min(27rem,calc(100vw-2rem))] overflow-y-auto p-0">
          {isLocal ? null : (
            <div className="flex items-center justify-between gap-3 border-b border-[var(--interactive-border)] px-4 py-2.5">
              <div className="min-w-0">
                <div className="typography-ui-label font-medium text-foreground">Remote instance update</div>
                <div className="typography-micro text-muted-foreground">
                  {remoteUpdateStatus}
                </div>
              </div>
              {info?.available ? <Button size="sm" className="shrink-0" onClick={() => setUpdateDialogOpen(true)}>Update</Button> : null}
            </div>
          )}
          <DesktopHostSwitcherDialog embedded open={open} onOpenChange={noop} onHostSwitched={() => onOpenChange(false)} />
        </DropdownMenuContent>
      </DropdownMenu>
      <UpdateDialog
        open={updateDialogOpen && info !== null}
        onOpenChange={setUpdateDialogOpen}
        info={info}
        downloading={false}
        downloaded={false}
        progress={null}
        error={error}
        onDownload={noop}
        onRestart={noop}
        runtimeType="web"
      />
    </>
  );
};
