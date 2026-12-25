// Pi's built-in extensions. The Pi CLI loads them itself; an SDK host has to
// pass them to the resource loader. Names and flags are the CLI's
// (packages/coding-agent/src/extensions/index.ts upstream), so each loads as
// `builtin:<name>`. `builtin` lets `-builtin:<name>` in Pi's `extensions`
// setting turn one off; `replaceable` makes Pi leave one out when an installed
// extension registers the same tool, command or flag.

import * as defaultSdk from '@earendil-works/pi-coding-agent';

import { importPiDistModule } from './pi-dist-module.js';

/**
 * MCP sign-in calls `openUrl` with the authorization URL. Pi opens a browser
 * on its own machine, which here is the daemon host: often not the device in
 * use, and with no display at all on a server. PiChamber shows the URL on the
 * device instead (a link in the `/mcp` surface, the sign-in notice
 * otherwise), so nothing is opened on the host.
 */
const mcpOptions = { openUrl: () => {} };

export const LOADED_BUILTIN_EXTENSIONS = [
  { name: 'codemode', create: 'createCodemodeExtension' },
  { name: 'tool-search', create: 'createToolSearchExtension' },
  { name: 'mcp', create: 'createMcpExtension', options: mcpOptions },
];

/** Built-ins the SDK ships as a module without exporting their factory. sdk-upgrade.test.js fails if Pi has one in neither list. */
export const DEEP_LOADED_BUILTIN_EXTENSIONS = [{ name: 'llama.cpp', path: ['extensions', 'llama', 'index.js'] }];

/** The entries the SDK exports a factory for. One it lacks, like an SDK test double does, is left out. */
export const getBuiltinExtensionFactories = (sdk = defaultSdk) => LOADED_BUILTIN_EXTENSIONS
  .filter(({ create }) => sdk[create])
  .map(({ name, create, options }) => ({ name, factory: sdk[create](options), replaceable: true, builtin: true }));

// Tried once: importing again after a failure would only repeat it. A module
// that is missing or broken is left out, so sessions still start.
let deepLoaded;
const loadDeepLoadedExtensions = () => {
  deepLoaded ??= Promise.all(DEEP_LOADED_BUILTIN_EXTENSIONS.map(async ({ name, path }) => {
    try {
      return { name, factory: (await importPiDistModule(...path)).default, replaceable: false, builtin: true };
    } catch (error) {
      // The code only: a module error message can carry install paths.
      console.warn(`[pi] built-in extension ${name} could not load; skipped`, error?.code ?? 'ERROR');
      return null;
    }
  })).then((extensions) => extensions.filter((extension) => extension?.factory));
  return deepLoaded;
};

/** Every built-in a Pi runtime gets. Plugin factories go after these. */
export const getPiRuntimeExtensionFactories = async () => [...getBuiltinExtensionFactories(), ...await loadDeepLoadedExtensions()];
