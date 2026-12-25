// Desktop runtime state on disk: `runtime-state.json` in the PiChamber data root.

import log from 'electron-log/main.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { resolvePiChamberDataPath } from '@pi-chamber/web/server/lib/pichamber-data-dir.js';

const readRecord = (fileName) => {
  const filePath = resolvePiChamberDataPath(fileName);
  try {
    const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (error) {
    // Writes are atomic (tmp + rename), so a parse error is rare. Log it
    // loudly rather than hiding it behind the empty record.
    if (error?.code !== 'ENOENT') log.warn('[electron] failed to read JSON file', filePath, error);
    return {};
  }
};

export const readSettings = () => {
  const runtimeRoot = readRecord('runtime-state.json');
  const portableRoot = readRecord('settings.json');
  if (portableRoot.__pichamberSettingsScope === 'portable-v1') return runtimeRoot;
  // Before the server performs the one-time split, desktop startup still needs
  // the old local port and credentials. Runtime state wins if both exist.
  return { ...portableRoot, ...runtimeRoot };
};

const writeRuntimeState = async (data) => {
  const filePath = resolvePiChamberDataPath('runtime-state.json');
  const directory = path.dirname(filePath);
  const restrict = async (target, mode) => {
    if (process.platform !== 'win32') await fsp.chmod(target, mode);
  };
  await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
  await restrict(directory, 0o700);
  const temporaryPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await fsp.writeFile(temporaryPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  await restrict(temporaryPath, 0o600);
  await fsp.rename(temporaryPath, filePath);
};

// Serializes read-modify-write within this process.
let mutationChain = Promise.resolve();

/** Edit the settings in place; `mutator` receives the current record. */
export const mutateSettings = (mutator) => {
  const next = mutationChain.then(async () => {
    const settings = readSettings();
    mutator(settings);
    await writeRuntimeState(settings);
  });
  // Keep the chain alive even if one mutator throws.
  mutationChain = next.catch(() => {});
  return next;
};
