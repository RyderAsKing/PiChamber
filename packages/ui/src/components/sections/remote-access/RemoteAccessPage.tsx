import React from 'react';

import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import { SettingsPageLayout } from '@/components/sections/shared/SettingsPageLayout';
import { SettingsSection } from '@/components/sections/shared/SettingsSection';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { useDeviceInfo } from '@/lib/device';
import { isDesktopShell, isWebRuntime } from '@/lib/desktop';
import { isCapacitorApp } from '@/lib/platform';
import { PasskeySettings } from '../pichamber/PasskeySettings';
import { AddDeviceDialog } from './AddDeviceDialog';
import { DevicesSection } from './DevicesSection';
import { DesktopPasswordFields } from './DesktopLanAccessSettings';
import { useDesktopLanAccessState } from './useDesktopLanAccessState';
import { LocalNetworkRouteRow } from './LocalNetworkRouteRow';
import { PublicUrlRouteRow } from './PublicUrlRouteRow';
import { TailscaleRouteRow } from './TailscaleRouteRow';
import { useAddDeviceState } from './useAddDeviceState';
import { usePairingTransportsState } from './usePairingTransportsState';
import { useRemoteDevicesState } from './useRemoteDevicesState';
import { fetchSessionStatus } from '@/components/auth/sessionAuthHelpers';

/** Whether browsers must sign in. A server that cannot be asked is never said to have no password. */
const WebSecurityStatus: React.FC = () => {
  const [text, setText] = React.useState('Checking UI password…');
  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      const response = await fetchSessionStatus().catch(() => null);
      const body = response?.ok ? (await response.json().catch(() => null)) as { disabled?: unknown } | null : null;
      if (cancelled) return;
      if (response?.status === 401 || (response?.ok && body?.disabled !== true)) {
        setText('UI password is set. The server requires it for browser sign-in.');
      } else if (response?.ok) {
        setText('No UI password is set. Start the server with --ui-password or set PICHAMBER_UI_PASSWORD.');
      } else {
        setText('The UI password is set when the server starts.');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  return <p className="typography-meta text-muted-foreground" role="status">{text}</p>;
};

/**
 * Remote Access page: how other devices reach this computer.
 *
 * Available on the desktop shell and the web runtime; hidden on mobile.
 * Incoming direction only — outgoing servers live on the Servers page.
 */
export const RemoteAccessPage: React.FC = () => {
  const { isMobile } = useDeviceInfo();
  const { clientAuth } = useRuntimeAPIs();
  const isDesktop = isDesktopShell();
  // Passkeys only work against the browser's WebAuthn UI on the web surface —
  // desktop shell and the Capacitor app never show the login screen.
  const showPasskeySettings = isWebRuntime() && !isDesktop && !isCapacitorApp();

  const lan = useDesktopLanAccessState();
  const devices = useRemoteDevicesState(clientAuth);
  const addDevice = useAddDeviceState(clientAuth, devices);
  const transportsState = usePairingTransportsState(clientAuth);

  return (
    <SettingsPageLayout
      title={isMobile ? undefined : 'Remote access'}
      description={isMobile ? undefined : 'How other devices reach this computer.'}
      headerEnd={clientAuth ? (
        <div data-settings-item="remote-access.client-auth">
          <Button type="button" size="sm" className="!font-normal" onClick={addDevice.openDialog}>
            <Icon name="add" className="h-4 w-4" aria-hidden />
            {'Add a device'}
          </Button>
        </div>
      ) : undefined}
    >
      <SettingsSection
        title={'Ways to connect'}
        divider={false}
        settingsItem="remote-access.ways"
        contentClassName="space-y-6"
      >
        <PublicUrlRouteRow state={transportsState} />
        <LocalNetworkRouteRow lan={lan} transportsState={transportsState} />
        <TailscaleRouteRow />
      </SettingsSection>

      {clientAuth ? <DevicesSection devices={devices} /> : null}

      <SettingsSection
        title={'Security'}
        description={'The password protects browser sign-in. It is required for Local network and Tailscale access.'}
        settingsItem="remote-access.security"
        contentClassName="space-y-3"
      >
        {lan.isLocalDesktop ? <DesktopPasswordFields lan={lan} /> : <WebSecurityStatus />}
      </SettingsSection>

      {showPasskeySettings ? <PasskeySettings /> : null}

      <AddDeviceDialog addDevice={addDevice} isDesktop={isDesktop} />
    </SettingsPageLayout>
  );
};
