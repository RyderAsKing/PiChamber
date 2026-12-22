import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readLinuxAutostartEnabled, setLinuxAutostartEnabled } from './linux-autostart.mjs';

test('writes and removes the XDG autostart file', async () => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pichamber-autostart-'));
  const env = { XDG_CONFIG_HOME: path.join(homeDir, 'config') };
  const filePath = path.join(env.XDG_CONFIG_HOME, 'autostart', 'pichamber.desktop');
  const enable = async (options) => {
    await setLinuxAutostartEnabled({ enabled: true, backgroundArg: '--background', env, homeDir, ...options });
    return fs.readFile(filePath, 'utf8');
  };

  try {
    assert.equal(await readLinuxAutostartEnabled({ env, homeDir }), false);

    // An AppImage's own path wins over the mounted executable.
    const entry = await enable({ env: { ...env, APPIMAGE: '/opt/PiChamber.AppImage' } });
    assert.match(entry, /Type=Application/);
    assert.match(entry, /X-GNOME-Autostart-enabled=true/);
    assert.match(entry, /Exec=\/opt\/PiChamber\.AppImage --background/);
    assert.equal(await readLinuxAutostartEnabled({ env, homeDir }), true);

    assert.match(await enable({ executable: '/home/user/Open Chamber.AppImage' }), /Exec="\/home\/user\/Open Chamber\.AppImage" --background/);
    assert.match(await enable({ executable: 'pichamber' }), /Exec=pichamber --background/);

    await setLinuxAutostartEnabled({ enabled: false, env, homeDir });
    assert.equal(await readLinuxAutostartEnabled({ env, homeDir }), false);
  } finally {
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});
