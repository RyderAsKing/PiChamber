import React from 'react';

import { acquireRuntimeUrlAuthToken, refreshRuntimeUrlAuthToken, subscribeRuntimeUrlAuthToken } from '@/lib/runtime-auth';
import { getRuntimeApiBaseUrl } from '@/lib/runtime-switch';
import { getRuntimeUrlResolver } from '@/lib/runtime-url';
import { errorMessage } from '@/lib/errorMessage';

/**
 * A server file as an address an `<img>` or `<iframe>` can load. Those cannot
 * sign in, so the address carries a short-lived pass and changes with it.
 */
export function useAssetUrl(path: string, query: Record<string, string | undefined> = {}) {
  const [asset, setAsset] = React.useState<{ url?: string; error?: string }>({});
  const request = JSON.stringify([path, query]);

  React.useEffect(() => {
    let current = true;
    const show = () => {
      if (current) setAsset({ url: getRuntimeUrlResolver().authenticatedAsset(...JSON.parse(request) as [string, typeof query]) });
    };
    const server = getRuntimeApiBaseUrl();
    const release = acquireRuntimeUrlAuthToken(server);
    const unsubscribe = subscribeRuntimeUrlAuthToken(show);
    refreshRuntimeUrlAuthToken(server).then(show, (error: unknown) => {
      if (current) setAsset({ error: errorMessage(error, 'Failed to read file') });
    });
    return () => {
      current = false;
      release();
      unsubscribe();
    };
  }, [request]);

  return asset;
}
