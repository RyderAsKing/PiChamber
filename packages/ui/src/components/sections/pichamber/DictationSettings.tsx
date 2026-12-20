import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { SettingsPageLayout } from '@/components/sections/shared/SettingsPageLayout';
import {
  SettingsCheckboxRow,
  SettingsFieldRow,
  SettingsSection,
  SettingsStackedField,
  SETTINGS_CONTROL_CLUSTER_CLASS,
  SETTINGS_ICON_BUTTON_CLASS,
  SETTINGS_SELECT_ROW_TRIGGER_CLASS,
  SETTINGS_SELECT_SIZE,
} from '@/components/sections/shared/SettingsSection';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ProviderLogo } from '@/components/ui/ProviderLogo';
import { Radio } from '@/components/ui/radio';
import { reportSettingsSaveState } from '@/lib/persistence';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { fetchSttStatus, type SttModelStatus, type SttStatus, type SttConfigState as SttConfig } from '@/lib/dictation/stt-status';
import { cn } from '@/lib/utils';

const REMOTE_ID = 'openai-compatible';
const megabytes = (bytes: number): string => `${Math.round(bytes / 1024 / 1024)} MB`;
// Servers before the model cards send only the description.
const modelTitle = (model: SttModelStatus): string => model.name || model.description;
const hasDownloadError = (model: SttModelStatus): boolean => Boolean(model.downloadError) && !model.downloading;

interface LocalModelCardProps {
  model: SttModelStatus;
  selected: boolean;
  /** The one card Tab reaches; arrow keys move between the others. */
  tabbable: boolean;
  busy: boolean;
  onSelect: () => void;
  onDownload: () => void;
  onUpdate: () => void;
  onDelete: () => void;
}

/**
 * One local model as a square card: its vendor's logo, name, language and
 * size, and its download state. A failed download's reason is listed under
 * the grid, not in the card, so every card keeps the same size.
 * The whole card selects the model (a radio stretched under the content);
 * Download, Retry, Update and Delete sit above it.
 */
function LocalModelCard({ model, selected, tabbable, busy, onSelect, onDownload, onUpdate, onDelete }: LocalModelCardProps) {
  const failed = hasDownloadError(model);
  const meta = [model.vendorName, model.language].filter(Boolean).join(' · ');
  return (
    <div
      data-stt-model={model.id}
      className={cn(
        'relative flex min-w-0 flex-col rounded-xl border bg-[var(--surface-elevated)] p-3 transition-colors',
        // Border and ring share one colour and neither changes the box, so selecting never shifts the card.
        selected
          ? 'border-[var(--primary-base)] ring-1 ring-[var(--primary-base)]'
          : 'border-[var(--interactive-border)] hover:border-foreground/30',
      )}
    >
      <button
        type="button"
        role="radio"
        aria-checked={selected}
        aria-label={`Use ${model.description}`}
        tabIndex={tabbable ? 0 : -1}
        onClick={onSelect}
        className="absolute inset-0 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--interactive-focus-ring)]"
      />
      <div className="pointer-events-none relative flex items-start justify-between gap-2">
        {model.vendor ? <ProviderLogo providerId={model.vendor} alt={model.vendorName} className="size-7 shrink-0" /> : <span aria-hidden className="size-7" />}
        <Radio checked={selected} onChange={onSelect} decorative />
      </div>
      {/* The minimum height makes a card about square at the usual card width. */}
      <div className="pointer-events-none relative min-h-20 min-w-0 pt-4">
        <div className="truncate typography-ui-label font-medium text-foreground">{modelTitle(model)}</div>
        {meta ? <div className="truncate typography-meta text-muted-foreground">{meta}</div> : null}
        <div className="truncate typography-micro tabular-nums text-subtle-foreground">
          {megabytes(model.sizeBytes)}{model.installed && model.outdated ? ' · Older release' : ''}
        </div>
      </div>
      <div className="relative mt-auto flex min-h-11 items-center gap-2 pt-3">
        {model.downloading ? (
          <div className="pointer-events-none flex w-full flex-col gap-1.5" role="status">
            <span className="typography-micro tabular-nums text-muted-foreground">
              {/* An update downloads beside the installed release, which keeps working meanwhile. */}
              {model.updating ? 'Updating' : 'Downloading'}{model.downloadProgress === null ? '...' : ` ${model.downloadProgress}%`}
            </span>
            <span aria-hidden className="block h-1 w-full overflow-hidden rounded-full bg-[var(--interactive-hover)]">
              <span
                className="block h-full w-full origin-left rounded-full bg-[var(--primary-base)]"
                style={{ transform: `scaleX(${(model.downloadProgress ?? 0) / 100})` }}
              />
            </span>
          </div>
        ) : model.installed ? (
          <>
            {model.outdated ? (
              <Button variant="outline" size="sm" className="min-w-0 flex-1" disabled={busy} onClick={onUpdate}>
                {failed ? 'Retry' : 'Update'}
              </Button>
            ) : (
              <span className="pointer-events-none inline-flex min-w-0 flex-1 items-center gap-1 typography-micro font-medium text-[var(--status-success)]">
                <Icon name="check" className="size-3.5 shrink-0" aria-hidden />
                Installed
              </span>
            )}
            <Button
              className={SETTINGS_ICON_BUTTON_CLASS}
              variant="ghost"
              size="icon"
              disabled={busy}
              onClick={onDelete}
              title="Delete model"
              aria-label={`Delete ${model.description}`}
            >
              <Icon name="delete-bin" className="size-4" />
            </Button>
          </>
        ) : (
          <Button variant="outline" size="sm" className="w-full" disabled={busy} onClick={onDownload}>
            {model.corrupt || failed ? 'Retry' : 'Download'}
          </Button>
        )}
      </div>
    </div>
  );
}

