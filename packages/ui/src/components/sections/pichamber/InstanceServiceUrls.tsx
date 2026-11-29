import React from 'react';
import { runtimeFetch } from '@/lib/runtime-fetch';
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

const fetchJson = async (path: string, signal?: AbortSignal): Promise<Record<string, unknown> | null> => {
  const response = await runtimeFetch(path, { signal, headers: { Accept: 'application/json' } });
  if (!response.ok) return null;
  const data: unknown = await response.json().catch(() => null);
  return data && typeof data === 'object' ? data as Record<string, unknown> : null;
};

// The configured public URL first, then the address this client reached the
// server at, which behind a reverse proxy or a Docker port mapping is not the
// server's own port. A server without /api/system/addresses (older than the
// client) gets the old `localhost:<port>` entry from /api/system/info.
const loadServices = async (signal?: AbortSignal): Promise<InstanceService[]> => {
  const addresses = await fetchJson('/api/system/addresses', signal);
  if (addresses) {
    const publicUrl = readHttpUrl(addresses.publicUrl);
    const requestUrl = readHttpUrl(addresses.requestUrl);
    const services: InstanceService[] = [];
    if (publicUrl) services.push({ key: 'public', label: 'Public address', url: `${publicUrl}/` });
    if (requestUrl && requestUrl !== publicUrl) {
      services.push({ key: 'application', label: 'This address', url: `${requestUrl}/` });
    }
    return services;
  }
  const info = await fetchJson('/api/system/info', signal);
  const port = typeof info?.port === 'number' && Number.isFinite(info.port) && info.port > 0 ? info.port : null;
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
