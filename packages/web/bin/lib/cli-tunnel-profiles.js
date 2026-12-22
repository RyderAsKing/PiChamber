import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  getTunnelProfilesFilePath,
  getLegacyCloudflareManagedRemoteFilePath,
} from './cli-paths.js';

const TUNNEL_PROFILES_VERSION = 1;
const MAX_TOKEN_FILE_BYTES = 8 * 1024;

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function lowerTrimmed(value) {
  return trimmed(value).toLowerCase();
}

function suggestProfileNameFromHostname(hostname) {
  const normalizedHost = trimmed(hostname);
  if (!normalizedHost) return 'prod-main';
  const firstLabel = normalizedHost.split('.')[0] || normalizedHost;
  const sanitized = firstLabel.replace(/[^a-zA-Z0-9-_]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return sanitized || 'prod-main';
}

function maskToken(token) {
  if (typeof token !== 'string' || token.length === 0) {
    return '***';
  }
  if (token.length <= 4) {
    return '*'.repeat(token.length);
  }
  return `${'*'.repeat(Math.max(4, token.length - 4))}${token.slice(-4)}`;
}

function readTokenFromFileSafely(tokenFilePath) {
  const absolutePath = path.resolve(tokenFilePath);
  let realPath;
  try {
    realPath = fs.realpathSync(absolutePath);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(`Token file '${absolutePath}' not found.`);
    }
    if (error?.code === 'EACCES') {
      throw new Error(`Token file '${absolutePath}' is not readable. Check file permissions.`);
    }
    throw error;
  }

  let stats;
  try {
    stats = fs.statSync(realPath);
  } catch (error) {
    if (error?.code === 'EACCES') {
      throw new Error(`Token file '${absolutePath}' is not readable. Check file permissions.`);
    }
    throw error;
  }

  if (!stats.isFile()) {
    throw new Error(`Token file '${absolutePath}' must be a regular file.`);
  }
  if (stats.size <= 0) {
    throw new Error(`Token file '${absolutePath}' is empty.`);
  }
  if (stats.size > MAX_TOKEN_FILE_BYTES) {
    throw new Error(`Token file '${absolutePath}' is too large (max ${MAX_TOKEN_FILE_BYTES} bytes).`);
  }

  const raw = fs.readFileSync(realPath, 'utf8');
  if (raw.includes('\u0000')) {
    throw new Error(`Token file '${absolutePath}' appears to be binary. Use a plain text token file.`);
  }

  const value = raw.trim();
  if (!value) {
    throw new Error(`Token file '${absolutePath}' is empty.`);
  }
  return value;
}

