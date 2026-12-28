/**
 * Durable LSP server configuration and workspace trust.
 *
 * The file is `<dataDir>/lsp/config.json`:
 * `{ version: 1, servers: [...], trustedDirectories: [...] }`.
 * Reads never create it: a missing file yields the preset catalog. Writes are
 * partial, atomic (`writeFileAtomic`) and serialized across processes
 * (`withCrossProcessLock`), so two PiChamber processes cannot lose each
 * other's update. Environment variable values are stored but never exposed by
 * `publicConfig`.
 */

import path from 'node:path';
import { chmod, mkdir, readFile, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises';

import { writeFileAtomic } from '../fs/atomic-write.js';
import { withCrossProcessLock } from '../server/cross-process-lock.js';

const CONFIG_VERSION = 1;
const MAX_SERVERS = 32;
const MAX_ARGS = 32;
const MAX_EXTENSIONS = 64;
const MAX_ENV_ENTRIES = 32;
const MAX_TRUSTED_DIRECTORIES = 64;
const MAX_INITIALIZATION_DEPTH = 8;
const MAX_INITIALIZATION_KEYS = 64;
const MAX_INITIALIZATION_ITEMS = 64;
const MAX_INITIALIZATION_KEY_LENGTH = 128;
const MAX_INITIALIZATION_STRING_LENGTH = 8192;
const MAX_INITIALIZATION_BYTES = 64 * 1024;

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const EXTENSION_PATTERN = /^[a-z0-9+_-]{1,16}$/;
const LANGUAGE_ID_PATTERN = /^[A-Za-z0-9._+-]{1,64}$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isUnsafeKey = (key) => key === '__proto__' || key === 'constructor' || key === 'prototype';
const invalid = () => {
  throw new Error('LSP configuration is invalid');
};

const requireString = (value, { min = 1, max, pattern, noControl = false }) => {
  if (typeof value !== 'string') invalid();
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) invalid();
  if (pattern && !pattern.test(trimmed)) invalid();
  if (noControl && /[\u0000\r\n]/.test(trimmed)) invalid();
  return trimmed;
};

const normalizeExtensions = (value) => {
  if (!isRecord(value)) invalid();
  const entries = Object.entries(value);
  if (entries.length > MAX_EXTENSIONS) invalid();
  const normalized = [];
  for (const [extension, languageId] of entries) {
    if (isUnsafeKey(extension) || !EXTENSION_PATTERN.test(extension)) invalid();
    if (typeof languageId !== 'string' || !LANGUAGE_ID_PATTERN.test(languageId)) invalid();
    normalized.push([extension, languageId]);
  }
  return Object.fromEntries(normalized);
};

const normalizeArgs = (value) => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_ARGS) invalid();
  return value.map((argument) => {
    if (typeof argument !== 'string' || argument.length > 512 || argument.includes('\u0000')) invalid();
    return argument;
  });
};

const normalizeEnv = (value) => {
  if (value === undefined) return {};
  if (!isRecord(value)) invalid();
  const entries = Object.entries(value);
  if (entries.length > MAX_ENV_ENTRIES) invalid();
  const normalized = [];
  for (const [key, entry] of entries) {
    if (isUnsafeKey(key) || !ENV_KEY_PATTERN.test(key)) invalid();
    if (typeof entry !== 'string' || entry.length > 2048 || entry.includes('\u0000')) invalid();
    normalized.push([key, entry]);
  }
  return Object.fromEntries(normalized);
};

const normalizeInitializationValue = (value, depth) => {
  if (depth > MAX_INITIALIZATION_DEPTH) invalid();
  if (value === null) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalid();
    return value;
  }
  if (typeof value === 'string') {
    if (value.length > MAX_INITIALIZATION_STRING_LENGTH) invalid();
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_INITIALIZATION_ITEMS) invalid();
    return value.map((entry) => normalizeInitializationValue(entry, depth + 1));
  }
  if (isRecord(value)) {
    const entries = Object.entries(value);
    if (entries.length > MAX_INITIALIZATION_KEYS) invalid();
    const normalized = [];
    for (const [key, entry] of entries) {
      if (isUnsafeKey(key)) invalid();
      if (key.length < 1 || key.length > MAX_INITIALIZATION_KEY_LENGTH) invalid();
      normalized.push([key, normalizeInitializationValue(entry, depth + 1)]);
    }
    return Object.fromEntries(normalized);
  }
  // undefined, functions, symbols, bigints, and non-finite numbers are not JSON.
  invalid();
};

const normalizeInitializationOptions = (value) => {
  if (value === undefined) return {};
  if (!isRecord(value)) invalid();
  const normalized = normalizeInitializationValue(value, 0);
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > MAX_INITIALIZATION_BYTES) invalid();
  return normalized;
};

