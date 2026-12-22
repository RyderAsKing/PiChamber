// Finding and launching other apps on macOS.

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

// Async throughout: `sips` and `mdfind` take ~200 ms per app, which would
// freeze the UI for seconds if it blocked the main process.
const run = promisify(execFile);

const DIRECTORY_APP_IDS = new Set(['terminal', 'iterm2', 'ghostty']);
const JETBRAINS_APP_IDS = new Set([
  'pycharm', 'intellij', 'webstorm', 'phpstorm', 'rider', 'rustrover', 'android-studio',
]);
const CLI_BY_APP_ID = { vscode: 'code', cursor: 'cursor', vscodium: 'codium', windsurf: 'windsurf', zed: 'zed' };

const exists = (candidate) => fs.access(candidate).then(() => true, () => false);

const findBundle = async (appName) => {
  const bundleName = appName.endsWith('.app') ? appName : `${appName}.app`;
  for (const directory of [
    '/Applications',
    '/System/Applications',
    '/System/Applications/Utilities',
    path.join(os.homedir(), 'Applications'),
  ]) {
    const candidate = path.join(directory, bundleName);
    if (await exists(candidate)) return candidate;
  }
  try {
    const { stdout } = await run('mdfind', ['-name', bundleName]);
    return stdout.split('\n').map((line) => line.trim()).find(Boolean) || null;
  } catch {
    return null;
  }
};

const readBundleIcon = async (bundlePath) => {
  const workDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'pichamber-icon-'));
  try {
    const resources = path.join(bundlePath, 'Contents', 'Resources');
    const icon = (await fs.readdir(resources)).find((entry) => entry.toLowerCase().endsWith('.icns'));
    if (!icon) return null;
    const png = path.join(workDirectory, 'icon.png');
    await run('sips', ['-s', 'format', 'png', '-Z', '32', path.join(resources, icon), '--out', png]);
    return `data:image/png;base64,${await fs.readFile(png, 'base64')}`;
  } catch {
    return null;
  } finally {
    await fs.rm(workDirectory, { recursive: true, force: true });
  }
};

export const findMacApps = async (names) => {
  const apps = [];
  for (const name of names) {
    const bundlePath = await findBundle(name);
    if (bundlePath) apps.push({ name, iconDataUrl: await readBundleIcon(bundlePath) });
  }
  return apps;
};

const launchCandidates = ({ targetPath, targetKind, appId, appName }) => {
  const isFile = targetKind === 'file';
  if (appId === 'finder') return [['open', isFile ? ['-R', targetPath] : [targetPath]]];
  if (DIRECTORY_APP_IDS.has(appId)) {
    return [['open', ['-a', appName, isFile ? path.dirname(targetPath) : targetPath]]];
  }
  const cli = CLI_BY_APP_ID[appId];
  return [
    ...(cli ? [[cli, isFile ? [targetPath] : ['-n', targetPath]]] : []),
    ...(!isFile && JETBRAINS_APP_IDS.has(appId) ? [['open', ['-na', appName, '--args', targetPath]]] : []),
    ['open', ['-a', appName, targetPath]],
  ];
};

/** Ways to open a path in an app, best first. */
export const macLaunchers = (target) => launchCandidates(target).map(([program, args]) => ({
  label: program,
  launch: () => run(program, args),
}));
