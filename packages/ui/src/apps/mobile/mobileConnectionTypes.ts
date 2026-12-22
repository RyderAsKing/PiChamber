import { Capacitor } from '@capacitor/core';
import type { PairingConnectionPayload } from '@/lib/connectionPayload';
import { createBrowserUuid } from '@/lib/uuid';
import type { createRelayTunnelClient } from '@/lib/relay/tunnel-client';

export const MOBILE_CONNECTIONS_STORAGE_KEY = 'pichamber.mobile.connections.v1';
export const MOBILE_SECURE_STORAGE_PREFIX = 'pichamber.mobile.';
const MOBILE_DEVICE_ID_STORAGE_KEY = 'pichamber.mobile.deviceId';

export const MOBILE_CONNECTIONS_LIMIT = 12;
export const MOBILE_CONNECT_TIMEOUT_MS = 8000;
export const MOBILE_NATIVE_HTTP_TIMEOUT_MS = 2500;
export const MOBILE_SECURE_TIMEOUT_MS = 5000;
export const MOBILE_FAST_PROBE_TIMEOUT_MS = 2500;
export const RELAY_CONNECT_TIMEOUT_MS = 15_000;
// A fast relay probe still pays for a fresh relay WebSocket, the E2EE
// handshake, and one tunneled round trip; the direct LAN budget is too short.
export const RELAY_FAST_PROBE_TIMEOUT_MS = 8_000;
export const RELAY_RACE_HEADSTART_MS = 1_500;
export const CANDIDATE_REFRESH_DELAY_MS = 5_000;

export const getMobileDeviceId = (): string => {
  try {
    const existing = window.localStorage.getItem(MOBILE_DEVICE_ID_STORAGE_KEY);
    if (existing && existing.trim()) return existing.trim();
    const generated = createBrowserUuid();
    window.localStorage.setItem(MOBILE_DEVICE_ID_STORAGE_KEY, generated);
    return generated;
  } catch {
    return createBrowserUuid();
  }
};

export const mobileClientDedupeKey = (): string => `mobile:${getMobileDeviceId()}`;

export const mobileDevicePlatform = (): string | undefined => {
  try {
    const platform = Capacitor.getPlatform();
    return platform === 'ios' || platform === 'android' ? platform : undefined;
  } catch {
    return undefined;
  }
};

/** The operation's answer, or null when it fails or takes longer than this. */
export const raceWithTimeout = async <T,>(
  timeoutMs: number,
  operation: Promise<T | null>,
  onTimeout?: () => void
): Promise<T | null> => {
  let timeoutId: number | undefined;
  const timeout = new Promise<null>((resolve) => {
    timeoutId = window.setTimeout(() => {
      onTimeout?.();
      resolve(null);
    }, timeoutMs);
  });
  try {
    return await Promise.race([operation, timeout]);
  } catch {
    return null;
  } finally {
    window.clearTimeout(timeoutId);
  }
};

export type MobileRelayConfig = {
  relayUrl: string;
  serverId: string;
  hostEncPubJwk: JsonWebKey;
};

export type MobileTransportCandidate =
  | { kind: 'direct'; url: string }
  | { kind: 'relay'; relay: MobileRelayConfig };

export type MobileSavedConnection = {
  id: string;
  label: string;
  candidates: MobileTransportCandidate[];
  lastUsedAt: number;
  hasToken?: boolean;
  clientToken?: string;
  /**
   * Pinned server identity for direct probes (TOFU): learned from a
   * credential-free /health response at pairing redemption or the first
   * verified connect. When present, direct probes and live-transport
   * establishment must verify it BEFORE sending the bearer token; a
   * mismatch skips the candidate without sending credentials. Absent on
   * older records, which keep working and learn it on next verified
   * connect. Never part of the secure-token storage key.
   */
  pinnedServerId?: string;
};

export type MobilePendingConnection = {
  id: string;
  label: string;
  candidates: MobileTransportCandidate[];
  pinnedServerId?: string;
};

export type MobileConnectInput = {
  id?: string;
  url?: string;
  candidates?: MobileTransportCandidate[];
  clientToken?: string;
  label?: string;
};

export type MobileFetchResponse = {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
};

export type ProbeResult =
  | { status: 'ok'; transport: LiveTransport }
  | { status: 'needs-login' }
  | { status: 'unreachable'; reason?: 'wrong-server' };

/** A server that just answered; `serverId` is what its /health says it is. */
export type LiveTransport =
  | { kind: 'direct'; url: string; serverId?: string }
  | {
      kind: 'relay';
      relay: MobileRelayConfig;
      tunnel: ReturnType<typeof createRelayTunnelClient>;
    };

export type AutoConnectOutcome =
  | { status: 'connected' }
  | { status: 'no-candidate' }
  | { status: 'unreachable'; label: string }
  | { status: 'needs-login'; label: string };

export type ReprobeOutcome =
  | 'switched'
  | 'unchanged'
  | 'unreachable'
  | 'needs-login'
  /** No saved server belongs to the open one. */
  | 'no-connection'
  /** The open server or its saved addresses changed before the answer came, so it says nothing. */
  | 'superseded';

export type CandidateRefreshResult = 'updated' | 'unchanged' | 'skipped';

export type SecureTokenReadResult =
  | { status: 'present'; token: string }
  | { status: 'absent' }
  | { status: 'failure' };

export type UseMobileConnection = {
  connections: MobileSavedConnection[];
  isBusy: boolean;
  isPasswordBusy: boolean;
  error: string | null;
  pendingConnection: MobilePendingConnection | null;
  connect: (input: MobileConnectInput) => Promise<void>;
  redeemPairingConnection: (payload: PairingConnectionPayload) => Promise<void>;
  submitPassword: (password: string) => Promise<void>;
  cancelPassword: () => void;
  saveConnection: (input: MobileConnectInput) => Promise<MobileSavedConnection | null>;
  removeConnection: (id: string) => Promise<MobileSavedConnection | null>;
  setError: (message: string | null) => void;
};
