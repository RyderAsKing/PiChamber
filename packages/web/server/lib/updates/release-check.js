import { detectPackageManager } from './package-managers.js';
import { PACKAGE_NAME, compareVersions, getCurrentVersion, isReleaseCandidate, isStableVersion, isVersion } from './versions.js';

const REPOSITORY = 'RyderAsKing/PiChamber';
const NPM_REGISTRY_URL = `https://registry.npmjs.org/${encodeURIComponent(PACKAGE_NAME)}`;
const FETCH_TIMEOUT_MS = 10_000;

const HOST_PLATFORM = { darwin: 'macos', win32: 'windows', linux: 'linux' }[process.platform] ?? 'web';
const HOST_ARCH = ['arm64', 'x64'].includes(process.arch) ? process.arch : 'unknown';
const oneOf = (values, value, fallback) => (values.includes(value) ? value : fallback);

export const normalizeServerUpdateChannel = (value) => (value === 'rc' ? 'rc' : 'stable');

/** What `read` makes of the answer, or null when there was none. */
const ask = async (url, options, read = (response) => response.json()) => {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), ...options });
    return response.ok ? await read(response) : null;
  } catch {
    return null;
  }
};

const isOurs = ({ repository }) => (
  /(?:^|[/@])github\.com[:/]ryderasking\/pichamber(?:\.git)?(?:\/|$)/i.test(String(repository?.url ?? repository ?? '').trim())
);

/** The newest version npm has for a channel, or null. A package of another project under our name counts for nothing. */
const getNewestVersion = async (channel) => {
  const data = await ask(NPM_REGISTRY_URL, { headers: { Accept: 'application/json' } });
  if (!data || !isOurs(data)) return null;
  const { latest, rc } = data['dist-tags'] ?? {};
  const offered = [
    ...(isStableVersion(latest) ? [latest] : []),
    ...(channel === 'rc' && isReleaseCandidate(rc) ? [rc] : []),
  ];
  return offered.sort(compareVersions).at(-1) ?? null;
};

/**
 * What the hosted update service says about a version, or null. It is used
 * only when PICHAMBER_UPDATE_API_URL names one, and may add notes to a version
 * npm offers, never offer one itself.
 */
const askHostedService = async (version, { currentVersion, appType, platform, arch, deviceClass, instanceMode }) => {
  const url = process.env.PICHAMBER_UPDATE_API_URL?.trim();
  if (!url) return null;
  const isApp = appType !== 'web';
  const answer = await ask(url, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      appType,
      deviceClass: oneOf(['mobile', 'tablet', 'desktop'], deviceClass, 'unknown'),
      platform: isApp ? platform : HOST_PLATFORM,
      arch: isApp ? oneOf(['arm64', 'x64', 'unknown'], arch, HOST_ARCH) : HOST_ARCH,
      channel: isReleaseCandidate(version) ? 'rc' : 'stable',
      currentVersion,
      instanceMode: instanceMode || 'unknown',
    }),
  });
  return answer?.latestVersion === version ? answer : null;
};

const getGitHubRelease = (version) => ask(`https://api.github.com/repos/${REPOSITORY}/releases/tags/v${version}`, {
  headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'pichamber-update-check' },
});

/** The changelog's sections after one version, up to another. */
const readChangelog = async (fromVersion, toVersion) => {
  const changelog = await ask(`https://raw.githubusercontent.com/${REPOSITORY}/v${toVersion}/CHANGELOG.md`, {}, (response) => response.text());
  const sections = (changelog ?? '').split(/^## /m).slice(1).filter((section) => {
    const version = section.match(/^\[([^\]]+)\]/)?.[1];
    return isVersion(version) && compareVersions(version, fromVersion) > 0 && compareVersions(version, toVersion) <= 0;
  });
  return sections.map((section) => `## ${section.trim()}`).join('\n\n') || undefined;
};

/**
 * The newest version for a channel, and its notes when it is newer than the
 * one asked about. npm decides what there is; `error` says that it could not.
 */
export const checkForUpdates = async (options = {}) => {
  const currentVersion = options.currentVersion || getCurrentVersion();
  const channel = normalizeServerUpdateChannel(options.channel);
  const [{ packageManager }, version] = await Promise.all([
    detectPackageManager(),
    currentVersion === 'unknown' ? null : getNewestVersion(channel),
  ]);
  if (!version) return { available: false, currentVersion, channel, error: 'Unable to determine versions' };

  const available = compareVersions(version, currentVersion) > 0;
  const appType = oneOf(['web', 'desktop-electron', 'mobile-capacitor'], options.appType, 'web');
  const platform = oneOf(['macos', 'windows', 'linux', 'web', 'android', 'ios'], options.platform, HOST_PLATFORM);
  const hosted = await askHostedService(version, { ...options, currentVersion, appType, platform });
  let body = typeof hosted?.releaseNotes === 'string' && hosted.releaseNotes ? hosted.releaseNotes : undefined;
  let downloadUrl;
  const isAndroid = appType === 'mobile-capacitor' && platform === 'android';
  if (available && (!body || isAndroid)) {
    const release = await getGitHubRelease(version);
    body ||= (typeof release?.body === 'string' && release.body.trim()) || await readChangelog(currentVersion, version);
    if (isAndroid && Array.isArray(release?.assets)) {
      downloadUrl = release.assets.find(({ name }) => /^PiChamber-.+-\d+-android\.apk$/i.test(name))?.browser_download_url;
    }
  }
  return {
    available,
    version,
    currentVersion,
    channel,
    body,
    releaseUrl: `https://github.com/${REPOSITORY}/releases/tag/v${version}`,
    downloadUrl,
    nextSuggestedCheckInSec: Number.isFinite(hosted?.nextSuggestedCheckInSec) ? hosted.nextSuggestedCheckInSec : undefined,
    packageManager,
    // Our own command, not the package manager's.
    updateCommand: 'pichamber update',
  };
};
