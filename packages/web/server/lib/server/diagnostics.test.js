import { describe, expect, it, vi } from 'vitest';

import {
  collectServerDiagnostics,
  inspectPathExt,
  normalizeGitConfigValue,
  parseVersionToken,
} from './diagnostics.js';

describe('diagnostics pure helpers', () => {
  it('extracts only a clean version token and drops paths or extra text', () => {
    expect(parseVersionToken('git version 2.49.0.windows.1')).toBe('2.49.0');
    expect(parseVersionToken('gh version 2.67.0 (2025-02-11)\nhttps://github.com/cli/cli')).toBe('2.67.0');
    expect(parseVersionToken('C:\\Users\\alice\\bin\\tool')).toBeNull();
    expect(parseVersionToken('')).toBeNull();
  });

  it('normalizes allowlisted git config values without leaking raw strings', () => {
    expect(normalizeGitConfigValue('core.longpaths', 'true\n', 0)).toBe('true');
    expect(normalizeGitConfigValue('core.longpaths', 'false', 0)).toBe('false');
    expect(normalizeGitConfigValue('core.longpaths', '', 1)).toBe('unset');
    expect(normalizeGitConfigValue('core.longpaths', 'secret-value', 0)).toBe('other');
    expect(normalizeGitConfigValue('core.autocrlf', 'input\n', 0)).toBe('input');
    expect(normalizeGitConfigValue('core.autocrlf', 'unexpected', 0)).toBe('other');
    expect(normalizeGitConfigValue('core.autocrlf', '', 128)).toBeNull();
  });

  it('summarizes PATHEXT booleans without echoing raw env text', () => {
    expect(inspectPathExt({ PATHEXT: '.COM;.EXE;.BAT;.CMD' })).toEqual({
      status: 'ok',
      hasExe: true,
      hasCmd: true,
      hasBat: true,
    });
    expect(inspectPathExt({ pathext: '.exe' })).toEqual({
      status: 'ok',
      hasExe: true,
      hasCmd: false,
      hasBat: false,
    });
    expect(inspectPathExt({})).toEqual({
      status: 'ok',
      hasExe: false,
      hasCmd: false,
      hasBat: false,
    });
  });
});

