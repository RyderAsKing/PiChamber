import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as defaultSdk from '@earendil-works/pi-coding-agent';

/**
 * MCP sign-in calls `openUrl` with the authorization URL. Pi opens a browser
 * on its own machine, which here is the daemon host: often not the device in
 * use, and with no display at all on a server. PiChamber shows the URL on the
 * device instead (a link in the `/mcp` surface, the sign-in notice
 * otherwise), so nothing is opened on the host.
 */
const mcpOptions = () => ({ openUrl: () => {} });

// Pi ships these as built-in extensions. The Pi CLI loads them itself; SDK
// hosts have to pass them to the resource loader. The names match the CLI's
// list (packages/coding-agent/src/extensions/index.ts upstream), so each one
// loads as `builtin:<name>`. `options` builds the factory's options.
export const LOADED_BUILTIN_EXTENSIONS = Object.freeze([
  Object.freeze({ name: 'codemode', create: 'createCodemodeExtension' }),
  Object.freeze({ name: 'tool-search', create: 'createToolSearchExtension' }),
  Object.freeze({ name: 'mcp', create: 'createMcpExtension', options: mcpOptions }),
]);

// Built-ins the Pi CLI loads that PiChamber leaves out on purpose. The SDK
// upgrade test fails when Pi ships a built-in that is in neither list.
export const SKIPPED_BUILTIN_EXTENSIONS = Object.freeze({});

// Built-ins whose factory the SDK does not export at its root but ships as a
// dist module: the CLI's own list (`dist/extensions/index.js`) gives them
// `builtin: true` without a replaceable flag, which these entries mirror.
// They are resolved through the pinned install like read-only-auth.js,
// and sdk-upgrade.test.js fails if one moves or stops exporting its factory.
export const DEEP_LOADED_BUILTIN_EXTENSIONS = Object.freeze([
  Object.freeze({ name: 'llama.cpp', file: join('extensions', 'llama', 'index.js'), builtin: true, replaceable: false }),
]);

/**
 * Built-in extension entries for `resourceLoaderOptions.extensionFactories`
 * from the SDK's root exports. Deep-loaded dist-module built-ins are listed in
 * {@link DEEP_LOADED_BUILTIN_EXTENSIONS} and appended by {@link
 * getPiRuntimeExtensionFactories}; use that aggregate at call sites so both
 * groups reach every runtime together.
 *
 * `builtin: true` makes `-builtin:<name>` in the Pi `extensions` setting
 * disable an entry. `replaceable: true` makes Pi leave an entry out when an
 * installed extension registers the same tool, command, or flag, for example
 * a third-party MCP extension that registers `/mcp`.
 *
 * A factory the SDK does not provide is skipped, which keeps SDK test doubles
 * working.
 */
export function getBuiltinExtensionFactories(sdk = defaultSdk) {
  const factories = [];
  for (const { name, create, options } of LOADED_BUILTIN_EXTENSIONS) {
    if (typeof sdk?.[create] !== 'function') continue;
    const factory = options ? sdk[create](options()) : sdk[create]();
    factories.push({ name, factory, replaceable: true, builtin: true });
  }
  return factories;
}

// Resolves a module inside the pinned SDK install the way read-only-auth.js
// does, so a deep import works regardless of where bun hoists the package.
const sdkDistModuleUrl = (relativePath) => {
  const entry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
  return pathToFileURL(join(dirname(entry), relativePath)).href;
};

// One settled promise per dist module, cached for the process lifetime: the
// set is static and pinned, so re-importing after a failure would only repeat
// it. A missing or broken module warns once, resolves to null, and its entry
// is skipped, which keeps runtime creation working like a missing root export
// does; drift is caught loudly by sdk-upgrade.test.js instead.
const deepLoadedModulePromises = new Map();

async function loadDeepLoadedBuiltinExtensions() {
  const loaded = [];
  for (const { name, file, builtin, replaceable } of DEEP_LOADED_BUILTIN_EXTENSIONS) {
    let promise = deepLoadedModulePromises.get(name);
    if (!promise) {
      promise = import(sdkDistModuleUrl(file))
        .then((module) => {
          if (typeof module.default === 'function') return module.default;
          console.warn(`[pi] built-in extension ${name} has no factory; skipped`);
          return null;
        })
        .catch((error) => {
          // The error code only: a module error message can carry install paths.
          console.warn(`[pi] built-in extension ${name} could not load; skipped`, error?.code ?? 'ERROR');
          return null;
        });
      deepLoadedModulePromises.set(name, promise);
    }
    const factory = await promise;
    if (factory) loaded.push({ name, factory, builtin, replaceable });
  }
  return loaded;
}

/**
 * Every built-in entry a Pi runtime receives: the SDK root-export ones from
 * {@link getBuiltinExtensionFactories} plus the deep-loaded dist-module ones,
 * each with the flags the Pi CLI gives it. Call sites spread this ahead of any
 * plugin factories so plugins load after all built-ins.
 */
export async function getPiRuntimeExtensionFactories() {
  return [...getBuiltinExtensionFactories(), ...(await loadDeepLoadedBuiltinExtensions())];
}
