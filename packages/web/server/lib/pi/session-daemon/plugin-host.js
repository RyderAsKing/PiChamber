import { realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { isPathInside } from '../../path-inside.js';
import { createSerialQueue, invalidArgument, isId } from './ipc-protocol.js';

// Holds the PiChamber plugins the server configured through the private
// `plugins.configure` command and turns the enabled ones into Pi extension
// factories. The daemon never reads plugin state or the enabled set from
// disk: it may run in a sandbox without access to PiChamber's data folder.
// Until the server configures it, the host has no plugins.

/** Bundled plugin code lives in the web package, a read root of the sandbox. */
const BUNDLED_PLUGINS_ROOT = fileURLToPath(new URL('../../../../plugins/', import.meta.url));

const ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const MAX_PLUGINS = 64;
const MAX_DIRECTORIES = 4096;
const MAX_SESSIONS = 4096;
const MAX_SESSION_ID_LENGTH = 256;
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const requireThat = (isValid) => {
  if (!isValid) throw invalidArgument('The plugin configuration is invalid.');
};

const parseValues = (values) => {
  requireThat(isRecord(values) && Object.entries(values).every(([key, stored]) => (
    !FORBIDDEN_KEYS.has(key) && ['boolean', 'string'].includes(typeof stored))));
  return { ...values };
};

const parseState = (state) => {
  requireThat(isRecord(state));
  const { global = {}, projects = {}, sessions = {} } = state;
  requireThat(isRecord(projects) && Object.keys(projects).length <= MAX_DIRECTORIES && Object.keys(projects).every(isAbsolute));
  requireThat(isRecord(sessions) && Object.keys(sessions).length <= MAX_SESSIONS
    && Object.keys(sessions).every((id) => isId(id, MAX_SESSION_ID_LENGTH) && !FORBIDDEN_KEYS.has(id)));
  return {
    global: parseValues(global),
    projects: new Map(Object.entries(projects).map(([directory, values]) => [resolve(directory), parseValues(values)])),
    sessions: new Map(Object.entries(sessions).map(([id, values]) => [id, parseValues(values)])),
  };
};

/** Validate the `plugins.configure` payload. Throws INVALID_ARGUMENT. */
const parsePluginConfig = (payload) => {
  requireThat(isRecord(payload) && Array.isArray(payload.plugins) && payload.plugins.length <= MAX_PLUGINS);
  const plugins = payload.plugins.map((plugin) => {
    requireThat(isRecord(plugin) && isId(plugin.id, 40) && ID_PATTERN.test(plugin.id));
    const { id, entry, replaceable = false, state = {} } = plugin;
    requireThat(typeof entry === 'string' && isAbsolute(entry) && typeof replaceable === 'boolean');
    return { id, entry: resolve(entry), replaceable, state: parseState(state) };
  });
  requireThat(new Set(plugins.map(({ id }) => id)).size === plugins.length);
  return plugins;
};

export const createPluginHost = ({
  pluginsRoot = BUNDLED_PLUGINS_ROOT,
  importModule = (entry) => import(pathToFileURL(entry).href),
  logger = console,
} = {}) => {
  // id -> { id, entry, realEntry, replaceable, state, factory, listeners: Set<Set<fn>> }
  let loaded = new Map();
  // id -> Set of `tool:x`, `command:y`, `flag:z`, as the plugin's factory
  // registered them in any runtime. Lets the daemon tell which extension took
  // a plugin's place when Pi drops it. Kept while the plugin stays configured.
  const registered = new Map();

  // Only modules under the plugins root may load. The server is trusted, but
  // the check keeps a daemon from importing arbitrary files by IPC.
  const loadFactory = async (entry) => {
    const [root, real] = await Promise.all([realpath(pluginsRoot), realpath(entry)]);
    if (real === root || !isPathInside(root, real)) throw new Error('the plugin is outside the plugins folder');
    const module = await importModule(real);
    if (typeof module.default !== 'function') throw new Error('the plugin has no default export');
    return { realEntry: real, factory: module.default };
  };

  // Session value over project value over global value.
  const resolveState = ({ state: { global, projects, sessions } }, directory, sessionId) => ({
    ...global,
    ...(directory && isAbsolute(directory) ? projects.get(resolve(directory)) : undefined),
    ...sessions.get(sessionId),
  });

  const notify = ({ listeners }) => {
    for (const listener of [...listeners].flatMap((ofRuntime) => [...ofRuntime])) {
      // One listener must not stop the others.
      (async () => listener())().catch(() => {});
    }
  };

  /**
   * Apply a new config, after the ones before it. Resolves
   * `{ enabledChanged, plugins: [{ id, loaded, error? }] }`; the caller
   * recreates runtimes when `enabledChanged`.
   */
  const inOrder = createSerialQueue();
  const configure = (payload) => inOrder(async () => {
    const next = new Map();
    const results = [];
    const changed = [];
    for (const plugin of parsePluginConfig(payload)) {
      const { id, entry, state } = plugin;
      const previous = loaded.get(id);
      try {
        const code = previous?.entry === entry ? previous : await loadFactory(entry);
        const isSame = previous?.realEntry === code.realEntry;
        // Live runtimes keep their listeners while the plugin stays loaded.
        next.set(id, { ...plugin, realEntry: code.realEntry, factory: code.factory, listeners: isSame ? previous.listeners : new Set() });
        if (isSame && !isDeepStrictEqual(previous.state, state)) changed.push(id);
        results.push({ id, loaded: true });
      } catch (error) {
        logger.warn(`[plugins] could not load plugin ${id}: ${error?.message ?? 'unknown error'}`);
        results.push({ id, loaded: false, error: 'The plugin could not be loaded.' });
      }
    }
    const describe = (plugins) => new Map([...plugins].map(([id, { realEntry, replaceable }]) => [id, [realEntry, replaceable]]));
    const enabledChanged = !isDeepStrictEqual(describe(loaded), describe(next));
    for (const id of registered.keys()) {
      if (next.get(id)?.realEntry !== loaded.get(id)?.realEntry) registered.delete(id);
    }
    loaded = next;
    for (const id of changed) notify(next.get(id));
    return { enabledChanged, plugins: results };
  });

  // Pi's extension API is a plain object of closures, so a Proxy that notes
  // the three registration calls and forwards everything else is safe.
  const recordRegistrations = (id, pi) => new Proxy(pi, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      const kind = { registerTool: 'tool', registerCommand: 'command', registerFlag: 'flag' }[property];
      if (!kind) return value;
      return (...args) => {
        const result = value.apply(target, args);
        const name = kind === 'tool' ? args[0].name : args[0];
        if (!registered.has(id)) registered.set(id, new Set());
        registered.get(id).add(`${kind}:${name}`);
        return result;
      };
    },
  });

  /**
   * Entries for `resourceLoaderOptions.extensionFactories`, added after Pi's
   * built-ins. Each runtime's factory call gets its own `plugin` handle, the
   * plugin's stored state; its state listeners are dropped when that session
   * shuts down. Everything else a plugin calls is on `globalThis.pichamber`.
   */
  const extensionFactories = () => [...loaded.values()].map((plugin) => ({
    name: `pichamber:${plugin.id}`,
    replaceable: plugin.replaceable,
    factory: async (pi) => {
      const runtimeListeners = new Set();
      plugin.listeners.add(runtimeListeners);
      pi.on('session_shutdown', () => { plugin.listeners.delete(runtimeListeners); });
      const handle = Object.freeze({
        id: plugin.id,
        state: (directory, sessionId) => resolveState(loaded.get(plugin.id) ?? plugin, directory, sessionId),
        onStateChange: (listener) => {
          runtimeListeners.add(listener);
          return () => runtimeListeners.delete(listener);
        },
      });
      await plugin.factory(recordRegistrations(plugin.id, pi), handle);
    },
  }));

  /** id -> `['tool:x', 'command:y', 'flag:z']` for plugins whose factory has run. */
  const registeredNames = () => new Map([...registered].map(([id, names]) => [id, [...names]]));

  /** Ids of the plugins currently configured and importable. */
  const configuredIds = () => [...loaded.keys()];

  return { configure, extensionFactories, registeredNames, configuredIds };
};
