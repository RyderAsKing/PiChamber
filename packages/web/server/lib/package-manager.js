import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { claimUpdateJob, updateUpdateJob } from './update-job-store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PACKAGE_NAME = '@pi-chamber/web';
const PACKAGE_PATH_SEGMENTS = PACKAGE_NAME.split('/');
const NPM_REGISTRY_URL = `https://registry.npmjs.org/${encodeURIComponent(PACKAGE_NAME)}`;
const OFFICIAL_GITHUB_REPO = 'ryderasking/pichamber';
const CHANGELOG_BASE_URL = 'https://raw.githubusercontent.com/RyderAsKing/PiChamber';
const GITHUB_RELEASES_URL = 'https://github.com/RyderAsKing/PiChamber/releases';
const GITHUB_RELEASES_API_URL = 'https://api.github.com/repos/RyderAsKing/PiChamber/releases';
let cachedDetectedPm = null;
const TRUSTED_UPDATE_REASONS = new Set([
  'forced-env',
  'install-path-owner',
  'global-root-owner',
  'cached',
]);
const UPDATE_PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const RELEASE_CANDIDATE_PATTERN = /^\d+\.\d+\.\d+-rc\.[1-9]\d*$/;

export function normalizeServerUpdateChannel(value) {
  return value === 'rc' ? 'rc' : 'stable';
}

// The hosted update API is intentionally opt-in. When PICHAMBER_UPDATE_API_URL
// is absent or blank the web/CLI surface MUST NOT contact a hosted API and
// MUST NOT substitute a placeholder host; the npm-registry fallback in
// `checkForUpdates` is authoritative only when the published package
// repository is RyderAsKing/PiChamber.
function getConfiguredUpdateCheckUrl() {
  const override = typeof process.env.PICHAMBER_UPDATE_API_URL === 'string'
    ? process.env.PICHAMBER_UPDATE_API_URL.trim()
    : '';
  return override.length > 0 ? override : null;
}

const HOST_PLATFORMS = { darwin: 'macos', win32: 'windows', linux: 'linux' };
const HOST_ARCHES = { arm64: 'arm64', x64: 'x64' };
const oneOf = (values, value, fallback) => (values.includes(value) ? value : fallback);

const normalizeAppType = (value) => oneOf(['web', 'desktop-electron', 'mobile-capacitor'], value, 'web');
const hostPlatform = () => HOST_PLATFORMS[process.platform] ?? 'web';
const hostArch = () => HOST_ARCHES[process.arch] ?? 'unknown';
const normalizePlatform = (value) => (
  oneOf(['macos', 'windows', 'linux', 'web', 'android', 'ios'], value, hostPlatform())
);

