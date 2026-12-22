/** Bounded TTL caches with in-flight coalescing (§5.2). See DOCUMENTATION.md. */

export const createTtlCache = ({ ttlMs, maxEntries }) => {
  const entries = new Map();
  const inFlight = new Map();

  const store = (key, value) => {
    const fetchedAt = Date.now();
    const record = { value, fetchedAt, expiresAt: fetchedAt + ttlMs };
    entries.delete(key);
    entries.set(key, record);
    if (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    return record;
  };

  return {
    /** The last good record, even when expired. */
    peekStale: (key) => entries.get(key),
    set: store,
    invalidate(matches) {
      for (const key of [...entries.keys()]) {
        if (matches(key)) entries.delete(key);
      }
    },
    clear() {
      entries.clear();
      inFlight.clear();
    },
    /**
     * The cached record, or that of one `loader` run shared by concurrent
     * callers. Only resolved values are stored, never rejections.
     */
    async getOrLoad(key, loader) {
      const cached = entries.get(key);
      if (cached?.expiresAt > Date.now()) {
        entries.delete(key);
        entries.set(key, cached);
        return cached;
      }
      if (inFlight.has(key)) return inFlight.get(key);
      const task = Promise.resolve(loader()).then((value) => store(key, value));
      inFlight.set(key, task);
      try {
        return await task;
      } finally {
        if (inFlight.get(key) === task) inFlight.delete(key);
      }
    },
  };
};

const repoPrefix = (repo) => `${repo.host}/${repo.owner}/${repo.repo}:`.toLowerCase();

/**
 * Reads of one kind about repositories, kept per account. A key names the
 * number it is about as its own `:`-separated part.
 */
export const createRepoCache = ({ ttlMs, maxEntries = 300 }) => {
  const cache = createTtlCache({ ttlMs, maxEntries });
  return {
    /**
     * The loaded fields with their repository and age. When GitHub limits or
     * fails the read, the last good value is served marked `stale`; any other
     * error propagates so a failure never looks like an authoritative answer.
     */
    async read(credential, repo, key, loader) {
      const fullKey = `${credential.fingerprint}:${repoPrefix(repo)}${key}`;
      const answer = ({ value, fetchedAt }, stale) => ({ repo, ...value, fetchedAt, stale });
      try {
        return answer(await cache.getOrLoad(fullKey, loader));
      } catch (error) {
        const lastGood = ['failed', 'rate-limited'].includes(error?.kind) && cache.peekStale(fullKey);
        if (!lastGood) throw error;
        return answer(lastGood, true);
      }
    },
    /** Without an account, a repository or a number, that part matches everything. */
    invalidate(credential, repo, number) {
      cache.invalidate((key) => (!credential || key.startsWith(credential.fingerprint))
        && (!repo || key.includes(`:${repoPrefix(repo)}`))
        && (number == null || `${key}:`.includes(`:${number}:`)));
    },
  };
};
