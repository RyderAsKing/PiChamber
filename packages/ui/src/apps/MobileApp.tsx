import React from 'react';

import { MobileAppUpdateToast } from '@/components/update/MobileAppUpdateToast';
import { Button } from '@/components/ui/button';
import { PiChamberLogo } from '@/components/ui/PiChamberLogo';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary';
import { SessionDialogs } from '@/components/session/SessionDialogs';
import { RuntimeAPIProvider } from '@/contexts/RuntimeAPIProvider';
import { registerRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Toaster } from '@/components/ui/sonner';
import { PerfHudHost } from '@/components/perf/PerfHudHost';
import { WorktreeCreationToasts } from '@/components/worktree/WorktreeCreationToasts';
import { useRouter } from '@/hooks/useRouter';
import { DeferredUpdatePolling } from '@/hooks/useUpdatePolling';
import { WindowTitleEffect } from '@/hooks/useWindowTitle';
import { MotionPauseEffect } from '@/hooks/useMotionPaused';
import { NeedsInputAlerts, NeedsInputBadge, NotificationOpenSessionBridge } from '@/components/chat/NeedsInputAlerts';
import { OpenRequestAlerts } from '@/components/chat/OpenRequestAlerts';
import type { RuntimeAPIs } from '@/lib/api/types';
import { getRuntimeApiBaseUrl } from '@/lib/runtime-switch';
import { startMobileErrorLogCapture } from '@/lib/mobile-error-log';
import { useConfigStore } from '@/stores/useConfigStore';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useUIStore } from '@/stores/useUIStore';
import { PiSessionProvider } from '@/sync/pi-session-context';
import { FireworksProvider } from '@/contexts/FireworksContext';

import { SyncAppEffects } from './AppEffects';
import { AgentThinkingLoader } from '@/components/chat/AgentThinkingLoader';
import { MobileConnectionWelcome } from './MobileConnectionWelcome';
import { MobileShell } from './MobileShell';
import { getAutoConnectTargetLabel } from './mobileConnections';
import { useServerConnection } from './mobile/useServerConnection';
import { MobileConnectionRecoveryBanner } from './mobile/MobileConnectionRecoveryBanner';
import { isCapacitorMobileApp, useNativeMobileChrome } from './mobileNativeChrome';
import { useAppFontEffects } from './useAppFontEffects';
import { useFontsReady } from './useFontsReady';
import { useDeepLinkSource } from './deepLinkNavigation';
import { useLastSessionRestore } from './useLastSessionRestore';
import { useMobileFolderFocus } from './useMobileFolderFocus';

type MobileAppProps = {
  apis: RuntimeAPIs;
};

/** How long a server that does not connect gets before the error shows. The
 *  phone has already asked it by then; a browser is still on its first try. */
const ERROR_DELAY_MS = { native: 4_000, browser: 8_000 };

/** The logo filling the screen, exactly centered whatever sits below it. */
const LogoScreen = ({ children }: { children?: React.ReactNode }) => (
  <main className="relative flex min-h-dvh items-center justify-center bg-background text-foreground">
    <PiChamberLogo width={120} height={120} isAnimated />
    {children && (
      <div className="absolute inset-x-0 top-[calc(50%+84px)] flex flex-col items-center gap-0.5 px-6 text-center">
        {children}
      </div>
    )}
  </main>
);

/** Whether the app has been waiting for its server long enough to call it an error. */
const useWaitedTooLong = (isWaiting: boolean, delayMs: number, epoch: number): boolean => {
  const [isOver, setIsOver] = React.useState(false);
  React.useEffect(() => {
    if (!isWaiting) return;
    const timeout = window.setTimeout(() => setIsOver(true), delayMs);
    return () => {
      window.clearTimeout(timeout);
      setIsOver(false);
    };
  }, [delayMs, epoch, isWaiting]);
  return isOver;
};

