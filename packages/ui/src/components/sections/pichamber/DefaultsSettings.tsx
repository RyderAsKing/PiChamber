import React from 'react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { NumberInput } from '@/components/ui/number-input';
import {
  SettingsSection,
  SettingsFieldRow,
  SettingsCheckboxRow,
  SettingsInset,
  SETTINGS_SELECT_ROW_TRIGGER_CLASS,
  SETTINGS_SELECT_SIZE,
  SETTINGS_OPTION_STACK_CLASS,
  SETTINGS_FIELDS_STACK_CLASS,
  SETTINGS_NUMBER_STEPPER_ROW_CLASS,
  SETTINGS_NUMBER_UNIT_CLASS,
  SETTINGS_CONTROL_CLUSTER_CLASS,
} from '@/components/sections/shared/SettingsSection';
import { SettingsModelPicker } from '@/components/sections/shared/SettingsModelPicker';
import { getRegisteredRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import { piClient } from '@/lib/pi/client';
import {
  formatPiModelRef,
  hasLegacyUiModelDefaultsPatch,
  legacyUiModelDefaultsPatch,
} from '@/lib/pi/session-defaults';
import {
  catalogThinkingLevels,
  modelHasConfigurableThinking,
  PI_THINKING_LEVEL_LABELS,
  thinkingModelKey,
} from '@/lib/pi/thinking';
import { reportSettingsSaveState, updateDesktopSettings } from '@/lib/persistence';
import { getRuntimeKey } from '@/lib/runtime-switch';
import type { PiChamberDefaultsUpdateInput, PiExtensionUiMode, PiSettingsSnapshot } from '@/lib/pi/protocol';
import type { PiModelRef, PiThinkingLevel } from '@/lib/pi/types';
import { useConfigStore } from '@/stores/useConfigStore';
import { useUIStore } from '@/stores/useUIStore';

const providerScope = () => ({ runtimeKey: getRuntimeKey() });

const FALLBACK_THINKING = '__pi_fallback__';

const EXTENSION_UI_LABELS: Record<PiExtensionUiMode, string> = {
  terminal: 'Terminal UI',
  dialogs: 'Standard dialogs',
};

const thinkingSelectOptions = (levels: PiThinkingLevel[], stored?: PiThinkingLevel) => {
  const options = [...levels];
  if (stored && !options.includes(stored)) options.push(stored);
  return options;
};

export const DefaultsSettings: React.FC = () => {
  const providers = useConfigStore((state) => state.providers);
  const loadProviders = useConfigStore((state) => state.loadProviders);
  const setProvider = useConfigStore((state) => state.setProvider);
  const setModel = useConfigStore((state) => state.setModel);
  const setSettingsDefaultModel = useConfigStore((state) => state.setSettingsDefaultModel);
  const setSettingsDefaultThinking = useConfigStore((state) => state.setSettingsDefaultThinking);
  const setSettingsDefaultThinkingByModel = useConfigStore((state) => state.setSettingsDefaultThinkingByModel);
  const showDeletionDialog = useUIStore((state) => state.showDeletionDialog);
  const setShowDeletionDialog = useUIStore((state) => state.setShowDeletionDialog);

  const [pichamber, setPichamber] = React.useState<PiSettingsSnapshot['pichamber'] | null>(null);
  const [loadState, setLoadState] = React.useState<'loading' | 'ready' | 'failed'>('loading');

  const applyPichamber = React.useCallback((next: PiSettingsSnapshot['pichamber']) => {
    setPichamber(next);
    setSettingsDefaultModel(formatPiModelRef(next.defaultModel));
    setSettingsDefaultThinking(next.defaultThinking);
    setSettingsDefaultThinkingByModel(next.defaultThinkingByModel ?? {});
  }, [setSettingsDefaultModel, setSettingsDefaultThinking, setSettingsDefaultThinkingByModel]);

  React.useEffect(() => {
    void loadProviders({ source: 'sessionsDefaults' });
  }, [loadProviders]);

  React.useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const snapshot = await piClient.getSettings(providerScope());
        if (!active) return;
        let next = snapshot.pichamber;
        if (!next.defaultModel && !next.smallModel) {
          const runtimeSettings = getRegisteredRuntimeAPIs()?.settings;
          if (runtimeSettings) {
            try {
              const result = await runtimeSettings.load();
              const patch = legacyUiModelDefaultsPatch(result?.settings as Record<string, unknown> | undefined, next);
              if (hasLegacyUiModelDefaultsPatch(patch)) {
                const written = await piClient.setPiChamberDefaults(patch, providerScope());
                if (!active) return;
                next = written.pichamber;
                await updateDesktopSettings({
                  defaultModel: '',
                  smallModelOverride: '',
                });
              }
            } catch {
              // Sidecar remains the source of truth; desktop leftovers stay until the next successful adopt.
            }
          }
        }
        if (!active) return;
        applyPichamber(next);
        setLoadState('ready');
      } catch {
        if (active) setLoadState('failed');
      }
    };
    void load();
    return () => { active = false; };
  }, [applyPichamber]);

  const persist = React.useCallback(async (patch: PiChamberDefaultsUpdateInput) => {
    reportSettingsSaveState('saving');
    try {
      const result = await piClient.setPiChamberDefaults(patch, providerScope());
      applyPichamber(result.pichamber);
      reportSettingsSaveState('saved');
    } catch {
      reportSettingsSaveState('error');
    }
  }, [applyPichamber]);

  const findProviderModel = React.useCallback((providerId: string, modelId: string) => {
    const provider = providers.find((entry) => entry.id === providerId);
    const models = Array.isArray(provider?.models) ? provider.models : [];
    return models.find((entry) => entry.id === modelId);
  }, [providers]);

  const handleDefaultModelChange = React.useCallback((model: PiModelRef | null) => {
    if (model) {
      const provider = providers.find((entry) => entry.id === model.providerId);
      if (provider) {
        setProvider(model.providerId);
        setModel(model.modelId);
      }
    }
    void persist({ defaultModel: model });
  }, [persist, providers, setModel, setProvider]);

  const persistThinkingForModel = React.useCallback((model: PiModelRef, level: PiThinkingLevel | null) => {
    const key = thinkingModelKey(model);
    if (!key) return;
    void persist({ defaultThinkingByModel: { [key]: level } });
  }, [persist]);

  if (loadState === 'loading') {
    return null;
  }

  if (loadState === 'failed' && !pichamber) {
    return (
      <SettingsSection title="Session defaults" divider={false}>
        <p className="typography-meta text-[var(--status-error)]">{"Session defaults are unavailable."}</p>
      </SettingsSection>
    );
  }

  const defaultModelKey = thinkingModelKey(pichamber?.defaultModel);
  const defaultModelCatalog = pichamber?.defaultModel
    ? findProviderModel(pichamber.defaultModel.providerId, pichamber.defaultModel.modelId)
    : undefined;
  const defaultThinkingLevels = catalogThinkingLevels(defaultModelCatalog);
  const showDefaultThinking = Boolean(pichamber?.defaultModel && modelHasConfigurableThinking(defaultThinkingLevels));
  const defaultStoredThinking = defaultModelKey
    ? pichamber?.defaultThinkingByModel?.[defaultModelKey]
    : undefined;

  return (
    <SettingsSection
      title="Session defaults"
      divider={false}
      info="New sessions use these models. Leave a picker on its fallback to keep Pi's own default."
    >
      <div className={SETTINGS_FIELDS_STACK_CLASS}>
        <SettingsFieldRow
          settingsItem="sessions.default-model"
          label="Default model"
          info="The model new sessions start with. Unset keeps Pi's default."
        >
          <SettingsModelPicker
            value={pichamber?.defaultModel ?? null}
            noneLabel="Default"
            ariaLabel="Default model"
            onChange={handleDefaultModelChange}
          />
        </SettingsFieldRow>

        {showDefaultThinking && pichamber?.defaultModel ? (
          <SettingsFieldRow
            settingsItem="sessions.default-thinking"
            label="Default thinking"
            info="Thinking level for new sessions that start with the default model. Unset keeps Pi's default for that model."
          >
            <Select
              value={defaultStoredThinking ?? FALLBACK_THINKING}
              onValueChange={(value) => {
                persistThinkingForModel(
                  pichamber.defaultModel!,
                  value === FALLBACK_THINKING ? null : value as PiThinkingLevel,
                );
              }}
            >
              <SelectTrigger size={SETTINGS_SELECT_SIZE} className={SETTINGS_SELECT_ROW_TRIGGER_CLASS} aria-label="Default thinking">
                <SelectValue>
                  {(value) => {
                    if (value === FALLBACK_THINKING) return "Default";
                    if (value) return PI_THINKING_LEVEL_LABELS[value as PiThinkingLevel] ?? (value as string);
                    return "";
                  }}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={FALLBACK_THINKING}>{"Default"}</SelectItem>
                {thinkingSelectOptions(defaultThinkingLevels, defaultStoredThinking).map((level) => (
                  <SelectItem key={level} value={level}>{PI_THINKING_LEVEL_LABELS[level]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingsFieldRow>
        ) : null}

        <SettingsFieldRow
          settingsItem="sessions.small-model"
          label="Small model"
          info="A cheap model for quick tasks like session titles and worktree names. When it is not set, titles use the session's own model and worktree names use the default model."
        >
          <SettingsModelPicker
            value={pichamber?.smallModel ?? null}
            noneLabel="Not set"
            ariaLabel="Small model"
            onChange={(model) => { void persist({ smallModel: model }); }}
          />
        </SettingsFieldRow>

        <SettingsFieldRow
          settingsItem="sessions.default-retry-limit"
          label="Default retry limit"
          info="How many times Pi automatically retries a failed agent turn before stopping. Applies to new sessions when no per-run limit is set. Set to 0 to disable automatic retries. Existing sessions keep their own limit until you change it."
        >
          <div className={SETTINGS_CONTROL_CLUSTER_CLASS}>
            <div className={SETTINGS_NUMBER_STEPPER_ROW_CLASS}>
              <NumberInput
                value={pichamber?.defaultRetryLimit ?? 3}
                min={0}
                max={10}
                step={1}
                aria-label="Default retry limit"
                onValueChange={(value) => {
                  if (!Number.isFinite(value)) return;
                  const clamped = Math.max(0, Math.min(10, Math.round(value)));
                  void persist({ defaultRetryLimit: clamped });
                }}
              />
              <span className={SETTINGS_NUMBER_UNIT_CLASS}>retries</span>
            </div>
          </div>
        </SettingsFieldRow>

        <SettingsFieldRow
          settingsItem="sessions.extension-interface"
          label="Extension interface"
          info="Pi extensions can draw their own terminal UI, the way they look in Pi's terminal, where you answer with the keys they show. Standard dialogs tells extensions there is no terminal. Each extension decides what to do then: some ask with Pi's clickable dialogs, some show less or skip their screen. Applies to sessions started after you change it."
        >
          <Select
            value={pichamber?.extensionUi ?? 'terminal'}
            onValueChange={(value) => { void persist({ extensionUi: value as PiExtensionUiMode }); }}
          >
            <SelectTrigger size={SETTINGS_SELECT_SIZE} className={SETTINGS_SELECT_ROW_TRIGGER_CLASS} aria-label="Extension interface">
              <SelectValue>
                {(value) => EXTENSION_UI_LABELS[value as PiExtensionUiMode] ?? ''}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="terminal">{EXTENSION_UI_LABELS.terminal}</SelectItem>
              <SelectItem value="dialogs">{EXTENSION_UI_LABELS.dialogs}</SelectItem>
            </SelectContent>
          </Select>
        </SettingsFieldRow>

        <SettingsCheckboxRow
          settingsItem="sessions.auto-generate-titles"
          checked={pichamber?.autoGenerateTitles !== false}
          onChange={(checked) => { void persist({ autoGenerateTitles: checked }); }}
          label="Generate session titles"
          ariaLabel="Generate session titles"
          info="A new session first shows the start of your first message, then a model replaces it with a short name: the small model if you picked one, otherwise the model the session uses. If that fails, the start of your message stays. Turn this off to keep it every time. Either way you can rename a session, and the button beside the title writes a new name from your first request and the recent conversation."
        />

        <SettingsInset className={SETTINGS_OPTION_STACK_CLASS}>
          <SettingsCheckboxRow
            settingsItem="sessions.deletion-dialog"
            checked={showDeletionDialog}
            onChange={setShowDeletionDialog}
            label="Show deletion dialog"
            ariaLabel="Show deletion dialog"
          />
        </SettingsInset>
      </div>
    </SettingsSection>
  );
};
