import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const AUTOSTART_FILE_NAME = 'pichamber.desktop';

const autostartFilePath = ({ env = process.env, homeDir = os.homedir() } = {}) => path.join(
  env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, '.config'),
  'autostart',
  AUTOSTART_FILE_NAME,
);

const quoteDesktopExecArg = (value) => {
  if (!/[ \t\n"$\\]/.test(value)) return value;
  return `"${value.replace(/(["\\$`])/g, '\\$1')}"`;
};

const autostartDesktopEntry = ({ appName, executable, backgroundArg }) => [
  '[Desktop Entry]',
  'Type=Application',
  `Name=${appName}`,
  `Exec=${quoteDesktopExecArg(executable)} ${backgroundArg}`,
  'Terminal=false',
  'X-GNOME-Autostart-enabled=true',
  'StartupWMClass=pichamber',
  '',
].join('\n');

export const readLinuxAutostartEnabled = async (options) => {
  try {
    await fs.access(autostartFilePath(options));
    return true;
  } catch {
    return false;
  }
};

/** An AppImage starts from its own file: `process.execPath` is its temporary mount. */
export const setLinuxAutostartEnabled = async ({
  enabled,
  appName = 'PiChamber',
  env = process.env,
  executable = env.APPIMAGE?.trim() || process.execPath,
  backgroundArg,
  homeDir,
}) => {
  const filePath = autostartFilePath({ env, homeDir });
  if (!enabled) {
    await fs.rm(filePath, { force: true });
    return;
  }
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, autostartDesktopEntry({ appName, executable, backgroundArg }));
};
