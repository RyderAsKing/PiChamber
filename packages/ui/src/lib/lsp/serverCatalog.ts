import { fetchLspServers } from './api';
import { resetLspConnections } from './connection';
import type { LspServersResponse } from './types';

// Server catalogs are runtime-scoped and change rarely, so cache one request
// per directory. A runtime switch clears the cache alongside the connections.
const catalogCache = new Map<string, Promise<LspServersResponse>>();
const catalogListeners = new Set<() => void>();

const notifyCatalogChanged = (): void => {
  for (const listener of catalogListeners) listener();
};

export const clearLspServerCatalogCache = (): void => {
  catalogCache.clear();
};

export const subscribeLspServerCatalog = (listener: () => void): (() => void) => {
  catalogListeners.add(listener);
  return () => {
    catalogListeners.delete(listener);
  };
};

/** Drop cached catalogs and let open editors re-resolve them. */
export const refreshLspServerCatalog = (): void => {
  clearLspServerCatalogCache();
  notifyCatalogChanged();
};

export const getServerCatalog = (directory: string): Promise<LspServersResponse> => {
  const cached = catalogCache.get(directory);
  if (cached) return cached;

  const request = fetchLspServers(directory).catch((error: unknown) => {
    // Never cache a failure: the next editor open retries.
    catalogCache.delete(directory);
    throw error;
  });
  catalogCache.set(directory, request);
  return request;
};

/**
 * Run a settings save request and, only when it succeeds, invalidate session
 * state: clear the cached catalogs, drop live connections, then let open
 * editors re-resolve. A rejected request propagates unchanged and invalidates
 * nothing.
 */
export const saveLspSettings = async <T>(request: () => Promise<T>): Promise<T> => {
  const result = await request();
  clearLspServerCatalogCache();
  resetLspConnections();
  notifyCatalogChanged();
  return result;
};
