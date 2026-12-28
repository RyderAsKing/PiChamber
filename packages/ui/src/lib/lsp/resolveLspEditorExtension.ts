import type { Extension } from '@codemirror/state';

import { toast } from '@/components/ui/toast';
import { trustLspDirectory } from './api';
import { getLspConnection } from './connection';
import { pathToFileUri } from './fileUri';
import { getServerCatalog, refreshLspServerCatalog } from './serverCatalog';
import { matchLanguageServers } from './serverMatch';

type LspEditorExtensionHandle = {
  /** One plugin extension per matching server, in catalog order. */
  extension: Extension[];
  release: () => void;
};

const trustToastsShown = new Set<string>();
const errorToastsShown = new Set<string>();
const sandboxToastsShown = new Set<string>();

export const showErrorOnce = (key: string, message: string): void => {
  if (errorToastsShown.has(key)) return;
  errorToastsShown.add(key);
  toast.error(message, { id: `lsp-error-${key}` });
};

const joinServerNames = (names: string[]): string => {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
};

const showSandboxToastOnce = (directory: string, names: string[]): void => {
  const key = `${directory}\0${[...names].sort().join('\0')}`;
  if (sandboxToastsShown.has(key)) return;
  sandboxToastsShown.add(key);

  toast.warning('Language server blocked by project sandbox', {
    id: `lsp-sandbox-${directory}`,
    description: `${joinServerNames(names)} cannot be started in this project because the project is sandboxed.`,
  });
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
            refreshLspServerCatalog();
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
 * Testable core of the hook: resolve the installed servers that match a file,
 * acquire a connection for each allowed one, and return their plugin
 * extensions plus a release function. Resolves `null` when there is nothing
 * to attach (no installed match, untrusted folder, every match blocked by the
 * project sandbox, or the work was cancelled).
 */
export const resolveLspEditorExtension = async (
  options: { directory: string; filePath: string },
  signal: AbortSignal,
): Promise<LspEditorExtensionHandle | null> => {
  const catalog = await getServerCatalog(options.directory);
  if (signal.aborted) return null;

  const matches = matchLanguageServers(options.filePath, catalog.servers).filter(
    (match) => match.server.installed,
  );
  if (matches.length === 0) return null;

  if (!catalog.trusted) {
    showTrustToastOnce(options.directory);
    return null;
  }

  const blockedMatches = matches.filter((match) => match.server.blocked === true);
  const allowedMatches = matches.filter((match) => match.server.blocked !== true);
  if (blockedMatches.length > 0) {
    const names: string[] = [];
    for (const match of blockedMatches) {
      if (!names.includes(match.server.name)) names.push(match.server.name);
    }
    showSandboxToastOnce(options.directory, names);
  }
  if (allowedMatches.length === 0) return null;

  const fileUri = pathToFileUri(options.filePath);
  // Catalog order is the tie-break order: the first match gets the highest
  // priority, so it wins single-owner LSP features.
  const acquired: Array<{ extension: Extension; release: () => void }> = [];
  try {
    for (const [index, match] of allowedMatches.entries()) {
      const connection = getLspConnection(
        options.directory,
        match.server.id,
        match.server.initializationOptions,
      );
      const extension = connection.acquire(fileUri, match.languageId, {
        priority: allowedMatches.length - index,
      });
      acquired.push({ extension, release: () => connection.release() });
    }
  } catch (error) {
    for (const entry of acquired) entry.release();
    throw error;
  }

  let released = false;
  return {
    extension: acquired.map((entry) => entry.extension),
    release: () => {
      if (released) return;
      released = true;
      for (const entry of acquired) entry.release();
    },
  };
};
