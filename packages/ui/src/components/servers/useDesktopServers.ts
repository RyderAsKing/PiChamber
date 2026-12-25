import * as React from 'react';
import {
  LOCAL_HOST_ID,
  buildLocalDesktopHost,
  getLocalDesktopOrigin,
  resolveCurrentDesktopHost,
} from '@/lib/desktopCurrentHost';
import {
  connectToDesktopHost,
  isHostReached,
  probeDesktopHost,
  type HostProbeResult,
} from '@/lib/desktopHostConnection';
import { redeemDesktopHostPairing, withPairedDesktopHost } from '@/lib/desktopHostPairing';
import {
  desktopHostsGet,
  desktopLocalClientTokenGet,
  desktopOpenNewWindowAtUrl,
  getDesktopHostApiUrl,
  redactSensitiveUrl,
  resolveDesktopHostUrl,
  updateDesktopHosts,
  withEditedDesktopHostUrl,
  type DesktopHost,
} from '@/lib/desktopHosts';
import { errorMessage } from '@/lib/errorMessage';
import { getRuntimeEndpointGeneration, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { serverListItem, sortServerListItems, type ServerStatus } from '@/lib/servers/serverViewModel';
import { shareInFlight } from '@/lib/shareInFlight';
import { createBrowserUuid } from '@/lib/uuid';
import { toast } from '@/components/ui';
import { buildRequestHeaders, type HeaderDraft } from './serverHeaderDrafts';

const PROBE_STATUS: Record<HostProbeResult['status'], ServerStatus> = {
  ok: 'connected',
  auth: 'sign-in-required',
  'update-recommended': 'update-recommended',
  incompatible: 'incompatible',
  'wrong-service': 'wrong-service',
  unreachable: 'offline',
};

/**
 * The last answer of each server, for every server list: the switcher mounts
 * again on every open, and shows these while it asks again.
 */
let lastProbes: Record<string, HostProbeResult> = {};

type ManualServerInput = {
  label: string;
  url: string;
  token: string;
  headers: HeaderDraft[];
};
type SaveServerResult = { ok: boolean };
type HostsChange = Parameters<typeof updateDesktopHosts>[0];

/** This computer's own token is not on its record; every other server's is. */
const withToken = async (host: DesktopHost): Promise<DesktopHost> =>
  host.id === LOCAL_HOST_ID ? { ...host, clientToken: await desktopLocalClientTokenGet() } : host;

/** The desktop app's saved servers, for the Servers page and the switcher. */
export function useDesktopServers({ autoLoad = true }: { autoLoad?: boolean } = {}) {
  const [remoteHosts, setRemoteHosts] = React.useState<DesktopHost[]>([]);
  const [defaultHostId, setDefaultHostId] = React.useState<string | null>(null);
  const [localOrigin, setLocalOrigin] = React.useState(getLocalDesktopOrigin);
  const [probes, setProbes] = React.useState(lastProbes);
  const [probing, setProbing] = React.useState(false);
  const [loading, setLoading] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [switchingHostId, setSwitchingHostId] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const endpointGeneration = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration);

  const defaultId = defaultHostId || LOCAL_HOST_ID;
  const allHosts = React.useMemo(() => [buildLocalDesktopHost(localOrigin), ...remoteHosts], [remoteHosts, localOrigin]);
  const current = React.useMemo(() => {
    void endpointGeneration;
    return resolveCurrentDesktopHost(allHosts);
  }, [allHosts, endpointGeneration]);

  const items = React.useMemo(() => sortServerListItems(allHosts.map((host) => {
    const probe = probes[host.id] as HostProbeResult | undefined;
    return serverListItem({
      id: host.id,
      label: redactSensitiveUrl(host.label),
      isCurrent: host.id === current.id,
      isDefault: host.id === defaultId,
      isLocal: host.id === LOCAL_HOST_ID,
      addresses: [redactSensitiveUrl(getDesktopHostApiUrl(host))],
      // A known answer stays while the server is asked again.
      status: probe ? PROBE_STATUS[probe.status] : probing ? 'checking' : 'unknown',
      ...(probe?.status === 'ok' && { latencyMs: probe.latencyMs }),
    });
  })), [allHosts, current, defaultId, probes, probing]);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const config = await desktopHostsGet();
      if (config.localOrigin) setLocalOrigin(config.localOrigin);
      setRemoteHosts(config.hosts);
      setDefaultHostId(config.defaultHostId);
    } catch (err) {
      setError(errorMessage(err, 'Failed to load'));
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    if (autoLoad) void load();
  }, [autoLoad, load]);

  const save = React.useCallback(async (pending: HostsChange | Promise<HostsChange>): Promise<SaveServerResult> => {
    setSaving(true);
    setError(null);
    try {
      const change = await pending;
      const config = await updateDesktopHosts((saved) => ({ initialHostChoiceCompleted: true, ...change(saved) }));
      setRemoteHosts(config.hosts);
      setDefaultHostId(config.defaultHostId);
      return { ok: true };
    } catch (err) {
      setError(errorMessage(err, 'Failed to save'));
      return { ok: false };
    } finally {
      setSaving(false);
    }
  }, []);

  const importPairingLink = React.useCallback((link: string) => save(
    redeemDesktopHostPairing(link).then((paired) => ({ hosts }) => ({ hosts: withPairedDesktopHost(hosts, paired) })),
  ), [save]);

  /** Saves what was typed on the given server, or on a new one. */
  const saveManualServer = React.useCallback(async (id: string | null, input: ManualServerInput): Promise<SaveServerResult> => {
    const address = resolveDesktopHostUrl(input.url);
    if (!address) {
      setError('Invalid URL (must be http/https)');
      return { ok: false };
    }
    const url = address.persistedUrl;
    const withInput = (host: DesktopHost): DesktopHost => ({
      ...withEditedDesktopHostUrl(host, url),
      label: input.label.trim() || redactSensitiveUrl(url),
      clientToken: input.token.trim() || undefined,
      requestHeaders: buildRequestHeaders(input.headers),
    });
    const result = await save(({ hosts }) => ({
      hosts: id
        ? hosts.map((host) => (host.id === id ? withInput(host) : host))
        : [withInput({ id: createBrowserUuid(), label: '', url }), ...hosts],
    }));
    if (result.ok && address.redeemUrl) window.location.assign(address.redeemUrl);
    return result;
  }, [save]);

  const addManualServer = React.useCallback((input: ManualServerInput) => saveManualServer(null, input), [saveManualServer]);

  const removeServer = React.useCallback((id: string) => save((saved) => ({
    hosts: saved.hosts.filter((host) => host.id !== id),
    defaultHostId: saved.defaultHostId === id ? LOCAL_HOST_ID : saved.defaultHostId,
  })), [save]);

  const setDefaultServer = React.useCallback((id: string) => save(() => ({ defaultHostId: id })), [save]);

  const rememberProbes = React.useCallback((answers: Record<string, HostProbeResult>) => {
    lastProbes = { ...lastProbes, ...answers };
    setProbes(lastProbes);
  }, []);

  /** Shows the answers together, once every server gave one, so no row jumps between them. */
  const probeAll = React.useCallback(async (hosts: DesktopHost[]): Promise<void> => {
    setProbing(true);
    try {
      const answers = await Promise.all(hosts.map(async (host) => [
        host.id,
        await shareInFlight(`desktop-host:${host.id}`, async () => probeDesktopHost(await withToken(host))),
      ] as const));
      rememberProbes(Object.fromEntries(answers));
    } finally {
      setProbing(false);
    }
  }, [rememberProbes]);

  const switchToHost = React.useCallback(async (hostId: string, { onSwitched }: { onSwitched?: () => void } = {}): Promise<void> => {
    const saved = allHosts.find((entry) => entry.id === hostId);
    if (!saved) return;
    setSwitchingHostId(hostId);
    try {
      const host = await withToken(saved);
      // A server that just answered is not asked again: that doubles the wait.
      const known = probes[hostId];
      const probe = known?.status === 'ok' ? known : await probeDesktopHost(host);
      rememberProbes({ [hostId]: probe });
      if (!isHostReached(probe)) {
        toast.error(`Server "${redactSensitiveUrl(host.label)}" is unreachable`);
        return;
      }
      connectToDesktopHost(host);
      onSwitched?.();
    } finally {
      setSwitchingHostId(null);
    }
  }, [allHosts, probes, rememberProbes]);

  const openInNewWindow = React.useCallback((hostId: string): void => {
    const host = allHosts.find((entry) => entry.id === hostId);
    if (!host) return;
    desktopOpenNewWindowAtUrl(getDesktopHostApiUrl(host), {
      clientToken: host.clientToken,
      requestHeaders: host.requestHeaders,
    }).catch((err: unknown) => toast.error('Failed to open new window', { description: errorMessage(err) }));
  }, [allHosts]);

  return {
    remoteHosts,
    allHosts,
    current,
    currentDefaultLabel: allHosts.find((host) => host.id === defaultId)?.label || 'Local',
    items,
    probing,
    loading,
    saving,
    switchingHostId,
    error,
    setError,
    load,
    probeAll,
    importPairingLink,
    addManualServer,
    updateServer: saveManualServer,
    removeServer,
    setDefaultServer,
    switchToHost,
    openInNewWindow,
  };
}
