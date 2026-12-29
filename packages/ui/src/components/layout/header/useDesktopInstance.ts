import React from 'react';
import { isDesktopLocalOriginActive, type UpdateInfo } from '@/lib/desktop';
import { LOCAL_HOST_ID, buildLocalDesktopHost, getLocalDesktopOrigin, resolveCurrentDesktopHost } from '@/lib/desktopCurrentHost';
import { desktopHostsGet, redactSensitiveUrl } from '@/lib/desktopHosts';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeEndpointGeneration, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { subscribeServerUpdateChannelChanged } from '@/lib/server-update-events';
import { describeServerPlatform, type ServerPlatform } from './serverPlatform';
import { errorMessage } from '@/lib/errorMessage';

export interface DesktopInstance {
  label: string;
  isLocal: boolean;
  platform: ServerPlatform;
}

const LOCAL_INSTANCE: DesktopInstance = { label: 'Local', isLocal: true, platform: describeServerPlatform(null) };

const readInstance = async (): Promise<DesktopInstance> => {
  const response = await runtimeFetch('/api/version');
  const platform = describeServerPlatform(response.ok ? await response.json().catch(() => null) : null);
  if (isDesktopLocalOriginActive()) return { ...LOCAL_INSTANCE, platform };
  // As the host switcher resolves it, so the button and the panel it opens agree.
  const { hosts } = await desktopHostsGet();
  const host = resolveCurrentDesktopHost([buildLocalDesktopHost(getLocalDesktopOrigin()), ...hosts]);
  return host.id === LOCAL_HOST_ID
    ? { ...LOCAL_INSTANCE, platform }
    : { label: redactSensitiveUrl(host.label.trim() || 'Instance'), isLocal: false, platform };
};

/** Changes with every switch to another instance; the header stays mounted through them. */
const useEndpoint = () => React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration);

/** The instance this window talks to. Read again when the menu opens. */
export const useDesktopInstance = (isMenuOpen: boolean): DesktopInstance => {
  const endpoint = useEndpoint();
  const [instance, setInstance] = React.useState(LOCAL_INSTANCE);
  React.useEffect(() => {
    let current = true;
    void readInstance().catch(() => LOCAL_INSTANCE).then((next) => { if (current) setInstance(next); });
    return () => { current = false; };
  }, [endpoint, isMenuOpen]);
  return instance;
};

const FIRST_CHECK_MS = 3000;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;

interface RemoteUpdate {
  info: UpdateInfo | null;
  checking: boolean;
  error: string | null;
}

const NOT_CHECKED: RemoteUpdate = { info: null, checking: false, error: null };

const readRemoteUpdate = async (): Promise<UpdateInfo> => {
  const response = await runtimeFetch('/api/pi/update-check?appType=web&instanceMode=remote', { headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error(`Server responded with ${response.status}`);
  const data = await response.json();
  return {
    available: data.available ?? false,
    version: data.version,
    currentVersion: data.currentVersion ?? 'unknown',
    body: data.body,
    packageManager: data.packageManager,
    updateCommand: data.updateCommand,
    channel: data.channel === 'rc' ? 'rc' : 'stable',
    ...(data.offline === true ? { offline: true } : {}),
  };
};

/** Looks for updates of a remote instance: shortly after switching to it, then every hour the window is visible. */
export const useRemoteInstanceUpdate = ({ isLocal, label }: DesktopInstance): RemoteUpdate => {
  const endpoint = useEndpoint();
  const [update, setUpdate] = React.useState(NOT_CHECKED);
  React.useEffect(() => {
    if (isLocal) return;
    let latest = 0;
    const check = async () => {
      const request = ++latest;
      setUpdate((state) => ({ ...state, checking: true, error: null }));
      const next = await readRemoteUpdate().then(
        (info) => ({ info, checking: false, error: null }),
        (error) => ({ info: null, checking: false, error: errorMessage(error, 'Failed to check remote instance updates') }),
      );
      if (request === latest) setUpdate(next);
    };
    const first = window.setTimeout(() => void check(), FIRST_CHECK_MS);
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') void check();
    }, CHECK_INTERVAL_MS);
    const unsubscribe = subscribeServerUpdateChannelChanged(() => void check());
    return () => {
      latest = -1;
      window.clearTimeout(first);
      window.clearInterval(interval);
      unsubscribe();
      setUpdate(NOT_CHECKED);
    };
  }, [endpoint, isLocal, label]);
  return update;
};
