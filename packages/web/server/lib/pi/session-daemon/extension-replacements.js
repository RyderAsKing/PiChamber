// Finds which PiChamber plugins and Pi built-ins a live runtime left out
// because another extension registers the same tool, command, or flag.
//
// Pi drops a `replaceable` extension in `omitReplacedExtensions`
// (core/resource-loader.js) and keeps no record for plugins. This module is
// pure: it reads the runtime's loaded extensions and the names each plugin
// registered, and reports paths for the caller to turn into path-free ids.
// Recheck it against that function on every SDK upgrade.

import { resolveExtensionName } from './extension-name.js';

const BUILTIN_PATH_PREFIX = 'builtin:';

// Pi's warning for a dropped built-in:
// "Extension <path> registers <kind> `<name>`, so built-in extension `<id>` was not loaded. ..."
const BUILTIN_WARNING_PATTERN = /^Extension (.+) registers (tool|command|flag) `([^`]+)`, so built-in extension `([^`]+)` was not loaded\./;

const namesOf = ({ tools, commands, flags }) => Object.entries({ tool: tools, command: commands, flag: flags })
  .flatMap(([kind, registered]) => [...registered.keys()].map((name) => `${kind}:${name}`));

/**
 * Plugins that are configured, did not load, and share a name with a loaded
 * extension Pi does not allow to be replaced. One missing with nothing shared
 * failed for another reason. `registeredNames`: plugin id -> `['tool:x', 'command:y', ...]`.
 */
const findReplacedPlugins = ({ extensions, configuredPluginIds, registeredNames }) => {
  // Same table Pi builds: a later extension's name overwrites an earlier one.
  const taken = new Map(extensions.filter((extension) => !extension.replaceable)
    .flatMap((extension) => namesOf(extension).map((name) => [name, extension.path])));
  return configuredPluginIds.flatMap((id) => {
    if (extensions.some(({ path }) => path === `<inline:pichamber:${id}>`)) return [];
    const shared = (registeredNames.get(id) ?? []).filter((name) => taken.has(name));
    const [first] = ['tool:', 'command:', 'flag:'].flatMap((kind) => shared.filter((name) => name.startsWith(kind)));
    if (!first) return [];
    const [, kind, name] = /^(\w+):(.*)$/s.exec(first);
    return [{ id, registers: { kind, name }, by: taken.get(first) }];
  });
};

/**
 * Built-ins Pi reports as dropped. The fact is the warning's `path`
 * (`builtin:<name>`); package and install warnings use other paths. The
 * warning text only fills the optional details, left out when it does not
 * match.
 */
const findReplacedBuiltins = (warnings) => {
  const found = new Map();
  for (const { path, warning } of warnings.filter((entry) => entry?.path?.startsWith(BUILTIN_PATH_PREFIX))) {
    const [, by, kind, shown, id] = BUILTIN_WARNING_PATTERN.exec(warning) ?? [];
    const name = kind && shown.replace({ tool: '', command: /^\//, flag: /^--/ }[kind], '');
    found.set(path, { path, ...(name && path === `${BUILTIN_PATH_PREFIX}${id}` ? { registers: { kind, name }, by } : {}) });
  }
  return [...found.values()];
};

/**
 * `{ plugins: [{ id, registers, by }], builtins: [{ path, registers?, by? }] }`
 * for a live Pi session, or undefined when it has no loaded extensions
 * (unknown, not "nothing replaced"). `by` is `{ path, name }` of the winner:
 * the loaded file, for the caller to map to an item id and then drop, and a
 * path-free name.
 */
export const describeRuntimeReplacements = ({ session, configuredPluginIds, registeredNames }) => {
  let loaded;
  try {
    loaded = session.resourceLoader.getExtensions();
  } catch {
    return undefined;
  }
  const { extensions, warnings = [] } = loaded;
  const withWinner = ({ by, ...entry }) => (by ? {
    ...entry,
    by: { path: extensions.find(({ path }) => path === by)?.resolvedPath ?? by, name: resolveExtensionName(session, by) },
  } : entry);
  return {
    plugins: findReplacedPlugins({ extensions, configuredPluginIds, registeredNames }).map(withWinner),
    builtins: findReplacedBuiltins(warnings).map(withWinner),
  };
};
