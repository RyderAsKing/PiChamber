import React from 'react';

import { errorMessage } from '@/lib/errorMessage';
import { getPreviewTargetRecoveryAction } from '@/lib/preview/proxy-response';
import { getCachedProxyTarget, previewProxyTargetCache } from '@/lib/preview/screenshot-capture';
import { refreshRuntimeUrlAuthToken } from '@/lib/runtime-auth';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeApiBaseUrl } from '@/lib/runtime-switch';
import { getRuntimeUrlResolver } from '@/lib/runtime-url';

import { isLoopbackBrowserUrl } from './browserRoute';

type ProxyTarget = { proxyBasePath: string; previewToken: string; expiresAt: number };

type ProxyState =
  | { status: 'connecting' | 'starting' | 'unreachable' }
  | { status: 'ready'; src: string; basePath: string }
  | { status: 'error'; message: string };

const CONNECTING: ProxyState = { status: 'connecting' };
// Dev servers can take a moment to bind; until then a refused one is "starting".
const STARTUP_GRACE_MS = 15_000;
const UNREACHABLE_RETRY_MS = 5000;

const errorOf = async (response: Response): Promise<string> => {
  const body = await response.json().catch(() => ({})) as { error?: unknown };
  return typeof body.error === 'string' ? body.error : `HTTP ${response.status}`;
};

const registerTarget = async (url: string, cacheKey: string): Promise<ProxyTarget> => {
  const cached = getCachedProxyTarget(cacheKey);
  if (cached?.previewToken) return { ...cached, previewToken: cached.previewToken };
  previewProxyTargetCache.delete(cacheKey);
  const response = await runtimeFetch('/api/preview/targets', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ url }),
  });
  if (!response.ok) throw new Error(await errorOf(response));
  const target = await response.json() as Partial<ProxyTarget>;
  if (!target.proxyBasePath || !target.previewToken) throw new Error('The server did not answer with a preview address.');
  const registered = { proxyBasePath: target.proxyBasePath, previewToken: target.previewToken, expiresAt: target.expiresAt ?? 0 };
  previewProxyTargetCache.set(cacheKey, registered);
  return registered;
};

const proxiedUrl = (url: string, target: ProxyTarget, load: number): string => {
  const { pathname, searchParams, hash } = new URL(url);
  searchParams.delete('oc_url_token');
  searchParams.delete('oc_client_token');
  searchParams.set('ocPreview', String(load));
  searchParams.set('oc_preview_token', target.previewToken);
  return getRuntimeUrlResolver().authenticatedAsset(`${target.proxyBasePath}${pathname}?${searchParams}${hash}`);
};

/**
 * The address the preview frame loads for a dev server on the PiChamber
 * server, through its proxy. A frame does not tell its parent the HTTP status,
 * so the address is tried first: until the dev server answers, the pane shows
 * that instead of the proxy's raw error. `url` is null for other addresses.
 */
export const usePreviewProxy = (url: string | null): { state: ProxyState; reload: () => void } => {
  const [state, setState] = React.useState<ProxyState>(CONNECTING);
  const [attempt, reload] = React.useReducer((count: number) => count + 1, 0);
  const loadsRef = React.useRef(0);
  const server = getRuntimeApiBaseUrl();

  // Only another address or server starts over; a reload keeps the page until the next one is ready.
  React.useEffect(() => setState(CONNECTING), [server, url]);

  React.useEffect(() => {
    if (!url) return;
    const stopped = new AbortController();
    const show = (next: ProxyState) => { if (!stopped.signal.aborted) setState(next); };
    const wait = (ms: number) => new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      stopped.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); });
    });

    const connect = async () => {
      const cacheKey = `${server || 'same-origin'}|${url}`;
      const startedAt = Date.now();
      let registeredAgain = false;
      for (let refusals = 0; !stopped.signal.aborted;) {
        const target = await registerTarget(url, cacheKey);
        await refreshRuntimeUrlAuthToken(server);
        loadsRef.current += 1;
        const src = proxiedUrl(url, target, loadsRef.current);
        const response = await runtimeFetch(src, {
          credentials: 'include',
          cache: 'no-store',
          redirect: 'manual',
          signal: stopped.signal,
        }).catch(() => null);
        if (stopped.signal.aborted) return;
        if (response) {
          const recovery = getPreviewTargetRecoveryAction(response.headers, registeredAgain);
          if (recovery !== 'none') {
            previewProxyTargetCache.delete(cacheKey);
            if (recovery === 'stop-retrying') throw new Error(await errorOf(response));
            registeredAgain = true;
            show(CONNECTING);
            continue;
          }
          // The body is not needed; the frame loads the page itself.
          void response.body?.cancel().catch(() => {});
          // The proxy answers 502 when it cannot reach the dev server. Anything
          // else, a 404 included, came from the dev server.
          if (response.status !== 502) return show({ status: 'ready', src, basePath: target.proxyBasePath });
        }
        refusals += 1;
        const starting = response !== null && Date.now() - startedAt < STARTUP_GRACE_MS;
        show({ status: starting ? 'starting' : 'unreachable' });
        await wait(starting ? Math.min(2000, 250 * 2 ** Math.min(4, refusals)) : UNREACHABLE_RETRY_MS);
      }
    };
    connect().catch((error: unknown) => show({ status: 'error', message: errorMessage(error) }));
    return () => stopped.abort();
  }, [attempt, server, url]);

  return { state, reload };
};

/** The address as a dev server on the PiChamber server, or null for one elsewhere. */
export const proxiedDevServer = (url: URL | null): string | null => {
  if (!url || !isLoopbackBrowserUrl(url.href)) return null;
  const address = new URL(url);
  if (address.hostname === '0.0.0.0') address.hostname = '127.0.0.1';
  return address.href;
};
