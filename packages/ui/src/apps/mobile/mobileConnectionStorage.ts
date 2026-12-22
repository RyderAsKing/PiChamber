import { SecureStorage } from '@aparajita/capacitor-secure-storage';
import { isCapacitorApp } from '@/lib/platform';
import { createBrowserUuid } from '@/lib/uuid';
import {
  MOBILE_CONNECTIONS_LIMIT,
  MOBILE_CONNECTIONS_STORAGE_KEY,
  MOBILE_SECURE_STORAGE_PREFIX,
  MOBILE_SECURE_TIMEOUT_MS,
  raceWithTimeout,
  type MobileConnectInput,
  type MobileRelayConfig,
  type MobileSavedConnection,
  type MobileTransportCandidate,
  type SecureTokenReadResult,
} from './mobileConnectionTypes';

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

export const normalizeConnectionUrl = (value: string): string => {
  const trimmed = value.trim();
  if (!trimmed) return '';
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  const url = new URL(withScheme);
  url.hash = '';
  url.search = '';
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString().replace(/\/+$/, '');
};

export const getConnectionLabel = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

export const getConnectionStorageKey = (url: string): string => {
  try {
    return normalizeConnectionUrl(url);
  } catch {
    return url.trim().replace(/\/+$/g, '');
  }
};

export const isSameConnectionUrl = (left: string, right: string): boolean =>
  getConnectionStorageKey(left) === getConnectionStorageKey(right);

// ---------------------------------------------------------------------------
// Relay helpers
// ---------------------------------------------------------------------------

export const relayConnectionRuntimeKey = (relay: MobileRelayConfig): string =>
  `relay:${relay.serverId}@${relay.relayUrl.trim()}`;

const canonicalRelayUrl = (relay: MobileRelayConfig): string =>
  `relay://${relay.serverId}`;

export const directCandidates = (connection: {
  candidates: MobileTransportCandidate[];
}): Array<{ kind: 'direct'; url: string }> =>
  connection.candidates.filter(
    (c): c is { kind: 'direct'; url: string } => c.kind === 'direct'
  );

export const relayCandidateOf = (connection: {
  candidates: MobileTransportCandidate[];
}): MobileRelayConfig | null => {
  const found = connection.candidates.find((c) => c.kind === 'relay');
  return found && found.kind === 'relay' ? found.relay : null;
};

export const connectionDisplayUrl = (connection: {
  candidates: MobileTransportCandidate[];
}): string => {
  const direct = directCandidates(connection)[0];
  if (direct) return direct.url;
  const relay = relayCandidateOf(connection);
  return relay ? canonicalRelayUrl(relay) : '';
};

export const secureTokenKeyOf = (connection: {
  candidates: MobileTransportCandidate[];
}): string => {
  const relay = relayCandidateOf(connection);
  if (relay) return relayConnectionRuntimeKey(relay);
  const direct = directCandidates(connection)[0];
  return direct ? getConnectionStorageKey(direct.url) : '';
};

export const candidateSetsMatch = (
  a: MobileTransportCandidate[],
  b: MobileTransportCandidate[]
): boolean => {
  const aRelay = a.find((c) => c.kind === 'relay');
  const aServerId = aRelay && aRelay.kind === 'relay' ? aRelay.relay.serverId : null;
  const aUrls = new Set(
    a
      .filter((c) => c.kind === 'direct')
      .map((c) => getConnectionStorageKey((c as { url: string }).url))
  );
  return b.some((c) => {
    if (c.kind === 'relay')
      return aServerId !== null && c.relay.serverId === aServerId;
    return aUrls.has(getConnectionStorageKey(c.url));
  });
};

export const directCandidatesFromUrl = (url: string): MobileTransportCandidate[] => {
  try {
    const normalized = normalizeConnectionUrl(url);
    return normalized ? [{ kind: 'direct', url: normalized }] : [];
  } catch {
    return [];
  }
};

