import fs from 'fs';
import path from 'path';

import { resolvePiChamberDataDir } from '../../server/lib/pichamber-data-dir.js';

const inDataDir = (...segments) => path.join(resolvePiChamberDataDir(), ...segments);

/** The JSON object in a file, or null when there is none. */
function readJsonObject(filePath) {
  try {
    const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** This machine's settings. Older versions kept them in settings.json, which now holds only portable ones. */
function readLocalSettings() {
  const runtime = readJsonObject(inDataDir('runtime-state.json'));
  const settings = readJsonObject(inDataDir('settings.json'));
  return { ...(settings?.__pichamberSettingsScope === 'portable-v1' ? null : settings), ...runtime };
}

function readDesktopLocalPortFromSettings() {
  const port = readLocalSettings().desktopLocalPort;
  return Number.isFinite(port) && port > 0 && port <= 65535 ? port : null;
}

function readDesktopLocalClientTokenFromSettings() {
  const token = readLocalSettings().desktopLocalClientToken;
  return typeof token === 'string' ? token.trim() : '';
}

function getLogFilePath(port) {
  return inDataDir('logs', `pichamber-${port}.log`);
}

function getDaemonLogFilePath(profileKey) {
  if (typeof profileKey !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(profileKey)) return null;
  return inDataDir('logs', `pi-daemon-${profileKey}.log`);
}

const getTunnelProfilesFilePath = () => inDataDir('tunnel-profiles.json');
const getLegacyCloudflareManagedRemoteFilePath = () => inDataDir('cloudflare-managed-remote-tunnels.json');
const getTunnelCliStateFilePath = () => inDataDir('tunnel-cli-state.json');

function readLastManagedLocalConfigPath() {
  const configPath = readJsonObject(getTunnelCliStateFilePath())?.lastManagedLocalConfigPath;
  return typeof configPath === 'string' ? configPath.trim() : '';
}

function writeLastManagedLocalConfigPath(configPath) {
  const filePath = getTunnelCliStateFilePath();
  const next = { ...readJsonObject(filePath), lastManagedLocalConfigPath: configPath, updatedAt: Date.now() };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(next, null, 2), 'utf8');
}

function getRunDir() {
  const dir = inDataDir('run');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export {
  inDataDir,
  readJsonObject,
  readDesktopLocalPortFromSettings,
  readDesktopLocalClientTokenFromSettings,
  getLogFilePath,
  getDaemonLogFilePath,
  getTunnelProfilesFilePath,
  getLegacyCloudflareManagedRemoteFilePath,
  readLastManagedLocalConfigPath,
  writeLastManagedLocalConfigPath,
  getRunDir,
};
