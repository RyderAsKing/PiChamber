/** GitHub reads kept per repository (§5.2). See DOCUMENTATION.md. */

import { createTtlCache } from '../ttl-cache.js';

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