describe('collectServerDiagnostics', () => {
  it('omits Windows checks on Linux and handles missing/failing probes independently', async () => {
    const execFn = vi.fn(async (command) => {
      if (command === '/usr/bin/git') return { ok: true, timedOut: false, exitCode: 0, stdout: 'git version 2.47.1\n' };
      if (command === '/usr/bin/npm') return { ok: false, timedOut: true, exitCode: null, stdout: '' };
      if (command === '/usr/bin/gh') return { ok: false, timedOut: false, exitCode: 1, stdout: '/home/secret/path' };
      return { ok: false, timedOut: false, exitCode: 1, stdout: '' };
    });

    const report = await collectServerDiagnostics({
      pichamberVersion: '1.1.3',
      piVersion: '1.9.0',
      deploymentKind: 'docker',
      platform: 'linux',
      arch: 'x64',
      distribution: 'debian',
      getLiveDaemonCount: () => 2,
      getSandboxLaunchers: async () => [{ id: 'nono', available: false, reason: 'NO_LANDLOCK' }],
      findExecutable: (name) => (name === 'nono' ? null : `/usr/bin/${name}`),
      execFn,
      globalRef: {},
      proc: { version: 'v24.11.1' },
      now: () => new Date('2026-12-20T17:00:00.000Z'),
    });

    expect(report).toEqual({
      generatedAt: '2026-12-20T17:00:00.000Z',
      server: {
        pichamberVersion: '1.1.3',
        piVersion: '1.9.0',
        deploymentKind: 'docker',
        platform: 'linux',
        arch: 'x64',
        distribution: 'debian',
        runtime: { kind: 'node', version: '24.11.1', supported: true, minimum: '22.19.0' },
      },
      tools: {
        git: { status: 'ok', version: '2.47.1' },
        npm: { status: 'error', code: 'TIMEOUT' },
        gh: { status: 'error', code: 'PROBE_FAILED' },
        nono: { status: 'missing' },
      },
      daemons: {
        liveCount: 2,
        sandbox: { status: 'unavailable', reason: 'NO_LANDLOCK' },
      },
    });
    expect(report).not.toHaveProperty('windows');
    expect(JSON.stringify(report)).not.toContain('/home/secret/path');
    expect(JSON.stringify(report)).not.toContain('/usr/bin/git');
  });

  it('includes sanitized Windows checks only on win32', async () => {
    const execFn = vi.fn(async (command, args) => {
      if (args.includes('core.longpaths')) return { ok: true, timedOut: false, exitCode: 0, stdout: 'true\n' };
      if (args.includes('core.autocrlf')) return { ok: false, timedOut: false, exitCode: 1, stdout: '' };
      if (command.includes('git')) return { ok: true, timedOut: false, exitCode: 0, stdout: 'git version 2.49.0.windows.1' };
      return { ok: true, timedOut: false, exitCode: 0, stdout: '11.2.0\n' };
    });

    const report = await collectServerDiagnostics({
      platform: 'win32',
      arch: 'x64',
      env: { PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      findExecutable: (name) => (name === 'nono' ? null : `C:\\Users\\alice\\tools\\${name}.exe`),
      execFn,
      globalRef: { Bun: { version: '1.4.2' } },
      proc: { version: 'v24.0.0' },
      getSandboxLaunchers: async () => [{ id: 'nono', available: false, reason: 'C:\\secret\\bad-reason' }],
    });

    expect(report.server.runtime).toEqual({
      kind: 'bun',
      version: '1.4.2',
      supported: true,
      minimum: '1.4.0',
    });
    expect(report.windows).toEqual({
      longPaths: { status: 'ok', value: 'true' },
      autocrlf: { status: 'ok', value: 'unset' },
      pathExt: { status: 'ok', hasExe: true, hasCmd: true, hasBat: true },
    });
    // Non-enum sandbox reason code is redacted rather than echoed.
    expect(report.daemons.sandbox).toEqual({ status: 'unavailable' });
    expect(JSON.stringify(report)).not.toContain('alice');
    expect(JSON.stringify(report)).not.toContain('secret');
  });

  it('passes NONO_PROBE_ENV to nono and preserves unaccepted limits status', async () => {
    const execCalls = [];
    const execFn = vi.fn(async (command, args, options) => {
      execCalls.push({ command, args, options });
      if (command === '/usr/bin/nono') return { ok: true, timedOut: false, exitCode: 0, stdout: 'nono 0.85.0\n' };
      return { ok: true, timedOut: false, exitCode: 0, stdout: '1.0.0\n' };
    });

    const report = await collectServerDiagnostics({
      platform: 'linux',
      findExecutable: (name) => `/usr/bin/${name}`,
      execFn,
      getSandboxLaunchers: async () => [{ id: 'nono', available: true, limits: ['UNIX_SOCKETS'], limitsAccepted: false }],
    });

    const nonoCall = execCalls.find((call) => call.command === '/usr/bin/nono');
    expect(nonoCall?.options?.env?.NONO_NO_UPDATE_CHECK).toBe('1');
    expect(nonoCall?.options?.env?.NONO_NO_SAVE_PROMPT).toBe('1');
    expect(report.daemons.sandbox).toEqual({ status: 'available', limitsAccepted: false });
  });

  it('bounds slow sandbox and daemon probes to timeoutMs without discarding other checks', async () => {
    const report = await collectServerDiagnostics({
      platform: 'linux',
      timeoutMs: 25,
      findExecutable: (name) => (name === 'git' ? '/usr/bin/git' : null),
      execFn: async () => ({ ok: true, timedOut: false, exitCode: 0, stdout: 'git version 2.47.1\n' }),
      getSandboxLaunchers: () => new Promise(() => {}),
      getLiveDaemonCount: () => new Promise(() => {}),
    });

    expect(report.tools.git).toEqual({ status: 'ok', version: '2.47.1' });
    expect(report.daemons.sandbox).toEqual({ status: 'unknown', reason: 'TIMEOUT' });
    expect(report.daemons.liveCount).toBeNull();
  });

  it('does not execute nono on unsupported win32 hosts', async () => {
    const execCalls = [];
    const execFn = vi.fn(async (command, args) => {
      execCalls.push({ command, args });
      return { ok: true, timedOut: false, exitCode: 0, stdout: 'git version 2.49.0\n' };
    });

    const report = await collectServerDiagnostics({
      platform: 'win32',
      findExecutable: (name) => `C:\\Tools\\${name}.exe`,
      execFn,
    });

    expect(report.tools.nono).toEqual({ status: 'missing' });
    expect(execCalls.some((call) => call.command.toLowerCase().includes('nono'))).toBe(false);
  });

  it.skipIf(process.platform !== 'win32')('wraps Windows .cmd git shims through getPackageManagerProbeSpawn for git config probes', async () => {
    const execCalls = [];
    const execFn = vi.fn(async (command, args, options) => {
      execCalls.push({ command, args, options });
      const line = args.join(' ');
      if (line.includes('core.longpaths')) return { ok: true, timedOut: false, exitCode: 0, stdout: 'true\n' };
      if (line.includes('core.autocrlf')) return { ok: true, timedOut: false, exitCode: 0, stdout: 'false\n' };
      return { ok: true, timedOut: false, exitCode: 0, stdout: 'git version 2.49.0\n' };
    });

    const report = await collectServerDiagnostics({
      platform: 'win32',
      findExecutable: (name) => (name === 'git' ? 'C:\\Tools\\git.cmd' : null),
      execFn,
    });

    expect(report.tools.git).toEqual({ status: 'ok', version: '2.49.0' });
    expect(report.windows?.longPaths).toEqual({ status: 'ok', value: 'true' });
    expect(report.windows?.autocrlf).toEqual({ status: 'ok', value: 'false' });
    const configCall = execCalls.find((call) => call.args.join(' ').includes('core.longpaths'));
    expect(configCall?.options?.windowsVerbatimArguments).toBe(true);
    expect(configCall?.command.toLowerCase()).toContain('cmd.exe');
  });
});