export function MobileApp({ apis }: MobileAppProps) {
  const isInitialized = useConfigStore((state) => state.isInitialized);
  const isConnected = useConfigStore((state) => state.isConnected);
  const isReconnecting = useConfigStore((state) => !state.isConnected && state.connectionPhase === 'reconnecting');
  const isDaemonStarting = useConfigStore((state) => !state.isConnected && state.lastDisconnectReason === 'daemon_starting');
  const hasProviders = useConfigStore((state) => state.providers.length > 0);
  const loadProviders = useConfigStore((state) => state.loadProviders);
  const currentDirectory = useDirectoryStore((state) => state.currentDirectory);
  const setIsMobile = useUIStore((state) => state.setIsMobile);
  const [isNative] = React.useState(isCapacitorMobileApp);
  // The server the launch connects to, and so the one its logo screen names.
  const [launchLabel] = React.useState(getAutoConnectTargetLabel);

  const { epoch, isLaunching, recoveryStatus, retry, notice, leaveServer } = useServerConnection(isNative);
  const isRecovering = recoveryStatus !== 'idle';
  // A browser's server is the page's own. On the phone no address means there
  // is no server, whatever a stale `isConnected` says.
  const hasServer = !isNative || Boolean(getRuntimeApiBaseUrl());

  useNativeMobileChrome();
  React.useEffect(() => startMobileErrorLogCapture(), []);
  React.useEffect(() => {
    registerRuntimeAPIs(apis);
    return () => registerRuntimeAPIs(null);
  }, [apis]);
  React.useEffect(() => {
    setIsMobile(true);
  }, [setIsMobile]);
  React.useEffect(() => {
    if (isConnected && !hasProviders) void loadProviders();
  }, [hasProviders, isConnected, loadProviders]);

  const isCoveredForRestore = useLastSessionRestore({ enabled: isNative, isConnected, isRecovering, epoch });
  useMobileFolderFocus(currentDirectory, isConnected);
  // A Pi that is still starting answers, so its wait counts only once that
  // ends: a start that fails still reaches the error.
  const isUnreachable = useWaitedTooLong(
    hasServer && !isConnected && !isRecovering && !isLaunching && !isDaemonStarting,
    isNative ? ERROR_DELAY_MS.native : ERROR_DELAY_MS.browser,
    epoch,
  );

  useAppFontEffects();
  useRouter();
  useDeepLinkSource({ ready: isNative && isConnected && isInitialized });
  // The first screen already has the real font, so nothing reflows under it.
  const fontsReady = useFontsReady();
  if (!fontsReady) return <LogoScreen />;

  if (!hasServer) {
    if (!isLaunching) return <MobileConnectionWelcome notice={notice} />;
    return (
      <LogoScreen>
        {launchLabel && (
          <>
            <p className="typography-small text-muted-foreground">{"Connecting to device:"}</p>
            <AgentThinkingLoader text={launchLabel} showElapsed={false} />
          </>
        )}
      </LogoScreen>
    );
  }

  // Only a first connect takes over the screen. A drop after that, or a server
  // being recovered, keeps the app and what was open in it.
  if (!isConnected && !isReconnecting && !isRecovering) {
    if (isDaemonStarting) {
      return (
        <LogoScreen>
          <p role="status" className="typography-small text-muted-foreground">{"Starting Pi…"}</p>
        </LogoScreen>
      );
    }
    if (!isUnreachable) return <LogoScreen />;
    if (isNative) {
      return (
        <main className="flex min-h-dvh items-center justify-center bg-background px-6 text-center text-foreground">
          <div className="flex max-w-sm flex-col items-center gap-4">
            <PiChamberLogo width={120} height={120} isAnimated={false} />
            <div className="space-y-2">
              <h1 className="typography-h3 text-foreground">{"Unable to reach server"}</h1>
              <p className="typography-body text-muted-foreground">{"Could not connect to the saved server. Check that it is running, or pick another server."}</p>
            </div>
            <Button type="button" variant="outline" onClick={() => leaveServer()}>
              {"Use another server"}
            </Button>
          </div>
        </main>
      );
    }
    return (
      <main className="flex min-h-dvh items-center justify-center bg-background px-6 text-center text-foreground">
        <div className="max-w-sm space-y-3">
          <h1 className="typography-h3 text-foreground">{"Unable to reach server"}</h1>
          <p className="typography-body text-muted-foreground">{"We could not verify the UI session. If you're opening PiChamber from another device on your local network, make sure Desktop Network Access is enabled on the desktop app and use the LAN address shown in Settings."}</p>
        </div>
      </main>
    );
  }

  return (
    <ErrorBoundary>
      <PiSessionProvider key={epoch}>
        <RuntimeAPIProvider apis={apis}>
          <WindowTitleEffect />
          <MotionPauseEffect />
          <NeedsInputAlerts />
          <OpenRequestAlerts />
          <NeedsInputBadge />
          <NotificationOpenSessionBridge />
          <TooltipProvider delayDuration={300} skipDelayDuration={150}>
            <FireworksProvider>
              <DeferredUpdatePolling />
              <div className="h-full bg-background text-foreground">
                {/* The app starts and syncs underneath, so it is ready when the cover goes. */}
                {isCoveredForRestore ? (
                  <div className="fixed inset-0 z-50 flex items-center justify-center bg-background">
                    <PiChamberLogo width={120} height={120} isAnimated />
                  </div>
                ) : null}
                <SyncAppEffects embeddedBackgroundWorkEnabled={isInitialized && !isRecovering} />
                {isRecovering ? (
                  <MobileConnectionRecoveryBanner
                    state={recoveryStatus}
                    label={getAutoConnectTargetLabel() ?? ''}
                    onRetry={retry}
                    onUseAnotherServer={() => leaveServer()}
                  />
                ) : null}
                <MobileAppUpdateToast />
                <MobileShell onActiveConnectionDeleted={() => leaveServer()} />
                <SessionDialogs />
                <WorktreeCreationToasts />
                <Toaster position="top-center" offset="calc(var(--oc-safe-area-top, 0px) + 16px)" />
                <PerfHudHost />
              </div>
            </FireworksProvider>
          </TooltipProvider>
        </RuntimeAPIProvider>
      </PiSessionProvider>
    </ErrorBoundary>
  );
}
