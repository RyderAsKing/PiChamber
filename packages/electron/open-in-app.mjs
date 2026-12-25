// "Open in…": which apps are installed, and opening a path in one of them.

import { shell } from 'electron';
import log from 'electron-log/main.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolvePiChamberDataPath } from '@pi-chamber/web/server/lib/pichamber-data-dir.js';

import { isMac, isWindows } from './desktop-context.mjs';
import { text } from './host-records.mjs';
import { buildLinuxInstalledApps, buildLinuxOpenSpecs, readLinuxDesktopEntries } from './linux-app-discovery.mjs';
import { findMacApps, macLaunchers } from './mac-apps.mjs';
import { validateLocalPath } from './path-open-utils.mjs';
import { launchDetached } from './process-launch.mjs';
import { emitToAllWindows } from './window-utils.mjs';
import { findWindowsApps, windowsLaunchers } from './windows-apps.mjs';

const CACHE_TTL_SECONDS = 60 * 60 * 24;
const DESKTOP_ENTRIES_TTL_MS = 30_000;

let desktopEntries = { expiresAt: 0, promise: null };

const readDesktopEntriesCached = () => {
  if (desktopEntries.expiresAt < Date.now()) {
    desktopEntries = { expiresAt: Date.now() + DESKTOP_ENTRIES_TTL_MS, promise: readLinuxDesktopEntries() };
  }
  return desktopEntries.promise;
};

/** Open with the desktop's default app; a file is shown in its folder instead. */
const openWithDefault = async ({ targetPath, targetKind }) => {
  if (targetKind === 'file') {
    shell.showItemInFolder(targetPath);
    return;
  }
  const error = await shell.openPath(targetPath);
  if (error) throw new Error(error);
};

const linuxLaunchers = async (target) => {
  const specs = buildLinuxOpenSpecs({ ...target, entries: await readDesktopEntriesCached() });
  return specs.map((spec) => spec.kind === 'default'
    ? { label: 'default opener', launch: () => openWithDefault(target) }
    : { label: spec.program, launch: () => launchDetached(spec.program, spec.args) });
};

const launchersFor = (target) => {
  if (isMac) return macLaunchers(target);
  return isWindows ? windowsLaunchers(target) : linuxLaunchers(target);
};

/** Open a project folder or a file (`targetKind`) in an app, trying each way to launch it. */
export const openInApp = async ({ targetPath, targetKind, appId, appName }) => {
  const target = { targetKind, appId: text(appId).toLowerCase(), appName: text(appName) };
  if (!target.appId || !target.appName) throw new Error('App id and app name are required');
  ({ path: target.targetPath } = await validateLocalPath(targetPath, targetKind === 'file' ? 'File path' : 'Project path'));

  const failures = [];
  for (const { label, launch } of await launchersFor(target)) {
    try {
      await launch();
      return;
    } catch (error) {
      failures.push(`${label}: ${error.message}`);
    }
  }
  throw new Error(`Failed to open in ${target.appName}: ${failures.join('; ') || 'no launch candidates'}`);
};

const findInstalledApps = async (names) => {
  if (isMac) return findMacApps(names);
  if (isWindows) return findWindowsApps(names);
  return buildLinuxInstalledApps(names, { entries: await readDesktopEntriesCached() });
};

const cachePath = () => resolvePiChamberDataPath('discovered-apps.json');

const refreshInstalledApps = async (names) => {
  const apps = await findInstalledApps(names);
  await fs.mkdir(path.dirname(cachePath()), { recursive: true });
  await fs.writeFile(cachePath(), JSON.stringify({ updatedAt: Math.floor(Date.now() / 1000), apps }, null, 2));
  emitToAllWindows('pichamber:installed-apps-updated', apps);
};

/** Cached answer at once; a refresh is announced with `pichamber:installed-apps-updated`. */
export const getInstalledApps = async ({ apps, force }) => {
  let cache = null;
  try {
    cache = JSON.parse(await fs.readFile(cachePath(), 'utf8'));
  } catch {
  }
  const isCacheStale = !cache || Date.now() / 1000 - Number(cache.updatedAt || 0) > CACHE_TTL_SECONDS;
  if (isCacheStale || force === true) {
    const names = new Set((Array.isArray(apps) ? apps : []).map(text).filter(Boolean));
    refreshInstalledApps([...names]).catch((error) => log.warn('[electron] failed to look for installed apps', error));
  }
  return { apps: Array.isArray(cache?.apps) ? cache.apps : [], hasCache: Boolean(cache), isCacheStale };
};
