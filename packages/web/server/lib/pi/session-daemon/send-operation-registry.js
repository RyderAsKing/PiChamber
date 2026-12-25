// Keeps a send from running twice. A client gives every prompt, steer and
// follow-up an `operationId`, which is claimed here before Pi is touched.
//
// - A repeat of the same send gets the first one's answer, and waits for it
//   while the first is still being accepted.
// - The same id with another payload is refused. The identity is the kind, the
//   session, the id and the stream epoch.
// - An accepted send's receipt is kept for `ttlMs`, at most `maxEntries` of
//   them. After that the id stays known as expired for a while, and is refused:
//   it may have run. The client has to use a new id.
// - A send that failed before Pi accepted it ran nothing, so its id is free.
//
// Nothing survives a restart. The epoch keeps a send meant for the previous
// daemon from being claimed by its successor.

const SEND_OPERATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const isValidSendOperationId = (value) => typeof value === 'string' && SEND_OPERATION_ID_PATTERN.test(value);
export const isValidStreamEpoch = (value) => typeof value === 'string' && value.length > 0 && value.length <= 128;

const keyOf = ({ kind, sessionId, operationId, streamEpoch }) => [kind, sessionId, operationId, streamEpoch].join('\u0000');

export const createSendOperationRegistry = ({
  streamEpoch,
  now = () => Date.now(),
  ttlMs = 10 * 60 * 1_000,
  maxEntries = 1_024,
  maxPending = 256,
}) => {
  /** Claims being accepted: `{ fingerprint, settled }`. Never dropped, or a repeat could run the send again. */
  const pending = new Map();
  /** Accepted sends, oldest first: `{ fingerprint, receipt, expiresAt }`. */
  const accepted = new Map();
  /** Ids whose receipt is gone, oldest first. Past `maxEntries` they become unknown. */
  const expired = new Set();

  const expireOldest = () => {
    const [key] = accepted.keys();
    accepted.delete(key);
    expired.add(key);
    if (expired.size > maxEntries) expired.delete(expired.values().next().value);
  };
  const expireDue = () => {
    const time = now();
    for (const { expiresAt } of [...accepted.values()]) {
      if (time < expiresAt) return;
      expireOldest();
    }
  };

  return {
    /**
     * Claim a send. `new` comes with the `entry` its owner must settle, once,
     * with `{ accepted: true, receipt }` or `{ accepted: false, error }`.
     * `pending` comes with the promise of that settlement.
     */
    claim({ fingerprint, ...identity }) {
      if (identity.streamEpoch !== streamEpoch) return { outcome: 'stale' };
      const key = keyOf(identity);
      expireDue();
      const existing = accepted.get(key) ?? pending.get(key);
      if (existing) {
        if (existing.fingerprint !== fingerprint) return { outcome: 'mismatch' };
        return existing.settled ? { outcome: 'pending', settled: existing.settled } : { outcome: 'accepted', receipt: existing.receipt };
      }
      if (expired.has(key)) return { outcome: 'expired' };
      if (pending.size >= maxPending) return { outcome: 'overloaded' };
      const { promise: settled, resolve, reject } = Promise.withResolvers();
      // Usually nobody else waits for it.
      settled.catch(() => {});
      pending.set(key, { fingerprint, settled });
      const settle = (result) => {
        if (!pending.delete(key)) return;
        if (!result.accepted) {
          reject(result.error);
          return;
        }
        accepted.set(key, { fingerprint, receipt: result.receipt, expiresAt: now() + ttlMs });
        if (accepted.size > maxEntries) expireOldest();
        resolve(result);
      };
      return { outcome: 'new', entry: { settle } };
    },
    /** What is known of a send: `accepted` with its receipt, `pending`, `expired`, or `unknown`. */
    query(identity) {
      const key = keyOf(identity);
      expireDue();
      if (accepted.has(key)) return { status: 'accepted', receipt: accepted.get(key).receipt };
      if (pending.has(key)) return { status: 'pending' };
      return { status: expired.has(key) ? 'expired' : 'unknown' };
    },
  };
};
