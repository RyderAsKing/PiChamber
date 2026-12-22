import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { afterTest } from '../../server/lib/http.test-kit.js';
import { capture, useTempDataDir } from '../cli.test-kit.js';
import { disableStartupService, enableStartupService, getStartupServicePaths, getStartupStatus, isUserStartupServiceActive } from './cli-startup.js';

const dataDir = useTempDataDir();

const setPlatform = (platform, uid) => {
  const [realPlatform, realGetuid] = [process.platform, process.getuid];
  Object.defineProperty(process, 'platform', { value: platform });
  process.getuid = () => uid;
  afterTest(() => {
    Object.defineProperty(process, 'platform', { value: realPlatform });
    process.getuid = realGetuid;
  });
};

test('a root service is a system one', () => {
  setPlatform('linux', 0);
  expect(getStartupServicePaths().servicePath).toBe('/etc/systemd/system/pichamber.service');
});

test.skipIf(process.platform === 'win32')('a Linux without systemd has no service', () => {
  setPlatform('linux', 1000);
  vi.stubEnv('HOME', dataDir());
  vi.stubEnv('PATH', dataDir());
  expect(getStartupStatus()).toMatchObject({ enabled: false });
  expect(isUserStartupServiceActive()).toBe(false);
});

// `test/data-dir-setup.ts` stops this, or a broken refusal would replace the service of an installed PiChamber.
test.skipIf(process.platform === 'win32')('no test can install the real service', () => {
  const uid = process.getuid();
  setPlatform('linux', uid);
  expect(() => enableStartupService({ port: 3002 }, { assertCurrentRuntime() {} })).toThrow(/^A test tried to change/);
});

// A made-up systemctl on PATH records its calls, and HOME is a temp folder.
describe.skipIf(process.platform === 'win32')('starting with the machine, as a user', () => {
  let servicePath;
  let calls;
  beforeEach(() => {
    const log = path.join(dataDir(), 'calls');
    const bin = path.join(dataDir(), 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'systemctl'), `#!/bin/sh\necho "$*" >> '${log}'\n`, { mode: 0o755 });
    fs.writeFileSync(log, '');
    calls = () => fs.readFileSync(log, 'utf8').split('\n').filter((call) => call && !call.includes(' is-'));
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    vi.stubEnv('HOME', dataDir());
    setPlatform('linux', 1000);
    ({ servicePath } = getStartupServicePaths());
    // Never the real user's services.
    if (servicePath !== path.join(dataDir(), '.config/systemd/user/pichamber.service')) throw new Error(`Unsafe path ${servicePath}`);
  });

  test('writes the service with the password in a private file, then restarts it so new settings apply; neither outlives it', () => {
    const uiPassword = 'startup-test-pass-7Q';
    expect(enableStartupService({ port: 3002, uiPassword }, { assertCurrentRuntime() {} })).toMatchObject({ enabled: true, scope: 'user' });
    expect(calls()).toEqual(['--user daemon-reload', '--user enable pichamber.service', '--user restart pichamber.service']);

    const service = fs.readFileSync(servicePath, 'utf8');
    expect(service).toContain('"serve" "--foreground" "--port" "3002"');
    expect(service).not.toContain(uiPassword);
    const [, envFile] = /EnvironmentFile=-(.+)/.exec(service);
    expect(fs.readFileSync(envFile, 'utf8')).toContain(uiPassword);
    expect(fs.statSync(envFile).mode & 0o777).toBe(0o600);
    disableStartupService();
    expect([servicePath, envFile].filter((file) => fs.existsSync(file))).toEqual([]);
  });

  test.each([
    ['a runtime that is too old', { port: 3002 }, () => { throw new Error('too old'); }, 'too old'],
    ['a server open to the network without a password', { port: 3002, host: '0.0.0.0' }, () => {}, /password/i],
  ])('changes nothing for %s', async (_name, options, assertCurrentRuntime, message) => {
    const { error } = await capture(() => enableStartupService(options, { assertCurrentRuntime }));
    expect(error.message).toMatch(message);
    expect([fs.existsSync(servicePath), calls()]).toEqual([false, []]);
  });
});
