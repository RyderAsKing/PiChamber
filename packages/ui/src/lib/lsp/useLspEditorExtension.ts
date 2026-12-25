import React from 'react';
import type { Extension } from '@codemirror/state';

import { toast } from '@/components/ui/toast';
import { fetchLspServers, trustLspDirectory } from './api';
import { getLspConnection } from './connection';
import { pathToFileUri } from './fileUri';
import { matchLanguageServer } from './serverMatch';
import type { LspServersResponse } from './types';

export type LspEditorExtensionOptions = {
  directory: string | null;
  filePath: string | null;
  active: boolean;
};

export type LspEditorExtensionHandle = {
  extension: Extension;
  release: () => void;
};

// Server catalogs are runtime-scoped and change rarely, so cache one request
// per directory. A runtime switch clears the cache alongside the connections.
const catalogCache = new Map<string, Promise<LspServersResponse>>();
const catalogListeners = new Set<() => void>();
const trustToastsShown = new Set<string>();
const errorToastsShown = new Set<string>();

const notifyCatalogChanged = (): void => {
  for (const listener of catalogListeners) listener();
};

export const clearLspServerCatalogCache = (): void => {
  catalogCache.clear();
};

const getServerCatalog = (directory: string): Promise<LspServersResponse> => {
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

const showErrorOnce = (key: string, message: string): void => {
  if (errorToastsShown.has(key)) return;
  errorToastsShown.add(key);
  toast.error(message, { id: `lsp-error-${key}` });
};

const showTrustToastOnce = (directory: string): void => {
  if (trustToastsShown.has(directory)) return;
  trustToastsShown.add(directory);

  toast.warning('Language server needs folder trust', {
    id: `lsp-trust-${directory}`,
    description: `Allow language servers to run for ${directory}?`,
    action: {
      label: 'Allow',
      onClick: () => {
        void trustLspDirectory(directory)
          .then(() => {
            trustToastsShown.delete(directory);
            clearLspServerCatalogCache();
            notifyCatalogChanged();
          })
          .catch((error: unknown) => {
            trustToastsShown.delete(directory);
            showErrorOnce(
              `${directory}:trust`,
              error instanceof Error ? error.message : 'Could not trust this folder',
            );
          });
      },
    },
  });
};

/**
 * Testable core of the hook: resolve the matching server for a file, acquire
 * its connection, and return the plugin extension plus its release function.
 * Resolves `null` when there is nothing to attach (no server, untrusted folder,
 * or the work was cancelled).
 */
export const resolveLspEditorExtension = async (
  options: { directory: string; filePath: string },
  signal: AbortSignal,
): Promise<LspEditorExtensionHandle | null> => {
  const catalog = await getServerCatalog(options.directory);
  if (signal.aborted) return null;

  const match = matchLanguageServer(options.filePath, catalog.servers);
  if (!match || !match.server.installed) return null;

  if (!catalog.trusted) {
    showTrustToastOnce(options.directory);
    return null;
  }

  const connection = getLspConnection(
    options.directory,
    match.server.id,
    match.server.initializationOptions,
  );
  const extension = connection.acquire(pathToFileUri(options.filePath), match.languageId);
  return { extension, release: () => connection.release() };
};

/**
 * Attach the LSP plugin for the active file while it is being edited. Returns
 * `null` until a trusted directory with a matching installed server exists.
 */
export const useLspEditorExtension = ({ directory, filePath, active }: LspEditorExtensionOptions): Extension | null => {
  const [extension, setExtension] = React.useState<Extension | null>(null);
  const releaseRef = React.useRef<(() => void) | null>(null);
  const [catalogRevision, setCatalogRevision] = React.useState(0);

  React.useEffect(() => {
    const listener = () => setCatalogRevision((revision) => revision + 1);
    catalogListeners.add(listener);
    return () => {
      catalogListeners.delete(listener);
    };
  }, []);

  React.useEffect(() => {
    const releaseCurrent = (): void => {
      const release = releaseRef.current;
      releaseRef.current = null;
      release?.();
    };

    releaseCurrent();
    setExtension(null);
    if (!active || !directory || !filePath) return;

    const controller = new AbortController();
    let cancelled = false;

    void resolveLspEditorExtension({ directory, filePath }, controller.signal)
      .then((handle) => {
        if (!handle) return;
        if (cancelled || controller.signal.aborted) {
          // The effect was cleaned up while acquiring: never leak the acquire.
          handle.release();
          return;
        }
        releaseRef.current = handle.release;
        setExtension(handle.extension);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        showErrorOnce(
          `${directory}:load`,
          error instanceof Error ? error.message : 'Could not start the language server',
        );
      });

    return () => {
      cancelled = true;
      controller.abort();
      releaseCurrent();
    };
  }, [active, directory, filePath, catalogRevision]);

  return extension;
};
