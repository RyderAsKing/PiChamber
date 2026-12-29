import { create } from 'zustand';

import { piClient } from '@/lib/pi/client';
import type {
  PiMarketplaceFeaturedResponse,
  PiMarketplacePackage,
  PiMarketplacePackageDetail,
} from '@/lib/pi/protocol';
import { createServerCache, EMPTY_ENTRY, type CacheEntry } from './serverCache';

/**
 * The marketplace as the server answers it: featured packages, search pages
 * per query, package pages, and latest versions for update checks. The
 * server caches npm too; this store only avoids asking it again while a view
 * is open. A runtime switch clears it (`apps/runtimeEndpointReset.ts`).
 */

const isMarketplaceOfflineError = (error: unknown): boolean => (
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'MARKETPLACE_OFFLINE'
);

interface MarketplaceLoad<T> extends CacheEntry {
  data: T | null;
  offline?: boolean;
}

interface MarketplaceSearchEntry extends CacheEntry {
  packages: PiMarketplacePackage[];
  total?: number;
  nextFrom: number | null;
  offline?: boolean;
  /** A further page is loading; `status` stays `ready`. */
  loadingMore: boolean;
  /** The last page failed to load; the pages before it stay. */
  moreFailed: boolean;
}

interface MarketplaceStore {
  featured: MarketplaceLoad<PiMarketplaceFeaturedResponse>;
  searches: Record<string, MarketplaceSearchEntry>;
  details: Record<string, MarketplaceLoad<PiMarketplacePackageDetail>>;
  /** Latest version per npm name, from any answer that carried one. */
  latest: Record<string, string>;
  loadFeatured: (options?: { force?: boolean }) => Promise<void>;
  /** The first page for this query, or the next one with `more`. */
  search: (query: string, pichamberOnly: boolean, options?: { more?: boolean; force?: boolean }) => Promise<void>;
  loadDetail: (name: string, options?: { force?: boolean }) => Promise<void>;
  /** Ask for the latest versions of these names, skipping ones already known. */
  loadVersions: (names: string[]) => Promise<void>;
  resetForRuntimeSwitch: () => void;
}

const FRESH_MS = 5 * 60 * 1000;
/** The server takes at most this many names a request. */
const VERSIONS_PER_REQUEST = 50;

export const searchKey = (query: string, pichamberOnly: boolean): string => (
  `${pichamberOnly ? '1' : '0'}\n${query.trim().replace(/\s+/g, ' ').toLowerCase()}`
);

const EMPTY_LOAD = { ...EMPTY_ENTRY, data: null };
const EMPTY_SEARCH: MarketplaceSearchEntry = { ...EMPTY_ENTRY, packages: [], nextFrom: null, loadingMore: false, moreFailed: false };

const cache = createServerCache();
const versionsAsked = new Set<string>();

