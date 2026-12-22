import * as React from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Icon } from '@/components/icon/Icon';
import { cn } from '@/lib/utils';
import { isDesktopShell } from '@/lib/desktop';
import { openExternalUrl } from '@/lib/url';
import {
  SettingsDisclosure,
  SETTINGS_HELPER_CLASS,
} from '@/components/sections/shared/SettingsSection';
import { useTailscaleAccessState } from './useTailscaleAccessState';
import {
  getTailscaleModeValue,
  isTailscaleModeAllowed,
  presentTailscaleStatus,
  type TailscaleModeValue,
} from './tailscaleViewModel';
import { RouteAddress, RouteRow, RouteStatusPill } from './RouteRow';
import { useCopyFeedback } from './useCopyFeedback';
import { WorkingMark } from '@/components/ui/WorkingMark';

const TAILSCALE_DOWNLOAD_URL = 'https://tailscale.com/download';
const OPERATOR_FIX_COMMAND = 'sudo tailscale set --operator=$USER';

const MODE_OPTIONS: Array<{ value: TailscaleModeValue; label: string }> = [
  { value: 'off', label: 'Off' },
  { value: 'private', label: 'Private' },
  { value: 'public', label: 'Public' },
];

const MODE_DESCRIPTION: Record<TailscaleModeValue, string> = {
  off: 'Tailscale is not used.',
  private: 'Only devices signed in to your Tailscale.',
  public: 'Reachable from the internet through Tailscale Funnel. Devices still need to be paired.',
};

/** Moves keyboard focus (and scroll) to the desktop UI password control. */
const focusDesktopPasswordControl = () => {
  const target = document.getElementById('desktop-ui-password');
  if (!target) return;
  target.scrollIntoView({ block: 'center', behavior: 'smooth' });
  window.setTimeout(() => target.focus({ preventScroll: true }), 250);
};

const PORTS = [443, 8443, 10000] as const;

const MISSING_REASON = {
  install: 'Install Tailscale to use this route.',
  'sign-in': 'Open Tailscale and sign in first.',
  other: 'Tailscale is not available on this computer.',
};

const RowButton: React.FC<React.ComponentProps<typeof Button>> = (props) => (
  <Button type="button" variant="outline" size="xs" className="!font-normal" {...props} />
);

const PasswordCallout: React.FC<{ isPrivateBlocked: boolean; isPublicBlocked: boolean }> = ({ isPrivateBlocked, isPublicBlocked }) => (
  <div className="rounded-md border border-[var(--status-warning-border)] bg-[var(--status-warning-background)] p-3">
    <p className="typography-ui-label font-medium text-foreground">Set a UI password first</p>
    {isDesktopShell() ? (
      <>
        <p className="typography-meta text-muted-foreground mt-0.5">
          {isPrivateBlocked === isPublicBlocked
            ? 'Tailscale needs a desktop UI password before it can be enabled.'
            : `${isPublicBlocked ? 'Public' : 'Private'} needs a desktop UI password before it can be enabled.`}
        </p>
        <div className="mt-2">
          <RowButton variant="default" onClick={focusDesktopPasswordControl}>Go to password</RowButton>
        </div>
      </>
    ) : (
      <p className="typography-meta text-muted-foreground mt-0.5">
        Tailscale needs a UI password. Start the server with --ui-password or set PICHAMBER_UI_PASSWORD.
      </p>
    )}
  </div>
);

/**
 * Tailscale route row: Off / Private / Public, and what to do next in every
 * state Tailscale can be in. Arrow keys only move focus between the modes: each
 * change reconfigures who can reach the server, so it takes Space, Enter, or a
 * click. Off can always be chosen.
 */
