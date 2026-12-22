import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { PiChamberLogo } from '@/components/ui/PiChamberLogo';
import { cn } from '@/lib/utils';

import { useMobileServers } from './mobile/useMobileServers';
import { MobilePasswordForm } from './MobilePasswordForm';
import { parseConnectionPayload } from './mobileQrScan';
import { useMobileQrConnect } from './useMobileQrConnect';
import { ServerList } from '@/components/servers/ServerList';
import { mobileConnectionInputClass, mobileInputKeyboardProps } from './mobileConnectionUi';
import { useNativeAndroidBackButton } from './mobileNativeChrome';

export type MobileConnectionNotice = {
  kind: 'unreachable' | 'auth-expired';
  label: string;
};

export const MobileConnectionWelcome: React.FC<{
  onConnected: () => void;
  /** Why the user landed here (failed cold-launch auto-connect) — shown as a banner. */
  notice?: MobileConnectionNotice | null;
}> = ({ onConnected, notice = null }) => {
  const { conn, items, connectingId, connectServer } = useMobileServers({ onConnected });
  const { isBusy, error, pendingConnection } = conn;
  const [serverUrl, setServerUrl] = React.useState('');
  const [connectionName, setConnectionName] = React.useState('');
  const [clientToken, setClientToken] = React.useState('');
  const qr = useMobileQrConnect(conn, { onAddress: setServerUrl });
  // Pairing by QR code is the main way in; the address form starts folded where there is a camera.
  const [manualOpen, setManualOpen] = React.useState(!qr.isSupported);

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    void conn.connect({ url: serverUrl, clientToken, label: connectionName });
  };

  // A pairing link pasted into the address field pairs right away.
  const handleUrlChange = (value: string) => {
    const payload = parseConnectionPayload(value);
    if (payload && 'pairing' in payload) void conn.redeemPairingConnection(payload.pairing);
    else setServerUrl(value);
  };

  useNativeAndroidBackButton(() => {
    if (pendingConnection) conn.cancelPassword();
    else if (manualOpen && qr.isSupported) setManualOpen(false);
    else return false;
    return true;
  });

  return (
    <>
    {qr.overlay}
    <main className="oc-keyboard-fill-screen flex min-h-dvh flex-col overflow-y-auto bg-background px-6 pb-[calc(var(--safe-area-inset-bottom,env(safe-area-inset-bottom,0px))+28px)] pt-[calc(var(--safe-area-inset-top,env(safe-area-inset-top,0px))+28px)] text-foreground">
      <div className="m-auto flex w-full max-w-[360px] shrink-0 flex-col items-center gap-9 py-8">
        <div className="flex flex-col items-center gap-5 text-center">
          <PiChamberLogo width={72} height={72} className="size-[72px]" />
          <h1 className="typography-h2 text-foreground">{"Connect to PiChamber"}</h1>
        </div>

        {notice ? (
          <div
            role="status"
            className="flex w-full items-center gap-3 rounded-[18px] border border-[color-mix(in_srgb,var(--status-warning)_35%,transparent)] bg-[color-mix(in_srgb,var(--status-warning)_10%,transparent)] px-3.5 py-3"
          >
            <span className="flex size-9 shrink-0 items-center justify-center rounded-[12px] bg-[color-mix(in_srgb,var(--status-warning)_16%,transparent)] text-[var(--status-warning)]">
              <Icon name={notice.kind === 'auth-expired' ? 'lock' : 'cloud-off'} className="size-[18px]" />
            </span>
            <p className="min-w-0 flex-1 typography-small text-foreground">
              {notice.kind === 'auth-expired'
                ? `Access to ${notice.label} has expired or was revoked. Sign in again.`
                : `Couldn't reach ${notice.label}. Check that the server is running.`}
            </p>
          </div>
        ) : null}

        {pendingConnection ? (
          <MobilePasswordForm conn={conn} pendingConnection={pendingConnection} />
        ) : (
          <div className="flex w-full flex-col gap-6">
            {/* Primary path: scan the pairing QR from "Add a device" on the server. */}
            {qr.isSupported ? (
              <div className="flex w-full flex-col gap-2">
                <Button
                  type="button"
                  size="lg"
                  className="h-12 w-full"
                  onClick={() => void qr.scan()}
                  disabled={qr.isScanning || isBusy}
                >
                  <Icon name="scan-2" className={cn('size-[18px]', qr.isScanning && 'animate-pulse')} />
                  {isBusy ? "Connecting..." : "Scan QR code"}
                </Button>
                <p className="px-2 text-center typography-small text-muted-foreground">
                  {"On your computer, open «Add a device» to show a QR code, then scan it here."}
                </p>
              </div>
            ) : null}

            {error && !manualOpen ? <p className="px-1 text-center typography-small text-[var(--status-error)]">{error}</p> : null}

            {items.length > 0 ? (
              <section className="flex w-full flex-col gap-2.5">
                <h2 className="text-center typography-micro uppercase tracking-[0.14em] text-muted-foreground">
                  {"Saved servers"}
                </h2>
                <ServerList
                  items={items}
                  layout="touch"
                  switchLabel="Connect"
                  pendingId={connectingId}
                  actionsDisabled={isBusy}
                  onSwitch={(item) => void connectServer(item.id)}
                />
              </section>
            ) : null}

            {/* Manual URL entry, collapsed by default — most people pair by QR. */}
            <div className="flex w-full flex-col">
              {qr.isSupported ? (
                <button
                  type="button"
                  onClick={() => setManualOpen((value) => !value)}
                  aria-expanded={manualOpen}
                  className="mx-auto flex items-center gap-1 rounded-full px-2 py-1 typography-small text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                >
                  <span>{"Connect by address"}</span>
                  <Icon name="arrow-down-s" className={cn('size-4 transition-transform duration-200', manualOpen && 'rotate-180')} />
                </button>
              ) : null}
              <div
                className="grid transition-[grid-template-rows] duration-200 ease-out"
                style={{ gridTemplateRows: manualOpen ? '1fr' : '0fr' }}
              >
                <div className="min-h-0 overflow-hidden">
                  <form className="flex w-full flex-col gap-3 pt-3" onSubmit={handleSubmit}>
                    <input
                      {...mobileInputKeyboardProps}
                      value={serverUrl}
                      onChange={(event) => handleUrlChange(event.target.value)}
                      placeholder={"http://192.168.1.74:2606"}
                      aria-label={"Server URL"}
                      type="url"
                      inputMode="url"
                      autoCapitalize="none"
                      tabIndex={manualOpen ? undefined : -1}
                      className={cn(mobileConnectionInputClass, 'text-center')}
                    />
                    <input
                      value={connectionName}
                      onChange={(event) => setConnectionName(event.target.value)}
                      placeholder={"Optional display name"}
                      aria-label={"Name"}
                      autoComplete="off"
                      autoCapitalize="words"
                      autoCorrect="off"
                      spellCheck={false}
                      tabIndex={manualOpen ? undefined : -1}
                      className={cn(mobileConnectionInputClass, 'text-center')}
                    />
                    <input
                      {...mobileInputKeyboardProps}
                      value={clientToken}
                      onChange={(event) => setClientToken(event.target.value)}
                      placeholder={"Paste access token"}
                      aria-label={"Client token"}
                      tabIndex={manualOpen ? undefined : -1}
                      autoCapitalize="none"
                      className={cn(mobileConnectionInputClass, 'text-center')}
                    />
                    <p className="px-1 text-center typography-micro text-muted-foreground">{"Only needed if your server requires a token instead of a password."}</p>
                    {error ? <p className="px-1 text-center typography-small text-[var(--status-error)]">{error}</p> : null}
                    <Button type="submit" variant={qr.isSupported ? 'outline' : 'default'} size="lg" className="h-12 w-full" disabled={isBusy || qr.isScanning || !serverUrl.trim()}>
                      {isBusy ? "Connecting..." : "Connect"}
                    </Button>
                  </form>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </main>
    </>
  );
};
