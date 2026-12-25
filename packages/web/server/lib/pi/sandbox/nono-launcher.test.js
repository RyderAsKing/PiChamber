import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createNonoLauncher, NONO_PROFILE_FILE, NONO_PROFILE_FILES } from './nono-launcher.js';

const LANDLOCK = '  * Landlock enabled (syscall probe)\n  * Landlock V6';
const SEATBELT = '  * macOS version: 15.5\n  * Seatbelt sandbox support verified\n  * File access restrictions: OK';
const WSL = 'Linux version 6.18.33.2-microsoft-standard-WSL2';
const REQUEST = { argv: ['node'], grants: [], network: { mode: 'none' }, tmpDir: '/tmp/x' };

let root;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pichamber-nono-')); });
afterEach(() => rm(root, { recursive: true, force: true }));

/**
 * A `nono` that answers as version 0.82.0 does. It accepts every profile that
 * does not name `nope_group`.
 */
const fakeNono = async ({ version = 'nono 0.82.0', setup = LANDLOCK, setupCode = 0 } = {}) => {
  const file = join(await mkdtemp(join(root, 'bin-')), 'nono');
  await writeFile(file, `#!/bin/sh
case "$1 $2" in
  "--version "*) echo '${version}';;
  "setup --check-only") echo '${setup}'; exit ${setupCode};;
  "profile validate")
    if grep -q nope_group "$4"; then
      printf '{"file":"%s","valid":false,"errors":["Group nope_group not found in %s"],"warnings":[]}\\n' "$4" "$4"
      echo "nono: Profile parse error: validation failed" >&2
      exit 1
    fi
    printf '{"file":"%s","valid":true,"errors":[],"warnings":[]}\\n' "$4";;
  *) exit 64;;
esac
`);
  await chmod(file, 0o755);
  return file;
};

/** A launcher that has looked at its host, as every launch does first. */
const createLauncher = async ({ nono, platform = 'linux', kernel = 'Linux version 6.12.0', ...options } = {}) => {
  const command = options.command ?? await fakeNono({ ...(platform === 'darwin' ? { setup: SEATBELT } : {}), ...nono });
  const launcher = createNonoLauncher({ platform, readProcVersion: async () => kernel, ...options, command });
  return { launcher, probe: await launcher.probe() };
};

const launchedProfile = async (launcher) => {
  const { args } = await launcher.prepare(REQUEST);
  return args[args.indexOf('--profile') + 1];
};

const readProfile = async (host) => JSON.parse(await readFile(NONO_PROFILE_FILES[host], 'utf8'));

describe('what a host can do', () => {
  it.each([
    ['Linux', {}, 'linux', { capabilities: ['landlock-abi-6'] }],
    ['WSL2, with what it cannot enforce', { kernel: WSL }, 'wsl2', { capabilities: ['landlock-abi-6'], limits: ['UNIX_SOCKETS', 'PROXY_PORT'] }],
    ['macOS', { platform: 'darwin' }, 'macos', { capabilities: ['seatbelt'] }],
  ])('is sandboxing with its own profile on %s', async (_name, host, profile, expected) => {
    const { launcher, probe } = await createLauncher(host);
    expect(probe).toEqual({ available: true, version: '0.82.0', ...expected });
    expect(await launchedProfile(launcher)).toBe(NONO_PROFILE_FILES[profile]);
  });

  it.each([
    ['NOT_INSTALLED', { command: '/no/such/nono' }],
    ['TOO_OLD', { nono: { version: 'nono 0.81.9' } }],
    ['VERSION_UNKNOWN', { nono: { version: 'garbage' } }],
    ['NO_LANDLOCK', { nono: { setup: 'nono: Setup error: Landlock is not available: Sandbox initialization failed', setupCode: 1 } }],
    ['WSL_KERNEL_TOO_OLD', { kernel: WSL, nono: { setup: '  * Landlock V3' } }],
    ['UNSUPPORTED_PLATFORM', { platform: 'win32' }],
    ['SETUP_CHECK_FAILED', { nono: { setup: 'nono: something else went wrong', setupCode: 2 } }],
    ['SETUP_CHECK_FAILED', { platform: 'darwin', nono: { setup: 'Seatbelt sandbox test failed.', setupCode: 1 } }],
    ['SETUP_CHECK_FAILED', { platform: 'darwin', nono: { setup: '  * macOS version: 15.5' } }],
  ])('is nothing, because of %s (%#)', async (code, host) => {
    expect((await createLauncher(host)).probe).toEqual({ available: false, code });
  });

  it('is part of the identity of a launch', async () => {
    const [linux, macos] = [await createLauncher(), await createLauncher({ platform: 'darwin' })];
    expect(linux.launcher.identity(REQUEST)).not.toBe(macos.launcher.identity(REQUEST));
  });
});