export const TailscaleRouteRow: React.FC = () => {
  const tailscale = useTailscaleAccessState();
  const { status, loadError, actionError, isSaving, pendingMode, confirmPublicOpen } = tailscale;
  const { copied: fixCopied, copy: copyFix } = useCopyFeedback();

  const row = (pill: React.ReactNode, children: React.ReactNode) => (
    <RouteRow
      id="remote-access-tailscale-row"
      icon="global"
      title="Tailscale"
      pill={pill}
      description="Reach this computer through your Tailscale network, at home or away."
      settingsItem="remote-access.tailscale"
    >
      {children}
    </RouteRow>
  );

  if (!status) {
    return row(
      <RouteStatusPill tone="neutral">{loadError ? 'Unknown' : 'Checking…'}</RouteStatusPill>,
      loadError ? (
        <div className="space-y-2">
          <p className="typography-meta text-[var(--status-error)]" role="alert">{loadError}</p>
          <RowButton onClick={tailscale.reload}>Try again</RowButton>
        </div>
      ) : (
        <p className="typography-meta text-muted-foreground" role="status">Checking Tailscale status…</p>
      ),
    );
  }

  const { state, config, url, approvalUrl, publicDns } = status;
  const { pill, tone, headline, missing } = presentTailscaleStatus(status);
  const activeMode = pendingMode ?? getTailscaleModeValue(status);
  const isPrivateBlocked = !isTailscaleModeAllowed(status, 'private');
  const isPublicBlocked = !isTailscaleModeAllowed(status, 'public');
  const needsPassword = !missing && (isPrivateBlocked || isPublicBlocked || state === 'blocked');
  const isPermissionDenied = state === 'error' && status.errorCode === 'permission_denied';

  /** Why this mode cannot be chosen. */
  const reasonAgainst = (mode: TailscaleModeValue): string | undefined => {
    if (mode === 'off') return undefined;
    if (missing) return MISSING_REASON[missing];
    return (mode === 'private' ? isPrivateBlocked : isPublicBlocked) ? 'Set a UI password first' : undefined;
  };

  const moveFocus = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const modes = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')].filter((mode) => !mode.disabled);
    const from = modes.indexOf(event.target as HTMLButtonElement);
    modes[(from + step + modes.length) % modes.length]?.focus();
  };

  return row(
    <RouteStatusPill tone={pendingMode ? 'info' : tone}>{pendingMode ? 'Saving…' : pill}</RouteStatusPill>,
    <div className="space-y-2">
      <div role="radiogroup" aria-label="Tailscale mode" className="flex flex-wrap items-center gap-1" onKeyDown={moveFocus}>
        {MODE_OPTIONS.map(({ value, label }) => {
          const reason = reasonAgainst(value);
          return (
            <RowButton
              key={value}
              variant="chip"
              role="radio"
              aria-checked={activeMode === value}
              aria-label={reason ? `${label} (${reason})` : label}
              title={reason}
              disabled={isSaving || reason !== undefined}
              onClick={() => tailscale.setMode(value)}
            >
              {label}
            </RowButton>
          );
        })}
      </div>
      {missing ? null : <p className={SETTINGS_HELPER_CLASS}>{MODE_DESCRIPTION[activeMode]}</p>}

      {needsPassword ? (
        <PasswordCallout isPrivateBlocked={isPrivateBlocked} isPublicBlocked={isPublicBlocked} />
      ) : headline ? (
        <p className="typography-ui-label text-foreground">{headline}</p>
      ) : null}

      {state === 'active' && url ? (
        <div className="space-y-1.5">
          <RouteAddress
            url={url}
            copyLabel="Copy Tailscale address"
            onOpen={() => void openExternalUrl(url)}
            openLabel="Open Tailscale address"
          />
          {config.mode === 'public' && (publicDns === 'pending' || publicDns === 'unknown') ? (
            <p className="flex items-center gap-2 typography-meta text-muted-foreground" role="status">
              {publicDns === 'pending' ? <WorkingMark size="sm" className="h-3.5 w-3.5 shrink-0" /> : null}
              {publicDns === 'pending'
                ? 'Public link is waiting for DNS. New Funnel links can take 10–15 minutes to work outside your tailnet; devices on your tailnet can connect now.'
                : "Couldn't check public DNS. New Funnel links can take 10–15 minutes to work outside your tailnet."}
            </p>
          ) : null}
        </div>
      ) : null}

      {missing === 'install' || missing === 'sign-in' ? (
        <div className="space-y-1.5">
          <p className="typography-meta text-muted-foreground">
            {missing === 'install'
              ? 'Install Tailscale on this computer, then sign in to the same tailnet as your phone.'
              : 'Open Tailscale and sign in, then check again.'}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {missing === 'install' ? (
              <RowButton onClick={() => void openExternalUrl(TAILSCALE_DOWNLOAD_URL)}>
                Get Tailscale
                <Icon name="external-link" className="h-3.5 w-3.5" aria-hidden />
              </RowButton>
            ) : null}
            <RowButton onClick={tailscale.retryNow} disabled={isSaving}>Check again</RowButton>
          </div>
        </div>
      ) : null}

      {state === 'starting' ? (
        <p className="flex items-center gap-2 typography-meta text-muted-foreground" role="status">
          <WorkingMark size="sm" className="h-3.5 w-3.5" />
          Setting up…
        </p>
      ) : null}

      {state === 'needs-approval' && approvalUrl ? (
        <RowButton variant="default" onClick={() => void openExternalUrl(approvalUrl)}>
          Approve in Tailscale
          <Icon name="external-link" className="h-3.5 w-3.5" aria-hidden />
        </RowButton>
      ) : null}

      {isPermissionDenied ? (
        <div className="flex min-w-0 max-w-[24rem] items-center gap-1.5 rounded-md border border-[var(--interactive-border)] px-2 py-1.5">
          <code className="min-w-0 flex-1 truncate font-mono typography-micro text-foreground">{OPERATOR_FIX_COMMAND}</code>
          <RowButton
            variant="ghost"
            className="!font-normal shrink-0"
            onClick={() => copyFix(OPERATOR_FIX_COMMAND)}
            aria-label={fixCopied ? 'Fix command copied' : 'Copy fix command'}
          >
            <Icon
              name={fixCopied ? 'check' : 'file-copy'}
              className={cn('h-3.5 w-3.5', fixCopied && 'text-[var(--status-success)]')}
              aria-hidden
            />
          </RowButton>
        </div>
      ) : null}
      {state === 'error' && !missing ? (
        <RowButton onClick={tailscale.retryNow} disabled={isSaving}>Try again</RowButton>
      ) : null}

      {actionError ? (
        <p className="typography-meta text-[var(--status-error)]" role="alert">{actionError}</p>
      ) : null}

      {config.enabled ? (
        // A port that is taken opens the choice of another one.
        <SettingsDisclosure key={String(state === 'conflict')} label="Advanced" defaultOpen={state === 'conflict'}>
          <div className="space-y-2" data-settings-item="remote-access.tailscale-port">
            <p className={SETTINGS_HELPER_CLASS}>
              HTTPS port for the Tailscale address. Public (Funnel) addresses only allow 443, 8443, or 10000.
            </p>
            <div role="radiogroup" aria-label="Tailscale HTTPS port" className="flex flex-wrap items-center gap-1">
              {PORTS.map((port) => (
                <RowButton
                  key={port}
                  variant="chip"
                  role="radio"
                  aria-checked={config.httpsPort === port}
                  aria-label={`Port ${port}`}
                  disabled={isSaving}
                  onClick={() => tailscale.setPort(port)}
                >
                  {port}
                </RowButton>
              ))}
            </div>
          </div>
        </SettingsDisclosure>
      ) : null}

      <Dialog open={confirmPublicOpen} onOpenChange={(next) => { if (!next) tailscale.cancelPublicConfirm(); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{'Make PiChamber reachable from the internet?'}</DialogTitle>
            <DialogDescription>
              {'Anyone with the address can reach the sign-in page. Devices still need to be paired, and the UI password protects browser sign-in. If your phone has Tailscale, Private is the safer choice.'}
            </DialogDescription>
          </DialogHeader>
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="!font-normal"
              onClick={tailscale.cancelPublicConfirm}
            >
              {'Cancel'}
            </Button>
            <Button
              type="button"
              size="xs"
              className="!font-normal"
              onClick={tailscale.confirmPublic}
            >
              {'Make public'}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>,
  );
};
