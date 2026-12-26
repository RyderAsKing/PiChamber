import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { afterTest } from '../http.test-kit.js';
import { collectServerDiagnostics } from './diagnostics.js';

const printed = (stdout) => ({ code: 0, stdout });
const never = () => new Promise(() => {});

/** A server whose tools answer what `tools` says, by `<name> <args>`. A tool without an answer is not installed. */
const collect = async (tools, options = {}) => {
  const ran = [];
  const folder = options.platform === 'win32' ? 'C:\\Users\\alice\\tools\\' : '/home/alice/bin/';
  const report = await collectServerDiagnostics({
    pichamberVersion: '1.1.3',
    piVersion: '1.9.0',
    deploymentKind: 'docker',
    platform: 'linux',
    arch: 'x64',
    distribution: 'debian',
    env: {},
    versions: { node: '24.11.1' },
    getLiveDaemonCount: async () => 2,
    getSandboxLaunchers: async () => null,
    findExecutable: (name) => (Object.keys(tools).some((line) => line.startsWith(name)) ? `${folder}${name}${options.extension ?? '.exe'}` : null),
    run: async ({ command, args, options: spawnOptions }, { env }) => {
      ran.push({ line: [command, ...args].join(' '), env, spawnOptions });
      const [name] = Object.keys(tools).filter((line) => ran.at(-1).line.includes(line.split(' ')[0]) && ran.at(-1).line.includes(line.split(' ').at(-1)));
      return tools[name] ?? { code: 1, stdout: '' };
    },
    ...options,
  });
  expect(JSON.stringify(report)).not.toMatch(/alice|secret/);
  return { report: JSON.parse(JSON.stringify(report)), ran };
};