function resolveToken(options) {
  const sources = [
    options.tokenStdin ? 'stdin' : null,
    options.tokenFile ? 'file' : null,
    options.token ? 'flag' : null,
  ].filter(Boolean);

  if (sources.length > 1) {
    throw new Error(`Multiple token sources specified (${sources.join(', ')}). Use only one of --token, --token-file, or --token-stdin.`);
  }

  if (options.tokenStdin) {
    const chunks = [];
    let totalBytes = 0;
    const buffer = Buffer.alloc(8192);
    while (true) {
      const bytesRead = fs.readSync(0, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > 65536) {
        throw new Error('Token received from stdin is too large (max 65536 bytes).');
      }
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    const value = Buffer.concat(chunks).toString('utf8').trim();
    if (!value) {
      throw new Error('No token received from stdin.');
    }
    return value;
  }

  if (options.tokenFile) {
    return readTokenFromFileSafely(options.tokenFile);
  }

  return typeof options.token === 'string' ? options.token.trim() : undefined;
}

function redactProfileForOutput(profile, showSecrets = false) {
  return { ...profile, token: showSecrets ? profile.token : maskToken(profile.token) };
}

function formatProfileTokenStatus(profile, showSecrets = false) {
  const token = typeof profile?.token === 'string' ? profile.token.trim() : '';
  if (!token) {
    return 'token:missing';
  }
  if (showSecrets) {
    return `token:${token}`;
  }
  return 'token:present';
}

/** The usable entries of a stored list, one per provider and name. */
function sanitizeProfiles(list) {
  const seen = new Set();
  const profiles = [];
  for (const entry of Array.isArray(list) ? list : []) {
    const provider = lowerTrimmed(entry?.provider);
    const mode = lowerTrimmed(entry?.mode);
    const name = trimmed(entry?.name);
    const hostname = trimmed(entry?.hostname);
    const token = trimmed(entry?.token);
    if (!provider || !mode || !name || !hostname || !token) continue;
    const key = `${provider}::${name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    profiles.push({
      id: trimmed(entry.id) || crypto.randomUUID(),
      name,
      provider,
      mode,
      hostname,
      token,
      createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : Date.now(),
      updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : Date.now(),
    });
  }
  return profiles;
}

function warnIfUnsafeFilePermissions(filePath, { shouldWarn = true } = {}) {
  if (process.platform === 'win32' || !shouldWarn) return;
  try {
    const stats = fs.statSync(filePath);
    const perms = stats.mode & 0o777;
    if (perms & 0o077) {
      const octal = perms.toString(8).padStart(3, '0');
      console.warn(
        `Warning: Profile file '${filePath}' has permissions ${octal} (should be 600). ` +
        `Other users may be able to read tunnel tokens. Fix with: chmod 600 '${filePath}'`
      );
    }
  } catch {
    // File may not exist yet — not an error
  }
}

const readJson = (filePath) => JSON.parse(fs.readFileSync(filePath, 'utf8'));

function writePrivateJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
}

function readTunnelProfilesFromDisk(options = {}) {
  const filePath = getTunnelProfilesFilePath();
  try {
    warnIfUnsafeFilePermissions(filePath, options);
    return sanitizeProfiles(readJson(filePath).profiles);
  } catch {
    return [];
  }
}

/** Also rewrites the file older versions used, so that a removed profile is not migrated back from it. */
function writeTunnelProfilesToDisk(list) {
  const profiles = sanitizeProfiles(list);
  writePrivateJson(getTunnelProfilesFilePath(), { version: TUNNEL_PROFILES_VERSION, profiles });
  writePrivateJson(getLegacyCloudflareManagedRemoteFilePath(), {
    version: 1,
    tunnels: profiles
      .filter((entry) => entry.provider === 'cloudflare' && entry.mode === 'managed-remote')
      .map(({ id, name, hostname, token, updatedAt }) => ({ id, name, hostname, token, updatedAt })),
  });
  return profiles;
}

function readLegacyManagedRemoteEntries() {
  try {
    const { tunnels } = readJson(getLegacyCloudflareManagedRemoteFilePath());
    if (!Array.isArray(tunnels)) return [];
    // One at a time: entries that share a name are all kept, and renamed after.
    return tunnels.flatMap((entry) => sanitizeProfiles([
      { ...entry, provider: 'cloudflare', mode: 'managed-remote', createdAt: entry?.updatedAt },
    ]));
  } catch {
    return [];
  }
}

function findProfile(profiles, provider, name) {
  return profiles.find((entry) => entry.provider === provider && entry.name.toLowerCase() === name.toLowerCase());
}

/** Adds a profile, or changes the one with that provider and name, and returns it as saved. */
function saveProfile(profiles, { provider, name, mode, hostname, token }) {
  const existing = findProfile(profiles, provider, name);
  const now = Date.now();
  const saved = existing
    ? { ...existing, mode, hostname, token, updatedAt: now }
    : { id: crypto.randomUUID(), name, provider, mode, hostname, token, createdAt: now, updatedAt: now };
  writeTunnelProfilesToDisk(existing ? profiles.map((entry) => (entry === existing ? saved : entry)) : [...profiles, saved]);
  return saved;
}

function makeUniqueProfileName(desiredName, profiles) {
  let name = desiredName;
  for (let index = 2; findProfile(profiles, 'cloudflare', name); index += 1) name = `${desiredName}-${index}`;
  return name;
}

/** The saved profiles, taken from the file older versions used when there are none yet. */
function ensureTunnelProfilesMigrated(options = {}) {
  const profiles = readTunnelProfilesFromDisk(options);
  if (profiles.length > 0) return profiles;

  const migrated = [];
  for (const entry of readLegacyManagedRemoteEntries()) {
    migrated.push({ ...entry, name: makeUniqueProfileName(entry.name, migrated) });
  }
  return migrated.length > 0 ? writeTunnelProfilesToDisk(migrated) : [];
}

function resolveProfileByName(profiles, profileName, provider) {
  const normalizedName = lowerTrimmed(profileName);
  const normalizedProvider = lowerTrimmed(provider);
  const matches = profiles.filter((entry) => {
    if (entry.name.toLowerCase() !== normalizedName) return false;
    if (!normalizedProvider) return true;
    return entry.provider === normalizedProvider;
  });

  if (matches.length === 0) {
    return { profile: null, error: `No tunnel profile found for name '${profileName}'. Run 'pichamber tunnel profile list'.` };
  }
  if (matches.length > 1) {
    return { profile: null, error: `Profile name '${profileName}' exists for multiple providers. Use --provider <id>.` };
  }
  return { profile: matches[0], error: null };
}


export {
  trimmed,
  lowerTrimmed,
  suggestProfileNameFromHostname,
  resolveToken,
  redactProfileForOutput,
  formatProfileTokenStatus,
  writeTunnelProfilesToDisk,
  findProfile,
  saveProfile,
  ensureTunnelProfilesMigrated,
  resolveProfileByName,
};
