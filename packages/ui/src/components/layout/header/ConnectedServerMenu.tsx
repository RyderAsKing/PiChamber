import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { copyWithToast } from '@/lib/copyWithToast';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeEndpointGeneration, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { cn } from '@/lib/utils';
import { HEADER_BUTTON_CLASS } from './headerButton';
import { describeServerPlatform, type ServerPlatformMetadata } from './serverPlatform';

interface ConnectedServerMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** In a browser: which server this page came from. It cannot switch to another one, so this only informs. */
export const ConnectedServerMenu: React.FC<ConnectedServerMenuProps> = ({ open, onOpenChange }) => {
  const endpoint = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration);
  const [server, setServer] = React.useState<(ServerPlatformMetadata & { pichamberVersion?: unknown }) | null>(null);

  // Read again when the menu opens: the server may have been updated since.
  React.useEffect(() => {
    let current = true;
    void runtimeFetch('/api/version')
      .then((response) => (response.ok ? response.json() : null))
      .catch(() => null)
      .then((value) => { if (current) setServer(value); });
    return () => { current = false; };
  }, [endpoint, open]);

  const platform = describeServerPlatform(server);
  const address = window.location.origin;
  const platformStyle = platform.color ? { color: platform.color } : undefined;

  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Show connected server information"
              className={cn(HEADER_BUTTON_CLASS, 'w-auto max-w-[14rem] justify-start gap-1.5 px-2.5')}
            >
              <Icon name={platform.icon} className="h-[18px] w-[18px] shrink-0" style={platformStyle} />
              <span className="truncate">This server</span>
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>Connected server information</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-80 max-w-[calc(100vw-2rem)] p-3">
        <div className="flex items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <Icon name={platform.icon} className="size-5 shrink-0" style={platformStyle} />
            <div className="truncate typography-ui-label font-medium text-foreground">{platform.name}</div>
          </div>
          {typeof server?.pichamberVersion === 'string' ? (
            <div className="shrink-0 typography-micro text-muted-foreground">{`v${server.pichamberVersion}`}</div>
          ) : null}
        </div>
        <div className="mt-3 flex min-w-0 items-center gap-3 border-t border-[var(--interactive-border)] pt-3 typography-micro">
          <span className="shrink-0 text-muted-foreground">Address</span>
          <button
            type="button"
            className="ml-auto flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-foreground hover:bg-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            title={`Copy ${address}`}
            aria-label="Copy server address"
            onClick={() => void copyWithToast(address, 'server address')}
          >
            <span className="block max-w-[30ch] truncate font-mono">{address}</span>
            <Icon name="file-copy" className="size-3.5 shrink-0 text-muted-foreground" />
          </button>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
