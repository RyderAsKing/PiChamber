import * as React from 'react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Icon } from '@/components/icon/Icon';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { cn } from '@/lib/utils';
import type { ServerListItem, ServerRouteKind, ServerStatus } from '@/lib/servers/serverViewModel';

/** Only the actions given are offered. */
export type ServerRowProps = {
  item: ServerListItem;
  onSwitch?: (item: ServerListItem) => void;
  onSetDefault?: (item: ServerListItem) => void;
  onOpenInNewWindow?: (item: ServerListItem) => void;
  onEdit?: (item: ServerListItem) => void;
  onRemove?: (item: ServerListItem) => void;
  /** Touch-friendly stacked layout for narrow/mobile surfaces. */
  layout?: 'comfortable' | 'touch';
  /** Disable the default star for blocked statuses (switcher rule). */
  guardDefaultByStatus?: boolean;
  /** Label for the switch action; mobile uses "Connect". */
  switchLabel?: string;
  /** A probe cycle is running; show a subtle checking indicator. */
  refreshing?: boolean;
  /** One host is mid-switch; disable actions for it. */
  pending?: boolean;
  /** Persist/delete traffic is in flight; disable every action. */
  actionsDisabled?: boolean;
};

const ROUTE_LABELS: Record<ServerRouteKind, string> = {
  local: 'This computer',
  lan: 'Local network',
  tailscale: 'Tailscale',
  relay: 'PiChamber Relay',
  tunnel: 'Tunnel',
  direct: 'Direct',
};

const TONES = {
  success: { dot: 'bg-status-success', text: 'text-[var(--status-success)]' },
  warning: { dot: 'bg-status-warning', text: 'text-[var(--status-warning)]' },
  error: { dot: 'bg-status-error', text: 'text-[var(--status-error)]' },
  info: { dot: 'bg-status-info', text: 'text-[var(--status-info)]' },
  muted: { dot: 'bg-muted-foreground/40', text: 'text-muted-foreground' },
};

const STATUSES: Record<ServerStatus, { label: string; tone: keyof typeof TONES; description: string }> = {
  checking: { label: 'Checking', tone: 'info', description: 'Probing the server for reachability.' },
  connected: { label: 'Connected', tone: 'success', description: 'The server answered and accepted the saved credential.' },
  offline: { label: 'Offline', tone: 'error', description: 'The server did not answer.' },
  'sign-in-required': { label: 'Sign-in required', tone: 'warning', description: 'The server rejected the saved credential.' },
  'update-recommended': { label: 'Update recommended', tone: 'warning', description: 'The server works, but a newer version is available.' },
  incompatible: { label: 'Incompatible', tone: 'error', description: 'The server version cannot work with this app.' },
  'wrong-service': { label: 'Wrong service', tone: 'error', description: 'The address answered, but it is not a PiChamber server.' },
  unknown: { label: 'Unknown', tone: 'muted', description: 'This server has not been probed yet.' },
};

