import { describe, expect, test } from 'bun:test';

import { formatDiagnosticsReport, type ServerDiagnostics } from './diagnosticsReport';

const baseDiagnostics = (overrides: Partial<ServerDiagnostics> = {}): ServerDiagnostics => ({
  generatedAt: '2026-12-20T17:00:00.000Z',
  server: {
    pichamberVersion: '1.1.3',
    piVersion: '1.9.0',
    deploymentKind: 'host',
    platform: 'linux',
    arch: 'x64',
    distribution: 'debian',
    runtime: { kind: 'node', version: '24.11.1', supported: true, minimum: '22.19.0' },
  },
  tools: {
    git: { status: 'ok', version: '2.47.1' },
    npm: { status: 'error', code: 'TIMEOUT' },
    gh: { status: 'missing' },
    nono: { status: 'missing' },
  },
  daemons: {
    liveCount: 2,
    sandbox: { status: 'unavailable', reason: 'NO_LANDLOCK' },
  },
  ...overrides,
});

describe('formatDiagnosticsReport', () => {
  test('omits Client line on single-server runtimes and omits Windows section on Linux', () => {
    const report = formatDiagnosticsReport(baseDiagnostics(), { version: '1.1.3', separateServer: false });

    expect(report).toContain('- Server version: 1.1.3');
    expect(report).toContain('- Pi SDK: 1.9.0');
    expect(report).toContain('- git: 2.47.1');
    expect(report).toContain('- npm: error (TIMEOUT)');
    expect(report).toContain('- gh: not found');
    expect(report).not.toContain('Client version:');
    expect(report).not.toContain('#### Windows');
  });

  test('includes Client version when separateServer is true and renders Windows section when present', () => {
    const report = formatDiagnosticsReport(
      baseDiagnostics({
        server: {
          pichamberVersion: '1.1.3',
          piVersion: '1.9.0',
          deploymentKind: 'host',
          platform: 'win32',
          arch: 'x64',
          runtime: { kind: 'bun', version: '1.4.2', supported: true, minimum: '1.4.0' },
        },
        windows: {
          longPaths: { status: 'ok', value: 'true' },
          autocrlf: { status: 'ok', value: 'unset' },
          pathExt: { status: 'ok', hasExe: true, hasCmd: true, hasBat: false },
        },
      }),
      { version: '1.2.0', separateServer: true },
    );

    expect(report).toContain('- Client version: 1.2.0');
    expect(report).toContain('#### Windows');
    expect(report).toContain('- git core.longpaths: true');
    expect(report).toContain('- git core.autocrlf: unset');
    expect(report).toContain('- PATHEXT: .exe, .cmd present');
  });

  test('distinguishes launcher availability from accepted sandbox limits', () => {
    const report = formatDiagnosticsReport(
      baseDiagnostics({
        daemons: {
          liveCount: 0,
          sandbox: { status: 'available', limitsAccepted: false },
        },
      }),
    );

    expect(report).toContain('- Sandbox: launcher available (limits not accepted)');
    expect(report).not.toContain('- Sandbox: available\n');
  });
});
