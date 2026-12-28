// What `pi config`, `pi list`, `pi install npm:<name>`, `pi update` and
// `pi remove` do for Pi extensions: listing what is configured, without paths,
// turning extensions on or off per scope (extension-overrides.js), and
// installing, updating or removing a package. extension-settings.js supplies
// the lock, queue, trust, and runtime recreation.

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DefaultPackageManager, SettingsManager } from '@earendil-works/pi-coding-agent';

import { isValidNpmPackageName } from '../extension-protocol.js';
import { DEEP_LOADED_BUILTIN_EXTENSIONS, LOADED_BUILTIN_EXTENSIONS } from './builtin-extensions.js';
import {
  BUILTIN_PATH_PREFIX,
  getInheritedEnabled,
  getProjectOverrideState,
  getResourceItemKey,
  isLocalSource,
  pathKey,
  resolvePath,
  setGlobalResourceEnabled,
  setProjectResourceOverride,
  settingsFolder,
} from './extension-overrides.js';
import { invalidArgument, SessionDaemonProtocolError } from './ipc-protocol.js';

const GROUPS = ['package', 'auto', 'settings', 'builtin'];
const MAX_ERROR_MESSAGE_LENGTH = 300;
const MAX_NAME_LENGTH = 256;
const ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const VERSION_PATTERN = /^[0-9A-Za-z.+-]{1,64}$/;
// The exact versions semver's `valid()` takes, which is what Pi calls pinned
// (`isExactNpmVersion` in core/package-manager.js).
const EXACT_VERSION_PATTERN = /^=?v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const NPM_SOURCE_PATTERN = /^npm:\s*(@?[^@]+)(?:@(.+))?$/;
const MAX_PACKAGE_JSON_BYTES = 256 * 1024;

const invalid = (message = 'The extension configuration request is invalid.') => invalidArgument(message);
const failure = (code, message) => new SessionDaemonProtocolError(code, message);

// What clients see: names and sources without server paths or credentials.

const hashId = (...parts) => createHash('sha256').update(parts.join('\0')).digest('base64url');
const displayName = (value) => String(value).replace(/\\/g, '/').slice(0, MAX_NAME_LENGTH) || 'unknown';

/** `pi config`'s name: the built-in's, `parent/file` when the parent folder is not `extensions`, else the file's. */
const extensionName = ({ path, metadata }) => {
  if (metadata.source === 'builtin') return displayName(path.slice(BUILTIN_PATH_PREFIX.length));
  const folder = basename(dirname(path));
  return displayName(folder && folder !== 'extensions' ? `${folder}/${basename(path)}` : basename(path));
};

/** Removes URL userinfo (`user:token@`) from any `scheme://` authority. */
const stripUrlCredentials = (value) => value.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/?#\s]*@/g, '$1');

const packageKind = (source) => {
  if (isLocalSource(source)) return 'local';
  return source.trim().startsWith('npm:') ? 'npm' : 'git';
};

/** npm and git: as written in settings, credentials stripped. Local: the folder name only. */
export const displayPackageSource = (source, baseDir) => (
  packageKind(source) === 'local'
    ? displayName(basename(resolvePath(source, baseDir)) || 'local')
    : stripUrlCredentials(source.trim()).slice(0, MAX_NAME_LENGTH)
);

/** Pi never updates an npm source written with an exact version. */
const isPinned = (source) => EXACT_VERSION_PATTERN.test(NPM_SOURCE_PATTERN.exec(source.trim())?.[2]?.trim() ?? '');

/** What Pi takes for the same package: npm by name, local by path, git as written. */
const packageIdentity = (source, baseDir) => {
  const kind = packageKind(source);
  if (kind === 'npm') return `npm:${NPM_SOURCE_PATTERN.exec(source.trim())?.[1] ?? source.trim().slice('npm:'.length)}`;
  return kind === 'git' ? `git:${stripUrlCredentials(source.trim())}` : `local:${pathKey(resolvePath(source, baseDir))}`;
};
const packageId = (scope, identity) => hashId('package', scope, identity);

