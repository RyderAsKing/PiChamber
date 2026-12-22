import React from 'react';

import type { PairingConnectionPayload } from '@/lib/connectionPayload';
import { isCapacitorApp } from '@/lib/platform';
import { createBrowserUuid } from '@/lib/uuid';
import {
  mobileClientDedupeKey,
  mobileDevicePlatform,
  type AutoConnectOutcome,
  type LiveTransport,
  type MobileConnectInput,
  type MobilePendingConnection,
  type MobileSavedConnection,
  type MobileTransportCandidate,
  type UseMobileConnection,
} from './mobile/mobileConnectionTypes';
import {
  buildCandidatesFromInput,
  candidateSetsMatch,
  connectionDisplayUrl,
  deleteMobileConnection,
  directCandidates,
  getConnectionLabel,
  getConnectionStorageKey,
  loadMobileConnections,
  readConnections,
  readSavedToken,
  readSecureToken,
  relayCandidateOf,
  secureTokenKeyOf,
  upsertConnectionInList,
  writeConnections,
  writeSecureToken,
  type MobileConnectionDraft,
} from './mobile/mobileConnectionStorage';
import {
  autoConnectLastInstance,
  closeTransport,
  establishLiveTransport,
  getAutoConnectTargetLabel,
  isActiveRuntimeConnection,
  learnedServerId,
  pairingCandidatesToMobile,
  probeConnectionCandidates,
  reprobeActiveConnection,
  restoreColdLaunchCredential,
  switchToTransport,
} from './mobile/mobileConnectionTransport';
import { logConnect, postJson } from './mobile/mobileServerRequests';

// Re-export public API
export {
  connectionDisplayUrl,
  isActiveRuntimeConnection,
  loadMobileConnections,
  getAutoConnectTargetLabel,
  autoConnectLastInstance,
  reprobeActiveConnection,
  restoreColdLaunchCredential,
};

export type { AutoConnectOutcome };

type BusyOperation = 'connect' | 'password' | 'pairing';

const UNREACHABLE = 'Could not reach that PiChamber server.';
const NEEDS_CREDENTIAL = 'This server needs a password or client token.';
const WRONG_PASSWORD = 'Could not unlock that server. Check the password.';

/** How this phone names itself to the server when it asks for a token. */
const clientIdentity = () => ({
  clientLabel: 'PiChamber Mobile',
  clientKind: 'mobile',
  devicePlatform: mobileDevicePlatform(),
  dedupeKey: mobileClientDedupeKey(),
});

const readIssuedToken = (answer: { clientToken?: unknown } | null): string =>
  typeof answer?.clientToken === 'string' ? answer.clientToken.trim() : '';

/** The direct addresses as one comparable value, whatever their order. */
const directAddressesKey = (candidates: MobileTransportCandidate[]): string =>
  [...new Set(directCandidates({ candidates }).map((c) => getConnectionStorageKey(c.url)))].sort().join('\n');

