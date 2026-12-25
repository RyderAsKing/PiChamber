// Single owner of path-free extension display names for extensions.list and
// runtime extension.error events, ensuring server filesystem paths never reach
// the browser.

import { basename, dirname, resolve } from 'node:path';

const GENERIC_NAMES = new Set(['src', 'dist', 'lib', 'build', 'out', 'extensions']);
const SCRIPT_EXTENSION_PATTERN = /\.[cm]?[jt]sx?$/;
// Pi labels inline factories `<inline:name>`. PiChamber plugins are inline
// factories named `pichamber:<id>`; show them like Pi's `builtin:<name>`.
const PLUGIN_FACTORY_PATTERN = /^<inline:(pichamber:[a-z0-9-]+)>$/;

/** The name of an extension from its path (or synthetic label) and Pi's `sourceInfo`. No server path is in it. */
export const deriveExtensionName = (extensionPath, sourceInfo) => {
  if (!extensionPath) return 'unknown';
  const [, plugin] = PLUGIN_FACTORY_PATTERN.exec(extensionPath) ?? [];
  if (plugin) return plugin;
  let name = basename(extensionPath).replace(SCRIPT_EXTENSION_PATTERN, '');
  if (!name || name === 'index') {
    // Named after its nearest telling folder, up to the package's own.
    const root = sourceInfo?.baseDir && resolve(sourceInfo.baseDir);
    let folder = resolve(dirname(extensionPath));
    while (folder !== root && folder !== dirname(folder) && GENERIC_NAMES.has(basename(folder))) folder = dirname(folder);
    const isNamed = basename(folder) && !GENERIC_NAMES.has(basename(folder)) && (folder !== root || sourceInfo.origin === 'package');
    name = isNamed ? basename(folder) : 'index';
  }
  return name.replace(/[/\\]/g, '_').slice(0, 256);
};

/** The name of an extension a session loaded, or tried to. */
export const resolveExtensionName = (session, extensionPath) => {
  let loaded;
  try {
    loaded = session.resourceLoader.getExtensions().extensions.find(({ path }) => path === extensionPath);
  } catch {
    // Not loaded yet: the path alone has to do.
  }
  return deriveExtensionName(extensionPath, loaded?.sourceInfo);
};