export const useMarketplaceStore = create<MarketplaceStore>()((set, get) => {
  const noteVersions = (packages: PiMarketplacePackage[]) => set((state) => ({
    latest: { ...state.latest, ...Object.fromEntries(packages.flatMap((pkg) => (pkg.version ? [[pkg.name, pkg.version]] : []))) },
  }));

  const putSearch = (key: string, entry: MarketplaceSearchEntry) => (
    set((state) => ({ searches: { ...state.searches, [key]: entry } }))
  );

  const loadMore = (key: string, query: string, pichamberOnly: boolean): Promise<void> => {
    const from = get().searches[key]?.nextFrom ?? null;
    if (from === null || get().searches[key].status !== 'ready') return Promise.resolve();
    return cache.once(`more\n${key}`, async ({ runtimeKey, isCurrent }) => {
      const now = () => get().searches[key];
      putSearch(key, { ...now(), loadingMore: true, moreFailed: false });
      try {
        const page = await piClient.searchMarketplace({ query, from, pichamberOnly }, { runtimeKey });
        if (!isCurrent()) return;
        const seen = new Set(now().packages.map((pkg) => pkg.name));
        putSearch(key, {
          ...now(),
          packages: [...now().packages, ...page.packages.filter((pkg) => !seen.has(pkg.name))],
          total: page.total,
          nextFrom: page.nextFrom,
          offline: false,
          loadingMore: false,
        });
        noteVersions(page.packages);
      } catch (error) {
        if (isCurrent()) {
          putSearch(key, { ...now(), loadingMore: false, moreFailed: true, offline: isMarketplaceOfflineError(error) });
        }
      }
    });
  };

  return {
    featured: EMPTY_LOAD,
    searches: {},
    details: {},
    latest: {},

    loadFeatured: (options) => cache.load<MarketplaceLoad<PiMarketplaceFeaturedResponse>, PiMarketplaceFeaturedResponse>({
      key: 'featured',
      force: options?.force,
      maxAgeMs: FRESH_MS,
      empty: EMPTY_LOAD,
      get: () => get().featured,
      put: (featured) => set({ featured }),
      read: (runtimeKey) => piClient.getMarketplaceFeatured({ runtimeKey }),
      merge: (data) => {
        noteVersions(data.packages);
        return { data, offline: data.offline === true };
      },
      onError: (error) => ({ offline: isMarketplaceOfflineError(error) }),
    }),

    search: (query, pichamberOnly, options) => {
      const key = searchKey(query, pichamberOnly);
      if (options?.more) return loadMore(key, query.trim(), pichamberOnly);
      return cache.load<MarketplaceSearchEntry, Awaited<ReturnType<typeof piClient.searchMarketplace>>>({
        key: `search\n${key}`,
        force: options?.force,
        maxAgeMs: FRESH_MS,
        empty: EMPTY_SEARCH,
        get: () => get().searches[key],
        put: (entry) => putSearch(key, entry),
        read: (runtimeKey) => piClient.searchMarketplace({ query: query.trim(), from: 0, pichamberOnly }, { runtimeKey }),
        merge: (page) => {
          noteVersions(page.packages);
          return { packages: page.packages, total: page.total, nextFrom: page.nextFrom, offline: false, moreFailed: false };
        },
        onError: (error) => ({ offline: isMarketplaceOfflineError(error) }),
      });
    },

    loadDetail: (name, options) => cache.load<MarketplaceLoad<PiMarketplacePackageDetail>, PiMarketplacePackageDetail>({
      key: `detail\n${name}`,
      force: options?.force,
      maxAgeMs: FRESH_MS,
      empty: EMPTY_LOAD,
      get: () => get().details[name],
      put: (entry) => set((state) => ({ details: { ...state.details, [name]: entry } })),
      read: (runtimeKey) => piClient.getMarketplacePackage(name, { runtimeKey }),
      merge: (data) => {
        noteVersions([data]);
        return { data, offline: false };
      },
      onError: (error) => ({ offline: isMarketplaceOfflineError(error) }),
    }),

    loadVersions: async (names) => {
      const wanted = [...new Set(names)].filter((name) => !versionsAsked.has(name));
      for (const name of wanted) versionsAsked.add(name);
      const { runtimeKey, isCurrent } = cache.run();
      try {
        for (let index = 0; index < wanted.length; index += VERSIONS_PER_REQUEST) {
          const { versions } = await piClient.getMarketplaceVersions(wanted.slice(index, index + VERSIONS_PER_REQUEST), { runtimeKey });
          if (!isCurrent()) return;
          set((state) => ({ latest: { ...state.latest, ...versions } }));
        }
      } catch (error) {
        // Offline stays cached until runtime switch; transient failures retry next time.
        if (isCurrent() && !isMarketplaceOfflineError(error)) {
          for (const name of wanted) versionsAsked.delete(name);
        }
      }
    },

    resetForRuntimeSwitch: () => {
      cache.reset();
      versionsAsked.clear();
      set({ featured: EMPTY_LOAD, searches: {}, details: {}, latest: {} });
    },
  };
});
