import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  getTunnelProfilesFilePath,
  getLegacyCloudflareManagedRemoteFilePath,
  readJsonObject,
} from './cli-paths.js';
import { shouldRenderHumanOutput } from '../cli-output.js';

const TUNNEL_PROFILES_VERSION = 1;
const MAX_TOKEN_FILE_BYTES = 8 * 1024;
const MAX_STDIN_BYTES = 64 * 1024;

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function lowerTrimmed(value) {
  return trimmed(value).toLowerCase();
}

function suggestProfileNameFromHostname(hostname) {
  const [firstLabel] = hostname.split('.');
  return firstLabel.replace(/[^a-zA-Z0-9-_]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'prod-main';
}

/** Stars, with the last four characters of a token that is longer. */
function maskToken(token) {
  if (token.length <= 4) return '*'.repeat(token.length);
  return `${'*'.repeat(Math.max(4, token.length - 4))}${token.slice(-4)}`;
}

function readTokenFile(tokenFilePath) {
  const filePath = path.resolve(tokenFilePath);
  const refuse = (reason) => new Error(`Token file '${filePath}' ${reason}`);
  let raw;
  try {
    const stats = fs.statSync(filePath);
    if (!stats.isFile()) throw refuse('must be a regular file.');
    if (stats.size > MAX_TOKEN_FILE_BYTES) throw refuse(`is too large (max ${MAX_TOKEN_FILE_BYTES} bytes).`);
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') throw refuse('not found.');
    if (error.code === 'EACCES') throw refuse('is not readable. Check file permissions.');
    throw error;
  }
  if (raw.includes('\u0000')) throw refuse('appears to be binary. Use a plain text token file.');
  if (!raw.trim()) throw refuse('is empty.');
  return raw.trim();
}

function readTokenFromStdin() {
  const chunks = [];
  let totalBytes = 0;
  const buffer = Buffer.alloc(8192);
  for (let bytesRead; (bytesRead = fs.readSync(0, buffer, 0, buffer.length, null)) > 0;) {
    totalBytes += bytesRead;
    if (totalBytes > MAX_STDIN_BYTES) throw new Error(`Token received from stdin is too large (max ${MAX_STDIN_BYTES} bytes).`);
    chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
  }
  const token = Buffer.concat(chunks).toString('utf8').trim();
  if (!token) throw new Error('No token received from stdin.');
  return token;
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

  if (options.tokenStdin) return readTokenFromStdin();
  return options.tokenFile ? readTokenFile(options.tokenFile) : options.token;
}

function redactProfileForOutput(profile, showSecrets) {
  return { ...profile, token: showSecrets ? profile.token : maskToken(profile.token) };
}

function formatProfileTokenStatus(profile, showSecrets) {
  return `token:${showSecrets ? profile.token : 'present'}`;
}

const profileTitle = (profile) => `${profile.name} (${profile.provider}/${profile.mode})`;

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

function warnIfOthersCanRead(filePath) {
  if (process.platform === 'win32') return;
  const permissions = fs.statSync(filePath, { throwIfNoEntry: false })?.mode & 0o777;
  if (permissions & 0o077) {
    console.warn(
      `Warning: Profile file '${filePath}' has permissions ${permissions.toString(8).padStart(3, '0')} (should be 600). ` +
      `Other users may be able to read tunnel tokens. Fix with: chmod 600 '${filePath}'`
    );
  }
}

/** The list a file holds under `key`, empty when there is no file. One that cannot be read is an error, or saving would replace it. */
function readList(filePath, key) {
  if (!fs.existsSync(filePath)) return [];
  const list = readJsonObject(filePath)?.[key];
  if (!Array.isArray(list)) throw new Error(`Tunnel profile file '${filePath}' could not be read. Repair or remove it.`);
  return list;
}

function writePrivateJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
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

/** The profiles in the file older versions used. Those that share a name are all kept, and numbered. */
function readLegacyProfiles() {
  const profiles = [];
  for (const entry of readList(getLegacyCloudflareManagedRemoteFilePath(), 'tunnels')) {
    const [profile] = sanitizeProfiles([{ ...entry, provider: 'cloudflare', mode: 'managed-remote', createdAt: entry?.updatedAt }]);
    if (!profile) continue;
    let { name } = profile;
    for (let index = 2; findProfile(profiles, 'cloudflare', name); index += 1) name = `${profile.name}-${index}`;
    profiles.push({ ...profile, name });
  }
  return profiles;
}

/** The saved profiles, taken from the file older versions used when there are none yet. */
function loadProfiles(options) {
  const filePath = getTunnelProfilesFilePath();
  if (shouldRenderHumanOutput(options)) warnIfOthersCanRead(filePath);
  const profiles = sanitizeProfiles(readList(filePath, 'profiles'));
  if (profiles.length > 0) return profiles;
  const legacy = readLegacyProfiles();
  return legacy.length > 0 ? writeTunnelProfilesToDisk(legacy) : [];
}

/** The profile with that name. Throws when there is none, or one per provider and no provider given. */
function requireProfile(profiles, profileName, provider) {
  const name = lowerTrimmed(profileName);
  const wanted = lowerTrimmed(provider);
  const matches = profiles.filter((entry) => entry.name.toLowerCase() === name && (!wanted || entry.provider === wanted));
  if (matches.length === 0) throw new Error(`No tunnel profile found for name '${profileName}'. Run 'pichamber tunnel profile list'.`);
  if (matches.length > 1) throw new Error(`Profile name '${profileName}' exists for multiple providers. Use --provider <id>.`);
  return matches[0];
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
  loadProfiles,
  profileTitle,
  requireProfile,
};
