import type { ModelMetadata } from '@/types';
import { ADD_PROVIDER_SENTINEL, type ProviderModel, type ProviderWithModelList } from './selection';

/** What each folder keeps for itself. The open folder's copy is also at the top of the store. */
export interface DirectoryScopedConfig {
  providers: ProviderWithModelList[];
  currentProviderId: string;
  currentModelId: string;
  currentVariant?: string | undefined;
  selectedProviderId: string;
}

export const NO_CONFIG: DirectoryScopedConfig = {
  providers: [],
  currentProviderId: '',
  currentModelId: '',
  currentVariant: undefined,
  selectedProviderId: '',
};

export interface ConfigStore extends DirectoryScopedConfig {
  activeDirectoryKey: string;
  directoryScoped: Record<string, DirectoryScopedConfig>;

  isConnected: boolean;
  hasEverConnected: boolean;
  connectionPhase: 'connecting' | 'connected' | 'reconnecting';
  lastDisconnectReason: string | null;
  isInitialized: boolean;
  modelsMetadata: Map<string, ModelMetadata>;
  // PiChamber's own defaults, used when no provider or model was chosen
  settingsDefaultModel: string | undefined; // format: "provider/model"
  settingsDefaultVariant: string | undefined;
  settingsDefaultThinking: string | undefined;
  settingsDefaultThinkingByModel: Record<string, string>;

  /** Shows the folder's config. `startModel` (`provider/model`) replaces its last choice when offered: a new chat in a project with a default model. */
  activateDirectory: (directory: string | null | undefined, startModel?: string) => Promise<void>;
  /** Loads the folder's providers, or the open folder's. */
  loadProviders: (options?: { directory?: string | null }) => Promise<void>;
  invalidateModelMetadataCache: () => void;
  /** Start the models.dev load immediately (deduped). Picker opens call this so badges never wait for idle. */
  ensureModelMetadata: () => void;
  invalidateProviderCache: () => void;
  /** Does nothing for a provider that is not listed. */
  selectModel: (providerId: string, modelId: string) => void;
  setCurrentVariant: (variant: string | undefined) => void;
  cycleCurrentVariant: () => void;
  getCurrentModelVariants: () => string[];
  setSelectedProvider: (providerId: string) => void;
  setSettingsDefaultModel: (model: string | undefined) => void;
  setSettingsDefaultThinking: (thinking: string | undefined) => void;
  setSettingsDefaultThinkingByModel: (map: Record<string, string>) => void;
  checkConnection: () => Promise<boolean>;
  initializeApp: () => Promise<void>;
  getCurrentProvider: () => ProviderWithModelList | undefined;
  getCurrentModel: () => ProviderModel | undefined;
  getModelMetadata: (providerId: string, modelId: string) => ModelMetadata | undefined;
}

const pick = <T extends object, K extends keyof T>(source: T, keys: readonly K[]): Pick<T, K> =>
  Object.fromEntries(keys.filter((key) => key in source).map((key) => [key, source[key]])) as Pick<T, K>;

const FOLDER_KEYS = Object.keys(NO_CONFIG) as (keyof DirectoryScopedConfig)[];
const SAVED_KEYS = [
  ...FOLDER_KEYS,
  'activeDirectoryKey',
  'directoryScoped',
  'settingsDefaultModel',
  'settingsDefaultVariant',
  'settingsDefaultThinking',
  'settingsDefaultThinkingByModel',
] as const;

/** Keeps the known fields of every folder, so what older versions stored is not carried along. */
const cleanFolders = (folders: ConfigStore['directoryScoped']): ConfigStore['directoryScoped'] =>
  Object.fromEntries(Object.entries(folders).map(([key, folder]) => [key, {
    ...NO_CONFIG,
    ...pick(folder, FOLDER_KEYS),
    // The form for a new provider is not something to come back to after a restart.
    selectedProviderId: folder.selectedProviderId === ADD_PROVIDER_SENTINEL ? '' : folder.selectedProviderId ?? '',
  }]));

export const toSavedConfig = (state: ConfigStore): Pick<ConfigStore, (typeof SAVED_KEYS)[number]> => ({
  ...pick(state, SAVED_KEYS),
  selectedProviderId: state.selectedProviderId === ADD_PROVIDER_SENTINEL ? '' : state.selectedProviderId,
  directoryScoped: cleanFolders(state.directoryScoped),
});

/** Older versions saved providers only per folder, so the open folder's fill in for missing ones. */
export const readSavedConfig = (saved: unknown): Partial<ConfigStore> => {
  if (!saved || typeof saved !== 'object') return {};
  const config: Partial<ConfigStore> = pick(saved as ConfigStore, SAVED_KEYS);
  if (!config.directoryScoped) return config;
  config.directoryScoped = cleanFolders(config.directoryScoped);
  if (!config.providers?.length) config.providers = config.directoryScoped[config.activeDirectoryKey ?? '']?.providers ?? [];
  return config;
};
