// Turns one Pi extension on or off in Pi's settings: for everyone, or for one
// project over what it inherits.
//
// Pi keeps this logic private to its terminal screen
// (`modes/interactive/components/config-selector.js`), so it is written again
// here over a settings manager. Recheck it against that file on every SDK
// upgrade.
//
// `ctx` is `{ settingsManager, cwd, agentDir, inheritedEnabledByKey }`, and
// `item` is `{ path, enabled, metadata }`, as Pi's `resolve()` returns it.

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_DIR_NAME } from '@earendil-works/pi-coding-agent';

// Pi's `BUILTIN_PATH_PREFIX` (core/source-info.js) is not exported.
// extension-config.test.js pins this against what Pi resolves.
export const BUILTIN_PATH_PREFIX = 'builtin:';
// The kinds of filter a package entry can have. Only extensions are changed here.
const PACKAGE_FILTERS = ['extensions', 'skills', 'prompts', 'themes'];

// Paths, as Pi compares them (utils/paths.js, not exported).

export const pathKey = (path) => (process.platform === 'win32' ? win32.resolve(path).toLowerCase() : resolve(path));

/** What makes two resolved extensions the same one. */
export const getResourceItemKey = ({ path }) => {
  if (path.startsWith(BUILTIN_PATH_PREFIX) || path.startsWith('<')) return path;
  try {
    return pathKey(realpathSync(path));
  } catch {
    return pathKey(path);
  }
};

export const isLocalSource = (source) => !/^\s*(?:npm|git|github|http|https|ssh|builtin):/.test(source);

const expandPath = (input) => {
  const path = input.trim();
  if (path === '~') return homedir();
  if (path.startsWith('~/') || (process.platform === 'win32' && path.startsWith('~\\'))) return join(homedir(), path.slice(2));
  return path.startsWith('file://') ? fileURLToPath(path) : path;
};
export const resolvePath = (input, baseDir) => {
  const path = expandPath(input);
  return isAbsolute(path) ? resolve(path) : resolve(baseDir, path);
};

/** The folder whose settings hold a scope, which relative paths in them start from. */
export const settingsFolder = ({ agentDir, cwd }, scope) => (scope === 'project' ? join(cwd, CONFIG_DIR_NAME) : agentDir);

// Settings entries: `!pattern` and `-pattern` turn off, `+pattern` turns on.

const isOverride = (entry) => /^[!+-]/.test(entry);
const patternOf = (entry) => (isOverride(entry) ? entry.slice(1) : entry);
const override = (load, pattern) => `${load ? '+' : '-'}${pattern}`;
const sourceOf = (entry) => (typeof entry === 'string' ? entry : entry.source);

const patternInPackage = ({ path, metadata }) => relative(metadata.baseDir ?? dirname(path), path);

/** How a scope's `extensions` list names an extension outside any package. */
const patternInScope = (ctx, { path, metadata }, scope) => (
  scope !== metadata.scope || metadata.source === 'builtin'
    ? path
    : relative(metadata.baseDir ?? settingsFolder(ctx, scope), path)
);
/** Every way a project's list can name it. */
const projectPatterns = (ctx, item) => new Set([
  patternInScope(ctx, item, 'project'),
  item.path,
  relative(settingsFolder(ctx, 'project'), item.path),
  ...(item.metadata.baseDir ? [relative(item.metadata.baseDir, item.path)] : []),
]);

const findProjectPackage = (ctx, { metadata }, packages) => packages.findIndex((entry) => {
  const source = sourceOf(entry);
  return source === metadata.source || (isLocalSource(source) && isLocalSource(metadata.source)
    && resolvePath(source, settingsFolder(ctx, 'project')) === resolvePath(metadata.source, settingsFolder(ctx, metadata.scope)));
});

/** Whether the user's settings load it, which is what the project gets without a choice of its own. */
export const getInheritedEnabled = (ctx, item) => (
  ctx.inheritedEnabledByKey.get(getResourceItemKey(item)) ?? (item.metadata.scope === 'user' ? item.enabled : true)
);