describe('the profiles PiChamber ships', () => {
  it('differ only in what a host cannot enforce, and grant no temp folder on macOS', async () => {
    const { linux, ...others } = await readProfile('linux');
    expect(linux).toEqual({ af_unix_mediation: 'pathname' });
    expect(await readProfile('wsl2')).toEqual(others);
    expect(await readProfile('macos')).toMatchObject({
      groups: { exclude: ['system_write_macos'] },
      workdir: { access: 'none' },
      security: { signal_mode: 'isolated', capability_elevation: false },
    });
  });

  // Tools outside the sandbox later run what is in the user's cache folders,
  // and a writable pseudo-terminal belongs to someone's shell.
  it.each(Object.keys(NONO_PROFILE_FILES))('grant no user cache folder and no pseudo-terminal on %s', async (host) => {
    const { groups, filesystem } = await readProfile(host);
    const granted = [...groups.include.map((group) => group.name ?? group), ...(filesystem.allow ?? []), ...(filesystem.allow_file ?? [])];
    expect(granted.filter((name) => /cache|^\/dev\/(pts|ptmx)/i.test(name))).toEqual([]);
  });

  // nono is a separate program and cannot read inside Electron's app.asar.
  it('are copied out of a packaged desktop app', async () => {
    const profileFile = join(root, 'app.asar', 'nono-profile.json');
    await mkdir(dirname(profileFile));
    await writeFile(profileFile, '{"extends":"default"}');
    const stageDir = join(root, 'data');
    const staged = await launchedProfile((await createLauncher({ profileFile, stageDir })).launcher);
    expect(dirname(staged)).toBe(stageDir);
    expect(await readFile(staged, 'utf8')).toBe('{"extends":"default"}');
    expect((await stat(staged)).mode & 0o777).toBe(0o600);
  });
});

describe('a launch', () => {
  it.each([
    [{ allowHosts: ['github.com'], allowLocalPorts: [8080] }, ['--allow-domain', 'github.com', '--open-port', '8080']],
    [{ allowHosts: [], allowLocalPorts: [8080] }, ['--block-net', '--open-port', '8080']],
    [{ allowHosts: [], allowLocalPorts: [] }, ['--block-net']],
  ])('on macOS opens %j', async (network, expected) => {
    const { launcher } = await createLauncher({ platform: 'darwin' });
    const { args } = await launcher.prepare({ ...REQUEST, network: { mode: 'proxy', ...network } });
    expect(args.slice(args.indexOf('--no-diagnostics') + 1, args.indexOf('--'))).toEqual(expected);
  });

  it('is refused with a web port open, or a cache folder that is no full path', async () => {
    const { launcher } = await createLauncher({ platform: 'darwin' });
    await expect(launcher.prepare({ ...REQUEST, network: { mode: 'proxy', allowHosts: [], allowLocalPorts: [443] } }))
      .rejects.toMatchObject({ code: 'SANDBOX_PORT_REFUSED' });
    await expect(launcher.prepare({ ...REQUEST, cacheDir: 'cache' })).rejects.toMatchObject({ code: 'SANDBOX_INVALID_GRANT' });
  });

  it('points tool caches at the sandbox\'s own folder, over anything inherited', async () => {
    const { launcher } = await createLauncher();
    const { env } = await launcher.prepare({
      ...REQUEST, env: { XDG_CACHE_HOME: '/home/u/.cache', npm_config_cache: '/home/u/.npm', KEEP: '1' }, cacheDir: '/sandbox/cache',
    });
    expect(env).toMatchObject({
      KEEP: '1',
      TMPDIR: '/tmp/x',
      XDG_CACHE_HOME: '/sandbox/cache',
      npm_config_cache: '/sandbox/cache/npm',
      PIP_CACHE_DIR: '/sandbox/cache/pip',
      UV_CACHE_DIR: '/sandbox/cache/uv',
      PLAYWRIGHT_BROWSERS_PATH: '/sandbox/cache/ms-playwright',
    });
  });
});