export const buildCandidatesFromInput = ({
  candidates,
  url = '',
}: MobileConnectInput): MobileTransportCandidate[] => {
  if (candidates?.length) return candidates;
  return /^relay:\/\//i.test(url.trim()) ? [] : directCandidatesFromUrl(url);
};

export const parseRelayConfig = (value: unknown): MobileRelayConfig | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.relayUrl !== 'string' || !record.relayUrl.trim()) return null;
  if (typeof record.serverId !== 'string' || !record.serverId.trim()) return null;
  const jwk = record.hostEncPubJwk;
  if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk)) return null;
  const key = jwk as Record<string, unknown>;
  if (key.kty !== 'EC' || key.crv !== 'P-256') return null;
  if (
    typeof key.x !== 'string' ||
    !key.x ||
    typeof key.y !== 'string' ||
    !key.y
  )
    return null;
  return {
    relayUrl: record.relayUrl,
    serverId: record.serverId,
    hostEncPubJwk: { kty: 'EC', crv: 'P-256', x: key.x, y: key.y },
  };
};

const parseCandidate = (value: unknown): MobileTransportCandidate | null => {
  if (!value || typeof value !== 'object') return null;
  const c = value as Record<string, unknown>;
  if (c.kind === 'direct') {
    return typeof c.url === 'string' && c.url.trim()
      ? { kind: 'direct', url: c.url }
      : null;
  }
  if (c.kind === 'relay') {
    const relay = parseRelayConfig(c.relay);
    return relay ? { kind: 'relay', relay } : null;
  }
  return null;
};

const migrateLegacyCandidates = (
  c: Record<string, unknown>
): MobileTransportCandidate[] => {
  if (c.mode === 'relay') {
    const relay = parseRelayConfig(c.relay);
    return relay ? [{ kind: 'relay', relay }] : [];
  }
  return typeof c.url === 'string' ? directCandidatesFromUrl(c.url) : [];
};

const readRows = (): unknown[] => {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(MOBILE_CONNECTIONS_STORAGE_KEY) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

/** A refused write keeps the list that is already saved. */
const writeRows = (rows: unknown[]): void => {
  try {
    window.localStorage.setItem(MOBILE_CONNECTIONS_STORAGE_KEY, JSON.stringify(rows));
  } catch (error) {
    console.warn('[mobile-storage] failed to persist connection metadata', error);
  }
};

export const readConnections = (): MobileSavedConnection[] => {
  const native = isCapacitorApp();
  return readRows()
    .flatMap((item): MobileSavedConnection[] => {
      if (!item || typeof item !== 'object') return [];
      const c = item as Record<string, unknown>;
      if (typeof c.id !== 'string') return [];
      const candidates = Array.isArray(c.candidates)
        ? c.candidates
            .map(parseCandidate)
            .filter((x): x is MobileTransportCandidate => Boolean(x))
        : migrateLegacyCandidates(c);
      if (candidates.length === 0) return [];
      const inlineToken =
        typeof c.clientToken === 'string' && c.clientToken.trim()
          ? c.clientToken
          : undefined;
      const label =
        typeof c.label === 'string' && c.label.trim()
          ? c.label
          : getConnectionLabel(connectionDisplayUrl({ candidates }));
      const pinnedServerId =
        typeof c.pinnedServerId === 'string' && c.pinnedServerId.trim()
          ? c.pinnedServerId.trim()
          : undefined;
      return [{
        id: c.id,
        label,
        candidates,
        lastUsedAt: typeof c.lastUsedAt === 'number' ? c.lastUsedAt : 0,
        ...(pinnedServerId ? { pinnedServerId } : {}),
        ...(native
          ? { hasToken: Boolean(c.hasToken || inlineToken) }
          : { clientToken: inlineToken, hasToken: Boolean(inlineToken) }),
      }];
    })
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt);
};

export const writeConnections = (connections: MobileSavedConnection[]): void => {
  const native = isCapacitorApp();
  writeRows(
    connections.map(({ id, label, candidates, lastUsedAt, pinnedServerId, hasToken, clientToken }) => ({
      id,
      label,
      candidates,
      lastUsedAt,
      pinnedServerId,
      // On the phone the token itself is only ever in the keystore.
      ...(native ? { hasToken } : { clientToken }),
    }))
  );
};

