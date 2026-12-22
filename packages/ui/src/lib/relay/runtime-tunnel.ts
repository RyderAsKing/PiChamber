// The active relay tunnel, if the runtime is in relay mode. Its own module so
// runtime-switch, runtime-fetch, runtime-url, and the event pipeline can all
// read it without an import cycle (runtime-switch <-> runtime-url).

import { createRelayTunnelClient, type RelayTunnelClient } from './tunnel-client';

export interface RelayRuntimeDescriptor {
  relayUrl: string;
  serverId: string;
  hostEncPubJwk: JsonWebKey;
  grant?: string;
}

let active: { descriptor: RelayRuntimeDescriptor; client: RelayTunnelClient } | null = null;

export const getActiveRelayTunnel = (): RelayTunnelClient | null => active?.client ?? null;

/** Where the active tunnel goes, without its grant (a credential). */
export const getActiveRelayDescriptor = (): Omit<RelayRuntimeDescriptor, 'grant'> | null => {
  if (!active) return null;
  const { relayUrl, serverId, hostEncPubJwk } = active.descriptor;
  return { relayUrl, serverId, hostEncPubJwk: { ...hostEncPubJwk } };
};

export const isRelayModeActive = (): boolean => active !== null;

const relayModeListeners = new Set<() => void>();

/** Calls back when relay mode turns on or off, for components that draw it. */
export const subscribeRelayMode = (listener: () => void): (() => void) => {
  relayModeListeners.add(listener);
  return () => {
    relayModeListeners.delete(listener);
  };
};

const setActive = (next: typeof active): void => {
  const previous = active;
  previous?.client.close();
  active = next;
  if (Boolean(previous) !== Boolean(next)) [...relayModeListeners].forEach((listener) => listener());
};

const sameDescriptor = (a: RelayRuntimeDescriptor, b: RelayRuntimeDescriptor): boolean =>
  a.relayUrl === b.relayUrl
  && a.serverId === b.serverId
  && a.grant === b.grant
  && JSON.stringify(a.hostEncPubJwk) === JSON.stringify(b.hostEncPubJwk);

/** Turns relay mode on. A live tunnel to the same place is kept. */
export const activateRelayTunnel = (descriptor: RelayRuntimeDescriptor): RelayTunnelClient => {
  if (active && sameDescriptor(active.descriptor, descriptor)) return active.client;
  const client = createRelayTunnelClient(descriptor);
  setActive({ descriptor, client });
  return client;
};

/**
 * Makes an already open tunnel (the connect flow's probe) the active one, so
 * the `activateRelayTunnel` that follows reuses it instead of paying for a
 * second connection and handshake.
 */
export const adoptRelayTunnel = (descriptor: RelayRuntimeDescriptor, client: RelayTunnelClient): void => {
  if (active?.client !== client) setActive({ descriptor, client });
};

export const deactivateRelayTunnel = (): void => setActive(null);