async function resolveAndroidApkUrl(version) {
  try {
    const response = await fetch(`${GITHUB_RELEASES_API_URL}/tags/v${version}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'pichamber-update-check',
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return undefined;

    const release = await response.json();
    const apkAssets = Array.isArray(release?.assets)
      ? release.assets.filter((asset) => (
        typeof asset?.name === 'string'
        && asset.name.toLowerCase().endsWith('.apk')
        && typeof asset.browser_download_url === 'string'
      ))
      : [];
    const canonicalAsset = apkAssets.find((asset) => /^PiChamber-.+-\d+-android\.apk$/i.test(asset.name));
    return canonicalAsset?.browser_download_url;
  } catch {
    return undefined;
  }
}

async function checkForUpdatesFromApi(currentVersion, options = {}) {
  const updateCheckUrl = getConfiguredUpdateCheckUrl();
  if (!updateCheckUrl) {
    // No configured hosted API: stay on the authoritative npm/GitHub path.
    return null;
  }
  try {
    const appType = normalizeAppType(options.appType);
    const isApp = appType !== 'web';
    const payload = {
      appType,
      deviceClass: oneOf(['mobile', 'tablet', 'desktop'], options.deviceClass, 'unknown'),
      platform: isApp ? normalizePlatform(options.platform) : hostPlatform(),
      arch: isApp ? oneOf(['arm64', 'x64', 'unknown'], options.arch, hostArch()) : hostArch(),
      channel: normalizeServerUpdateChannel(options.channel),
      currentVersion,
      instanceMode: options.instanceMode || 'unknown',
    };

    const response = await fetch(updateCheckUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) return null;
    const data = await response.json();
    if (typeof data?.latestVersion !== 'string') return null;

    return {
      version: data.latestVersion,
      body: typeof data.releaseNotes === 'string' ? data.releaseNotes : undefined,
      nextSuggestedCheckInSec: Number.isFinite(data.nextSuggestedCheckInSec) ? data.nextSuggestedCheckInSec : undefined,
    };
  } catch {
    return null;
  }
}

function normalizePathForComparison(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  const normalized = path.normalize(path.resolve(filePath));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function getComparablePaths(filePath) {
  const paths = new Set();
  const normalized = normalizePathForComparison(filePath);
  if (normalized) {
    paths.add(normalized);
  }

  try {
    const realPath = fs.realpathSync.native ? fs.realpathSync.native(filePath) : fs.realpathSync(filePath);
    const normalizedRealPath = normalizePathForComparison(realPath);
    if (normalizedRealPath) {
      paths.add(normalizedRealPath);
    }
  } catch {
  }

  return paths;
}

function isSamePath(left, right) {
  const known = getComparablePaths(right);
  return [...getComparablePaths(left)].some((value) => known.has(value));
}

function getCurrentPackagePath() {
  return path.resolve(__dirname, '..', '..');
}

function getPackagePathForGlobalRoot(rootPath) {
  return path.join(rootPath, ...PACKAGE_PATH_SEGMENTS);
}

function getUniquePaths(paths) {
  const seen = new Set();
  const result = [];
  for (const value of paths) {
    const normalized = normalizePathForComparison(value);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(path.resolve(value));
  }
  return result;
}

// cmd.exe expands %VAR% (and !VAR! when the registry turns delayed expansion
// on, which /d does not undo) and treats quotes specially even inside a quoted
// token, so a probe argument carrying one of these is refused, not escaped.
const WINDOWS_UNSAFE_PROBE_ARG = /["%!\r\n\0]/;

// Shapes a package-manager probe for spawn/spawnSync. On Windows, npm, pnpm,
// and Yarn are .cmd shims: Node cannot resolve them without a shell and
// refuses to run a .cmd directly (CVE-2024-27980). Those probes go through
// `cmd.exe /d /s /c` with every token quoted, so a command path with spaces
// works. Real .exe binaries (bun.exe) and every POSIX probe spawn directly.
// Returns null when a token cannot be quoted safely.
export function getPackageManagerProbeSpawn(command, args, baseOptions = {}) {
  if (process.platform !== 'win32' || /\.exe$/i.test(command)) {
    return { command, args, options: baseOptions };
  }
  const tokens = [command, ...args];
  if (tokens.some((token) => typeof token !== 'string' || !token || WINDOWS_UNSAFE_PROBE_ARG.test(token))) {
    return null;
  }
  const line = tokens.map((token) => `"${token}"`).join(' ');
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    options: { ...baseOptions, windowsVerbatimArguments: true },
  };
}

/** What a package manager command printed, or null when it could not run or failed. */
function readCommandOutput(command, args, timeout = 10_000) {
  try {
    const probe = getPackageManagerProbeSpawn(command, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout,
      windowsHide: true,
    });
    const result = probe && spawnSync(probe.command, probe.args, probe.options);
    return result?.status === 0 ? String(result.stdout ?? '').trim() : null;
  } catch {
    return null;
  }
}

/** The command that runs a package manager here, or null when none does. */
function findPackageManagerCommand(pm) {
  return getPackageManagerCommandCandidates(pm)
    .find((candidate) => readCommandOutput(candidate, ['--version'], 5000) !== null) ?? null;
}

const onWindows = () => process.platform === 'win32';
const prefixDirs = (prefix) => ({
  bin: prefix && (onWindows() ? prefix : path.join(prefix, 'bin')),
  root: prefix && (onWindows() ? path.join(prefix, 'node_modules') : path.join(prefix, 'lib', 'node_modules')),
});

/** Where each package manager keeps global commands and packages. `ask` returns what it prints, or null. */
const GLOBAL_DIRS = {
  npm(ask) {
    const prefix = prefixDirs(ask(['prefix', '-g']));
    return { bins: [prefix.bin], roots: [ask(['root', '-g']), prefix.root] };
  },
  pnpm(ask) {
    const prefix = prefixDirs(ask(['prefix', '-g']));
    return { bins: [ask(['bin', '-g']), prefix.bin], roots: [ask(['root', '-g']), prefix.root] };
  },
  yarn(ask) {
    const dir = ask(['global', 'dir']);
    return { bins: [ask(['global', 'bin'])], roots: [dir && path.join(dir, 'node_modules')] };
  },
  bun(ask) {
    const bin = ask(['pm', 'bin', '-g']);
    return {
      bins: [bin],
      roots: bin ? [path.resolve(bin, '..', 'install', 'global', 'node_modules'), path.resolve(bin, '..', '..', 'node_modules')] : [],
    };
  },
};

function readGlobalDirs(pm) {
  const command = findPackageManagerCommand(pm);
  if (!command) return { bins: [], roots: [] };
  const { bins, roots } = GLOBAL_DIRS[pm]((args) => readCommandOutput(command, args) || null);
  return { bins: getUniquePaths(bins), roots: getUniquePaths(roots) };
}

/** Every folder where this package manager could have put PiChamber. */
function getGlobalPackagePaths(pm) {
  const { bins, roots } = readGlobalDirs(pm);
  const packagePaths = [];
  for (const bin of bins) {
    const binaryPath = path.join(bin, onWindows() ? 'pichamber.cmd' : 'pichamber');
    if (!fs.existsSync(binaryPath)) continue;
    try {
      packagePaths.push(path.resolve(fs.realpathSync.native(binaryPath), '..', '..'));
    } catch {
    }
  }
  return getUniquePaths([...packagePaths, ...roots.map(getPackagePathForGlobalRoot)]);
}

const ownsCurrentInstall = (pm) => (
  getGlobalPackagePaths(pm).some((candidate) => isSamePath(getCurrentPackagePath(), candidate))
);

const detectionDetails = (packageManager, reason) => ({
  packageManager,
  reason,
  packagePath: getCurrentPackagePath(),
  packageManagerCommand: findPackageManagerCommand(packageManager) ?? packageManager,
  globalNodeModulesRoot: readGlobalDirs(packageManager).roots[0] || null,
});

const cacheTrustedDetection = (packageManager, reason) => {
  cachedDetectedPm = packageManager;
  return detectionDetails(packageManager, reason);
};

/** The package manager that started this process, when it says so. */
function detectInvokingPackageManager() {
  const userAgent = process.env.npm_config_user_agent || '';
  const execPath = process.env.npm_execpath || '';
  const names = ['pnpm', 'yarn', 'bun', 'npm'];
  return names.find((name) => userAgent.startsWith(name)) ?? names.find((name) => execPath.includes(name));
}

/** Runs dozens of commands and waits for each: the server asks `detectPackageManagerDetailsAsync` instead. */
export function detectPackageManagerDetails() {
  if (process.env.PICHAMBER_RUNTIME === 'desktop') return DESKTOP_DETAILS;
  if (cachedDetectedPm) return detectionDetails(cachedDetectedPm, 'cached');

  const forcedPm = process.env.PICHAMBER_PACKAGE_MANAGER?.trim();
  if (UPDATE_PACKAGE_MANAGERS.has(forcedPm) && findPackageManagerCommand(forcedPm)) {
    return cacheTrustedDetection(forcedPm, 'forced-env');
  }

  // First prefer the package manager that demonstrably owns the current install.
  const installPathPm = detectPackageManagerFromInstallPath(getCurrentPackagePath());
  if (installPathPm && ownsCurrentInstall(installPathPm)) {
    return cacheTrustedDetection(installPathPm, 'install-path-owner');
  }
  const owner = ['pnpm', 'yarn', 'bun', 'npm'].find(ownsCurrentInstall);
  if (owner) return cacheTrustedDetection(owner, 'global-root-owner');

  // Fall back to weaker hints only when ownership cannot be established. A
  // hint still counts only if that package manager lists the package.
  const hintedPm = detectInvokingPackageManager()
    ?? detectPackageManagerFromInvocationPath(process.argv?.[1])
    ?? installPathPm;
  if (hintedPm && isPackageInstalledWith(hintedPm)) return detectionDetails(hintedPm, 'hinted-visible-install');
  const runtimePm = detectPackageManagerFromRuntimePath(process.execPath);
  if (runtimePm && isPackageInstalledWith(runtimePm)) return detectionDetails(runtimePm, 'runtime-visible-install');
  const visiblePm = ['pnpm', 'yarn', 'bun', 'npm'].find(isPackageInstalledWith);
  if (visiblePm) return detectionDetails(visiblePm, 'last-resort-visible-install');

  // Not one package manager answered `--version`: report that instead of
  // implying the install itself is unsupported.
  const anyRuns = [...UPDATE_PACKAGE_MANAGERS].some(findPackageManagerCommand);
  return detectionDetails('npm', anyRuns ? 'default-fallback' : 'package-manager-unavailable');
}

// The desktop app is a bundle that updates itself, and probing from its
// in-process server would freeze the UI.
const DESKTOP_DETAILS = {
  packageManager: 'electron',
  reason: 'desktop-runtime',
  packagePath: null,
  packageManagerCommand: null,
  globalNodeModulesRoot: null,
};
let detectionPromise = null;

// The server must never block its event loop on package-manager probing: the
// detection above runs dozens of commands with multi-second timeouts, which
// once stalled every HTTP request for ~36s after UI boot. One child process
// (`package-manager-detect-child.js`) runs it for the server, so the server
// forks once. The answer is kept for the process lifetime (install ownership
// cannot change while the server runs) and shared by concurrent update checks.
const DETECTION_CHILD_PATH = path.join(__dirname, 'package-manager-detect-child.js');
const DETECTION_CHILD_TIMEOUT_MS = 180000;

/** The helper's answer, or null when it could not run or gave none. */
function runDetectionChild() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [DETECTION_CHILD_PATH], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, PICHAMBER_DETECT_INVOKED_PATH: process.argv?.[1] || '' },
      timeout: DETECTION_CHILD_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      windowsHide: true,
    });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.on('error', () => resolve(null));
    child.on('close', (code) => {
      try {
        const details = code === 0 ? JSON.parse(stdout) : null;
        resolve(typeof details?.packageManager === 'string' && typeof details.reason === 'string' ? details : null);
      } catch {
        resolve(null);
      }
    });
  }).catch(() => null);
}

export function detectPackageManagerDetailsAsync() {
  if (process.env.PICHAMBER_RUNTIME === 'desktop') return Promise.resolve(DESKTOP_DETAILS);
  detectionPromise ??= runDetectionChild().then((details) => {
    if (details) return details;
    // Asked again next time: the machine may only have been busy.
    detectionPromise = null;
    return {
      packageManager: 'npm',
      reason: 'package-manager-unavailable',
      packagePath: getCurrentPackagePath(),
      packageManagerCommand: 'npm',
      globalNodeModulesRoot: null,
    };
  });
  return detectionPromise;
}

export function resetPackageManagerDetectionCacheForTests() {
  cachedDetectedPm = null;
  detectionPromise = null;
}

export function resolveTrustedUpdatePackageManager(details = detectPackageManagerDetails()) {
  if (
    details
    && TRUSTED_UPDATE_REASONS.has(details.reason)
    && UPDATE_PACKAGE_MANAGERS.has(details.packageManager)
  ) {
    return details.packageManager;
  }
  return null;
}

function isSourceCheckout(packagePath, existsSync = fs.existsSync) {
  const parent = path.dirname(packagePath);
  if (path.basename(packagePath) !== 'web' || path.basename(parent) !== 'packages') return false;
  const repositoryRoot = path.dirname(parent);
  return existsSync(path.join(repositoryRoot, 'package.json'))
    && existsSync(path.join(repositoryRoot, 'packages', 'ui'));
}

export function detectSystemdServiceContext(options = {}) {
  const env = options.env || process.env;
  const markedUnit = env.PICHAMBER_SYSTEMD_UNIT === 'pichamber.service'
    ? env.PICHAMBER_SYSTEMD_UNIT
    : null;
  if (markedUnit) {
    const isRoot = options.isRoot ?? (typeof process.getuid === 'function' && process.getuid() === 0);
    return { unit: markedUnit, scope: isRoot ? 'system' : 'user', managed: markedUnit === 'pichamber.service' };
  }
  if ((options.platform || process.platform) !== 'linux') return null;
  try {
    const cgroup = (options.readFileSync || fs.readFileSync)('/proc/self/cgroup', 'utf8');
    for (const line of cgroup.split(/\r?\n/)) {
      const cgroupPath = line.slice(line.lastIndexOf(':') + 1);
      const unit = cgroupPath.split('/').filter(Boolean).at(-1);
      if (!unit || !/^[A-Za-z0-9_.@-]+\.service$/.test(unit)) continue;
      return {
        unit,
        scope: cgroupPath.includes('/user.slice/') ? 'user' : 'system',
        managed: unit === 'pichamber.service',
      };
    }
    return null;
  } catch {
    return null;
  }
}

function canWriteOwnedInstall(details, options = {}) {
  if (typeof options.installWritable === 'boolean') return options.installWritable;
  const target = details.globalNodeModulesRoot || path.dirname(details.packagePath || '');
  if (!target) return false;
  try {
    (options.accessSync || fs.accessSync)(target, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function customSystemdRestartCommand(context) {
  return context.scope === 'user'
    ? `systemctl --user restart ${context.unit}`
    : `systemctl restart ${context.unit}`;
}

function customSystemdGuidance(context) {
  if (context.unit.toLowerCase().includes('pichamber')) {
    return `PiChamber is running under the custom systemd unit ${context.unit}. Automatic restart is supported only for pichamber.service. From a normal terminal, run: pichamber update. Then run: ${customSystemdRestartCommand(context)}`;
  }
  return `PiChamber is running inside ${context.unit}, but PiChamber cannot verify that this is the server's owning unit. From a normal terminal, run: pichamber update. Then restart PiChamber using your deployment configuration. Do not restart ${context.unit} unless you have verified that it is your PiChamber unit.`;
}

const runsInContainer = (env) => (
  fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv') || Boolean(env.CONTAINER) || Boolean(env.container)
);

export function getUpdateCapability(options = {}) {
  const env = options.env || process.env;
  const isContainer = options.isContainer ?? runsInContainer(env);
  if (isContainer) {
    return {
      supported: false,
      code: 'DOCKER_DEPLOYMENT',
      error: 'PiChamber is running in a container and cannot replace its own image. In the directory with your compose file, pull the newer image and recreate the container. Config, sessions, SSH keys, and workspaces persist in the mounted volumes.',
      commands: ['docker compose pull', 'docker compose up -d'],
    };
  }

  const packagePath = options.packagePath || getCurrentPackagePath();
  const context = options.systemdContext === undefined
    ? detectSystemdServiceContext(options)
    : options.systemdContext;
  const shouldReportCustomUnit = context && !context.managed && (
    options.serverProcess === true || env.PICHAMBER_SERVER_TERMINAL === '1'
  );
  if (isSourceCheckout(packagePath, options.existsSync)) {
    const knownPiChamberUnit = shouldReportCustomUnit && context.unit.toLowerCase().includes('pichamber');
    const restart = knownPiChamberUnit
      ? ` Then restart ${context.unit} with: ${customSystemdRestartCommand(context)}`
      : '';
    return {
      supported: false,
      code: 'SOURCE_CHECKOUT',
      error: `This PiChamber server is running from a source checkout and cannot update itself. Update the checkout, rebuild the web package, and restart the server.${restart}`,
      commands: knownPiChamberUnit ? [customSystemdRestartCommand(context)] : [],
    };
  }
  if (shouldReportCustomUnit) {
    return {
      supported: false,
      code: 'CUSTOM_SYSTEMD_UNIT',
      error: customSystemdGuidance(context),
      commands: context.unit.toLowerCase().includes('pichamber')
        ? ['pichamber update', customSystemdRestartCommand(context)]
        : ['pichamber update'],
    };
  }

  const details = options.details || detectPackageManagerDetails();
  const packageManager = resolveTrustedUpdatePackageManager(details);
  if (packageManager && canWriteOwnedInstall(details, options)) {
    return { supported: true, code: 'SUPPORTED', packageManager };
  }
  if (packageManager || String(details?.reason || '').includes('visible-install')) {
    return {
      supported: false,
      code: 'INSTALL_OWNERSHIP_MISMATCH',
      error: 'This account cannot update the PiChamber installation used by the server. Run pichamber update as the account that installed PiChamber, or reinstall the global package under the service account and run pichamber startup enable again.',
    };
  }
  if (details?.reason === 'package-manager-unavailable') {
    return {
      supported: false,
      code: 'PACKAGE_MANAGER_UNAVAILABLE',
      error: 'PiChamber could not run npm, pnpm, Yarn, or Bun to check how it was installed. Make sure the package manager you installed PiChamber with is on PATH for the account running the server, then try again.',
    };
  }
  return {
    supported: false,
    code: 'UNSUPPORTED_INSTALL',
    error: 'This PiChamber copy is not a supported global package-manager install. Install @pi-chamber/web globally with Bun, npm, pnpm, or Yarn, then run pichamber startup enable again.',
  };
}

function detectPackageManagerFromInstallPath(pkgPath) {
  if (!pkgPath) return null;
  const normalized = pkgPath.replace(/\\/g, '/').toLowerCase();
  if (normalized.includes('/.pnpm/') || normalized.includes('/pnpm/')) return 'pnpm';
  if (normalized.includes('/.yarn/')) return 'yarn';
  if (normalized.includes('/.bun/') || normalized.includes('/bun/install/')) return 'bun';
  if (normalized.includes('/node_modules/')) return 'npm';
  return null;
}

function detectPackageManagerFromRuntimePath(runtimePath) {
  const normalized = runtimePath.replace(/\\/g, '/').toLowerCase();
  if (normalized.includes('/.bun/bin/bun') || normalized.endsWith('/bun') || normalized.endsWith('/bun.exe')) {
    return 'bun';
  }
  // `node` is the runtime for npm, pnpm, and yarn global bins. It is not an
  // install owner.
  return null;
}

function detectPackageManagerFromInvocationPath(invokedPath) {
  if (!invokedPath || typeof invokedPath !== 'string') return null;
  const normalized = invokedPath.replace(/\\/g, '/').toLowerCase();
  if (normalized.includes('/.bun/bin/')) return 'bun';
  if (normalized.includes('/.pnpm/')) return 'pnpm';
  if (normalized.includes('/.yarn/')) return 'yarn';
  return null;
}

function getPackageManagerCommandCandidates(pm) {
  const candidates = [];
  if (pm === 'bun') {
    const bunExecutable = process.platform === 'win32' ? 'bun.exe' : 'bun';
    if (process.env.BUN_INSTALL) {
      candidates.push(path.join(process.env.BUN_INSTALL, 'bin', bunExecutable));
    }
    if (process.env.HOME) {
      candidates.push(path.join(process.env.HOME, '.bun', 'bin', bunExecutable));
    }
    if (process.env.USERPROFILE) {
      candidates.push(path.join(process.env.USERPROFILE, '.bun', 'bin', bunExecutable));
    }
  }
  candidates.push(pm);
  return [...new Set(candidates.filter(Boolean))];
}

function quoteCommand(command) {
  if (!command) return command;
  if (!/\s/.test(command)) return command;
  if (process.platform === 'win32') {
    return `"${command.replace(/"/g, '""')}"`;
  }
  return `'${command.replace(/'/g, "'\\''")}'`;
}

const LIST_ARGS = {
  npm: ['list', '-g', '--depth=0', PACKAGE_NAME],
  pnpm: ['list', '-g', '--depth=0', PACKAGE_NAME],
  yarn: ['global', 'list', '--depth=0'],
  bun: ['pm', 'ls', '-g'],
};

function isPackageInstalledWith(pm) {
  const command = findPackageManagerCommand(pm);
  return Boolean(command && readCommandOutput(command, LIST_ARGS[pm])?.includes(PACKAGE_NAME));
}

/**
 * Get the update command for the detected package manager
 */
function getUpdateCommand(pm, targetVersion) {
  if (!SEMVER_PATTERN.test(String(targetVersion))) {
    throw new Error('Update target version is invalid.');
  }
  const pmCommand = quoteCommand(findPackageManagerCommand(pm) ?? pm);
  const install = { npm: 'install -g', yarn: 'global add' }[pm] ?? 'add -g';
  return `${pmCommand} ${install} ${PACKAGE_NAME}@${targetVersion}`;
}

/**
 * Get current installed version from package.json
 */
export function getCurrentVersion() {
  try {
    const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return pkg.version || 'unknown';
  } catch {
    return 'unknown';
  }
}

export function getInstalledVersion(pm) {
  for (const packagePath of getGlobalPackagePaths(pm)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(packagePath, 'package.json'), 'utf8'));
      if (pkg?.name === PACKAGE_NAME && typeof pkg.version === 'string') return pkg.version;
    } catch {
      // Try the next package-manager-owned path.
    }
  }
  return getCurrentVersion();
}

