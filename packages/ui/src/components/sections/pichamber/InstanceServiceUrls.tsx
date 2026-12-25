import React from 'react';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { isDesktopShell } from '@/lib/desktop';
import { isCapacitorApp } from '@/lib/platform';
import { openExternalUrl } from '@/lib/url';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import { cn } from '@/lib/utils';

type InstanceService = {
  key: string;
  label: string;
  url: string;
};

const readHttpUrl = (value: unknown): string | null => {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
};

type JsonResult = { status: number; data: Record<string, unknown> | null };

const fetchJson = async (path: string, signal?: AbortSignal): Promise<JsonResult> => {
  const response = await runtimeFetch(path, { signal, headers: { Accept: 'application/json' } });
  if (!response.ok) return { status: response.status, data: null };
  const data: unknown = await response.json().catch(() => null);
  return { status: response.status, data: data && typeof data === 'object' ? data as Record<string, unknown> : null };
};

const isLoopbackUrl = (url: string): boolean => {
  const hostname = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return hostname === 'localhost' || /^127\.\d+\.\d+\.\d+$/.test(hostname) || hostname === '::1';
};

// The address this client uses. A browser page knows it exactly. The desktop
// shell and the phone app load their pages from elsewhere, so they take the
// address the server saw; on a phone a loopback one (from a proxy that
// rewrites Host) means nothing.
const resolveCurrentUrl = (serverReported: string | null): string | null => {
  if (isCapacitorApp()) return serverReported && !isLoopbackUrl(serverReported) ? serverReported : null;
  if (isDesktopShell() || typeof window === 'undefined') return serverReported;
  return readHttpUrl(window.location.origin) ?? serverReported;
};

// The configured public URL first, then the address this client uses, which
// behind a reverse proxy or a Docker port mapping is not the server's own
// port. Only a server without /api/system/addresses (404, older than the
// client) gets the old `localhost:<port>` entry from /api/system/info; any
// other failure hides the row.
const loadServices = async (signal?: AbortSignal): Promise<InstanceService[]> => {
  const addresses = await fetchJson('/api/system/addresses', signal);
  if (addresses.data) {
    const publicUrl = readHttpUrl(addresses.data.publicUrl);
    const currentUrl = resolveCurrentUrl(readHttpUrl(addresses.data.requestUrl));
    const services: InstanceService[] = [];
    if (publicUrl) services.push({ key: 'public', label: 'Public address', url: `${publicUrl}/` });
    if (currentUrl && currentUrl !== publicUrl) {
      services.push({ key: 'application', label: 'This address', url: `${currentUrl}/` });
    }
    return services;
  }
  if (addresses.status !== 404) return [];
  const info = await fetchJson('/api/system/info', signal);
  const port = typeof info.data?.port === 'number' && Number.isFinite(info.data.port) && info.data.port > 0 ? info.data.port : null;
  return port === null ? [] : [{ key: 'application', label: 'Application', url: `http://localhost:${port}/` }];
};

/**
 * Shows the active instance's addresses as labeled buttons that open the URL
 * in the browser: the configured public URL (PICHAMBER_PUBLIC_URL) and the
 * address this client is using. The server reports both, so each Git-worktree
 * instance is distinguishable in the UI without reading terminal output.
 *
 * The section stays hidden when the endpoints are unavailable, so a failed
 * fetch never renders stale or wrong URLs.
 */
export const InstanceServiceUrls: React.FC<{ className?: string }> = ({ className }) => {
  const [services, setServices] = React.useState<InstanceService[]>([]);

  React.useEffect(() => {
    let cancelled = false;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;

    loadServices(controller?.signal)
      .then((next) => {
        if (!cancelled) setServices(next);
      })
      .catch(() => {
        // Best-effort: a failed fetch keeps the section hidden instead of
        // showing data we cannot verify.
      });

    return () => {
      cancelled = true;
      controller?.abort();
    };
  }, []);

  if (services.length === 0) {
    return null;
  }

  return (
    <div className={cn('flex flex-wrap items-center gap-2', className)}>
      {services.map((service) => (
        <Button
          key={service.key}
          type="button"
          variant="outline"
          size="sm"
          title={service.label}
          aria-label={`${service.label}: ${service.url}`}
          className="max-w-full gap-1.5 px-2.5"
          onClick={() => {
            void openExternalUrl(service.url);
          }}
        >
          <Icon name="external-link" className="size-3.5 shrink-0" />
          <span className="max-w-64 truncate font-mono typography-micro">{service.url}</span>
        </Button>
      ))}
    </div>
  );
};
