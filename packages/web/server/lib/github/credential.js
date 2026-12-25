/** Per-operation credential pinning (§3.2). See DOCUMENTATION.md. */

import crypto from 'node:crypto';
import { createTtlCache } from '../ttl-cache.js';

const VIEWER_CACHE_TTL_MS = 10 * 60_000;

export const createCredentialStore = ({ ghCli, client }) => {
  const viewers = createTtlCache({ ttlMs: VIEWER_CACHE_TTL_MS, maxEntries: 100 });

  return {
    /** Reads the token once and runs `task` with `{ host, token, fingerprint }`. */
    async withPinnedCredential(repoHost, task) {
      const host = repoHost.toLowerCase();
      const token = await ghCli.getToken(host);
      const fingerprint = crypto.createHash('sha256').update(`${host}\0${token}`, 'utf8').digest('hex');
      return task({ host, token, fingerprint });
    },

    /** The signed-in login, or null when GitHub does not say. */
    async resolveViewer(credential) {
      const load = async () => {
        const user = await client.request({ credential, path: '/user', operation: 'viewer lookup' });
        if (typeof user?.login !== 'string' || !user.login) throw new Error('GitHub did not name the signed-in user.');
        return user.login;
      };
      return viewers.getOrLoad(credential.fingerprint, load).then(({ value }) => value, () => null);
    },

    forgetViewers: () => viewers.clear(),
  };
};