describe('the user\'s own profile', () => {
  const INVALID = { code: 'SANDBOX_PROFILE_INVALID' };
  let file;
  let launcher;

  const start = async (options) => {
    file = join(root, 'sandbox', 'custom.json');
    ({ launcher } = await createLauncher({ customProfileFile: file, ...options }));
  };
  const writeCustom = async (text) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  };

  it('is used once saved, under another identity, until it is reset', async () => {
    await start();
    const builtInText = await readFile(NONO_PROFILE_FILE, 'utf8');
    const builtIn = { hostKind: 'linux', custom: false, path: NONO_PROFILE_FILE, builtInPath: NONO_PROFILE_FILE, customPath: file, content: builtInText };
    expect(await launcher.profile()).toMatchObject(builtIn);
    const identity = launcher.identity(REQUEST);

    // Even with the same text: a daemon started under one is not the other's.
    expect(await launcher.saveProfile(builtInText)).toMatchObject({ custom: true, path: file, content: builtInText });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(launcher.identity(REQUEST)).not.toBe(identity);
    expect(await launchedProfile(launcher)).toBe(file);

    expect(await launcher.resetProfile()).toMatchObject(builtIn);
    expect(launcher.identity(REQUEST)).toBe(identity);
    expect(await launchedProfile(launcher)).toBe(NONO_PROFILE_FILE);
  });

  it.each([
    ['', expect.any(Array)],
    ['{ nope', expect.any(Array)],
    ['[]', ['The profile must be a JSON object.']],
    [JSON.stringify({ pad: 'x'.repeat(70 * 1024) }), expect.any(Array)],
    // nono's own message, without the temporary file it was given.
    ['{"groups":{"include":["nope_group"]}}', ['Group nope_group not found in the profile']],
  ])('is not replaced by a bad one (%#)', async (text, messages) => {
    await start();
    await launcher.saveProfile('{"extends":"default"}');
    await expect(launcher.saveProfile(text)).rejects.toMatchObject({ code: 'INVALID_SANDBOX_PROFILE', messages });
    expect(await readFile(file, 'utf8')).toBe('{"extends":"default"}');
    expect(await readdir(dirname(file))).toEqual(['custom.json']);
  });

  it('is only checked as JSON when nono is not installed, and does not exist where nono cannot run', async () => {
    await start({ command: '/no/such/nono' });
    await launcher.saveProfile('{"groups":{"include":["nope_group"]}}');
    expect(await readFile(file, 'utf8')).toContain('nope_group');
    await start({ platform: 'win32' });
    expect(await launcher.profile()).toBeNull();
  });

  it('stops every launch while the file on disk is not one nono accepts', async () => {
    await start();
    for (const text of ['{"groups":{"include":["nope_group"]}}', 'not json']) {
      await writeCustom(text);
      await expect(launcher.prepare(REQUEST)).rejects.toMatchObject(INVALID);
    }
    await writeCustom('{"extends":"default"}');
    expect(await launchedProfile(launcher)).toBe(file);
  });

  it('is never read through a link, and the built-in one does not take its place', async () => {
    await start();
    await mkdir(dirname(file));
    await symlink(NONO_PROFILE_FILE, file);
    expect(() => launcher.identity(REQUEST)).toThrow(expect.objectContaining(INVALID));
    await expect(launcher.prepare(REQUEST)).rejects.toMatchObject(INVALID);
    expect(await launcher.profile()).toMatchObject({ custom: true, unreadable: true, content: '' });
    expect(await launcher.resetProfile()).toMatchObject({ custom: false });
    expect(await readFile(NONO_PROFILE_FILE, 'utf8')).toContain('pichamber');
  });
});
