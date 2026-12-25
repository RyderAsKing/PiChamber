import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

// Runs before every test file, so that no test can change the machine it runs
// on. A test may expect a command to be refused; when that refusal breaks, by
// accident or in `test:gaps`, the command runs for real.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-test-data-'));
afterAll(() => fs.rmSync(dataDir, { recursive: true, force: true }));

// The settings, sign-in, and sessions of an installed PiChamber.
process.env.PICHAMBER_DATA_DIR = dataDir;

// Globally installed packages, PiChamber's own among them.
const installs = path.join(dataDir, 'global-installs');
process.env.BUN_INSTALL_GLOBAL_DIR = installs;
process.env.BUN_INSTALL_BIN = path.join(installs, 'bin');

// Background services: their managers refuse, and their files cannot be written.
if (process.platform !== 'win32') {
  const refusing = path.join(dataDir, 'refusing-bin');
  fs.mkdirSync(refusing);
  for (const manager of ['systemctl', 'launchctl']) {
    fs.writeFileSync(path.join(refusing, manager), `#!/bin/sh\necho "A test called the real ${manager}." >&2\nexit 1\n`, { mode: 0o755 });
  }
  process.env.PATH = `${refusing}${path.delimiter}${process.env.PATH}`;
}
const home = os.homedir();
const machineFolders = ['/etc', path.join(home, '.config', 'systemd'), path.join(home, 'Library', 'LaunchAgents')];
const guarded = <Args extends unknown[], Result>(write: (file: fs.PathOrFileDescriptor, ...rest: Args) => Result) =>
  (file: fs.PathOrFileDescriptor, ...rest: Args): Result => {
    const target = typeof file === 'string' ? path.resolve(file) : '';
    if (machineFolders.some((folder) => target.startsWith(folder + path.sep))) throw new Error(`A test tried to change ${target}.`);
    return write(file, ...rest);
  };
fs.writeFileSync = guarded(fs.writeFileSync) as typeof fs.writeFileSync;
fs.rmSync = guarded(fs.rmSync as (file: fs.PathOrFileDescriptor, options?: fs.RmOptions) => void) as typeof fs.rmSync;
fs.unlinkSync = guarded(fs.unlinkSync as (file: fs.PathOrFileDescriptor) => void) as typeof fs.unlinkSync;
syncBuiltinESMExports();