function getNpmRepositoryUrl(data) {
  const repository = data?.repository;
  if (typeof repository === 'string') return repository;
  if (repository && typeof repository.url === 'string') return repository.url;
  return '';
}

function isOfficialPiChamberRegistryPackage(data) {
  const raw = getNpmRepositoryUrl(data).trim().toLowerCase();
  if (!raw) return false;
  const normalized = raw.replace(/\.git$/i, '');
  const escapedRepo = OFFICIAL_GITHUB_REPO.replace('/', '\\/');
  return (
    new RegExp(`(?:^|/)github\\.com[:/]${escapedRepo}(?:/|$)`, 'i').test(normalized)
    || new RegExp(`git@github\\.com:${escapedRepo}$`, 'i').test(normalized)
  );
}

/**
 * Fetch latest version from npm only when `@pi-chamber/web` is this project's package.
 * Dist-tag alone is not enough if an unrelated package occupies the name.
 */
async function getRegistryUpdateTarget(channel) {
  try {
    const response = await fetch(NPM_REGISTRY_URL, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) {
      throw new Error(`Registry responded with ${response.status}`);
    }

    const data = await response.json();
    if (!isOfficialPiChamberRegistryPackage(data)) {
      return null;
    }
    const latest = data['dist-tags']?.latest;
    const releaseCandidate = data['dist-tags']?.rc;
    const stableVersion = typeof latest === 'string' && SEMVER_PATTERN.test(latest) && !latest.includes('-')
      ? latest
      : null;
    const rcVersion = typeof releaseCandidate === 'string' && RELEASE_CANDIDATE_PATTERN.test(releaseCandidate)
      ? releaseCandidate
      : null;
    if (normalizeServerUpdateChannel(channel) === 'rc') {
      const stableTarget = stableVersion
        ? { version: stableVersion, releaseChannel: 'stable' }
        : null;
      const rcTarget = rcVersion
        ? { version: rcVersion, releaseChannel: 'rc' }
        : null;
      if (!stableTarget) return rcTarget;
      if (!rcTarget) return stableTarget;
      return compareVersions(rcTarget.version, stableTarget.version) > 0
        ? rcTarget
        : stableTarget;
    }
    return stableVersion ? { version: stableVersion, releaseChannel: 'stable' } : null;
  } catch {
    return null;
  }
}