/** The name, version, and PiChamber plugin marker in an installed package's own package.json. */
const readInstalledPackage = (installedPath) => {
  try {
    const file = join(installedPath, 'package.json');
    if (statSync(file).size > MAX_PACKAGE_JSON_BYTES) return {};
    const { name, version, pichamber } = JSON.parse(readFileSync(file, 'utf8'));
    return {
      ...(isValidNpmPackageName(name) ? { name } : {}),
      ...(typeof version === 'string' && VERSION_PATTERN.test(version) ? { version } : {}),
      ...(Number.isFinite(pichamber?.apiVersion) ? { pichamber: true } : {}),
    };
  } catch {
    return {};
  }
};

/** Error text from npm, git, or Pi: server paths and credentials removed, length capped. */
export const sanitizeErrorMessage = (message, knownPaths = []) => {
  const withoutKnown = knownPaths.filter((path) => path.length > 1).toSorted((a, b) => b.length - a.length)
    .reduce((text, path) => text.replaceAll(path, '<path>'), String(message ?? ''));
  const text = stripUrlCredentials(withoutKnown)
    .replace(/(^|[\s'"`(=:])(?:[A-Za-z]:)?~?[\\/](?!\/)[^\s'"`)]*/g, '$1<path>')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > MAX_ERROR_MESSAGE_LENGTH) return `${text.slice(0, MAX_ERROR_MESSAGE_LENGTH - 3)}...`;
  return text || 'The operation failed.';
};

const groupOf = ({ origin, source }) => {
  if (origin === 'package') return 'package';
  return source === 'builtin' || source === 'auto' ? source : 'settings';
};

const isPiOfflineEnv = () => {
  const value = process.env.PI_OFFLINE;
  return typeof value === 'string' && ['1', 'true', 'yes'].includes(value.trim().toLowerCase());
};

/**
 * Everywhere below, `target` is `{ cwd, directory?, trusted }`: the project a
 * request names and whether it is trusted, and `cwd`, where the global view
 * resolves without one.
 */
export const createExtensionConfig = ({
  agentDir,
  createSettingsManager = ({ cwd, projectTrusted }) => SettingsManager.create(cwd, agentDir, { projectTrusted }),
  createPackageManager = (options) => new DefaultPackageManager(options),
  isOffline = isPiOfflineEnv,
}) => {
  const builtinExtensions = [...LOADED_BUILTIN_EXTENSIONS, ...DEEP_LOADED_BUILTIN_EXTENSIONS].map(({ name }) => name);

  /** Pi's managers for a target. An untrusted project's settings are not read. */
  const openPi = (target) => {
    const cwd = target.directory ?? target.cwd;
    const projectTrusted = Boolean(target.directory && target.trusted);
    const settingsManager = createSettingsManager({ cwd, agentDir, projectTrusted });
    const packageManager = createPackageManager({ cwd, agentDir, settingsManager, builtinExtensions });
    const packages = () => packageManager.listConfiguredPackages().map((pkg) => {
      const baseDir = settingsFolder({ agentDir, cwd }, pkg.scope);
      const identity = packageIdentity(pkg.source, baseDir);
      return { ...pkg, baseDir, identity, id: packageId(pkg.scope, identity) };
    });
    return { cwd, agentDir, settingsManager, packageManager, packages };
  };

  /** Both views, as `pi config` builds them: the user's alone, and the project's over it. */
  const readViews = async (target) => {
    // Never installs: a missing package is skipped and shows `installed: false`.
    const read = async (view) => {
      const pi = openPi(view);
      return { ...pi, resolved: await pi.packageManager.resolve(async () => 'skip') };
    };
    const global = await read({ ...target, trusted: false });
    const project = target.directory && target.trusted ? await read(target) : undefined;
    const inheritedEnabledByKey = new Map(global.resolved.extensions.map((item) => [getResourceItemKey(item), item.enabled]));
    // An extension the global view lists belongs to the user in both views, so
    // the same file or built-in keeps one id.
    const byId = ({ resolved }) => new Map(resolved.extensions.map((item) => {
      const key = getResourceItemKey(item);
      return [hashId('extensions', inheritedEnabledByKey.has(key) ? 'user' : item.metadata.scope, key), item];
    }));
    return {
      global: { ...global, inheritedEnabledByKey, items: byId(global) },
      project: project && { ...project, inheritedEnabledByKey, items: byId(project) },
    };
  };

  const errorText = (error, cwd) => sanitizeErrorMessage(error?.message ?? error, [agentDir, cwd, homedir()]);

  const listPackages = ({ settingsManager, packages }) => {
    const configured = packages();
    // A project entry with `autoload: false` for a package the user already
    // has is where Pi keeps that project's overrides. It is not a second
    // package: its extensions stay listed under the user's.
    const ofUser = new Set(configured.filter(({ scope }) => scope === 'user').map(({ identity }) => identity));
    const overrides = new Set((settingsManager.getProjectSettings().packages ?? [])
      .filter(({ autoload }) => autoload === false).map(({ source }) => source));
    return configured
      .filter(({ scope, source, identity }) => !(scope === 'project' && ofUser.has(identity) && overrides.has(source)))
      .map(({ id, source, scope, baseDir, installedPath, filtered }) => ({
        written: source,
        shown: {
          id,
          source: displayPackageSource(source, baseDir),
          scope,
          kind: packageKind(source),
          installed: Boolean(installedPath),
          filtered,
          ...(isPinned(source) ? { pinned: true } : {}),
          ...readInstalledPackage(installedPath),
        },
      }))
      .sort(({ shown: a }, { shown: b }) => (a.scope === b.scope ? a.source.localeCompare(b.source) : a.scope === 'user' ? -1 : 1));
  };

  const listExtensions = ({ global, project }, packages) => {
    const rows = [...new Set([...global.items.keys(), ...(project?.items.keys() ?? [])])].map((id) => {
      const ofUser = global.items.get(id);
      const ofProject = project?.items.get(id);
      const item = ofUser ?? ofProject;
      const { scope, source } = item.metadata;
      const rank = packages.findIndex(({ written, shown }) => written === source && shown.scope === scope);
      const group = groupOf(item.metadata);
      return {
        rank,
        shown: {
          id,
          name: extensionName(item),
          group,
          ...(group === 'package' && rank !== -1 ? { packageId: packages[rank].shown.id } : {}),
          scope: ofUser ? 'user' : scope,
          ...(ofUser ? { global: ofUser.enabled } : {}),
          ...(ofProject ? {
            project: {
              state: getProjectOverrideState(project, ofProject),
              inherited: getInheritedEnabled(project, ofProject),
              enabled: ofProject.enabled,
            },
          } : {}),
        },
      };
    });
    return rows.sort((one, other) => {
      const [a, b] = [one.shown, other.shown];
      if (a.group !== b.group) return GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group);
      if (a.group === 'package' && one.rank !== other.rank) return one.rank - other.rank;
      if (a.scope !== b.scope) return a.scope === 'user' ? -1 : 1;
      return a.name.localeCompare(b.name);
    }).map(({ shown }) => shown);
  };

  /**
   * The replacements of a live runtime (extension-replacements.js) without
   * their file paths: what took over is the row it has in this list, or only
   * its name.
   */
  const listReplaced = ({ plugins, builtins }, { global, project }, extensions) => {
    const idByKey = new Map([...(project?.items ?? []), ...global.items].map(([id, item]) => [getResourceItemKey(item), id]));
    const row = ({ registers, by }) => {
      const id = by && idByKey.get(getResourceItemKey(by));
      return {
        ...(registers ? { registers: { kind: registers.kind, name: displayName(registers.name) } } : {}),
        by: by && (id ? { id, name: extensions.find((extension) => extension.id === id).name } : { name: displayName(by.name) }),
      };
    };
    return [
      ...plugins.map((plugin) => ({ kind: 'plugin', id: plugin.id, ...row(plugin) })),
      ...builtins.filter(({ path }) => idByKey.has(path)).map((builtin) => ({ kind: 'builtin', id: idByKey.get(builtin.path), ...row(builtin) })),
    ];
  };

  /** `replacements` is what a live runtime left out; without it the answer has no `replaced`, which means unknown. */
  const list = async (target, replacements) => {
    const views = await readViews(target);
    const packages = listPackages(views.project ?? views.global);
    const extensions = listExtensions(views, packages);
    const failures = new Map();
    for (const { cwd, resolved } of [views.global, views.project].filter(Boolean)) {
      for (const { source, scope, message } of resolved.installFailures ?? []) {
        const shown = displayPackageSource(source, settingsFolder({ agentDir, cwd }, scope));
        failures.set(`${scope}\0${shown}`, { source: shown, message: errorText(message, cwd) });
      }
    }
    return {
      ...(target.directory ? { directory: target.directory } : {}),
      project: { available: Boolean(target.directory), trusted: Boolean(views.project) },
      packages: packages.map(({ shown }) => shown),
      extensions,
      installFailures: [...failures.values()],
      ...(replacements ? { replaced: listReplaced(replacements, views, extensions) } : {}),
    };
  };

  // Changes.

  // Pi collects settings errors instead of throwing them.
  const assertNoSettingsErrors = (settingsManager, verb) => {
    if (settingsManager.drainErrors().length > 0) throw failure('PI_SETTINGS_INVALID', `Pi settings could not be ${verb}.`);
  };
  const commit = async (settingsManager) => {
    await settingsManager.flush();
    assertNoSettingsErrors(settingsManager, 'written');
  };
  const assertScope = (target, scope) => {
    if (scope !== 'project') return;
    if (!target.directory) throw invalid('Project scope requires a directory.');
    if (!target.trusted) throw failure('PROJECT_UNTRUSTED', 'The project is not trusted.');
  };
  const requireId = ({ id }) => {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw invalid();
    return id;
  };

  /** Write one switch: `{ id, scope, enabled }`, or `{ id, scope: 'project', state }`. The caller holds the Pi config lock. */
  const set = async (target, payload) => {
    const id = requireId(payload);
    const { scope, enabled, state } = payload;
    const isSwitch = typeof enabled === 'boolean' && state === undefined;
    const isOverride = scope === 'project' && enabled === undefined && ['inherit', 'load', 'unload'].includes(state);
    if (!['global', 'project'].includes(scope) || !(isSwitch || isOverride)) throw invalid();
    assertScope(target, scope);
    const views = await readViews(target);
    const item = views[scope].items.get(id);
    if (!item) {
      if (scope === 'global' && views.project?.items.has(id)) throw invalid('Only user resources can be changed in global scope.');
      throw failure('RESOURCE_NOT_FOUND', 'The requested extension was not found.');
    }
    // Writes go through a fresh manager so nothing the listing cached is written back.
    const { settingsManager } = openPi(target);
    assertNoSettingsErrors(settingsManager, 'read');
    const ctx = { ...views[scope], settingsManager };
    if (scope === 'global') {
      if (!setGlobalResourceEnabled(ctx, item, enabled)) throw failure('PACKAGE_NOT_CONFIGURED', 'The package is no longer configured.');
      await commit(settingsManager);
      return;
    }
    // On/off keeps no project entry when the project would get that value
    // anyway. The client cannot decide this: its copy of the global value may
    // be older than a change made in a terminal or another tab.
    const wanted = state ?? (enabled === getInheritedEnabled(ctx, item) ? 'inherit' : enabled ? 'load' : 'unload');
    if (setProjectResourceOverride(ctx, item, wanted)) await commit(settingsManager);
  };

  /** The configured package an id names, with Pi's managers for it. */
  const findPackage = (target, id) => {
    const pi = openPi(target);
    const pkg = pi.packages().find((candidate) => candidate.id === id);
    if (!pkg) throw failure('RESOURCE_NOT_FOUND', 'The requested package was not found.');
    assertScope(target, pkg.scope);
    return { ...pi, pkg };
  };

  /**
   * Run a package command. npm or git missing from the server (a spawn ENOENT,
   * as in a container without npm) gets its own code so the client does not
   * blame the network; any other failure is `code`.
   */
  const runCommand = async (code, cwd, command) => {
    try {
      return await command();
    } catch (error) {
      const isMissing = error?.code === 'ENOENT' && String(error.syscall).startsWith('spawn');
      throw failure(isMissing ? 'PACKAGE_COMMAND_MISSING' : code, errorText(error, cwd));
    }
  };

  /**
   * `pi install npm:<name>` in two steps so the npm download holds no lock:
   * `serializeInstall` runs Pi's `install` (one npm run at a time), then
   * `withWriteLock(write)` runs `write(freshTarget)` under the shared Pi config
   * lock to add the source to settings. `resolveTarget` reads the target again
   * when the queued npm step starts, so trust revoked while it waited stops it.
   * Resolves `{ installedId }`, the new package's list id.
   */
  const installPackage = async (target, { name, scope, offline }, {
    serializeInstall = (run) => run(),
    withWriteLock = (write) => write(target),
    resolveTarget = () => target,
  } = {}) => {
    // A bare npm name only: no version, and no git, URL, or local source.
    if (!isValidNpmPackageName(name)) throw invalid('Only an npm package name can be installed.');
    if (!['user', 'project'].includes(scope)) throw invalid();
    if (offline === true || isOffline()) throw failure('OFFLINE_MODE', 'npm packages cannot be installed in offline mode.');
    const source = `npm:${name}`;
    const installedId = packageId(scope, source);
    const options = { local: scope === 'project' };
    const openWithout = (current) => {
      assertScope(current, scope);
      const pi = openPi(current);
      if (pi.packages().some(({ id }) => id === installedId)) {
        throw failure('PACKAGE_ALREADY_INSTALLED', 'The package is already installed in that scope.');
      }
      return pi;
    };
    openWithout(target);
    await serializeInstall(async () => {
      const current = await resolveTarget();
      assertScope(current, scope);
      const { packageManager, cwd } = openPi(current);
      await runCommand('PACKAGE_INSTALL_FAILED', cwd, () => packageManager.install(source, options));
    });
    await withWriteLock(async (fresh) => {
      // Trust and settings can change while npm runs: check again.
      const { settingsManager, packageManager } = openWithout(fresh);
      assertNoSettingsErrors(settingsManager, 'read');
      // The package files are installed by now and stay if this write fails;
      // Pi's own `installAndPersist` leaves them the same way. Report the
      // failed write, never success.
      try {
        packageManager.addSourceToSettings(source, options);
      } catch {
        throw failure('PI_SETTINGS_INVALID', 'Pi settings could not be written.');
      }
      await commit(settingsManager);
    });
    return { installedId };
  };

  /**
   * `pi update <source>` for one configured npm or git package, in
   * `serializeInstall`'s queue with no lock held. Pi updates every entry with
   * the same identity in the settings it can read.
   */
  const updatePackage = async (target, payload, { serializeInstall = (run) => run(), resolveTarget = () => target } = {}) => {
    const id = requireId(payload);
    const findUpdatable = (current) => {
      const found = findPackage(current, id);
      if (packageKind(found.pkg.source) === 'local') throw invalid('A local package has nothing to update.');
      if (isPinned(found.pkg.source)) throw failure('PACKAGE_PINNED', 'The package is pinned to a version.');
      if ((payload?.offline === true || isOffline()) && packageKind(found.pkg.source) === 'npm') {
        throw failure('OFFLINE_MODE', 'npm packages cannot be updated in offline mode.');
      }
      return found;
    };
    findUpdatable(target);
    await serializeInstall(async () => {
      // Trust and settings can change while this waits in the queue.
      const { packageManager, cwd, pkg } = findUpdatable(await resolveTarget());
      await runCommand('PACKAGE_UPDATE_FAILED', cwd, () => packageManager.update(pkg.source));
    });
  };

  /** `pi remove` for one configured package. The caller holds the Pi config lock. PiChamber deletes no path itself. */
  const removePackage = async (target, payload) => {
    const { cwd, settingsManager, packageManager, pkg } = findPackage(target, requireId(payload));
    assertNoSettingsErrors(settingsManager, 'read');
    // Pi matches the source as if it were typed after `pi remove`: a relative
    // local path is read against the working directory. Settings keep it
    // relative to their own folder, so a local package goes in as the
    // absolute path it names there.
    const source = packageKind(pkg.source) === 'local' ? resolvePath(pkg.source, pkg.baseDir) : pkg.source;
    const removed = await runCommand('PACKAGE_REMOVE_FAILED', cwd, () => (
      packageManager.removeAndPersist(source, { local: pkg.scope === 'project' })));
    // The package files may already be gone here. A settings write that
    // fails now leaves an entry for a missing package: report it, never
    // success.
    await commit(settingsManager);
    if (!removed) throw failure('PACKAGE_NOT_CONFIGURED', 'Pi settings had no entry for the package.');
  };

  return { list, set, installPackage, updatePackage, removePackage };
};