export const useMobileConnection = (onConnected?: () => void): UseMobileConnection => {
  const [connections, setConnections] = React.useState<MobileSavedConnection[]>(() =>
    readConnections()
  );
  const [busyOperation, setBusyOperation] = React.useState<BusyOperation | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [pendingConnection, setPendingConnection] =
    React.useState<MobilePendingConnection | null>(null);
  const connectionsRef = React.useRef(connections);
  const busyRef = React.useRef<BusyOperation | null>(null);
  /** Goes up with every password attempt and when one is given up; only the newest may still act. */
  const passwordAttemptRef = React.useRef(0);

  const applyConnections = React.useCallback((next: MobileSavedConnection[]) => {
    connectionsRef.current = next;
    setConnections(next);
  }, []);

  const beginBusy = React.useCallback((operation: BusyOperation) => {
    busyRef.current = operation;
    setBusyOperation(operation);
  }, []);

  const endBusy = React.useCallback((operation: BusyOperation) => {
    if (busyRef.current !== operation) return;
    busyRef.current = null;
    setBusyOperation(null);
  }, []);

  // Refresh from storage on mount (runs the legacy-token migration too).
  React.useEffect(() => {
    let disposed = false;
    void loadMobileConnections().then((loaded) => {
      if (!disposed) applyConnections(loaded);
    });
    return () => {
      disposed = true;
    };
  }, [applyConnections]);

  // Persist metadata for a connection and reflect it in state immediately.
  const persistMetadata = React.useCallback(
    (draft: MobileConnectionDraft): MobileSavedConnection | undefined => {
      const next = upsertConnectionInList(connectionsRef.current, draft);
      applyConnections(next);
      writeConnections(next);
      return next[0];
    },
    [applyConnections]
  );

  // Save a server that let this phone in, with the identity it proved, and open it.
  const openConnection = React.useCallback(
    (draft: MobileConnectionDraft, transport: LiveTransport) => {
      persistMetadata({ ...draft, pinnedServerId: learnedServerId(transport) });
      switchToTransport(transport, draft.clientToken ?? null, secureTokenKeyOf(draft));
      onConnected?.();
    },
    [onConnected, persistMetadata]
  );

  const connect = React.useCallback(
    async (input: MobileConnectInput) => {
      setError(null);
      beginBusy('connect');
      try {
        const candidates = buildCandidatesFromInput(input);
        if (candidates.length === 0) {
          setError('Enter a server URL.');
          return;
        }
        const saved = input.id
          ? connectionsRef.current.find((c) => c.id === input.id)
          : connectionsRef.current.find((c) =>
              candidateSetsMatch(c.candidates, candidates)
            );
        const label =
          input.label?.trim() ||
          saved?.label ||
          getConnectionLabel(connectionDisplayUrl({ candidates }));

        // Resolve a token: explicit input wins, otherwise read the saved one.
        const newToken = input.clientToken?.trim() || undefined;
        let token = newToken;
        if (!token && saved) {
          const savedToken = await readSavedToken({ ...saved, candidates });
          if (savedToken.status === 'failure') {
            setError('Could not read saved credentials. Please try again.');
            return;
          }
          if (savedToken.status === 'present') token = savedToken.token;
        }

        logConnect('connect:start', {
          candidates: candidates.map((c) => c.kind),
          hasToken: Boolean(token),
        });
        const result = await probeConnectionCandidates(candidates, token, {
          pinnedServerId: saved?.pinnedServerId,
        });
        logConnect('connect:probe', { status: result.status });

        if (result.status === 'unreachable') {
          setError(
            result.reason === 'wrong-server'
              ? 'That address belongs to a different server. Check the address or re-pair.'
              : UNREACHABLE
          );
          return;
        }
        if (result.status === 'needs-login') {
          persistMetadata({ id: saved?.id, label, candidates });
          setPendingConnection({
            id: saved?.id ?? createBrowserUuid(),
            label,
            candidates,
            pinnedServerId: saved?.pinnedServerId,
          });
          return;
        }

        // Persist a user-supplied token before switching so a cold restart
        // won't re-prompt.
        if (newToken) await writeSecureToken(secureTokenKeyOf({ candidates }), newToken);
        openConnection({ id: saved?.id, label, candidates, clientToken: token }, result.transport);
      } catch (error) {
        console.warn('[mobile-connect] connect threw', error);
        setError('That server URL is not valid.');
      } finally {
        endBusy('connect');
      }
    },
    [beginBusy, endBusy, openConnection, persistMetadata]
  );

  const redeemPairingConnection = React.useCallback(
    async (payload: PairingConnectionPayload) => {
      if (busyRef.current === 'pairing') return;
      setError(null);
      beginBusy('pairing');
      const candidates = pairingCandidatesToMobile(payload.candidates);
      // A pairing link for an already-saved address inherits its pin: the
      // fresh secret is never sent to a mismatched server.
      const savedForPin = connectionsRef.current.find((c) =>
        candidateSetsMatch(c.candidates, candidates)
      );
      let chosen: LiveTransport | null = null;
      let adopted = false;
      try {
        chosen = await establishLiveTransport(candidates, savedForPin?.pinnedServerId);
        if (!chosen) {
          setError(UNREACHABLE);
          return;
        }

        const response = await postJson(chosen, '/api/client-auth/pairing/redeem', {
          ...clientIdentity(),
          pairingId: payload.pairingId,
          secret: payload.secret,
          deviceName: 'PiChamber Mobile',
        });
        const answer = response?.ok
          ? ((await response.json().catch(() => null)) as {
              clientToken?: unknown;
              server?: { label?: unknown } | null;
            } | null)
          : null;
        const clientToken = readIssuedToken(answer);
        const stored =
          clientToken &&
          (!isCapacitorApp() ||
            (await writeSecureToken(secureTokenKeyOf({ candidates }), clientToken)));
        if (!stored) {
          setError(NEEDS_CREDENTIAL);
          return;
        }
        const serverLabel = answer?.server?.label;
        const label =
          payload.label ||
          (typeof serverLabel === 'string' && serverLabel) ||
          getConnectionLabel(connectionDisplayUrl({ candidates }));
        openConnection({ id: savedForPin?.id, label, candidates, clientToken }, chosen);
        adopted = true;
      } catch (error) {
        console.warn('[mobile-connect] pairing threw', error);
        setError(NEEDS_CREDENTIAL);
      } finally {
        if (!adopted) closeTransport(chosen);
        endBusy('pairing');
      }
    },
    [beginBusy, endBusy, openConnection]
  );

  const submitPassword = React.useCallback(
    async (password: string) => {
      if (!pendingConnection || !password.trim() || busyRef.current === 'password')
        return;
      setError(null);
      beginBusy('password');
      const attempt = ++passwordAttemptRef.current;
      const isGivenUp = () => passwordAttemptRef.current !== attempt;
      const { id, label, candidates, pinnedServerId } = pendingConnection;
      let chosen: LiveTransport | null = null;
      let adopted = false;
      try {
        chosen = await establishLiveTransport(candidates, pinnedServerId);
        if (isGivenUp()) return;
        if (!chosen) {
          setError(UNREACHABLE);
          return;
        }
        logConnect('password:start', { transport: chosen.kind });
        const response = await postJson(
          chosen,
          '/auth/session',
          { ...clientIdentity(), password, trustDevice: true, issueClientToken: true },
          'include'
        );
        if (isGivenUp()) return;
        logConnect('password:done', {
          ok: response?.ok === true,
          status: response?.status ?? null,
        });
        if (!response?.ok) {
          setError(WRONG_PASSWORD);
          return;
        }
        const clientToken = readIssuedToken((await response.json().catch(() => null)) as { clientToken?: unknown } | null) || undefined;
        if (isGivenUp()) return;
        logConnect('password:token', { issued: Boolean(clientToken) });

        // Without a token the login rides on its cookie, which only a browser
        // on the server's own address keeps.
        if (!clientToken && (chosen.kind === 'relay' || isCapacitorApp())) {
          setError(NEEDS_CREDENTIAL);
          return;
        }
        if (clientToken) await writeSecureToken(secureTokenKeyOf({ candidates }), clientToken);
        if (isGivenUp()) return;
        setPendingConnection(null);
        openConnection({ id, label, candidates, clientToken }, chosen);
        adopted = true;
      } catch (error) {
        if (isGivenUp()) return;
        console.warn('[mobile-connect] password threw', error);
        setError(WRONG_PASSWORD);
      } finally {
        if (!adopted) closeTransport(chosen);
        if (!isGivenUp()) endBusy('password');
      }
    },
    [beginBusy, endBusy, openConnection, pendingConnection]
  );

  const cancelPassword = React.useCallback(() => {
    passwordAttemptRef.current += 1;
    endBusy('password');
    setPendingConnection(null);
    setError(null);
  }, [endBusy]);

  const saveConnection = React.useCallback(
    async (input: MobileConnectInput): Promise<MobileSavedConnection | null> => {
      setError(null);
      let candidates = buildCandidatesFromInput(input);
      const existing = connectionsRef.current.find((connection) => connection.id === input.id);
      if (existing) {
        const typed = directCandidates({ candidates });
        const typedKeys = typed.map((c) => getConnectionStorageKey(c.url));
        const savedHttps = directCandidates(existing).filter(
          (c) => c.url.startsWith('https://') && !typedKeys.includes(getConnectionStorageKey(c.url))
        );
        const relay = relayCandidateOf(existing);
        candidates = [...typed, ...savedHttps, ...(relay ? [{ kind: 'relay' as const, relay }] : [])];
      }
      if (candidates.length === 0) {
        setError('Enter a server URL.');
        return null;
      }
      // A changed direct address is a different server: drop a pin that was
      // learned for the old address instead of enforcing it (or worse,
      // keeping it) against the new one.
      const keepsPin =
        existing && directAddressesKey(existing.candidates) === directAddressesKey(candidates);
      const clientToken = input.clientToken?.trim() || undefined;
      const label =
        input.label?.trim() ||
        getConnectionLabel(connectionDisplayUrl({ candidates }));
      const nextKey = secureTokenKeyOf({ candidates });
      if (clientToken) {
        await writeSecureToken(nextKey, clientToken);
      } else if (existing?.hasToken && isCapacitorApp() && secureTokenKeyOf(existing) !== nextKey) {
        const saved = await readSecureToken(secureTokenKeyOf(existing));
        if (saved.status === 'present') await writeSecureToken(nextKey, saved.token);
      }
      return (
        persistMetadata({
          id: input.id,
          label,
          candidates,
          clientToken,
          pinnedServerId: keepsPin ? undefined : null,
        }) ?? null
      );
    },
    [persistMetadata]
  );

  const removeConnection = React.useCallback(
    async (id: string): Promise<MobileSavedConnection | null> => {
      const removed =
        connectionsRef.current.find((connection) => connection.id === id) ??
        null;
      const next = await deleteMobileConnection(id);
      applyConnections(next);
      return removed;
    },
    [applyConnections]
  );

  return {
    connections,
    isBusy: busyOperation !== null,
    isPasswordBusy: busyOperation === 'password',
    error,
    pendingConnection,
    connect,
    redeemPairingConnection,
    submitPassword,
    cancelPassword,
    saveConnection,
    removeConnection,
    setError,
  };
};
