import fs from 'node:fs';
import path from 'node:path';

import { writeFileAtomic } from '../fs/atomic-write.js';
import { checkTailscaleAuthGate, normalizeTailscaleConfig, validateTailscaleConfig } from './tailscale.js';

/** The JSON value in a file, or null when it holds none. */
export const readJson = async (file) => {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return null;
  }
};

export const writeJson = (file, value) => writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);

const configFile = (dataDir) => path.join(dataDir, 'tailscale-config.json');

export const loadTailscaleConfig = async (dataDir) => normalizeTailscaleConfig(await readJson(configFile(dataDir)));

export const saveTailscaleConfig = (dataDir, config) => writeJson(configFile(dataDir), config);

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

/**
 * The config with the changes in `patch`. Throws an error with a `code` for a
 * bad value, and for one that would open the server without a password.
 */
export const changeTailscaleConfig = (config, patch, protection) => {
  const errors = validateTailscaleConfig(patch);
  if (errors.length > 0) refuse('invalid_config', errors.join('; '));
  const next = { ...config, ...patch };
  const gate = checkTailscaleAuthGate({ mode: next.mode, ...protection });
  if (next.enabled && !gate.allowed) refuse(gate.code, gate.message);
  return next;
};

/** Changes the config of a server that is about to start, for `pichamber serve --tailscale`. */
export const persistTailscaleConfigForStartup = async ({ dataDir, patch, ...protection }) => {
  const config = changeTailscaleConfig(await loadTailscaleConfig(dataDir), patch, protection);
  await saveTailscaleConfig(dataDir, config);
  return config;
};
