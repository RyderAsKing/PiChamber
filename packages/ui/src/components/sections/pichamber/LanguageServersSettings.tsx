import React from 'react';

import { SettingsPageLayout } from '@/components/sections/shared/SettingsPageLayout';
import {
  SettingsCallout,
  SettingsCheckboxRow,
  SettingsList,
  SettingsListRow,
  SettingsSection,
  SETTINGS_CONTROL_CLUSTER_CLASS,
  SETTINGS_LIST_DETAIL_CLASS,
} from '@/components/sections/shared/SettingsSection';
import { SettingsInfoHint } from '@/components/sections/shared/SettingsInfoHint';
import { Button } from '@/components/ui/button';
import {
  fetchLspConfig,
  fetchLspServers,
  saveLspConfig,
  trustLspDirectory,
  untrustLspDirectory,
} from '@/lib/lsp/api';
import { saveLspSettings } from '@/lib/lsp/serverCatalog';
import type { LspConfig, LspConfigServer } from '@/lib/lsp/types';
import { reportSettingsSaveState } from '@/lib/persistence';
import { useDirectoryStore } from '@/stores/useDirectoryStore';

export type LanguageServersSettingsFieldsProps = {
  servers: LspConfigServer[];
  trustedDirectories: string[];
  /** Server id → whether its command resolves on this machine. */
  installedById: Record<string, boolean>;
  /** The folder the app is showing; enables "Trust current project". */
  currentDirectory?: string | null;
  saving: boolean;
  onToggleServer: (id: string, enabled: boolean) => void;
  onTrustDirectory: (directory: string) => void;
  onUntrustDirectory: (directory: string) => void;
};

const commandLine = (server: LspConfigServer): string => [server.command, ...server.args].join(' ').trim();

/**
 * Presentational half of the Language servers settings page.
 */
export function LanguageServersSettingsFields({
  servers,
  trustedDirectories,
  installedById,
  currentDirectory,
  saving,
  onToggleServer,
  onTrustDirectory,
  onUntrustDirectory,
}: LanguageServersSettingsFieldsProps): React.ReactNode {
  return (
    <>
      <SettingsSection
        title="Servers"
        divider={false}
        settingsItem="language-servers.servers"
        contentClassName="space-y-3"
      >
        <SettingsList aria-label="Language servers">
          {servers.map((server) => (
            <SettingsListRow
              key={server.id}
              settingsItem={`language-servers.${server.id}`}
              title={server.name}
              titleAccessory={installedById[server.id] === false ? (
                <span className="typography-micro text-[var(--status-warning)]">Not installed</span>
              ) : null}
              detail={<span className="font-mono typography-code">{commandLine(server)}</span>}
              trailing={(
                <SettingsCheckboxRow
                  checked={server.enabled}
                  onChange={(enabled) => onToggleServer(server.id, enabled)}
                  label="Enabled"
                  ariaLabel={`Enable ${server.name}`}
                  disabled={saving}
                />
              )}
            />
          ))}
        </SettingsList>
      </SettingsSection>

      <SettingsSection
        title="Trusted folders"
        settingsItem="language-servers.trusted-folders"
        info="Language servers only start in folders you trust."
        contentClassName="space-y-4"
      >
        {trustedDirectories.length === 0 ? (
          <p className={SETTINGS_LIST_DETAIL_CLASS}>
            No folders are trusted yet. Language servers only start in folders you trust.
          </p>
        ) : (
          <SettingsList aria-label="Trusted folders">
            {trustedDirectories.map((directory) => (
              <SettingsListRow
                key={directory}
                title={directory}
                mono
                trailing={(
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={saving}
                    aria-label={`Remove ${directory}`}
                    onClick={() => onUntrustDirectory(directory)}
                  >
                    Remove
                  </Button>
                )}
              />
            ))}
          </SettingsList>
        )}
        <div className={SETTINGS_CONTROL_CLUSTER_CLASS}>
          <Button
            variant="outline"
            size="sm"
            disabled={saving || !currentDirectory}
            onClick={() => {
              if (currentDirectory) onTrustDirectory(currentDirectory);
            }}
          >
            Trust current project
          </Button>
        </div>
      </SettingsSection>
    </>
  );
}