/** What to save about a connection; anything left out keeps its saved value. */
export type MobileConnectionDraft = {
  id?: string;
  label: string;
  candidates: MobileTransportCandidate[];
  clientToken?: string;
  /** Pinned server identity: `null` clears it. */
  pinnedServerId?: string | null;
};

export const upsertConnectionInList = (
  connections: MobileSavedConnection[],
  draft: MobileConnectionDraft
): MobileSavedConnection[] => {
  const existing = connections.find(
    (item) =>
      (draft.id && item.id === draft.id) ||
      candidateSetsMatch(item.candidates, draft.candidates)
  );
  const clientToken = draft.clientToken ?? existing?.clientToken;
  const next: MobileSavedConnection = {
    id: draft.id || existing?.id || createBrowserUuid(),
    label: draft.label,
    candidates: draft.candidates,
    lastUsedAt: Date.now(),
    pinnedServerId:
      draft.pinnedServerId === null
        ? undefined
        : draft.pinnedServerId ?? existing?.pinnedServerId,
    ...(isCapacitorApp()
      ? { hasToken: Boolean(clientToken || existing?.hasToken) }
      : { clientToken, hasToken: Boolean(clientToken) }),
  };
  return [
    next,
    ...connections.filter(
      (item) =>
        item.id !== next.id &&
        !candidateSetsMatch(item.candidates, draft.candidates)
    ),
  ].slice(0, MOBILE_CONNECTIONS_LIMIT);
};

// ---------------------------------------------------------------------------
// Secure token storage
// ---------------------------------------------------------------------------

type NativeSecureStorage = {
  internalSetItem: (options: {
    prefixedKey: string;
    data: string;
    sync: boolean;
    access: number;
  }) => Promise<void>;
  internalGetItem: (options: {
    prefixedKey: string;
    sync: boolean;
  }) => Promise<{ data: string | null }>;
  internalRemoveItem: (options: {
    prefixedKey: string;
    sync: boolean;
  }) => Promise<{ success: boolean }>;
};

const nativeSecure = SecureStorage as unknown as NativeSecureStorage;
const KEYCHAIN_ACCESS_WHEN_UNLOCKED = 0;

const secureTokenCache = new Map<string, string>();

/** Test-only reset for the in-memory secure token cache. */
export const __resetMobileTokenCacheForTests = (): void => {
  secureTokenCache.clear();
};

const prefixedTokenKey = (key: string): string =>
  `${MOBILE_SECURE_STORAGE_PREFIX}token.${encodeURIComponent(key)}`;

/** Whether the keystore did it in time. */
const secureWrite = async (label: string, operation: Promise<unknown>): Promise<boolean> => {
  const done = await raceWithTimeout(
    MOBILE_SECURE_TIMEOUT_MS,
    operation.then(
      () => true,
      (error) => {
        console.warn(`[mobile-storage] ${label} failed`, error);
        return false;
      }
    )
  );
  return done === true;
};

// Android SecureStorage rejects with code `invalidData` for a malformed entry
// and wraps an AES-GCM tag mismatch (wrong/regenerated key) as an `osError`
// whose message names the exception.
const isUndecryptableSecureReadError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (code === 'invalidData') return true;
  return typeof message === 'string' && /AEADBadTagException|BadPaddingException/.test(message);
};