export function DictationSettings() {
  const [status, setStatus] = React.useState<SttStatus | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [remoteUrl, setRemoteUrl] = React.useState('');
  const [remoteModel, setRemoteModel] = React.useState('');
  const [remoteApiKey, setRemoteApiKey] = React.useState('');
  const [busyModel, setBusyModel] = React.useState<string | null>(null);
  const [savingRemote, setSavingRemote] = React.useState(false);

  const refresh = React.useCallback(async (options?: { fresh?: boolean }) => {
    // Mount and background reads share the runtime-scoped status memo.
    // Post-action refreshes and the download-progress poll pass
    // `{ fresh: true }` so they observe the server's current state.
    const next = await fetchSttStatus(options);
    setStatus(next);
    setStatus(next);
    setLoadError(null);
    const remote = next.config.providers.find((entry) => entry.id === REMOTE_ID);
    if (remote) {
      setRemoteUrl(remote.baseUrl);
      setRemoteModel(remote.model);
    }
  }, []);

  React.useEffect(() => { void refresh().catch((error) => setLoadError(error.message)); }, [refresh]);
  React.useEffect(() => {
    if (!status?.models.some((model) => model.downloading)) return;
    const timer = window.setInterval(() => void refresh({ fresh: true }).catch(() => {}), 1500);
    return () => window.clearInterval(timer);
  }, [refresh, status?.models]);

  const update = React.useCallback(async (changes: Record<string, unknown>) => {
    reportSettingsSaveState('saving');
    try {
      const response = await runtimeFetch('/api/stt/config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(changes) });
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || 'Could not save dictation settings');
      const payload = await response.json() as { config: SttConfig };
      setStatus((current) => current ? { ...current, config: payload.config } : current);
      reportSettingsSaveState('saved');
    } catch (error) {
      reportSettingsSaveState('error');
      throw error;
    }
  }, []);

  const manageModel = async (modelId: string, action: 'download' | 'update' | 'delete') => {
    setBusyModel(modelId);
    try {
      const path = `/api/stt/models/${encodeURIComponent(modelId)}`;
      const response = action === 'delete'
        ? await runtimeFetch(path, { method: 'DELETE' })
        : await runtimeFetch(`${path}/${action}`, { method: 'POST' });
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || 'Model action failed');
      await refresh({ fresh: true });
    } catch (error) { setLoadError(error instanceof Error ? error.message : String(error)); }
    finally { setBusyModel(null); }
  };

  const saveRemote = async () => {
    setSavingRemote(true);
    try {
      await update({
        remoteProvider: { id: REMOTE_ID, label: 'OpenAI-compatible', baseUrl: remoteUrl, model: remoteModel, apiKey: remoteApiKey || undefined },
        providerConfigId: REMOTE_ID,
      });
      setRemoteApiKey('');
    } catch (error) { setLoadError(error instanceof Error ? error.message : String(error)); }
    finally { setSavingRemote(false); }
  };

  if (!status) {
    return <SettingsPageLayout title="Dictation"><div className="py-8 typography-ui text-muted-foreground">{loadError || 'Loading dictation settings...'}</div></SettingsPageLayout>;
  }
  const remote = status.config.providers.find((entry) => entry.id === REMOTE_ID);

  return (
    <SettingsPageLayout title="Dictation" description="Record speech and insert the final transcript into the composer.">
      <SettingsSection title="Recording" divider={false} settingsItem="dictation.enabled" contentClassName="space-y-4">
        <SettingsCheckboxRow
          checked={status.config.enabled}
          onChange={(enabled) => void update({ enabled }).catch((error) => setLoadError(error.message))}
          label="Enable dictation"
          ariaLabel="Enable dictation"
          info="Audio streams to the active PiChamber server. PiChamber inserts text only after you choose Done and never sends it automatically."
        />
        <SettingsFieldRow label="Transcription provider" settingsItem="dictation.provider">
          <Select value={status.config.providerConfigId} onValueChange={(providerConfigId) => void update({ providerConfigId }).catch((error) => setLoadError(error.message))}>
            <SelectTrigger size={SETTINGS_SELECT_SIZE} className={SETTINGS_SELECT_ROW_TRIGGER_CLASS} aria-label="Transcription provider">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="local">Local model</SelectItem>
              <SelectItem value={REMOTE_ID} disabled={!remote}>OpenAI-compatible</SelectItem>
            </SelectContent>
          </Select>
        </SettingsFieldRow>
        <SettingsFieldRow label="Language" info="Optional language code such as en or fr. Leave blank for automatic detection." settingsItem="dictation.language">
          <Input
            value={status.config.language}
            onChange={(event) => setStatus((current) => current ? { ...current, config: { ...current.config, language: event.target.value } } : current)}
            onBlur={() => void update({ language: status.config.language }).catch((error) => setLoadError(error.message))}
            placeholder="Auto-detect"
            className="h-8 w-full max-w-48"
            aria-label="Dictation language"
          />
        </SettingsFieldRow>
      </SettingsSection>

      <SettingsSection title="Local models" info="Models run only on the active PiChamber server. Downloads use pinned checksums and install atomically." settingsItem="dictation.models">
        {/* Arrow keys move the selection like any radio group; Tab enters at the selected card. */}
        <div
          role="radiogroup"
          aria-label="Local model"
          className="grid grid-cols-2 gap-3 @xl:grid-cols-4"
          onKeyDown={(event) => {
            const step = ({ ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 } as Record<string, number>)[event.key];
            if (!step) return;
            const radios = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
            const index = radios.findIndex((radio) => radio === document.activeElement);
            if (index < 0) return;
            event.preventDefault();
            const next = radios[(index + step + radios.length) % radios.length];
            next.focus();
            next.click();
          }}
        >
          {status.models.map((model, index) => (
            <LocalModelCard
              key={model.id}
              model={model}
              selected={status.config.localModelId === model.id}
              tabbable={status.models.some((entry) => entry.id === status.config.localModelId) ? status.config.localModelId === model.id : index === 0}
              busy={busyModel === model.id}
              onSelect={() => void update({ localModelId: model.id, providerConfigId: 'local' }).catch((error) => setLoadError(error.message))}
              onDownload={() => void manageModel(model.id, 'download')}
              onUpdate={() => void manageModel(model.id, 'update')}
              onDelete={() => void manageModel(model.id, 'delete')}
            />
          ))}
        </div>
        {/* Under the cards, where a long reason has the section's width. One polite
            region, so reopening Settings does not announce every stored failure. */}
        <div role="status" className="empty:hidden mt-3 space-y-1">
          {status.models.filter(hasDownloadError).map((model) => (
            <p key={model.id} className="break-words text-pretty typography-meta text-[var(--status-error)]">
              <span className="font-medium">{modelTitle(model)}:</span> {model.downloadError}
            </p>
          ))}
        </div>
      </SettingsSection>

      <SettingsSection title="OpenAI-compatible provider" info="The server stores this configuration. Dictation sockets receive only its ID, never the URL or API key." settingsItem="dictation.remote" contentClassName="space-y-4">
        <SettingsStackedField label="Server URL">
          <Input value={remoteUrl} onChange={(event) => setRemoteUrl(event.target.value)} placeholder="https://api.openai.com/v1" className="h-8" />
        </SettingsStackedField>
        <SettingsStackedField label="Model">
          <Input value={remoteModel} onChange={(event) => setRemoteModel(event.target.value)} placeholder="whisper-1" className="h-8" />
        </SettingsStackedField>
        <SettingsStackedField label="API key" info={remote?.apiKeyConfigured ? 'A key is already stored. Leave this blank to keep it.' : 'Optional for servers that do not require authentication.'}>
          <Input type="password" value={remoteApiKey} onChange={(event) => setRemoteApiKey(event.target.value)} placeholder={remote?.apiKeyConfigured ? 'Stored key' : 'Optional'} className="h-8" autoComplete="off" />
        </SettingsStackedField>
        <div className={SETTINGS_CONTROL_CLUSTER_CLASS}>
          <Button onClick={() => void saveRemote()} disabled={savingRemote || !remoteUrl.trim() || !remoteModel.trim()}>{savingRemote ? 'Saving...' : 'Save provider'}</Button>
        </div>
      </SettingsSection>
      {loadError ? <p role="alert" className="pb-6 typography-meta text-[var(--status-error)]">{loadError}</p> : null}
    </SettingsPageLayout>
  );
}
