import { runtimeFetch } from '@/lib/runtime-fetch';

export type DiagnosticToolResult =
  | { status: 'ok'; version: string }
  | { status: 'missing' }
  | { status: 'error'; code: string };

export type DiagnosticGitConfigResult =
  | { status: 'ok'; value: string }
  | { status: 'error'; code: string };

export interface ServerDiagnostics {
  generatedAt: string;
  server: {
    pichamberVersion: string;
    piVersion: string | null;
    deploymentKind: 'host' | 'docker';
    platform: string;
    arch: string;
    distribution?: string;
    runtime: {
      kind: 'node' | 'bun';
      version: string;
      supported: boolean;
      minimum: string;
    };
  };
  tools: {
    git: DiagnosticToolResult;
    npm: DiagnosticToolResult;
    gh: DiagnosticToolResult;
    nono: DiagnosticToolResult;
  };
  daemons: {
    liveCount: number | null;
    sandbox: {
      status: 'available' | 'unavailable' | 'unknown';
      reason?: string;
      limitsAccepted?: boolean;
    };
  };
  windows?: {
    longPaths: DiagnosticGitConfigResult;
    autocrlf: DiagnosticGitConfigResult;
    pathExt: {
      status: 'ok';
      hasExe: boolean;
      hasCmd: boolean;
      hasBat: boolean;
    };
  };
}

export async function fetchServerDiagnostics(signal?: AbortSignal): Promise<ServerDiagnostics> {
  const response = await runtimeFetch('/api/system/diagnostics', {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!response.ok) {
    throw new Error(`Diagnostics request failed (${response.status})`);
  }
  return (await response.json()) as ServerDiagnostics;
}

export function formatToolResult(result: DiagnosticToolResult): string {
  if (result.status === 'ok') return result.version;
  if (result.status === 'missing') return 'not found';
  return `error (${result.code})`;
}

export function formatGitConfigResult(result: DiagnosticGitConfigResult): string {
  if (result.status === 'ok') return result.value;
  return `error (${result.code})`;
}

export function formatPathExtSummary(pathExt: NonNullable<ServerDiagnostics['windows']>['pathExt']): string {
  const present = [
    pathExt.hasExe ? '.exe' : null,
    pathExt.hasCmd ? '.cmd' : null,
    pathExt.hasBat ? '.bat' : null,
  ].filter(Boolean);
  return present.length > 0 ? `${present.join(', ')} present` : 'missing standard entries';
}

export function formatSandboxStatus(sandbox: ServerDiagnostics['daemons']['sandbox']): string {
  if (sandbox.status === 'available' && sandbox.limitsAccepted === false) {
    return 'launcher available (limits not accepted)';
  }
  return `${sandbox.status}${sandbox.reason ? ` (${sandbox.reason})` : ''}`;
}

export function formatDiagnosticsReport(
  diagnostics: ServerDiagnostics,
  client?: { version: string; separateServer: boolean },
): string {
  const lines: string[] = [
    '### PiChamber diagnostics',
    '',
    `- Generated: ${diagnostics.generatedAt}`,
  ];

  if (client?.separateServer) {
    lines.push(`- Client version: ${client.version}`);
  }

  const { server, tools, daemons, windows } = diagnostics;
  lines.push(
    `- Server version: ${server.pichamberVersion}`,
    `- Pi SDK: ${server.piVersion ?? 'unknown'}`,
    `- Runtime: ${server.runtime.kind} ${server.runtime.version} (${server.runtime.supported ? 'supported' : `below ${server.runtime.minimum}`})`,
    `- Platform: ${server.platform} (${server.arch})${server.distribution ? `, ${server.distribution}` : ''}, ${server.deploymentKind}`,
    `- Live daemons: ${daemons.liveCount ?? 'unknown'}`,
    `- Sandbox: ${formatSandboxStatus(daemons.sandbox)}`,
    '',
    '#### Tools',
    `- git: ${formatToolResult(tools.git)}`,
    `- npm: ${formatToolResult(tools.npm)}`,
    `- gh: ${formatToolResult(tools.gh)}`,
    `- nono: ${formatToolResult(tools.nono)}`,
  );

  if (windows) {
    lines.push(
      '',
      '#### Windows',
      `- git core.longpaths: ${formatGitConfigResult(windows.longPaths)}`,
      `- git core.autocrlf: ${formatGitConfigResult(windows.autocrlf)}`,
      `- PATHEXT: ${formatPathExtSummary(windows.pathExt)}`,
    );
  }

  return lines.join('\n');
}