const EMPTY_CONFIG: LspConfig = { servers: [], trustedDirectories: [] };

const errorMessage = (error: unknown, fallback: string): string => (
  error instanceof Error && error.message ? error.message : fallback
);

/** Page shell: reads config and wires the field callbacks. */
export function LanguageServersSettings(): React.ReactNode {
  const currentDirectory = useDirectoryStore((state) => state.currentDirectory);
  const [config, setConfig] = React.useState<LspConfig | null>(null);
  const [installedById, setInstalledById] = React.useState<Record<string, boolean>>({});
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    const controller = new AbortController();
    void fetchLspConfig(controller.signal)
      .then((next) => setConfig(next))
      .catch((loadError: unknown) => {
        if (controller.signal.aborted) return;
        setError(errorMessage(loadError, 'Could not load the language server settings'));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  React.useEffect(() => {
    if (!currentDirectory) {
      setInstalledById({});
      return;
    }
    const controller = new AbortController();
    void fetchLspServers(currentDirectory, controller.signal)
      .then((response) => {
        setInstalledById(Object.fromEntries(response.servers.map((server) => [server.id, server.installed])));
      })
      .catch((loadError: unknown) => {
        if (controller.signal.aborted) return;
        setInstalledById({});
        setError(errorMessage(loadError, 'Could not load the language servers'));
      });
    return () => controller.abort();
  }, [currentDirectory]);

  const write = React.useCallback(async (
    request: () => Promise<LspConfig>,
    fallback: string,
  ) => {
    setSaving(true);
    setError(null);
    reportSettingsSaveState('saving');
    try {
      const next = await saveLspSettings(request);
      setConfig(next);
      reportSettingsSaveState('saved');
    } catch (writeError) {
      reportSettingsSaveState('error');
      setError(errorMessage(writeError, fallback));
    } finally {
      setSaving(false);
    }
  }, []);

  const toggleServer = (id: string, enabled: boolean) => {
    const base = config ?? EMPTY_CONFIG;
    const servers = base.servers.map((server) => (server.id === id ? { ...server, enabled } : server));
    void write(
      () => saveLspConfig({ servers }),
      'Could not save the language server settings',
    );
  };

  const trustDirectory = (directory: string) => {
    const base = config ?? EMPTY_CONFIG;
    void write(async () => {
      const trustedDirectories = await trustLspDirectory(directory);
      return { ...base, trustedDirectories };
    }, 'Could not trust this folder');
  };

  const untrustDirectory = (directory: string) => {
    const base = config ?? EMPTY_CONFIG;
    void write(async () => {
      const trustedDirectories = await untrustLspDirectory(directory);
      return { ...base, trustedDirectories };
    }, 'Could not remove folder trust');
  };

  if (loading && !config) {
    return (
      <SettingsPageLayout title="Language servers">
        <p className={SETTINGS_LIST_DETAIL_CLASS}>Loading language servers...</p>
      </SettingsPageLayout>
    );
  }

  return (
    <SettingsPageLayout
      title="Language servers"
      titleAccessory={(
        <SettingsInfoHint>
          Language servers provide completion, diagnostics, hover and go-to-definition in the file editor. They start only in folders you trust.
        </SettingsInfoHint>
      )}
    >
      <SettingsCallout title="Language servers run with your permissions" className="mb-4">
        Language servers run with your user permissions and can read the project. Only enable servers you trust.
      </SettingsCallout>
      <LanguageServersSettingsFields
        servers={config?.servers ?? []}
        trustedDirectories={config?.trustedDirectories ?? []}
        installedById={installedById}
        currentDirectory={currentDirectory}
        saving={saving}
        onToggleServer={toggleServer}
        onTrustDirectory={trustDirectory}
        onUntrustDirectory={untrustDirectory}
      />
      {error ? (
        <p role="alert" className="pb-6 typography-meta text-[var(--status-error)]">{error}</p>
      ) : null}
    </SettingsPageLayout>
  );
}