export const readSecureToken = async (
  key: string,
  options?: { bypassCache?: boolean }
): Promise<SecureTokenReadResult> => {
  const cached = options?.bypassCache ? undefined : secureTokenCache.get(key);
  if (typeof cached === 'string' && cached) {
    return { status: 'present', token: cached };
  }
  if (!isCapacitorApp()) {
    return { status: 'absent' };
  }

  const outcome = await raceWithTimeout<{ data: string | null } | { error: unknown }>(
    MOBILE_SECURE_TIMEOUT_MS,
    nativeSecure
      .internalGetItem({ prefixedKey: prefixedTokenKey(key), sync: false })
      .catch((error: unknown) => ({ error }))
  );
  if (!outcome) {
    console.warn('[mobile-storage] secure:read timed out');
    return { status: 'failure' };
  }
  if ('error' in outcome) {
    // Ciphertext that can never decrypt (corrupt entry, or a Keystore key
    // that no longer matches it) is authoritatively unusable: report it as
    // absent so the caller re-pairs instead of retrying forever. Any other
    // native error stays a retryable failure.
    if (isUndecryptableSecureReadError(outcome.error)) {
      console.warn('[mobile-storage] secure:read undecryptable entry');
      return { status: 'absent' };
    }
    console.warn('[mobile-storage] secure:read failed', outcome.error);
    return { status: 'failure' };
  }
  if (!outcome.data?.trim()) return { status: 'absent' };
  secureTokenCache.set(key, outcome.data);
  return { status: 'present', token: outcome.data };
};

/**
 * The credential saved with a connection. 'none' means it was saved without
 * one, while 'absent' means one was saved and is gone.
 */
export const readSavedToken = async (
  connection: MobileSavedConnection
): Promise<SecureTokenReadResult | { status: 'none' }> => {
  if (isCapacitorApp())
    return connection.hasToken ? readSecureToken(secureTokenKeyOf(connection)) : { status: 'none' };
  return connection.clientToken
    ? { status: 'present', token: connection.clientToken }
    : { status: 'none' };
};

export const writeSecureToken = async (key: string, token: string): Promise<boolean> => {
  if (!isCapacitorApp()) return false;
  const success = await secureWrite(
    'secure:write',
    nativeSecure.internalSetItem({
      prefixedKey: prefixedTokenKey(key),
      data: token,
      sync: false,
      access: KEYCHAIN_ACCESS_WHEN_UNLOCKED,
    })
  );
  if (success) secureTokenCache.set(key, token);
  else secureTokenCache.delete(key);
  return success;
};

/** Moves a token to the keystore, and checks the keystore itself (not the cache) before the readable copy goes. */
const moveToKeystore = async (key: string, token: string): Promise<boolean> => {
  if (!(await writeSecureToken(key, token))) return false;
  const saved = await readSecureToken(key, { bypassCache: true });
  return saved.status === 'present' && saved.token === token;
};

/** Rows from versions that saved one address with its token beside it, in the open. */
export const migrateLegacyInlineTokens = async (): Promise<void> => {
  if (!isCapacitorApp()) return;
  let migrated = false;
  const rows = await Promise.all(
    readRows().map(async (row) => {
      const { clientToken, ...metadata } = (row ?? {}) as Record<string, unknown>;
      const token = typeof clientToken === 'string' ? clientToken.trim() : '';
      if (typeof metadata.url !== 'string' || !metadata.url || !token) return row;
      if (!(await moveToKeystore(getConnectionStorageKey(metadata.url), token))) return row;
      migrated = true;
      return { ...metadata, hasToken: true };
    })
  );
  if (migrated) writeRows(rows);
};

export const loadMobileConnections = async (): Promise<MobileSavedConnection[]> => {
  await migrateLegacyInlineTokens();
  return readConnections();
};

export const upsertMobileConnection = (connection: MobileConnectionDraft): void =>
  writeConnections(upsertConnectionInList(readConnections(), connection));

export const deleteMobileConnection = async (
  id: string
): Promise<MobileSavedConnection[]> => {
  const connections = readConnections();
  const removed = connections.find((connection) => connection.id === id);
  const next = connections.filter((connection) => connection.id !== id);
  writeConnections(next);
  if (removed && isCapacitorApp()) {
    const key = secureTokenKeyOf(removed);
    secureTokenCache.delete(key);
    await secureWrite(
      'secure:delete',
      nativeSecure.internalRemoveItem({ prefixedKey: prefixedTokenKey(key), sync: false })
    );
  }
  return next;
};
