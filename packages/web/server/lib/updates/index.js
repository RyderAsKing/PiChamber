/** Updating PiChamber itself, for the server's routes and `pichamber update`. */
export { getUpdateCapability, isInsidePiChamberSystemdService } from './deployment.js';
export { executeUpdate, getInstalledVersion } from './package-managers.js';
export { checkForUpdates, normalizeServerUpdateChannel } from './release-check.js';
export { getCurrentVersion } from './versions.js';
export { launchUpdateCommand } from './worker.js';
