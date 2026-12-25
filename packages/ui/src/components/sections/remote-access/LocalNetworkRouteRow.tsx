import * as React from 'react';

import { cn } from '@/lib/utils';
import type { DesktopLanAccessState } from './useDesktopLanAccessState';
import { DesktopLanToggleFields } from './DesktopLanAccessSettings';
import { RouteAddress, RouteRow, RouteStatusPill } from './RouteRow';
import type { TailscaleTone } from './tailscaleViewModel';
import type { PairingTransportsState } from './usePairingTransportsState';

const LocalRow: React.FC<{ target: string; tone: TailscaleTone; pill: string; children: React.ReactNode }> = ({ target, tone, pill, children }) => (
  <RouteRow
    id="remote-access-lan-row"
    icon="home"
    title="Local network"
    pill={<RouteStatusPill tone={tone}>{pill}</RouteStatusPill>}
    description={`Phones and computers on your Wi-Fi reach this ${target} directly.`}
    settingsItem="remote-access.lan"
  >
    {children}
  </RouteRow>
);

/** Read-only: how the server was started decides it. */
const WebLocalRow: React.FC<{ state: PairingTransportsState }> = ({ state: { transports, loading } }) => {
  const row = (pill: string, text: string, isError = false) => (
    <LocalRow target="server" tone="neutral" pill={pill}>
      <p className={cn('typography-meta text-pretty', isError ? 'text-[var(--status-error)]' : 'text-muted-foreground')}>{text}</p>
    </LocalRow>
  );
  if (loading) return row('Checking…', 'Checking whether this server is exposed on your network…');
  if (!transports) return row('Unknown', "Couldn't check local network status. Check your connection and try again.", true);
  if (transports.lan) {
    return (
      <LocalRow target="server" tone="success" pill="On">
        <RouteAddress url={transports.lan} copyLabel="Copy local network address" />
      </LocalRow>
    );
  }
  if (!transports.inContainer) {
    return row('Off', 'Not exposed on your network. Start the server with --lan and a UI password to allow local devices.');
  }
  return transports.publicUrl
    ? row('Not used', 'PiChamber runs in a container, so devices connect through the public address.')
    : row('Not detected', "PiChamber runs in a container and can't see the address your network uses. Set PICHAMBER_PUBLIC_URL to the address other devices use, such as http://192.168.1.10:32145, then restart it.");
};

/**
 * Local-network route row. The desktop app on its own server has the switch,
 * which takes a restart; elsewhere the row says what the server reports.
 */
export const LocalNetworkRouteRow: React.FC<{
  lan: DesktopLanAccessState;
  transportsState: PairingTransportsState;
}> = ({ lan, transportsState }) => {
  if (!lan.isLocalDesktop) return <WebLocalRow state={transportsState} />;
  const [tone, pill] = lan.lanUrl
    ? ['success', 'On'] as const
    : lan.draftLanEnabled ? ['warning', 'Restart needed'] as const : ['neutral', 'Off'] as const;
  return (
    <LocalRow target="computer" tone={tone} pill={pill}>
      <DesktopLanToggleFields lan={lan} />
    </LocalRow>
  );
};
