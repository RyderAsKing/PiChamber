/**
 * Values kept for `ttlMs`, at most `maxEntries` of them: the one used longest
 * ago goes first. Callers that ask for the same missing key at once share one
 * load.
 */
export const createTtlCache = ({ ttlMs, maxEntries, now = () => Date.now() }) => {
  const entries = new Map();
  const inFlight = new Map();

  const store = (key, value) => {
    const fetchedAt = now();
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
      if (cached?.expiresAt > now()) {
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