export const ServerRow: React.FC<ServerRowProps> = ({
  item,
  layout = 'comfortable',
  guardDefaultByStatus = false,
  switchLabel = 'Switch',
  refreshing = false,
  pending = false,
  actionsDisabled = false,
  onSwitch,
  onSetDefault,
  onOpenInNewWindow,
  onEdit,
  onRemove,
}) => {
  const [confirmingRemove, setConfirmingRemove] = React.useState(false);

  const { label: statusLabel, tone, description } = STATUSES[item.status];
  const isBlocked = item.status === 'offline' || item.status === 'wrong-service' || item.status === 'incompatible';
  const route = item.activeRoute ?? item.routes[0];
  const address = item.activeRoute?.address || item.routes.find((entry) => entry.address)?.address;
  const touch = layout === 'touch';
  const busy = actionsDisabled || pending;

  // A server known only by its relay has no address to edit; it is paired again instead.
  const showEdit = Boolean(onEdit) && !item.isLocal && item.routes.some(({ kind }) => kind !== 'relay');
  const showRemove = Boolean(onRemove) && !item.isLocal;
  const hasOtherActions = Boolean(onSwitch || onOpenInNewWindow || showEdit);

  const defaultDisabled = busy || (guardDefaultByStatus && !item.isDefault && isBlocked);
  const switchDisabled = busy || item.isCurrent;

  // Touch rows read at phone size: the status and address lines step up from
  // micro to meta, and the dot sits on the name line instead of mid-row.
  const rowClass = cn('flex min-w-0 flex-1 gap-2', touch ? 'items-start' : 'items-center');
  const iconButtonClass = cn(
    'inline-flex items-center justify-center rounded-md transition-colors hover:bg-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
    touch ? 'h-11 w-11' : 'h-8 w-8',
  );
  const confirmButtonProps = {
    type: 'button',
    size: touch ? 'sm' : 'xs',
    className: touch ? 'min-h-[44px]' : undefined,
  } as const;

  const mainBody = (
    <>
      <span
        className={cn(
          'h-2 w-2 flex-shrink-0 rounded-full',
          TONES[tone].dot,
          (refreshing || item.status === 'checking') && 'animate-pulse',
          touch && 'mt-1.5',
        )}
        aria-hidden="true"
      />
      <span className={cn('min-w-0 flex-1', touch ? 'space-y-1' : 'space-y-0.5')}>
        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0">
          <span className="min-w-0 truncate typography-ui-label font-medium text-foreground">{item.label}</span>
          {route ? (
            <span className="flex min-w-0 items-center gap-1.5">
              <span aria-hidden="true" className="shrink-0 text-subtle-foreground">{'·'}</span>
              <span className="truncate typography-micro text-muted-foreground">{ROUTE_LABELS[route.kind]}</span>
            </span>
          ) : null}
          {item.isCurrent ? (
            <span className="flex-shrink-0 rounded border border-border/50 bg-muted px-1 pb-px typography-micro leading-none text-muted-foreground">
              {'Current'}
            </span>
          ) : null}
        </span>
        <span
          className={cn(touch ? 'block typography-meta' : 'typography-micro', 'truncate', TONES[tone].text)}
          title={description}
        >
          {statusLabel}
          {item.latencyMs === null ? '' : ` · ${item.latencyMs}ms`}
          {refreshing && item.status !== 'checking' ? ' · checking' : ''}
        </span>
        {address ? (
          <span className={cn('block truncate font-mono text-subtle-foreground', touch ? 'typography-meta' : 'typography-micro')}>{address}</span>
        ) : null}
      </span>
    </>
  );

  return (
    <div
      className={cn(
        'group flex gap-2 overflow-hidden rounded-md px-2.5 py-2',
        touch ? 'flex-col rounded-xl bg-[var(--surface-elevated)] px-3.5 py-3' : 'items-center',
        touch && item.isCurrent && 'bg-[var(--interactive-selection)]/25',
      )}
    >
      <div className={rowClass}>
        {onSwitch && !item.isCurrent ? (
          <button
            type="button"
            className={cn(
              rowClass,
              'rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
              busy && 'opacity-70',
            )}
            onClick={() => onSwitch(item)}
            disabled={busy}
            aria-label={`${switchLabel} to ${item.label}`}
          >
            {pending ? <WorkingMark className="h-4 w-4 text-muted-foreground" /> : null}
            {mainBody}
          </button>
        ) : (
          <div className={rowClass} aria-label={item.isCurrent ? `Current server ${item.label}` : undefined}>
            {mainBody}
          </div>
        )}

        <div className="flex flex-shrink-0 items-center gap-1">
          {onSetDefault ? (
            <button
              type="button"
              className={cn(
                iconButtonClass,
                'hover:text-primary/80',
                item.isDefault ? 'text-primary' : 'text-subtle-foreground',
                defaultDisabled && 'cursor-not-allowed opacity-40',
              )}
              onClick={() => onSetDefault(item)}
              disabled={defaultDisabled}
              aria-label={item.isDefault ? `Default server ${item.label}` : `Set ${item.label} as default server`}
              aria-pressed={item.isDefault}
              title={item.isDefault ? 'Default' : 'Set as default'}
            >
              <Icon name={item.isDefault ? 'star-fill' : 'star'} className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : null}

          {hasOtherActions || showRemove ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className={cn(iconButtonClass, 'text-subtle-foreground hover:text-foreground disabled:opacity-40')}
                  aria-label={`Actions for ${item.label}`}
                  disabled={busy}
                >
                  <Icon name="more" className="h-4 w-4" aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" portalToBody>
                {onSwitch ? (
                  <DropdownMenuItem disabled={switchDisabled} onSelect={() => onSwitch(item)}>
                    {item.isCurrent ? 'Current server' : `${switchLabel} to this server`}
                  </DropdownMenuItem>
                ) : null}
                {onOpenInNewWindow ? (
                  <DropdownMenuItem disabled={isBlocked} onSelect={() => onOpenInNewWindow(item)}>
                    {isBlocked ? 'Server unreachable' : 'Open in new window'}
                  </DropdownMenuItem>
                ) : null}
                {showEdit ? <DropdownMenuItem onSelect={() => onEdit?.(item)}>{'Edit'}</DropdownMenuItem> : null}
                {showRemove && hasOtherActions ? <DropdownMenuSeparator /> : null}
                {showRemove ? (
                  <DropdownMenuItem variant="destructive" onSelect={() => setConfirmingRemove(true)}>
                    {'Remove'}
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      </div>

      {confirmingRemove && showRemove && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 rounded-md border border-[var(--status-error-border)] bg-[var(--status-error-background)] px-3 py-2"
        >
          <span className="typography-ui-label flex-1 min-w-0 text-foreground">
            {`Remove ${item.label}?`}
          </span>
          <Button
            {...confirmButtonProps}
            variant="destructive"
            disabled={busy}
            onClick={() => {
              setConfirmingRemove(false);
              onRemove?.(item);
            }}
            aria-label={`Confirm remove ${item.label}`}
          >
            {'Remove'}
          </Button>
          <Button
            {...confirmButtonProps}
            variant="outline"
            onClick={() => setConfirmingRemove(false)}
            aria-label={`Keep ${item.label}`}
          >
            {'Keep'}
          </Button>
        </div>
      )}
    </div>
  );
};
