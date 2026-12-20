import React from 'react';

import { Icon } from '@/components/icon/Icon';
import {
  SETTINGS_HELPER_CLASS,
  SETTINGS_LIST_DETAIL_CLASS,
  SettingsCallout,
  SettingsControlGroup,
  SettingsList,
  SettingsListRow,
  SettingsSection,
} from '@/components/sections/shared/SettingsSection';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { copyTextToClipboard } from '@/lib/clipboard';
import { cn } from '@/lib/utils';
import {
  fetchServerDiagnostics,
  formatDiagnosticsReport,
  formatGitConfigResult,
  formatPathExtSummary,
  formatSandboxStatus,
  formatToolResult,
  type DiagnosticToolResult,
  type ServerDiagnostics,
} from './diagnosticsReport';

const DIAGNOSTICS_INFO = 'Runs read-only checks on demand for versions, tools, daemons, and platform settings. Copied reports omit secrets, tokens, URLs, usernames, and paths.';

function ValueCell({
  children,
  tone = 'muted',
}: {
  children: React.ReactNode;
  tone?: 'muted' | 'warning' | 'error';
}) {
  return (
    <span
      className={cn(
        SETTINGS_LIST_DETAIL_CLASS,
        'min-w-0 truncate text-right font-mono tabular-nums',
        tone === 'warning' && 'text-[var(--status-warning)]',
        tone === 'error' && 'text-[var(--status-error)]',
      )}
    >
      {children}
    </span>
  );
}

const toolTone = (result: DiagnosticToolResult): 'muted' | 'warning' | 'error' => {
  if (result.status === 'ok') return 'muted';
  if (result.status === 'missing') return 'warning';
  return 'error';
};

export interface DiagnosticsSectionProps {
  hasSeparateServer: boolean;
  clientVersion: string;
}

export const DiagnosticsSection: React.FC<DiagnosticsSectionProps> = ({
  hasSeparateServer,
  clientVersion,
}) => {
  const [data, setData] = React.useState<ServerDiagnostics | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const abortRef = React.useRef<AbortController | null>(null);

  React.useEffect(() => () => {
    abortRef.current?.abort();
  }, []);

  const runDiagnostics = async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const next = await fetchServerDiagnostics(controller.signal);
      if (!controller.signal.aborted) setData(next);
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : 'Could not run diagnostics');
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  };

  const copyReport = async () => {
    if (!data) return;
    const text = formatDiagnosticsReport(data, { version: clientVersion, separateServer: hasSeparateServer });
    const result = await copyTextToClipboard(text);
    if (result.ok) {
      toast.success('Diagnostics report copied');
    } else {
      toast.error('Could not copy diagnostics report');
    }
  };

  return (
    <SettingsSection
      title="Diagnostics"
      info={DIAGNOSTICS_INFO}
      settingsItem="about.diagnostics"
      headerAction={(
        <div className="flex flex-wrap items-center gap-2">
          {data ? (
            <Button variant="outline" size="sm" onClick={() => void copyReport()} disabled={loading}>
              <Icon name="file-copy" className="size-3.5" aria-hidden="true" />
              {'Copy report'}
            </Button>
          ) : null}
          <Button variant="outline" size="sm" onClick={() => void runDiagnostics()} disabled={loading}>
            {loading ? (
              <WorkingMark size="sm" className="size-3.5" />
            ) : (
              <Icon name="refresh" className="size-3.5" aria-hidden="true" />
            )}
            {data ? 'Run again' : 'Run diagnostics'}
          </Button>
        </div>
      )}
    >
      {error ? (
        <SettingsCallout title="Could not run diagnostics" className="mb-3">
          {error}
        </SettingsCallout>
      ) : null}

      {!data && !loading && !error ? (
        <p className={SETTINGS_HELPER_CLASS}>
          {'Run checks on demand to inspect runtime versions, tools, daemons, and platform settings.'}
        </p>
      ) : null}

      {loading && !data ? (
        <p className={SETTINGS_HELPER_CLASS}>{'Running diagnostics…'}</p>
      ) : null}

      {data ? (
        <div className="space-y-5">
          {hasSeparateServer ? (
            <SettingsControlGroup title="Client">
              <SettingsList>
                <SettingsListRow title="Version" trailing={<ValueCell>{clientVersion}</ValueCell>} />
              </SettingsList>
            </SettingsControlGroup>
          ) : null}

          <SettingsControlGroup title="Server">
            <SettingsList>
              <SettingsListRow
                title="PiChamber"
                trailing={<ValueCell>{data.server.pichamberVersion}</ValueCell>}
              />
              <SettingsListRow
                title="Pi SDK"
                trailing={<ValueCell>{data.server.piVersion ?? 'unknown'}</ValueCell>}
              />
              <SettingsListRow
                title="Runtime"
                trailing={(
                  <ValueCell tone={data.server.runtime.supported ? 'muted' : 'warning'}>
                    {`${data.server.runtime.kind} ${data.server.runtime.version}${data.server.runtime.supported ? '' : ` (min ${data.server.runtime.minimum})`}`}
                  </ValueCell>
                )}
              />
              <SettingsListRow
                title="Platform"
                trailing={(
                  <ValueCell>
                    {`${data.server.platform} (${data.server.arch})${data.server.distribution ? ` · ${data.server.distribution}` : ''} · ${data.server.deploymentKind}`}
                  </ValueCell>
                )}
              />
              <SettingsListRow
                title="Live daemons"
                trailing={<ValueCell>{data.daemons.liveCount ?? 'unknown'}</ValueCell>}
              />
              <SettingsListRow
                title="Sandbox"
                stackTrailing
                trailing={(
                  <ValueCell tone={data.daemons.sandbox.status === 'available' && data.daemons.sandbox.limitsAccepted !== false ? 'muted' : 'warning'}>
                    {formatSandboxStatus(data.daemons.sandbox)}
                  </ValueCell>
                )}
              />
            </SettingsList>
          </SettingsControlGroup>

          <SettingsControlGroup title="Tools">
            <SettingsList>
              {(['git', 'npm', 'gh', 'nono'] as const).map((tool) => (
                <SettingsListRow
                  key={tool}
                  mono
                  title={tool}
                  trailing={(
                    <ValueCell tone={toolTone(data.tools[tool])}>
                      {formatToolResult(data.tools[tool])}
                    </ValueCell>
                  )}
                />
              ))}
            </SettingsList>
          </SettingsControlGroup>

          {data.windows ? (
            <SettingsControlGroup title="Windows">
              <SettingsList>
                <SettingsListRow
                  mono
                  title="git core.longpaths"
                  trailing={(
                    <ValueCell tone={data.windows.longPaths.status === 'ok' ? 'muted' : 'error'}>
                      {formatGitConfigResult(data.windows.longPaths)}
                    </ValueCell>
                  )}
                />
                <SettingsListRow
                  mono
                  title="git core.autocrlf"
                  trailing={(
                    <ValueCell tone={data.windows.autocrlf.status === 'ok' ? 'muted' : 'error'}>
                      {formatGitConfigResult(data.windows.autocrlf)}
                    </ValueCell>
                  )}
                />
                <SettingsListRow
                  mono
                  title="PATHEXT"
                  trailing={(
                    <ValueCell tone={data.windows.pathExt.hasExe && data.windows.pathExt.hasCmd && data.windows.pathExt.hasBat ? 'muted' : 'warning'}>
                      {formatPathExtSummary(data.windows.pathExt)}
                    </ValueCell>
                  )}
                />
              </SettingsList>
            </SettingsControlGroup>
          ) : null}
        </div>
      ) : null}
    </SettingsSection>
  );
};
