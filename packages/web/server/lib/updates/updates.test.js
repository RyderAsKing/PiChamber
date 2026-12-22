import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { afterTest } from '../http.test-kit.js';
import { toSpawnable } from '../server/windows-command.js';

// Detection must not run this machine's package managers.
vi.mock('node:child_process', () => ({ spawn: vi.fn(), spawnSync: vi.fn() }));

const { spawn, spawnSync } = await import('node:child_process');
let updates;
beforeEach(async () => {
  // What was detected is kept while the module lives.
  vi.resetModules();
  updates = {
    ...await import('./index.js'),
    ...await import('./deployment.js'),
    ...await import('./package-managers.js'),
  };
});

const FOUND = { status: 0, stdout: '{"packageManager":"npm","reason":"fallback"}', stderr: '' };
/** A made-up global folder that links to this checkout, so that this copy looks installed there. */
const GLOBAL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-global-'));
fs.mkdirSync(path.join(GLOBAL_DIR, 'node_modules', '@pi-chamber'), { recursive: true });
fs.symlinkSync(path.resolve(import.meta.dirname, '../../..'), path.join(GLOBAL_DIR, 'node_modules', '@pi-chamber', 'web'), 'junction');
afterAll(() => fs.rmSync(GLOBAL_DIR, { recursive: true, force: true }));
const MISSING = { status: 1, stdout: '' };

/** What every package manager command answers, run at once or in the background. */
const commandsAnswer = (result) => {
  spawnSync.mockReset().mockReturnValue(result);
  spawn.mockReset().mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: vi.fn() });
    setTimeout(() => {
      if (result.stdout) child.stdout.emit('data', result.stdout);
      child.emit('close', result.status);
    }, 0);
    return child;
  });
};

