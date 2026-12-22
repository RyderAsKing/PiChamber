const POLL_INTERVAL_MS = 15_000;
const MAX_PER_PRINCIPAL = 50;
const MAX_TOTAL = 1000;
const MAX_REMEMBERED_REVOKED = 2000;
const CLIENT_PREFIX = 'client:';

/**
 * The live connections (event streams and WebSockets) of every signed-in
 * principal, closed as soon as their credential is revoked.
 *
 * A revocation in this process closes them inside the call. The credential
 * store has other writers (the `pichamber connect-url` CLI) that cannot call
 * in here, so `listRevokedClientIds` is also polled. A failed poll changes
 * nothing: connections already open stay until a later poll succeeds, while
 * new ones are checked against the store when they authenticate.
 *
 * Checking a credential is asynchronous, so it can be revoked between the
 * check and the registration. Revoked ids are therefore remembered, and a
 * global sign-out advances the generation. Callers read `getGeneration()`
 * before their first await and pass it back; a stale one is refused.
 */
export const createRevocationCoordinator = ({
  listRevokedClientIds,
  pollIntervalMs = POLL_INTERVAL_MS,
  maxPerPrincipal = MAX_PER_PRINCIPAL,
  maxTotal = MAX_TOTAL,
  maxRevoked = MAX_REMEMBERED_REVOKED,
}) => {
  const connections = new Set();
  const revokedClientIds = new Set();
  let generation = 0;
  let pollTimer = null;
  let polling = false;
  let disposed = false;

  const closeQuietly = (close, reason) => {
    // One failing close must not leave the remaining connections open.
    try { close(reason); } catch { /* the transport is already gone */ }
  };

  /** Closes the matching connections and answers how many there were. */
  const closeWhere = (matches, reason) => {
    const closing = [...connections].filter(matches);
    for (const connection of closing) {
      connections.delete(connection);
      closeQuietly(connection.close, reason);
    }
    return closing.length;
  };

  const countPrincipal = (principal) => [...connections].filter((connection) => connection.principal === principal).length;

  const clientRevoked = (clientId) => {
    revokedClientIds.add(clientId);
    if (revokedClientIds.size > maxRevoked) revokedClientIds.delete(revokedClientIds.values().next().value);
    const principal = `${CLIENT_PREFIX}${clientId}`;
    return closeWhere((connection) => connection.principal === principal, 'credential-revoked');
  };

  const refusalOf = (principal, knownGeneration) => {
    if (disposed) return 'shutdown';
    if (knownGeneration !== generation) return 'global-invalidation';
    if (principal.startsWith(CLIENT_PREFIX) && revokedClientIds.has(principal.slice(CLIENT_PREFIX.length))) return 'credential-revoked';
    if (connections.size >= maxTotal || countPrincipal(principal) >= maxPerPrincipal) return 'over-limit';
    return null;
  };

  const poll = async () => {
    if (polling) return;
    polling = true;
    try {
      for (const clientId of await listRevokedClientIds()) clientRevoked(clientId);
    } catch {
      // The next poll retries; see above.
    } finally {
      polling = false;
    }
  };

  return {
    clientRevoked,
    getGeneration: () => generation,
    countPrincipal,
    /** Closes every connection and refuses those whose check began before this. */
    revokeAllLive: () => {
      generation += 1;
      return closeWhere(() => true, 'global-invalidation');
    },
    /**
     * Registers an authenticated connection. `close(reason)` must end it at
     * once. A refused connection is closed here and comes back with
     * `active: false`. `end()` forgets one that ended by itself.
     */
    trackLiveConnection: ({ principal, close, generation: knownGeneration }) => {
      const refusal = refusalOf(principal, knownGeneration);
      if (refusal) {
        closeQuietly(close, refusal);
        return { active: false, end: () => {} };
      }
      const connection = { principal, close };
      connections.add(connection);
      return { active: true, end: () => { connections.delete(connection); } };
    },
    start: () => {
      pollTimer ??= setInterval(poll, pollIntervalMs).unref();
    },
    dispose: () => {
      disposed = true;
      clearInterval(pollTimer);
      closeWhere(() => true, 'shutdown');
    },
  };
};
