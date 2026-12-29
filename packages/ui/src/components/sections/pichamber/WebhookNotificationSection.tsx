import React from 'react';
import {
  SETTINGS_FIELDS_STACK_CLASS,
  SETTINGS_OPTION_STACK_CLASS,
  SETTINGS_SELECT_SIZE,
  SETTINGS_SELECT_TRIGGER_CLASS,
  SettingsCheckboxRow,
  SettingsControlGroup,
  SettingsFieldRow,
  SettingsSection,
  SettingsStackedField,
} from '@/components/sections/shared/SettingsSection';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { errorMessage } from '@/lib/errorMessage';
import { reportSettingsSaveState } from '@/lib/persistence';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeKey, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';

export type WebhookPreset = 'generic' | 'ntfy' | 'gotify';

export interface WebhookEventsConfig {
  completion: boolean;
  error: boolean;
  inputNeeded: boolean;
}

export interface WebhookPublicConfig {
  enabled: boolean;
  preset: WebhookPreset;
  url: string;
  authTokenConfigured: boolean;
  events: WebhookEventsConfig;
  includeSessionDetails: boolean;
}

interface WebhookConfigResponse {
  config: WebhookPublicConfig;
  publicUrlConfigured: boolean;
}

interface WebhookFormDraft {
  enabled: boolean;
  preset: WebhookPreset;
  url: string;
  authToken: string;
  clearAuthToken: boolean;
  events: WebhookEventsConfig;
  includeSessionDetails: boolean;
}

const PRESET_META: Record<WebhookPreset, { label: string; urlPlaceholder: string; urlInfo: string; tokenInfo: string }> = {
  generic: {
    label: 'Generic JSON (POST)',
    urlPlaceholder: 'https://hooks.example.com/pichamber',
    urlInfo: 'Receives a JSON POST payload with event metadata.',
    tokenInfo: 'Sent as an Authorization: Bearer header. Stored on the server with restricted permissions and never returned to browsers.',
  },
  ntfy: {
    label: 'ntfy',
    urlPlaceholder: 'https://ntfy.example.com/pichamber',
    urlInfo: 'Full ntfy topic URL, such as https://ntfy.example.com/pichamber.',
    tokenInfo: 'Sent as an Authorization: Bearer header. Stored on the server with restricted permissions and never returned to browsers.',
  },
  gotify: {
    label: 'Gotify',
    urlPlaceholder: 'https://gotify.example.com',
    urlInfo: 'Gotify server URL or /message endpoint. A bare server URL appends /message automatically.',
    tokenInfo: 'Sent as an X-Gotify-Key header. Stored on the server with restricted permissions and never returned to browsers.',
  },
};

const toDraft = (config: WebhookPublicConfig): WebhookFormDraft => ({
  enabled: config.enabled,
  preset: config.preset,
  url: config.url,
  authToken: '',
  clearAuthToken: false,
  events: { ...config.events },
  includeSessionDetails: config.includeSessionDetails,
});

const isDraftDirty = (draft: WebhookFormDraft, saved: WebhookPublicConfig): boolean => (
  draft.enabled !== saved.enabled
  || draft.preset !== saved.preset
  || draft.url.trim() !== saved.url
  || draft.authToken.trim().length > 0
  || (draft.clearAuthToken && saved.authTokenConfigured)
  || draft.events.completion !== saved.events.completion
  || draft.events.error !== saved.events.error
  || draft.events.inputNeeded !== saved.events.inputNeeded
  || draft.includeSessionDetails !== saved.includeSessionDetails
);

const readJsonBody = async <T,>(response: Response): Promise<T | null> => {
  try {
    return (await response.json()) as T;
  } catch {
    return null;
  }
};

