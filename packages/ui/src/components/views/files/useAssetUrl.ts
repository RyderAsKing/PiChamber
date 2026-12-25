import React from 'react';

import { acquireRuntimeUrlAuthToken, refreshRuntimeUrlAuthToken, subscribeRuntimeUrlAuthToken } from '@/lib/runtime-auth';
import { getRuntimeApiBaseUrl } from '@/lib/runtime-switch';
import { getRuntimeUrlResolver } from '@/lib/runtime-url';
import { errorMessage } from '@/lib/errorMessage';

/**
 * A server file as an address an `<img>` or `<iframe>` can load. Those cannot
 * sign in, so the address carries a short-lived pass. It stays the same when a
 * new pass comes: another address would load a PDF again, from its first page.
 */
export function useAssetUrl(path: string, query: Record<string, string | undefined> = {}) {
  const [asset, setAsset] = React.useState<{ url?: string; error?: string }>({});
  const request = JSON.stringify([path, query]);

  React.useEffect(() => {
    let waiting = true;
    const server = getRuntimeApiBaseUrl();
    const release = acquireRuntimeUrlAuthToken(server);
    const stop = () => {
      waiting = false;
      release();
      unsubscribe();
    };
    const show = () => {
      if (!waiting) return;
      stop();
      setAsset({ url: getRuntimeUrlResolver().authenticatedAsset(...JSON.parse(request) as [string, typeof query]) });
    };
    // A pass that could not be had is asked for again, so the file may still come.
    const unsubscribe = subscribeRuntimeUrlAuthToken(show);
    refreshRuntimeUrlAuthToken(server).then(show, (error: unknown) => {
      if (waiting) setAsset({ error: errorMessage(error, 'Failed to read file') });
    });
    return stop;
  }, [request]);

  return asset;
}