/**
 * Compare semver-like version strings.
 */
function parseVersionForComparison(value) {
  const match = SEMVER_PATTERN.exec(String(value || '').replace(/^v/, ''));
  if (!match) return null;
  return {
    core: match.slice(1, 4).map(Number),
    prerelease: match[4]?.split('.') || null,
  };
}

function comparePrerelease(left, right) {
  if (!left && !right) return 0;
  if (!left) return 1;
  if (!right) return -1;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    if (left[index] === undefined) return -1;
    if (right[index] === undefined) return 1;
    const leftNumeric = /^\d+$/.test(left[index]);
    const rightNumeric = /^\d+$/.test(right[index]);
    if (leftNumeric && rightNumeric) {
      const difference = Number(left[index]) - Number(right[index]);
      if (difference !== 0) return difference;
    } else if (leftNumeric !== rightNumeric) {
      return leftNumeric ? -1 : 1;
    } else {
      const difference = left[index].localeCompare(right[index]);
      if (difference !== 0) return difference;
    }
  }
  return 0;
}

function compareVersions(left, right) {
  const a = parseVersionForComparison(left);
  const b = parseVersionForComparison(right);
  if (!a || !b) return String(left || '').localeCompare(String(right || ''), undefined, { numeric: true });
  for (let index = 0; index < a.core.length; index += 1) {
    const difference = a.core[index] - b.core[index];
    if (difference !== 0) return difference;
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

/**
 * Fetch changelog notes between versions
 */
async function fetchChangelogNotes(fromVersion, toVersion) {
  const tag = `v${encodeURIComponent(toVersion)}`;
  try {
    const response = await fetch(`${GITHUB_RELEASES_API_URL}/tags/${tag}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'pichamber-update-check',
      },
      signal: AbortSignal.timeout(10000),
    });
    if (response.ok) {
      const release = await response.json();
      const body = typeof release?.body === 'string' ? release.body.trim() : '';
      if (body) return body;
    }
  } catch {
  }

  try {
    const response = await fetch(`${CHANGELOG_BASE_URL}/${tag}/CHANGELOG.md`, {
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) return undefined;

    const changelog = await response.text();
    const sections = changelog.split(/^## /m).slice(1);

    const relevantSections = sections.filter((section) => {
      const match = section.match(/^\[([^\]]+)\]/);
      const version = match?.[1];
      if (!version || !SEMVER_PATTERN.test(version)) return false;
      return compareVersions(version, fromVersion) > 0 && compareVersions(version, toVersion) <= 0;
    });

    if (relevantSections.length === 0) return undefined;

    return relevantSections
      .map((s) => '## ' + s.trim())
      .join('\n\n');
  } catch {
    return undefined;
  }
}

export async function checkForUpdates(options = {}) {
  const currentVersion = options.currentVersion || getCurrentVersion();
  const channel = normalizeServerUpdateChannel(options.channel);
  const appType = normalizeAppType(options.appType);
  const platform = normalizePlatform(options.platform);
  const [details, target] = await Promise.all([
    detectPackageManagerDetailsAsync(),
    currentVersion === 'unknown' ? null : getRegistryUpdateTarget(channel),
  ]);
  const latestVersion = target?.version;

  if (!latestVersion || currentVersion === 'unknown') {
    return {
      available: false,
      currentVersion,
      channel,
      error: 'Unable to determine versions',
    };
  }

  const available = compareVersions(latestVersion, currentVersion) > 0;
  const remote = await checkForUpdatesFromApi(currentVersion, {
    ...options,
    channel: target.releaseChannel,
  });
  const trustedRemote = remote?.version === latestVersion ? remote : null;
  let changelog = trustedRemote?.body;
  let downloadUrl;
  if (available) {
    if (!changelog) {
      changelog = await fetchChangelogNotes(currentVersion, latestVersion);
    }
    if (appType === 'mobile-capacitor' && platform === 'android') {
      downloadUrl = await resolveAndroidApkUrl(latestVersion);
    }
  }

  return {
    available,
    version: latestVersion,
    currentVersion,
    channel,
    body: changelog,
    releaseUrl: `${GITHUB_RELEASES_URL}/tag/v${latestVersion}`,
    downloadUrl,
    nextSuggestedCheckInSec: trustedRemote?.nextSuggestedCheckInSec,
    packageManager: details.packageManager,
    // Show our CLI command, not raw package manager command
    updateCommand: 'pichamber update',
  };
}

/**
 * Execute the update (used by CLI)
 */
export function isInsidePiChamberSystemdService(options = {}) {
  const env = options.env || process.env;
  if (env.PICHAMBER_SYSTEMD_UNIT === 'pichamber.service') return true;
  if ((options.platform || process.platform) !== 'linux') return false;
  try {
    const cgroup = (options.readFileSync || fs.readFileSync)('/proc/self/cgroup', 'utf8');
    return /(?:^|\/)pichamber\.service(?:\/|$)/m.test(cgroup);
  } catch {
    return false;
  }
}

function updateWorkerArgs(cliPath, jobId) {
  return [cliPath, 'update', '--yes', '--quiet', '--update-worker', '--update-job-id', jobId];
}

function systemdRunArgs(cliPath, jobId, options = {}) {
  const isRoot = options.isRoot ?? (typeof process.getuid === 'function' && process.getuid() === 0);
  const args = [];
  if (!isRoot) args.push('--user');
  args.push(`--unit=pichamber-update-${jobId.replaceAll('-', '')}`, '--collect', '--quiet', '--property=Type=exec');
  const env = options.env || process.env;
  for (const key of ['HOME', 'PATH', 'PICHAMBER_DATA_DIR', 'PICHAMBER_PACKAGE_MANAGER']) {
    const value = env[key];
    if (typeof value === 'string' && value.length > 0) args.push(`--setenv=${key}=${value}`);
  }
  args.push('--', process.execPath, ...updateWorkerArgs(cliPath, jobId));
  return args;
}

export async function launchUpdateCommand(options = {}) {
  const isContainer = options.isContainer ?? runsInContainer(process.env);
  if (isContainer) {
    return {
      success: false,
      error: 'Docker deployments must be updated by pulling a new image and recreating the container.',
    };
  }

  const claimJob = options.claimUpdateJob || claimUpdateJob;
  const updateJob = options.updateUpdateJob || updateUpdateJob;
  const claimed = await claimJob({
    previousVersion: options.previousVersion,
    targetVersion: options.targetVersion,
    packageManager: options.packageManager,
    channel: normalizeServerUpdateChannel(options.channel),
  });
  if (!claimed.created) {
    return {
      success: true,
      jobId: claimed.job.id,
      state: claimed.job.state,
      channel: claimed.job.channel,
      targetVersion: claimed.job.targetVersion,
      existing: true,
    };
  }

  const jobId = claimed.job.id;
  const cliPath = path.resolve(__dirname, '..', '..', 'bin', 'cli.js');
  const insideSystemd = options.isSystemd ?? isInsidePiChamberSystemdService(options);
  try {
    if (insideSystemd) {
      const result = (options.runProcess || spawnSync)('systemd-run', systemdRunArgs(cliPath, jobId, options), {
        encoding: 'utf8',
        stdio: 'pipe',
        windowsHide: true,
      });
      if (result.error || result.status !== 0) {
        const error = 'Could not start the systemd update worker. Run: pichamber update';
        await updateJob(jobId, { state: 'failed', error });
        return { success: false, jobId, error };
      }
    } else {
      const child = (options.spawnProcess || spawn)(process.execPath, updateWorkerArgs(cliPath, jobId), {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.once?.('error', (cause) => {
        const detail = cause instanceof Error ? cause.message : String(cause);
        void updateJob(jobId, { state: 'failed', error: `Could not start the updater: ${detail}` });
      });
      child.unref();
    }
    return {
      success: true,
      jobId,
      state: claimed.job.state,
      channel: claimed.job.channel,
      targetVersion: claimed.job.targetVersion,
    };
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    const error = `Could not start the updater: ${detail}`;
    await updateJob(jobId, { state: 'failed', error });
    return { success: false, jobId, error };
  }
}

export function executeUpdate(pm, options) {
  const command = getUpdateCommand(pm, options.targetVersion);
  if (!options.silent) {
    console.log(`Updating ${PACKAGE_NAME} using ${pm}...`);
    console.log(`Running: ${command}`);
  }

  const result = spawnSync(command, {
    stdio: options.silent ? 'ignore' : 'inherit',
    shell: true,
    windowsHide: true,
  });

  return {
    success: result.status === 0,
    exitCode: result.status,
  };
}
