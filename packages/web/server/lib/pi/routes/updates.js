import { pick, string } from '../public-fields.js';
import { failWith } from './http.js';

/** Checking for a newer PiChamber, and installing it on this server. */
export const registerUpdateRoutes = (route, { updates, updateJobs, uiSettingsStore, offlineMode = false }) => {
  const readServerUpdateChannel = async () => updates.normalizeServerUpdateChannel((await uiSettingsStore.read()).serverUpdateChannel);

  route('get', '/update-check', async (req) => {
    if (offlineMode) return { offline: true };
    const device = pick(req.query, {
      currentVersion: string, appType: string, deviceClass: string, arch: string, platform: string, instanceMode: string,
    });
    // Web checks follow the server's channel. The mobile app keeps its own
    // channel on the device and sends it; older apps send none and get stable.
    let channel = 'stable';
    if (device.appType === undefined || device.appType === 'web') channel = await readServerUpdateChannel();
    else if (device.appType === 'mobile-capacitor') channel = updates.normalizeServerUpdateChannel(req.query.channel);
    return updates.checkForUpdates({ ...device, channel });
  }, failWith(503, 'Update check unavailable'));

  route('post', '/update-install', async (_req, res) => {
    const refuse = (status, answer) => {
      res.status(status);
      return { success: false, ...answer };
    };
    if (offlineMode) {
      return refuse(409, { code: 'OFFLINE_MODE', error: 'Updates are disabled in offline mode.', commands: [] });
    }
    const capability = await updates.getUpdateCapability({ serverProcess: true });
    if (!capability.supported) {
      return refuse(409, { code: capability.code, error: capability.error, commands: capability.commands || [] });
    }
    const previousVersion = updates.getCurrentVersion();
    const channel = await readServerUpdateChannel();
    const update = await updates.checkForUpdates({ currentVersion: previousVersion, appType: 'web', instanceMode: 'server', channel });
    if (update.error) return refuse(503, { error: update.error });
    if (!update.available || typeof update.version !== 'string') {
      return refuse(409, { code: 'UP_TO_DATE', error: 'This PiChamber server is already up to date.', commands: [] });
    }
    const result = await updates.launchUpdateCommand({
      packageManager: capability.packageManager,
      previousVersion,
      targetVersion: update.version,
      channel,
    });
    if (!result.success) return refuse(409, { jobId: result.jobId, error: result.error });
    res.status(result.existing ? 200 : 202);
    return {
      success: true,
      autoRestart: true,
      jobId: result.jobId,
      state: result.state,
      channel: result.channel || channel,
      targetVersion: result.targetVersion || update.version,
    };
  }, (res) => res.status(500).json({ success: false, error: 'Could not start the updater. Run: pichamber update' }));

  route('get', '/update-install/:jobId', async (req, res) => {
    const job = await updateJobs.read(req.params.jobId);
    if (!job) res.status(404);
    return job || { error: 'Update job was not found' };
  }, failWith(503, 'Update status is unavailable'));
};