const fetchWebhookConfig = async (): Promise<WebhookConfigResponse> => {
  const response = await runtimeFetch('/api/notifications/webhook', {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  const payload = await readJsonBody<WebhookConfigResponse & { error?: string }>(response);
  if (!response.ok || !payload?.config) {
    throw new Error(payload?.error || 'Failed to load webhook settings.');
  }
  return {
    config: payload.config,
    publicUrlConfigured: Boolean(payload.publicUrlConfigured),
  };
};

const saveWebhookConfig = async (body: Record<string, unknown>): Promise<WebhookConfigResponse> => {
  const response = await runtimeFetch('/api/notifications/webhook', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const payload = await readJsonBody<WebhookConfigResponse & { error?: string }>(response);
  if (!response.ok || !payload?.config) {
    throw new Error(payload?.error || 'Failed to save webhook settings.');
  }
  return {
    config: payload.config,
    publicUrlConfigured: Boolean(payload.publicUrlConfigured),
  };
};

const sendWebhookTest = async (): Promise<void> => {
  const response = await runtimeFetch('/api/notifications/webhook/test', {
    method: 'POST',
    headers: { Accept: 'application/json' },
  });
  const payload = await readJsonBody<{ ok?: boolean; error?: string }>(response);
  if (!response.ok || payload?.ok !== true) {
    throw new Error(payload?.error || 'Failed to send test webhook.');
  }
};

const WebhookNotificationForm: React.FC<{ server: string }> = ({ server }) => {
  const [saved, setSaved] = React.useState<WebhookPublicConfig | null>(null);
  const [draft, setDraft] = React.useState<WebhookFormDraft | null>(null);
  const [publicUrlConfigured, setPublicUrlConfigured] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [isSaving, setIsSaving] = React.useState(false);
  const [isTesting, setIsTesting] = React.useState(false);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [testNotice, setTestNotice] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const result = await fetchWebhookConfig();
      if (getRuntimeKey() !== server) return;
      setSaved(result.config);
      setDraft(toDraft(result.config));
      setPublicUrlConfigured(result.publicUrlConfigured);
    } catch (error) {
      if (getRuntimeKey() !== server) return;
      setLoadError(errorMessage(error, 'Failed to load webhook settings.'));
    } finally {
      if (getRuntimeKey() === server) setLoading(false);
    }
  }, [server]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const commit = async (body: Record<string, unknown>) => {
    setIsSaving(true);
    setActionError(null);
    setTestNotice(null);
    reportSettingsSaveState('saving');
    try {
      const result = await saveWebhookConfig(body);
      if (getRuntimeKey() !== server) return;
      setSaved(result.config);
      setDraft(toDraft(result.config));
      setPublicUrlConfigured(result.publicUrlConfigured);
      reportSettingsSaveState('saved');
    } catch (error) {
      if (getRuntimeKey() !== server) return;
      setActionError(errorMessage(error, 'Failed to save webhook settings.'));
      reportSettingsSaveState('error');
    } finally {
      if (getRuntimeKey() === server) setIsSaving(false);
    }
  };

  if (loading) {
    return <p className="typography-meta text-muted-foreground">Loading webhook settings...</p>;
  }

  if (loadError || !saved || !draft) {
    return (
      <div className="space-y-2">
        <p role="alert" className="typography-meta text-[var(--status-error)]">
          {loadError || 'Failed to load webhook settings.'}
        </p>
        <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
          Retry
        </Button>
      </div>
    );
  }

  const dirty = isDraftDirty(draft, saved);
  const showFields = draft.enabled || Boolean(saved.url);
  const presetMeta = PRESET_META[draft.preset];
  const needsUrl = draft.enabled && !draft.url.trim();

  const updateDraft = (updater: (current: WebhookFormDraft) => WebhookFormDraft) => {
    setActionError(null);
    setTestNotice(null);
    setDraft((current) => (current ? updater(current) : current));
  };

  const handleEnableChange = (checked: boolean) => {
    setActionError(null);
    setTestNotice(null);
    if (!dirty && (!checked || Boolean(saved.url))) {
      void commit({ enabled: checked });
      return;
    }
    setDraft((current) => (current ? { ...current, enabled: checked } : current));
  };

  const handleSave = () => {
    if (!dirty || isSaving || needsUrl) return;
    const body: Record<string, unknown> = {
      enabled: draft.enabled,
      preset: draft.preset,
      url: draft.url.trim(),
      events: draft.events,
      includeSessionDetails: draft.includeSessionDetails,
    };
    if (draft.clearAuthToken) {
      body.clearAuthToken = true;
    } else if (draft.authToken.trim()) {
      body.authToken = draft.authToken.trim();
    }
    void commit(body);
  };

  const handleTest = async () => {
    if (isTesting || isSaving || dirty || !saved.url) return;
    setIsTesting(true);
    setActionError(null);
    setTestNotice(null);
    try {
      await sendWebhookTest();
      if (getRuntimeKey() !== server) return;
      setTestNotice('Test webhook sent.');
    } catch (error) {
      if (getRuntimeKey() !== server) return;
      setActionError(errorMessage(error, 'Failed to send test webhook.'));
    } finally {
      if (getRuntimeKey() === server) setIsTesting(false);
    }
  };

  return (
    <div className={SETTINGS_FIELDS_STACK_CLASS}>
      <SettingsCheckboxRow
        checked={draft.enabled}
        disabled={isSaving}
        onChange={handleEnableChange}
        label="Enable webhook notifications"
        ariaLabel="Enable webhook notifications"
      />

      {showFields && (
        <>
          <SettingsFieldRow label="Format">
            <Select<WebhookPreset>
              value={draft.preset}
              disabled={isSaving}
              onValueChange={(value) => updateDraft((current) => ({ ...current, preset: value }))}
            >
              <SelectTrigger
                size={SETTINGS_SELECT_SIZE}
                className={SETTINGS_SELECT_TRIGGER_CLASS}
                aria-label="Webhook format"
              >
                <SelectValue>{presetMeta.label}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="generic">{PRESET_META.generic.label}</SelectItem>
                <SelectItem value="ntfy">{PRESET_META.ntfy.label}</SelectItem>
                <SelectItem value="gotify">{PRESET_META.gotify.label}</SelectItem>
              </SelectContent>
            </Select>
          </SettingsFieldRow>

          <SettingsStackedField label="Endpoint URL" info={presetMeta.urlInfo}>
            <Input
              type="url"
              value={draft.url}
              readOnly={isSaving}
              onChange={(event) => {
                const url = event.target.value;
                updateDraft((current) => ({ ...current, url }));
              }}
              placeholder={presetMeta.urlPlaceholder}
              aria-label="Webhook endpoint URL"
              className="h-8 rounded-md px-3 font-mono"
            />
          </SettingsStackedField>

          <SettingsStackedField
            label="Auth token (optional)"
            info={presetMeta.tokenInfo}
            description={draft.clearAuthToken ? 'Saved token will be removed when you save.' : undefined}
            descriptionPlacement="after"
          >
            <Input
              type="password"
              value={draft.authToken}
              readOnly={isSaving}
              onChange={(event) => {
                const authToken = event.target.value;
                updateDraft((current) => ({ ...current, authToken, clearAuthToken: false }));
              }}
              placeholder={
                saved.authTokenConfigured && !draft.clearAuthToken
                  ? 'Saved (type to replace)'
                  : 'Bearer token or app key'
              }
              aria-label="Webhook auth token"
              className="h-8 rounded-md px-3 font-mono"
            />
            {saved.authTokenConfigured && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={isSaving}
                onClick={() => updateDraft((current) => ({
                  ...current,
                  authToken: '',
                  clearAuthToken: !current.clearAuthToken,
                }))}
              >
                {draft.clearAuthToken ? 'Keep token' : 'Clear token'}
              </Button>
            )}
          </SettingsStackedField>

          <SettingsControlGroup title="Webhook events">
            <div className={SETTINGS_OPTION_STACK_CLASS}>
              <SettingsCheckboxRow
                checked={draft.events.completion}
                disabled={isSaving}
                onChange={(checked) => updateDraft((current) => ({ ...current, events: { ...current.events, completion: checked } }))}
                label="Work completed"
                ariaLabel="Send webhook when work is completed"
              />
              <SettingsCheckboxRow
                checked={draft.events.error}
                disabled={isSaving}
                onChange={(checked) => updateDraft((current) => ({ ...current, events: { ...current.events, error: checked } }))}
                label="Work failed"
                ariaLabel="Send webhook when work fails"
              />
              <SettingsCheckboxRow
                checked={draft.events.inputNeeded}
                disabled={isSaving}
                onChange={(checked) => updateDraft((current) => ({ ...current, events: { ...current.events, inputNeeded: checked } }))}
                label="Input needed"
                ariaLabel="Send webhook when an extension is waiting for your answer"
                info="Sent once per wait when an extension asks a question or requests approval."
              />
            </div>
          </SettingsControlGroup>

          <SettingsControlGroup title="Payload details">
            <div className={SETTINGS_OPTION_STACK_CLASS}>
              <SettingsCheckboxRow
                checked={draft.includeSessionDetails}
                disabled={isSaving}
                onChange={(checked) => updateDraft((current) => ({ ...current, includeSessionDetails: checked }))}
                label="Include session title and directory"
                ariaLabel="Include session title and directory in webhook payloads"
                info="Off by default. An unnamed session is titled with the start of its first prompt. Other prompts, replies, tool output, credentials, and error details are never sent."
              />
              {!publicUrlConfigured && (
                <p className="typography-meta text-muted-foreground">
                  Session links are omitted until PICHAMBER_PUBLIC_URL is set on this server.
                </p>
              )}
            </div>
          </SettingsControlGroup>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              type="button"
              variant="solid"
              size="sm"
              disabled={!dirty || isSaving || needsUrl}
              onClick={handleSave}
            >
              {isSaving ? 'Saving...' : 'Save'}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isTesting || isSaving || dirty || !saved.url}
              onClick={() => void handleTest()}
            >
              {isTesting ? 'Sending...' : 'Send test webhook'}
            </Button>
          </div>
        </>
      )}

      {actionError && (
        <p role="alert" className="typography-meta text-[var(--status-error)]">
          {actionError}
        </p>
      )}
      {testNotice && (
        <p role="status" className="typography-meta text-muted-foreground">
          {testNotice}
        </p>
      )}
    </div>
  );
};

/**
 * Server-side webhook notifications (Generic JSON POST, ntfy, Gotify).
 * Stored on the active server and independent of local desktop/browser
 * notification settings and permissions.
 */
export const WebhookNotificationSection: React.FC = () => {
  const server = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeKey);
  return (
    <SettingsSection
      settingsItem="notifications.webhook"
      title="Webhook notifications"
      info="Send completion, failure, and input-needed alerts from this server to ntfy, Gotify, or any HTTP POST endpoint. Runs independently of desktop and browser notifications."
    >
      <WebhookNotificationForm key={server} server={server} />
    </SettingsSection>
  );
};
