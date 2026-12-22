import * as React from 'react';

import { isRelayModeActive, subscribeRelayMode } from '@/lib/relay/runtime-tunnel';
import { serverListItem, sortServerListItems, type ServerStatus } from '@/lib/servers/serverViewModel';
import { shareInFlight } from '@/lib/servers/shareInFlight';
import { useMobileConnection } from '../mobileConnections';
import { readConnections } from './mobileConnectionStorage';
import { isActiveRuntimeConnection } from './mobileConnectionTransport';
import { useMobileConnectionUncertain } from './mobileRecoveryStatus';

type UseMobileServersOptions = {
  onConnected?: () => void;
  /** The server in use, or the last one, was removed: back to the connect screen. */
  onActiveConnectionDeleted?: () => void;
};

/**
 * The phone's saved servers as list rows, and the connection behind them. Phones
 * never ask a server how it is until it is tapped, so the others are `unknown`.
 */
export function useMobileServers({ onConnected, onActiveConnectionDeleted }: UseMobileServersOptions = {}) {
  const conn = useMobileConnection(onConnected);
  const { connections, connect, removeConnection, pendingConnection } = conn;
  const uncertain = useMobileConnectionUncertain();
  const relayActive = React.useSyncExternalStore(subscribeRelayMode, isRelayModeActive, isRelayModeActive);
  const [connectingId, setConnectingId] = React.useState<string | null>(null);

  const connectServer = async (id: string): Promise<void> => {
    const target = connections.find((connection) => connection.id === id);
    if (!target) return;
    const { candidates, clientToken, label } = target;
    setConnectingId(id);
    try {
      // The sheet and the settings page can both ask for the same server.
      await shareInFlight(`mobile-connect:${id}`, () => connect({ id, candidates, clientToken, label }));
    } finally {
      setConnectingId((current) => (current === id ? null : current));
    }
  };

  const removeServer = async (id: string): Promise<void> => {
    // Read from storage: a stale render must not misjudge the last server.
    const wasLast = readConnections().length <= 1;
    const removed = await removeConnection(id);
    if (removed && (wasLast || isActiveRuntimeConnection(removed))) onActiveConnectionDeleted?.();
  };

  const statusOf = (id: string, isCurrent: boolean): ServerStatus => {
    if (pendingConnection?.id === id) return 'sign-in-required';
    if (connectingId === id) return 'checking';
    if (!isCurrent) return 'unknown';
    return uncertain ? 'offline' : 'connected';
  };

  const items = sortServerListItems(connections.map((connection) => {
    const { id, label, candidates } = connection;
    const isCurrent = isActiveRuntimeConnection(connection);
    const status = statusOf(id, isCurrent);
    return serverListItem({
      id,
      label,
      isCurrent,
      status,
      addresses: candidates.flatMap((candidate) => (candidate.kind === 'direct' ? [candidate.url] : [])),
      hasRelay: candidates.some(({ kind }) => kind === 'relay'),
      ...(status === 'connected' && { via: relayActive ? 'relay' : 'direct' }),
    });
  }));

  return { conn, items, connectingId, connectServer, removeServer };
}