beforeEach(() => {
  commandsAnswer(FOUND);
  for (const name of ['PICHAMBER_UPDATE_API_URL', 'PICHAMBER_RUNTIME', 'PICHAMBER_SYSTEMD_UNIT', 'PICHAMBER_SERVER_TERMINAL', 'PICHAMBER_PACKAGE_MANAGER']) vi.stubEnv(name, undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('checking for updates', () => {
  /** npm's tags, GitHub's release per tag, and a hosted update service, as the network has them. */
  const network = ({ latest, rc, repository = 'git+https://github.com/RyderAsKing/PiChamber.git', releases = {}, hosted }) => {
    const asked = [];
    vi.stubGlobal('fetch', async (input, options) => {
      const url = String(input);
      asked.push({ url, body: options?.body && JSON.parse(options.body) });
      const json = (body) => ({ ok: true, json: async () => body, text: async () => '' });
      const tag = url.match(/^https:\/\/api\.github\.com\/repos\/RyderAsKing\/PiChamber\/releases\/tags\/v(.+)$/)?.[1];
      if (url.includes('registry.npmjs.org') && latest) return json({ 'dist-tags': { latest, ...(rc ? { rc } : {}) }, repository: { url: repository } });
      if (tag && releases[tag]) return json(releases[tag]);
      if (url.startsWith('https://updates.example.test/') && hosted) return json(hosted);
      throw new Error(`unreachable: ${url}`);
    });
    return asked;
  };
  const RELEASE = (version) => `https://github.com/RyderAsKing/PiChamber/releases/tag/v${version}`;

  it('offers the newest release with its notes, asking only npm and GitHub', async () => {
    const asked = network({ latest: '1.10.0', releases: { '1.10.0': { body: '## [1.10.0]\n\n- New!' } } });
    const result = await updates.checkForUpdates({ currentVersion: '1.9.10' });
    expect(result).toMatchObject({ available: true, version: '1.10.0', body: expect.stringContaining('New!'), releaseUrl: RELEASE('1.10.0') });
    expect(JSON.stringify(result)).not.toMatch(/openchamber/i);
    expect(asked.every(({ url }) => /^https:\/\/(registry\.npmjs\.org|api\.github\.com|raw\.githubusercontent\.com)\//.test(url))).toBe(true);
  });

  // [running, channel, latest, rc, offered]
  it.each([
    ['1.9.10', 'stable', '1.9.10', undefined, null],
    ['1.9.10', 'stable', '1.9.10', '2.0.0-rc.1', null],
    ['2.0.0-rc.1', 'rc', '1.9.10', '2.0.0-rc.2', '2.0.0-rc.2'],
    ['2.0.0-rc.2', 'rc', '1.9.10', '2.0.0-rc.10', '2.0.0-rc.10'],
    ['1.9.10', 'rc', '2.0.0', '2.1.0-rc.1', '2.1.0-rc.1'],
    ['1.9.10', 'rc', '2.1.0', '2.1.0-rc.2', '2.1.0'],
    ['1.9.10', 'rc', '2.0.0', '1.9.0-rc.5', '2.0.0'],
  ])('%s on %s, with latest %s and rc %s, is offered %s', async (currentVersion, channel, latest, rc, offered) => {
    network({ latest, rc });
    const result = await updates.checkForUpdates({ currentVersion, channel });
    expect(result).toMatchObject({ available: offered !== null, channel, ...(offered ? { version: offered } : {}) });
  });

  it.each([
    ['npm cannot be reached', {}],
    ['the npm package is another project', { latest: '1.10.0', repository: 'git+https://github.com/openchamber/openchamber.git' }],
  ])('offers nothing, and says why, when %s', async (_why, answers) => {
    network(answers);
    const result = await updates.checkForUpdates({ currentVersion: '1.9.10' });
    expect([result.available, result.version, result.error]).toEqual([false, undefined, expect.stringMatching(/Unable to determine versions/)]);
  });

  it('takes nothing from a hosted service that npm and GitHub do not confirm', async () => {
    vi.stubEnv('PICHAMBER_UPDATE_API_URL', 'https://updates.example.test/api/check');
    const releases = { '1.11.0': { body: '## [1.11.0]\n\n- Verified release' } };
    const asked = network({ latest: '1.11.0', releases, hosted: { latestVersion: '9.9.9', updateAvailable: true, releaseNotes: 'Untrusted release notes' } });
    expect(await updates.checkForUpdates({ appType: 'desktop-electron', currentVersion: '1.10.0' }))
      .toMatchObject({ available: true, version: '1.11.0', body: expect.stringContaining('Verified release'), releaseUrl: RELEASE('1.11.0') });
    expect(asked.find(({ url }) => url.includes('updates.example.test')).body).toMatchObject({ channel: 'stable' });
    network({ latest: '2.0.0', rc: '2.1.0-rc.1', hosted: { latestVersion: '2.1.0-rc.1', updateAvailable: true, releaseNotes: 'Hosted notes' } });
    expect(await updates.checkForUpdates({ currentVersion: '1.9.10', channel: 'rc' })).toMatchObject({ available: true, version: '2.1.0-rc.1', body: 'Hosted notes' });
  });

  it('gives Android only the release\'s own APK', async () => {
    vi.stubEnv('PICHAMBER_UPDATE_API_URL', 'https://updates.example.test/api/check');
    const asset = (name) => ({ name, browser_download_url: `https://dl/${name}` });
    const others = ['PiChamber-1.10.0-42-android.aab', 'PiChamber-1.10.0-android.apk', 'app-release.apk'].map(asset);
    const downloadUrl = async (assets) => {
      network({ latest: '1.10.0', releases: { '1.10.0': { assets } }, hosted: { latestVersion: '1.10.0', updateAvailable: true, downloadUrl: 'https://untrusted.example/malicious.apk' } });
      return (await updates.checkForUpdates({ appType: 'mobile-capacitor', platform: 'android', currentVersion: '1.9.10' })).downloadUrl;
    };
    expect(await downloadUrl([...others, asset('PiChamber-1.10.0-42-android.apk')])).toBe('https://dl/PiChamber-1.10.0-42-android.apk');
    expect(await downloadUrl(others)).toBeUndefined();
  });
});

const cgroup = (service) => `0::/user.slice/user-1000.slice/user@1000.service/${service}\n`;

describe('whether this copy can update itself', () => {
  const folder = (...files) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-install-'));
    afterTest(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const file of files) fs.mkdirSync(path.join(root, file), { recursive: true });
    return root;
  };
  const found = (reason, globalRoot) => async () => ({ packageManager: 'npm', reason, globalRoot });
  const ask = ({ service, reason = 'owner', packagePath, globalRoot = folder(), ...options }) => updates.getUpdateCapability({
    isContainer: false,
    otherUnit: service ? updates.findOtherSystemdUnit(service) : null,
    packagePath: packagePath ?? folder(),
    detect: found(reason, globalRoot),
    ...options,
  });

  it.each([
    ['an install it owns', {}, { supported: true, code: 'SUPPORTED', packageManager: 'npm' }],
    ['one it was told how to update', { reason: 'forced' }, { supported: true, packageManager: 'npm' }],
    ['a container', { isContainer: true }, { supported: false, code: 'DOCKER_DEPLOYMENT', commands: ['docker compose pull', 'docker compose up -d'] }],
    ['someone else\'s service', { service: cgroup('app.slice/my-pichamber.service') }, { supported: false, code: 'CUSTOM_SYSTEMD_UNIT', error: expect.stringContaining('systemctl --user restart my-pichamber.service') }],
    ['a service it knows nothing about', { service: '0::/system.slice/ssh.service\n' }, { supported: false, code: 'CUSTOM_SYSTEMD_UNIT', commands: ['pichamber update'] }],
    ['files it cannot write', { globalRoot: '/no/such/folder' }, { supported: false, code: 'INSTALL_OWNERSHIP_MISMATCH' }],
    ['a package manager that only lists the package', { reason: 'listed' }, { supported: false, code: 'INSTALL_OWNERSHIP_MISMATCH' }],
    ['an unknown install', { reason: 'fallback' }, { supported: false, code: 'UNSUPPORTED_INSTALL' }],
    ['no working package manager', { reason: 'unavailable' }, { supported: false, code: 'PACKAGE_MANAGER_UNAVAILABLE' }],
  ])('%s', async (_what, options, expected) => {
    expect(await ask(options)).toMatchObject(expected);
  });

  it('a source checkout, and the service it runs in', async () => {
    const root = folder('packages/web', 'packages/ui');
    fs.writeFileSync(path.join(root, 'package.json'), '{}');
    const packagePath = path.join(root, 'packages', 'web');
    expect(await ask({ packagePath })).toMatchObject({ supported: false, code: 'SOURCE_CHECKOUT', commands: [] });
    expect((await ask({ packagePath, service: '0::/system.slice/pichamber-dev.service' })).commands).toEqual(['systemctl restart pichamber-dev.service']);
  });

  it('asks the helper process, never this one', async () => {
    commandsAnswer({ status: 0, stdout: JSON.stringify({ packageManager: 'npm', reason: 'owner', globalRoot: folder() }) });
    expect(await ask({ detect: undefined })).toMatchObject({ supported: true });
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('tells its own service from the ones around it', () => {
    expect(updates.findOtherSystemdUnit(cgroup('app.slice/my-pichamber.service'))).toMatchObject({ unit: 'my-pichamber.service', isPiChamber: true });
    // The user manager above a login session is not PiChamber's service.
    expect(updates.findOtherSystemdUnit(cgroup('session.slice/session-2.scope'))).toBeNull();
    expect(updates.findOtherSystemdUnit(cgroup('app.slice/pichamber.service'))).toBeNull();
    expect([cgroup('app.slice/pichamber.service'), '0::/system.slice/ssh.service'].map(updates.isInsidePiChamberSystemdService)).toEqual([true, false]);
    vi.stubEnv('PICHAMBER_SYSTEMD_UNIT', 'pichamber.service');
    expect(updates.isInsidePiChamberSystemdService('')).toBe(true);
  });
});

describe('running an update', () => {
  const job = { id: '10000000-0000-4000-8000-000000000001', state: 'queued' };
  const WORKER = [expect.stringMatching(/bin[\\/]cli\.js$/), 'update', '--yes', '--quiet', '--update-worker', '--update-job-id', job.id];
  const launch = async (options) => {
    const jobs = { claim: vi.fn(async () => ({ job, created: true })), update: vi.fn(async () => job) };
    const result = await updates.launchUpdateCommand({ isContainer: false, isSystemd: false, jobs, ...options });
    return { result, jobs };
  };

  it('starts a worker that outlives the server, for the version and channel asked for', async () => {
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    spawn.mockReset().mockReturnValue(child);
    const { result, jobs } = await launch({ targetVersion: '2.0.0-rc.3', channel: 'rc' });
    expect(result).toMatchObject({ success: true, jobId: job.id, state: 'queued' });
    expect(spawn).toHaveBeenCalledWith(process.execPath, WORKER, { detached: true, stdio: 'ignore', windowsHide: true });
    expect(child.unref).toHaveBeenCalledOnce();
    expect(jobs.claim).toHaveBeenCalledWith(expect.objectContaining({ targetVersion: '2.0.0-rc.3', channel: 'rc' }));
    child.emit('error', new Error('EACCES'));
    expect(jobs.update).toHaveBeenCalledWith(job.id, { state: 'failed', error: 'Could not start the updater: EACCES' });
  });

  it('starts it outside PiChamber\'s own service, without the server\'s secrets', async () => {
    vi.spyOn(process, 'getuid').mockReturnValue(1000);
    vi.stubEnv('PICHAMBER_PACKAGE_MANAGER', 'npm');
    vi.stubEnv('PICHAMBER_UI_PASSWORD', 'must-not-be-forwarded');
    expect((await launch({ isSystemd: true })).result).toMatchObject({ success: true, jobId: job.id });
    const [command, args] = spawnSync.mock.calls[0];
    expect([command, args]).toEqual(['systemd-run', expect.arrayContaining(['--user', '--collect', expect.stringMatching(/^--unit=pichamber-update-/), '--setenv=PICHAMBER_PACKAGE_MANAGER=npm', '--', process.execPath, '--update-worker'])]);
    expect(args.join(' ')).not.toContain('must-not-be-forwarded');
  });

  it('records a worker that could not start, and starts none in a container', async () => {
    commandsAnswer(MISSING);
    const { result, jobs } = await launch({ isSystemd: true });
    expect(result).toMatchObject({ success: false, jobId: job.id });
    expect(jobs.update).toHaveBeenCalledWith(job.id, expect.objectContaining({ state: 'failed' }));
    const container = await launch({ isContainer: true });
    expect([container.result.success, container.jobs.claim.mock.calls]).toEqual([false, []]);
  });

  it('installs the exact version, and nothing that is not one', () => {
    expect(updates.executeUpdate('npm', { silent: true, targetVersion: '2.0.0-rc.3' })).toEqual({ success: true, exitCode: 0 });
    expect(spawnSync).toHaveBeenLastCalledWith(expect.stringContaining('@pi-chamber/web@2.0.0-rc.3'), expect.objectContaining({ shell: true, stdio: 'ignore' }));
    spawnSync.mockClear();
    expect(() => updates.executeUpdate('npm', { silent: true, targetVersion: 'latest; touch /tmp/nope' })).toThrow('Update target version is invalid.');
    expect(spawnSync).not.toHaveBeenCalled();
    expect(updates.getCurrentVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('finding the package manager', () => {
  const npm = { packageManager: 'npm', reason: 'fallback' };
  const unavailable = { packageManager: 'npm', reason: 'unavailable' };

  it('asks one helper process for everyone, never running a command in the server', async () => {
    const found = { packageManager: 'pnpm', reason: 'owner', globalRoot: '/opt/pnpm/global/node_modules' };
    commandsAnswer({ status: 0, stdout: JSON.stringify(found) });
    const answers = await Promise.all([updates.detectPackageManager(), updates.detectPackageManager()]);
    answers.push(await updates.detectPackageManager());
    expect(answers).toEqual([found, found, found]);
    expect(spawn.mock.calls).toEqual([[process.execPath, [expect.stringContaining('detect-package-manager.js')], expect.anything()]]);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it.each([
    ['gives no answer', () => commandsAnswer({ status: 0, stdout: 'not json' })],
    ['fails', () => commandsAnswer(MISSING)],
    ['cannot start', () => spawn.mockImplementation(() => { throw new Error('ENOENT'); })],
  ])('asks the helper again when it %s', async (_how, arrange) => {
    arrange();
    expect(await updates.detectPackageManager()).toMatchObject(unavailable);
    commandsAnswer({ status: 0, stdout: JSON.stringify(npm) });
    expect(await updates.detectPackageManager()).toEqual(npm);
  });

  /** Answers per command line. Any other command fails. */
  const machine = (answers) => spawnSync.mockReset().mockImplementation((command, args) => (
    { status: 0, stdout: answers[[command, ...args].join(' ')], ...(answers[[command, ...args].join(' ')] === undefined ? MISSING : {}) }
  ));

  it.each([
    ['trusts the one whose folder holds this copy', { 'yarn --version': '1', 'yarn global dir': GLOBAL_DIR }, { packageManager: 'yarn', reason: 'owner', globalRoot: `${GLOBAL_DIR}/node_modules` }],
    ['only guesses the one that lists the package', { 'pnpm --version': '1', 'pnpm list -g --depth=0 @pi-chamber/web': '@pi-chamber/web 1.0.0' }, { packageManager: 'pnpm', reason: 'listed' }],
    ['guesses npm when none knows the package', { 'npm --version': '1' }, npm],
    ['says so when none runs', {}, unavailable],
  ])('%s', (_what, answers, expected) => {
    machine(answers);
    expect(updates.detectPackageManagerNow()).toMatchObject(expected);
  });

  it('takes the one it is told to, when that runs', () => {
    vi.stubEnv('PICHAMBER_PACKAGE_MANAGER', 'bun');
    machine({ 'bun --version': '1', 'bun pm bin -g': '/opt/bun/bin' });
    expect(updates.detectPackageManagerNow()).toEqual({ packageManager: 'bun', reason: 'forced', globalRoot: path.resolve('/opt/bun/install/global/node_modules') });
    machine({ 'npm --version': '1' });
    expect(updates.detectPackageManagerNow()).toMatchObject(npm);
  });

  it('reads the version the package manager installed, else this copy\'s', () => {
    machine({ 'npm --version': '1', 'npm root -g': path.join(GLOBAL_DIR, 'node_modules') });
    expect([updates.getInstalledVersion('npm'), updates.getInstalledVersion('yarn')]).toEqual([updates.getCurrentVersion(), updates.getCurrentVersion()]);
  });

  it('says none works when commands cannot start', () => {
    spawnSync.mockImplementation(() => { throw new Error('ENOENT'); });
    expect(updates.detectPackageManagerNow()).toMatchObject(unavailable);
  });

  it('knows the desktop app without running anything', async () => {
    vi.stubEnv('PICHAMBER_RUNTIME', 'desktop');
    expect(await updates.detectPackageManager()).toMatchObject({ packageManager: 'electron', reason: 'desktop' });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('runs .cmd files through cmd.exe on Windows, every part quoted', () => {
    const spawnable = (command, args, platform = 'win32', env = { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }) => toSpawnable(command, args, { platform, env });
    expect(spawnable('npm', ['root', '-g'], 'linux')).toEqual({ command: 'npm', args: ['root', '-g'] });
    expect(spawnable('C:\\Program Files\\nodejs\\npm.cmd', ['root', '-g'])).toEqual({
      command: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', '""C:\\Program Files\\nodejs\\npm.cmd" "root" "-g""'],
      options: { windowsVerbatimArguments: true },
    });
    expect(spawnable('C:\\Users\\a b\\.bun\\bin\\bun.exe', ['--version'])).toEqual({ command: 'C:\\Users\\a b\\.bun\\bin\\bun.exe', args: ['--version'] });
    // These cannot be quoted for cmd.exe.
    expect([spawnable('npm', ['%PATH%']), spawnable('npm', ['!PATH!']), spawnable('np"m', ['--version'])]).toEqual([null, null, null]);

    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.stubEnv('ComSpec', undefined);
    commandsAnswer(MISSING);
    updates.detectPackageManagerNow();
    expect(spawnSync).toHaveBeenCalledWith('cmd.exe', ['/d', '/s', '/c', '""npm" "--version""'], expect.objectContaining({ windowsHide: true, windowsVerbatimArguments: true }));
  });
});
