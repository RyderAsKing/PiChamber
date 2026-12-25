import fs from 'node:fs';
import path from 'node:path';

import { detectPackageManager } from './package-managers.js';
import { PACKAGE_PATH } from './versions.js';

export const isRoot = () => process.getuid?.() === 0;

export const runsInContainer = () => (
  fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv') || Boolean(process.env.CONTAINER || process.env.container)
);

const readCgroup = () => {
  try {
    return fs.readFileSync('/proc/self/cgroup', 'utf8');
  } catch {
    return '';
  }
};

const cgroupPaths = (cgroup) => cgroup.split(/\r?\n/).map((line) => line.slice(line.lastIndexOf(':') + 1).split('/').filter(Boolean));

/** Whether this process ends when `pichamber.service` restarts. */
export const isInsidePiChamberSystemdService = (cgroup = readCgroup()) => (
  process.env.PICHAMBER_SYSTEMD_UNIT === 'pichamber.service' || cgroupPaths(cgroup).some((names) => names.includes('pichamber.service'))
);

/** The systemd service this process runs in, when it is not the one PiChamber sets up. */
export const findOtherSystemdUnit = (cgroup = readCgroup()) => {
  if (process.env.PICHAMBER_SYSTEMD_UNIT === 'pichamber.service') return null;
  // The last name only: the user manager is a service above every login session.
  const names = cgroupPaths(cgroup).find((candidate) => /^[A-Za-z0-9_.@-]+\.service$/.test(candidate.at(-1)));
  const unit = names?.at(-1);
  if (!unit || unit === 'pichamber.service') return null;
  return {
    unit,
    isPiChamber: unit.toLowerCase().includes('pichamber'),
    restartCommand: `systemctl ${names.includes('user.slice') ? '--user ' : ''}restart ${unit}`,
  };
};

const isSourceCheckout = (packagePath) => {
  const root = path.resolve(packagePath, '..', '..');
  return path.relative(root, packagePath) === path.join('packages', 'web')
    && fs.existsSync(path.join(root, 'package.json'))
    && fs.existsSync(path.join(root, 'packages', 'ui'));
};

const canWrite = (folder) => {
  try {
    fs.accessSync(folder, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

const refuse = (code, error, commands) => ({ supported: false, code, error, commands });

const refuseOtherUnit = ({ unit, isPiChamber, restartCommand }) => (isPiChamber
  ? refuse(
    'CUSTOM_SYSTEMD_UNIT',
    `PiChamber is running under the custom systemd unit ${unit}. Automatic restart is supported only for pichamber.service. From a normal terminal, run: pichamber update. Then run: ${restartCommand}`,
    ['pichamber update', restartCommand],
  )
  : refuse(
    'CUSTOM_SYSTEMD_UNIT',
    `PiChamber is running inside ${unit}, but PiChamber cannot verify that this is the server's owning unit. From a normal terminal, run: pichamber update. Then restart PiChamber using your deployment configuration. Do not restart ${unit} unless you have verified that it is your PiChamber unit.`,
    ['pichamber update'],
  ));

/**
 * Whether this copy can update itself: `{ supported, code, packageManager }`,
 * or why not with the commands to run instead.
 * @param {boolean} [options.serverProcess] asked by the server, which a service may restart, not by the CLI
 */
export const getUpdateCapability = async ({
  serverProcess = false,
  isContainer = runsInContainer(),
  packagePath = PACKAGE_PATH,
  otherUnit = serverProcess || process.env.PICHAMBER_SERVER_TERMINAL === '1' ? findOtherSystemdUnit() : null,
  detect = detectPackageManager,
} = {}) => {
  if (isContainer) {
    return refuse(
      'DOCKER_DEPLOYMENT',
      'PiChamber is running in a container and cannot replace its own image. In the directory with your compose file, pull the newer image and recreate the container. Config, sessions, SSH keys, and workspaces persist in the mounted volumes.',
      ['docker compose pull', 'docker compose up -d'],
    );
  }
  if (isSourceCheckout(packagePath)) {
    const restart = otherUnit?.isPiChamber ? otherUnit.restartCommand : null;
    return refuse(
      'SOURCE_CHECKOUT',
      `This PiChamber server is running from a source checkout and cannot update itself. Update the checkout, rebuild the web package, and restart the server.${restart ? ` Then restart ${otherUnit.unit} with: ${restart}` : ''}`,
      restart ? [restart] : [],
    );
  }
  if (otherUnit) return refuseOtherUnit(otherUnit);

  const { packageManager, reason, globalRoot } = await detect();
  if (reason === 'forced' || reason === 'owner') {
    if (canWrite(globalRoot ?? path.dirname(packagePath))) return { supported: true, code: 'SUPPORTED', packageManager };
  } else if (reason === 'unavailable') {
    return refuse('PACKAGE_MANAGER_UNAVAILABLE', 'PiChamber could not run npm, pnpm, Yarn, or Bun to check how it was installed. Make sure the package manager you installed PiChamber with is on PATH for the account running the server, then try again.');
  } else if (reason !== 'listed') {
    return refuse('UNSUPPORTED_INSTALL', 'This PiChamber copy is not a supported global package-manager install. Install @pi-chamber/web globally with Bun, npm, pnpm, or Yarn, then run pichamber startup enable again.');
  }
  return refuse('INSTALL_OWNERSHIP_MISMATCH', 'This account cannot update the PiChamber installation used by the server. Run pichamber update as the account that installed PiChamber, or reinstall the global package under the service account and run pichamber startup enable again.');
};