const normalizeServer = (value) => {
  if (!isRecord(value)) invalid();
  const enabled = value.enabled === undefined ? true : value.enabled;
  if (typeof enabled !== 'boolean') invalid();
  return {
    id: requireString(value.id, { max: 64, pattern: ID_PATTERN }),
    name: requireString(value.name, { max: 100 }),
    command: requireString(value.command, { max: 512, noControl: true }),
    args: normalizeArgs(value.args),
    extensions: normalizeExtensions(value.extensions),
    enabled,
    env: normalizeEnv(value.env),
    initializationOptions: normalizeInitializationOptions(value.initializationOptions),
  };
};

const normalizeServers = (value) => {
  if (!Array.isArray(value) || value.length > MAX_SERVERS) invalid();
  const servers = value.map(normalizeServer);
  const ids = new Set();
  for (const server of servers) {
    if (ids.has(server.id)) invalid();
    ids.add(server.id);
  }
  return servers;
};

// A written server entry that omits `env` keeps the stored environment of the
// server with the same id; an explicit env object (including {}) replaces it.
const inheritStoredEnv = (servers, storedServers) => {
  if (!Array.isArray(servers)) return servers;
  const storedEnv = new Map(storedServers.map((server) => [server.id, server.env]));
  return servers.map((server) => {
    if (!isRecord(server) || server.env !== undefined) return server;
    const env = typeof server.id === 'string' ? storedEnv.get(server.id) : undefined;
    return env === undefined ? server : { ...server, env: { ...env } };
  });
};

const directoryKey = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);

const normalizeTrustedDirectory = (value) => {
  if (typeof value !== 'string') invalid();
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4096 || trimmed.includes('\u0000')) invalid();
  if (!path.isAbsolute(trimmed)) invalid();
  return path.resolve(trimmed);
};

const normalizeTrustedDirectories = (value) => {
  if (!Array.isArray(value) || value.length > MAX_TRUSTED_DIRECTORIES) invalid();
  const seen = new Set();
  const directories = [];
  for (const entry of value) {
    const directory = normalizeTrustedDirectory(entry);
    const key = directoryKey(directory);
    if (seen.has(key)) continue;
    seen.add(key);
    directories.push(directory);
  }
  return directories;
};

const normalizeConfig = (value) => {
  if (!isRecord(value) || value.version !== CONFIG_VERSION) invalid();
  return {
    version: CONFIG_VERSION,
    servers: normalizeServers(value.servers),
    trustedDirectories: normalizeTrustedDirectories(value.trustedDirectories),
  };
};

const presetDefaults = (presets) => normalizeConfig({
  version: CONFIG_VERSION,
  servers: Array.isArray(presets) ? presets : [],
  trustedDirectories: [],
});

const publicServer = ({ env, ...server }) => ({
  ...server,
  // An entry read from an older file may not carry the field yet.
  initializationOptions: server.initializationOptions ?? {},
  envKeys: Object.keys(env),
});

export function createLspConfigStore({
  file,
  presets = [],
  fs = { chmod, mkdir, readFile, readlink, realpath, rename, rm, writeFile },
}) {
  if (typeof file !== 'string' || !file) throw new Error('LSP configuration file is required');
  let mutation = Promise.resolve();

  const defaults = presetDefaults(presets);

  const read = async () => {
    let raw;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return { ...defaults, servers: defaults.servers.map((server) => ({ ...server })) };
      throw error;
    }
    try {
      return normalizeConfig(JSON.parse(raw));
    } catch {
      invalid();
    }
  };

  const update = (mutate) => {
    const operation = mutation.then(() => withCrossProcessLock(`${file}.lock`, async () => {
      const current = await read();
      const next = normalizeConfig(await mutate(current));
      await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`, { fs });
      return next;
    }));
    mutation = operation.catch(() => {});
    return operation;
  };

  const write = (changes) => {
    if (!isRecord(changes)) invalid();
    return update((current) => ({
      version: CONFIG_VERSION,
      servers: changes.servers === undefined
        ? current.servers
        : inheritStoredEnv(changes.servers, current.servers),
      trustedDirectories: changes.trustedDirectories === undefined
        ? current.trustedDirectories
        : changes.trustedDirectories,
    }));
  };

  const trust = (directory) => {
    const trusted = normalizeTrustedDirectory(directory);
    return update((current) => ({
      ...current,
      trustedDirectories: [...current.trustedDirectories, trusted],
    }));
  };

  const untrust = (directory) => {
    const target = directoryKey(normalizeTrustedDirectory(directory));
    return update((current) => ({
      ...current,
      trustedDirectories: current.trustedDirectories.filter((entry) => directoryKey(entry) !== target),
    }));
  };

  const publicConfig = (config) => ({
    servers: (Array.isArray(config?.servers) ? config.servers : []).map(publicServer),
    trustedDirectories: Array.isArray(config?.trustedDirectories) ? [...config.trustedDirectories] : [],
  });

  return { read, write, trust, untrust, publicConfig };
}
