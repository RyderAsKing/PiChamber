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
    offlineMode?: boolean;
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

function formatToolResult(result: DiagnosticToolResult): string {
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

function formatSandboxStatus(sandbox: ServerDiagnostics['daemons']['sandbox']): string {
  if (sandbox.status === 'available' && sandbox.limitsAccepted === false) {
    return 'launcher available (limits not accepted)';
  }
  return `${sandbox.status}${sandbox.reason ? ` (${sandbox.reason})` : ''}`;
}

export type DiagnosticTone = 'muted' | 'warning' | 'error';

/** PiChamber works without these, so a missing one is not a problem. */
const OPTIONAL_TOOLS: ReadonlySet<keyof ServerDiagnostics['tools']> = new Set(['gh', 'nono']);

/** How a tool reads in Settings; the copied report keeps the plain result. */
export function describeTool(
  tool: keyof ServerDiagnostics['tools'],
  result: DiagnosticToolResult,
): { text: string; tone: DiagnosticTone } {
  if (result.status === 'missing' && OPTIONAL_TOOLS.has(tool)) {
    return { text: 'not found (optional)', tone: 'muted' };
  }
  const tone = result.status === 'ok' ? 'muted' : result.status === 'missing' ? 'warning' : 'error';
  return { text: formatToolResult(result), tone };
}

/** How the sandbox reads in Settings; the copied report keeps the reason code. */
export function describeSandbox(
  sandbox: ServerDiagnostics['daemons']['sandbox'],
): { text: string; tone: DiagnosticTone } {
  // Sandboxing is opt-in: a host that cannot or does not use it is fine.
  if (sandbox.status === 'unavailable' && sandbox.reason === 'UNSUPPORTED_PLATFORM') {
    return { text: 'not supported on this platform', tone: 'muted' };
  }
  if (sandbox.status === 'unavailable' && sandbox.reason === 'NOT_INSTALLED') {
    return { text: 'not set up (optional)', tone: 'muted' };
  }
  const ready = sandbox.status === 'available' && sandbox.limitsAccepted !== false;
  return { text: formatSandboxStatus(sandbox), tone: ready ? 'muted' : 'warning' };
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
    ...(typeof server.offlineMode === 'boolean' ? [`- Offline mode: ${server.offlineMode ? 'enabled' : 'disabled'}`] : []),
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