/** The project's own choice for an extension: `load`, `unload` or `inherit`. */
export const getProjectOverrideState = (ctx, item) => {
  const { extensions = [], packages = [] } = ctx.settingsManager.getProjectSettings();
  let entries = extensions;
  let patterns;
  if (item.metadata.origin === 'top-level') patterns = projectPatterns(ctx, item);
  else {
    const entry = packages[findProjectPackage(ctx, item, packages)];
    if (!entry?.extensions) return 'inherit';
    // An empty filter loads nothing, unless the entry only records overrides.
    if (entry.extensions.length === 0 && entry.autoload !== false) return 'unload';
    entries = entry.extensions;
    patterns = new Set([patternInPackage(item)]);
  }
  const last = entries.findLast((entry) => patterns.has(patternOf(entry)));
  if (last === undefined) return 'inherit';
  return /^[!-]/.test(last) ? 'unload' : 'load';
};

/**
 * A copy of `packages` with one entry's filter for an extension replaced;
 * `load` undefined only removes it. An entry without any filter goes back to
 * its plain source, or out when it only recorded overrides.
 */
const withPackageFilter = (packages, index, item, load) => {
  const entry = typeof packages[index] === 'string' ? { source: packages[index] } : packages[index];
  const pattern = patternInPackage(item);
  const filter = [
    ...(entry.extensions ?? []).filter((existing) => patternOf(existing) !== pattern),
    ...(load === undefined ? [] : [override(load, pattern)]),
  ];
  const { extensions: _previous, ...rest } = entry;
  const changed = filter.length > 0 ? { ...rest, extensions: filter } : rest;
  const isFiltered = PACKAGE_FILTERS.some((kind) => changed[kind] !== undefined);
  return packages.toSpliced(index, 1, ...(isFiltered ? [changed] : entry.autoload === false ? [] : [entry.source]));
};

/** Choose for one project. False when there was nothing to change. */
export const setProjectResourceOverride = (ctx, item, state) => {
  const { settingsManager } = ctx;
  const { extensions = [], packages = [] } = settingsManager.getProjectSettings();
  const load = state === 'inherit' ? undefined : state === 'load';
  const { origin, scope, source } = item.metadata;
  if (origin !== 'top-level') {
    let index = findProjectPackage(ctx, item, packages);
    let entries = packages;
    if (index === -1) {
      if (load === undefined) return false;
      const folder = settingsFolder(ctx, 'project');
      const written = isLocalSource(source) ? relative(folder, resolvePath(source, settingsFolder(ctx, scope))) || '.' : source;
      entries = [...packages, { source: written, autoload: false }];
      index = packages.length;
    }
    settingsManager.setProjectPackages(withPackageFilter(entries, index, item, load));
    return true;
  }
  const isInherited = scope === 'user' || ctx.inheritedEnabledByKey.has(getResourceItemKey(item));
  const pattern = isInherited ? item.path : patternInScope(ctx, item, 'project');
  const patterns = projectPatterns(ctx, item);
  const updated = extensions.filter((entry) => !(isOverride(entry) && patterns.has(patternOf(entry)))
    && !(load === undefined && isInherited && patternOf(entry) === pattern));
  if (load !== undefined) {
    // Project entries name inherited files to override them. Built-in paths need no entry.
    if (isInherited && source !== 'builtin' && !updated.includes(pattern)) updated.push(pattern);
    updated.push(override(load, pattern));
  }
  settingsManager.setProjectExtensionPaths(updated);
  return true;
};

/** Turn a user's extension on or off for everyone. False when its package is gone, or it is a project's own. */
export const setGlobalResourceEnabled = (ctx, item, enabled) => {
  const { settingsManager } = ctx;
  const { extensions = [], packages = [] } = settingsManager.getGlobalSettings();
  const { origin, scope, source } = item.metadata;
  if (scope !== 'user') return false;
  if (origin === 'top-level') {
    const pattern = patternInScope(ctx, item, 'user');
    settingsManager.setExtensionPaths([...extensions.filter((entry) => patternOf(entry) !== pattern), override(enabled, pattern)]);
    return true;
  }
  const index = packages.findIndex((entry) => sourceOf(entry) === source);
  if (index === -1) return false;
  settingsManager.setPackages(withPackageFilter(packages, index, item, enabled));
  return true;
};
