import React from 'react';

import { recordMobileDiagnostic } from '@/lib/mobile-error-log';
import { refreshDesktopSettings, syncDesktopSettings } from '@/lib/persistence';
import { subscribeRuntimeAuthExpired } from '@/lib/runtime-auth';
import { getRuntimeApiBaseUrl, subscribeRuntimeEndpointChanged, switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { shareInFlight } from '@/lib/servers/shareInFlight';
import { useConfigStore } from '@/stores/useConfigStore';
import type { MobileConnectionNotice } from '../MobileConnectionWelcome';
import {
  autoConnectLastInstance,
  getAutoConnectTargetLabel,
  restoreColdLaunchCredential,
  type AutoConnectOutcome,
} from '../mobileConnections';
import { useNativeMobileLifecycle } from '../mobileNativeChrome';
import { reconnectAppForTransportSwitch, resetAppForRuntimeEndpointChange } from '../runtimeEndpointReset';
import { MobileConnectionRecovery, type RecoveryStatus } from './mobileConnectionRecovery';
import type { ReprobeOutcome } from './mobileConnectionTypes';
import { setMobileConnectionUncertain } from './mobileRecoveryStatus';

const RESUME_EVENT_THROTTLE_MS = 1_000;
/** The first moments on a new network it often has no usable route, and a flapping one counts once. */
const NEW_NETWORK_DELAY_MS = 1_500;

const connectToLastServer = (): Promise<AutoConnectOutcome> =>
  shareInFlight('mobile-connect-last', () =>
    autoConnectLastInstance().catch((): AutoConnectOutcome => ({ status: 'no-candidate' })));

const bootstrap = (): void => {
  const { initializeApp, providers, loadProviders } = useConfigStore.getState();
  void initializeApp();
  if (providers.length === 0) void loadProviders({ source: 'mobileApp:recovery' });
};

/**
 * The phone app's one server: opening the last one at launch, checking on it
 * when the app or the network comes back, keeping it through an outage, and
 * leaving it for the connect screen. In a browser the page's own server is the
 * only one, so all of that is off and only the bootstrap is left.
 */
export function useServerConnection(isNative: boolean) {
  /** Goes up with every server the app moves to; everything about the one before is dropped. */
  const [epoch, nextEpoch] = React.useReducer((count: number) => count + 1, 0);
  const [, rerender] = React.useReducer((count: number) => count + 1, 0);
  const [isLaunching, setIsLaunching] = React.useState(isNative);
  const [recoveryStatus, setRecoveryStatus] = React.useState<RecoveryStatus>('idle');
  /** Why the connect screen shows instead of the server that was open. */
  const [notice, setNotice] = React.useState<MobileConnectionNotice | null>(null);

  /** Back to the connect screen. The saved server and its credential stay. */
  const leaveServer = React.useCallback((reason: MobileConnectionNotice | null = null) => {
    setNotice(reason);
    if (getRuntimeApiBaseUrl()) {
      switchRuntimeEndpoint({ apiBaseUrl: '', clientToken: null, runtimeKey: 'mobile-disconnected' });
    }
  }, []);

  const [recovery] = React.useState(() => new MobileConnectionRecovery({
    status: (status) => {
      setRecoveryStatus(status);
      setMobileConnectionUncertain(status !== 'idle');
    },
    end: (result) => {
      if (result === 'needs-login' || result === 'no-connection') return act(result);
      // Other clients may have changed shared settings during the outage.
      void refreshDesktopSettings();
      bootstrap();
    },
  }));
  React.useEffect(() => () => recovery.cancel(), [recovery]);

  /** What follows from asking the open server; a new route to it has already been taken. */
  const act = React.useCallback((outcome: ReprobeOutcome | null): void => {
    if (outcome === 'unreachable') recovery.start();
    else if (outcome === 'needs-login') leaveServer({ kind: 'auth-expired', label: getAutoConnectTargetLabel() ?? '' });
    else if (outcome === 'no-connection') leaveServer();
  }, [leaveServer, recovery]);

  const lastResumeEventAt = React.useRef(0);
  const handleResume = React.useCallback(async () => {
    if (!getRuntimeApiBaseUrl()) {
      // The network may be back since the last server was left out of reach.
      await connectToLastServer();
      return;
    }
    if (Date.now() - lastResumeEventAt.current >= RESUME_EVENT_THROTTLE_MS) {
      lastResumeEventAt.current = Date.now();
      window.dispatchEvent(new Event('pichamber:system-resume'));
    }
    if (recovery.wake()) return;
    const outcome = await recovery.check();
    if (outcome === 'unchanged') bootstrap();
    else act(outcome);
  }, [act, recovery]);
  useNativeMobileLifecycle(handleResume);

  // Changing Wi-Fi from Android's quick settings never puts the app in the
  // background, so no resume follows; the webview's `online` is the only sign.
  React.useEffect(() => {
    if (!isNative) return;
    let timer: number | undefined;
    const handleOnline = () => {
      if (recovery.wake()) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void handleResume(), NEW_NETWORK_DELAY_MS);
    };
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.clearTimeout(timer);
    };
  }, [handleResume, isNative, recovery]);

  React.useEffect(() => {
    if (!isNative) return;
    return subscribeRuntimeAuthExpired(() => {
      if (getRuntimeApiBaseUrl()) act('needs-login');
    });
  }, [act, isNative]);

  React.useEffect(() => subscribeRuntimeEndpointChanged((detail) => {
    if (detail.runtimeKey === detail.previousRuntimeKey) {
      // Another route to the same server: the new render rebinds the live
      // connection and everything on screen stays. A recovery whose question
      // found the route ends with its answer.
      reconnectAppForTransportSwitch();
      rerender();
      return;
    }
    recovery.cancel();
    resetAppForRuntimeEndpointChange(detail);
    nextEpoch();
  }), [recovery]);

  React.useEffect(() => {
    let cancelled = false;
    // A cold launch knows the server at once but its token only after a secure read.
    void (isNative ? restoreColdLaunchCredential() : Promise.resolve()).then(() => {
      // Without a server the phone would ask its own webview, whose static
      // files answer every request, and take that for a connection.
      if (cancelled || (isNative && !getRuntimeApiBaseUrl())) return;
      void syncDesktopSettings();
      void useConfigStore.getState().initializeApp();
    });
    return () => {
      cancelled = true;
    };
  }, [epoch, isNative]);

  // The launch: ask the server that was open, or connect to the last one used.
  React.useEffect(() => {
    if (!isNative) return;
    let cancelled = false;
    const isConnected = () => useConfigStore.getState().isConnected;
    const askOpenServer = async (): Promise<ReprobeOutcome | null> => {
      await restoreColdLaunchCredential();
      if (cancelled) return null;
      const outcome = await recovery.check();
      if (cancelled || outcome !== 'switched' || isConnected()) return outcome;
      // The check had to bring the token itself, so the bootstrap may have
      // gone out without it. `initializeApp` joins a run under way: ask again
      // once that one is over.
      void refreshDesktopSettings();
      await useConfigStore.getState().initializeApp().catch(() => undefined);
      if (!cancelled && !isConnected()) void useConfigStore.getState().initializeApp();
      return outcome;
    };
    const launch = async () => {
      const outcome = getRuntimeApiBaseUrl() ? await askOpenServer() : 'no-connection';
      if (cancelled) return;
      if (outcome !== 'no-connection') return act(outcome);
      const last = await connectToLastServer();
      if (cancelled) return;
      recordMobileDiagnostic('auto-connect', { code: last.status });
      if (last.status === 'connected') return;
      leaveServer(last.status === 'no-candidate'
        ? null
        : { kind: last.status === 'needs-login' ? 'auth-expired' : 'unreachable', label: last.label });
    };
    void launch().finally(() => {
      if (!cancelled) setIsLaunching(false);
    });
    return () => {
      cancelled = true;
    };
  }, [act, isNative, leaveServer, recovery]);

  return { epoch, isLaunching, recoveryStatus, retry: () => recovery.retryNow(), notice, leaveServer };
}
