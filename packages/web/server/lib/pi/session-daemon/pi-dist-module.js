import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Modules of the installed Pi SDK that its package does not export, wherever
// the package manager put it. They are the instances the SDK and extensions
// use. The version is pinned; sdk-upgrade.test.js fails when one used here
// moves.

const importFile = (...path) => import(pathToFileURL(join(...path)).href);
const piDist = () => dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')));

/** A module of Pi, by its path under `dist`. */
export const importPiDistModule = (...path) => importFile(piDist(), ...path);

/** A module of pi-tui, which is Pi's dependency and not ours: its entry, or one beside it. */
export const importPiTuiModule = (file) => {
  const entry = createRequire(join(dirname(piDist()), 'package.json')).resolve('@earendil-works/pi-tui');
  return file ? importFile(dirname(entry), file) : importFile(entry);
};
