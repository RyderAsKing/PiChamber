import React from 'react';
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
import { WorkingMark } from '@/components/ui/WorkingMark';
import { announcePairingCountdown, formatPairingCountdown } from './addDeviceViewModel';
import type { AddDeviceApi, PairingCode } from './useAddDeviceState';
import { useCopyFeedback } from './useCopyFeedback';

const DialogButton: React.FC<React.ComponentProps<typeof Button>> = (props) => (
  <Button type="button" variant="outline" size="xs" className="!font-normal" {...props} />
);

const Unreachable: React.FC<{ inContainer: boolean; isDesktop: boolean; onSetUp: AddDeviceApi['scrollToWays'] }> = ({ inContainer, isDesktop, onSetUp }) => (
  <>
    <div className="rounded-md border border-[var(--status-warning-border)] bg-[var(--status-warning-background)] p-3">
      <p className="typography-ui-label font-medium text-foreground">{"Other devices can't reach this computer yet"}</p>
      <p className="typography-meta text-muted-foreground mt-0.5">
        Turn on a route in Ways to connect so this code has somewhere to connect through.
      </p>
    </div>
    {isDesktop ? null : (
      <p className="typography-meta text-muted-foreground">
        {inContainer
          ? 'PiChamber runs in a container. Set PICHAMBER_PUBLIC_URL to the address other devices use, then restart it.'
          : 'Local network needs the server started with --lan.'}
      </p>
    )}
    <div className="flex flex-wrap gap-2">
      {isDesktop ? <DialogButton variant="default" onClick={() => onSetUp('lan')}>Turn on local network</DialogButton> : null}
      <DialogButton variant={isDesktop ? 'outline' : 'default'} onClick={() => onSetUp('tailscale')}>Set up Tailscale</DialogButton>
    </div>
  </>
);

/** Milliseconds until then, counted down each second. */
const useRemaining = (until: number | null): number => {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (until === null) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [until]);
  return until === null ? Number.POSITIVE_INFINITY : until - now;
};

const Code: React.FC<{ code: PairingCode }> = ({ code }) => {
  const remaining = useRemaining(code.expiresAt);
  const isExpired = remaining <= 0;
  const { copied, copy } = useCopyFeedback();
  return (
    <>
      <div className="flex justify-center">
        <img
          src={code.qrDataUrl}
          alt="PiChamber connection QR code"
          className={cn('w-full max-w-[420px] rounded-md bg-white p-4', isExpired && 'opacity-40 grayscale')}
          aria-hidden={isExpired}
        />
      </div>
      <p className="typography-ui-label text-center text-foreground">{isExpired ? 'Code expired' : 'Scan with the PiChamber app'}</p>
      {isExpired ? (
        <p className="typography-meta text-center text-muted-foreground">This code expired. Create a new one to keep pairing.</p>
      ) : code.expiresAt === null ? null : (
        <>
          <p className="typography-meta text-center text-muted-foreground" aria-hidden>{formatPairingCountdown(remaining)}</p>
          <p className="sr-only" aria-live="polite">{announcePairingCountdown(remaining)}</p>
        </>
      )}
      {code.routes.length > 0 ? (
        <div className="flex flex-wrap justify-center gap-1.5" aria-label="Included routes">
          {code.routes.map((route) => (
            <span
              key={route}
              className="typography-micro text-muted-foreground bg-muted px-1.5 py-0.5 rounded shrink-0 leading-none border border-border/50"
            >
              {route}
            </span>
          ))}
        </div>
      ) : null}
      {isExpired ? null : (
        <>
          <p className="flex items-center justify-center gap-2 typography-meta text-muted-foreground" role="status">
            <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--status-warning)] animate-pulse" aria-hidden />
            Waiting for device…
          </p>
          <div className="flex items-center gap-2 rounded-md border border-[var(--interactive-border)] p-2">
            <code className="min-w-0 flex-1 truncate typography-code text-muted-foreground">{code.url}</code>
            <DialogButton
              className="!font-normal shrink-0"
              onClick={() => copy(code.url)}
              aria-label={copied ? 'Pairing link copied' : 'Copy pairing link'}
            >
              <Icon name={copied ? 'check' : 'file-copy'} className={cn('h-3.5 w-3.5', copied && 'text-[var(--status-success)]')} aria-hidden />
              {copied ? 'Copied' : 'Copy'}
            </DialogButton>
          </div>
        </>
      )}
    </>
  );
};

/** Shows the QR code another device scans, or why there is none. */
export const AddDeviceDialog: React.FC<{ addDevice: AddDeviceApi; isDesktop: boolean }> = ({ addDevice, isDesktop }) => {
  const { step, closeDialog, regenerate, scrollToWays } = addDevice;
  // What it showed last stays while the closing dialog fades out.
  const lastRef = React.useRef(step);
  if (step) lastRef.current = step;
  const shown = step ?? lastRef.current;
  return (
    <Dialog open={step !== null} onOpenChange={(next) => { if (!next) closeDialog(); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Add a device</DialogTitle>
          {shown?.kind === 'code' ? (
            <DialogDescription>Scan this with the PiChamber app on your other device. It is single-use and expires.</DialogDescription>
          ) : null}
        </DialogHeader>
        <div className="space-y-3">
          {shown?.kind === 'creating' ? (
            <div className="flex items-center gap-2 py-6 typography-ui text-muted-foreground" role="status">
              <WorkingMark className="h-4 w-4" />
              Creating secure code…
            </div>
          ) : null}
          {shown?.kind === 'unreachable' ? <Unreachable inContainer={shown.inContainer} isDesktop={isDesktop} onSetUp={scrollToWays} /> : null}
          {shown?.kind === 'failed' ? <p className="typography-meta text-[var(--status-error)]" role="alert">{shown.message}</p> : null}
          {shown?.kind === 'code' ? <Code key={shown.code.pairingId} code={shown.code} /> : null}
          <div className="flex justify-end gap-2">
            <DialogButton onClick={closeDialog}>Cancel</DialogButton>
            {shown?.kind === 'code' || shown?.kind === 'failed' ? (
              <DialogButton onClick={regenerate}>
                <Icon name="refresh" className="h-3.5 w-3.5" aria-hidden />
                New code
              </DialogButton>
            ) : null}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};
