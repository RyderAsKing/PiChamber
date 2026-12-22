import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Import a module of the installed Pi SDK that its package does not export,
 * by its path under `dist`, wherever the package manager put the SDK. The
 * version is pinned; sdk-upgrade.test.js fails when a module used here moves.
 */
export const importPiDistModule = (...path) => {
  const entry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
  return import(pathToFileURL(join(dirname(entry), ...path)).href);
};