describe('the server report', () => {
  it('names versions and failures, each on its own, and nothing a tool printed besides', async () => {
    const { report } = await collect({
      'git --version': printed('git version 2.47.1\n'),
      'npm --version': { code: 'TIMEOUT', stdout: '' },
      'gh --version': { code: 1, stdout: '/home/secret/path' },
      'nono --version': printed('/home/secret/nono'),
    }, { getSandboxLaunchers: async () => [{ id: 'nono', available: false, reason: 'NO_LANDLOCK' }] });
    expect(report).toEqual({
      generatedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
      server: {
        pichamberVersion: '1.1.3',
        piVersion: '1.9.0',
        deploymentKind: 'docker',
        offlineMode: false,
        platform: 'linux',
        arch: 'x64',
        distribution: 'debian',
        runtime: { kind: 'node', version: '24.11.1', supported: true, minimum: '22.19.0' },
      },
      tools: {
        git: { status: 'ok', version: '2.47.1' },
        npm: { status: 'error', code: 'TIMEOUT' },
        gh: { status: 'error', code: 'PROBE_FAILED' },
        nono: { status: 'error', code: 'UNPARSEABLE_VERSION' },
      },
      daemons: { liveCount: 2, sandbox: { status: 'unavailable', reason: 'NO_LANDLOCK' } },
    });
  });

  it.each([
    ['true\n', 'input\n', 'true', 'input'],
    ['secret-value', 'TRUE', 'other', 'true'],
    ['', '', 'unset', 'unset'],
  ])('tells Git\'s Windows settings %j and %j apart, and what PATHEXT has', async (longpaths, autocrlf, longPathsValue, autocrlfValue) => {
    const { report, ran } = await collect({
      'git --version': printed('git version 2.49.0.windows.1'),
      'git core.longpaths': printed(longpaths),
      'git core.autocrlf': printed(autocrlf),
      'nono --version': printed('1.0.0'),
    }, {
      platform: 'win32',
      env: { PathExt: '.COM;.EXE;.CMD' },
      versions: { node: '24.0.0', bun: '1.4.2' },
      getSandboxLaunchers: async () => [{ id: 'nono', available: false, reason: 'C:\\secret\\reason' }],
    });
    expect(report.server).not.toHaveProperty('distribution');
    expect(report.server.runtime).toEqual({ kind: 'bun', version: '1.4.2', supported: true, minimum: '1.4.0' });
    expect(report.windows).toEqual({
      longPaths: { status: 'ok', value: longPathsValue },
      autocrlf: { status: 'ok', value: autocrlfValue },
      pathExt: { status: 'ok', hasExe: true, hasCmd: true, hasBat: false },
    });
    expect(report.daemons.sandbox).toEqual({ status: 'unavailable' });
    // nono does not run on Windows, so it is not even asked.
    expect(report.tools.nono).toEqual({ status: 'missing' });
    expect(ran.some(({ line }) => line.includes('nono'))).toBe(false);
  });

  it('reads Git\'s settings through cmd.exe when Git is a .cmd file, where 1 means not set', async () => {
    const { report, ran } = await collect({ 'git core.longpaths': { code: 1, stdout: '' }, 'git core.autocrlf': { code: 128, stdout: '' } }, { platform: 'win32', extension: '.cmd' });
    expect(report.windows).toMatchObject({ longPaths: { status: 'ok', value: 'unset' }, autocrlf: { status: 'error', code: 'PROBE_FAILED' } });
    expect(ran[0]).toMatchObject({ line: expect.stringMatching(/^cmd\.exe .*git\.cmd/), spawnOptions: { windowsVerbatimArguments: true } });
    expect((await collect({}, { platform: 'win32' })).report.windows.longPaths).toEqual({ status: 'error', code: 'GIT_MISSING' });
  });

  it('reports offlineMode when enabled', async () => {
    const { report } = await collect({}, { offlineMode: true });
    expect(report.server.offlineMode).toBe(true);
  });

  it('keeps nono quiet, and says when its limits were not accepted', async () => {
    const { report, ran } = await collect({ 'nono --version': printed('nono 0.85.0\n') }, {
      getSandboxLaunchers: async () => [{ id: 'nono', available: true, limits: ['UNIX_SOCKETS'], limitsAccepted: false }],
    });
    expect(ran[0].env).toMatchObject({ NONO_NO_UPDATE_CHECK: '1', NONO_NO_SAVE_PROMPT: '1' });
    expect(report.daemons.sandbox).toEqual({ status: 'available', limitsAccepted: false });
  });

  it.each([
    ['never answer', never, { status: 'unknown', reason: 'TIMEOUT' }],
    ['fail', async () => { throw new Error('secret'); }, { status: 'unknown' }],
  ])('leaves out the sandbox and the daemons when they %s', async (_how, answer, sandbox) => {
    const { report } = await collect({ 'git --version': printed('git version 2.47.1\n') }, { timeoutMs: 25, getSandboxLaunchers: answer, getLiveDaemonCount: answer });
    expect([report.tools.git.status, report.daemons]).toEqual(['ok', { liveCount: null, sandbox }]);
  });

  it.skipIf(process.platform === 'win32')('runs real tools, and does not wait for one that hangs', async () => {
    const folder = mkdtempSync(path.join(os.tmpdir(), 'pichamber-tools-'));
    afterTest(() => rmSync(folder, { recursive: true, force: true }));
    for (const [name, script] of [['git', 'echo git version 2.47.1'], ['npm', "trap '' TERM; while :; do sleep 0.1; done"], ['gh', 'exit 4']]) {
      writeFileSync(path.join(folder, name), `#!/bin/sh\n${script}\n`);
      chmodSync(path.join(folder, name), 0o755);
    }
    const { report } = await collect({}, { env: { PATH: `${folder}:/usr/bin:/bin` }, timeoutMs: 500, run: undefined, findExecutable: (name) => (name === 'nono' ? null : path.join(folder, name)) });
    expect(report.tools).toEqual({
      git: { status: 'ok', version: '2.47.1' },
      npm: { status: 'error', code: 'TIMEOUT' },
      gh: { status: 'error', code: 'PROBE_FAILED' },
      nono: { status: 'missing' },
    });
  });
});
