import { create } from "zustand";
import { devtools, persist } from "zustand/middleware";
import type { ModelMetadata } from "@/types";
import { createDeferredSafeJSONStorage } from "./utils/safeStorage";
import { useDirectoryStore } from "@/stores/useDirectoryStore";
import { useProjectsStore } from "@/stores/useProjectsStore";
import { parseModelIdentifier } from "@/lib/modelIdentifier";
import { resolveProjectForSessionDirectory } from "@/lib/projectResolution";
import { configurableThinkingLevels, cycleThinkingLevel } from "@/lib/pi/thinking";
import { ensureModelMetadataLoaded, invalidateModelMetadataLoad, resolveModelMetadata, scheduleModelMetadataLoad } from "./config/modelMetadata";
import { fetchPiChamberDefaults } from "./config/defaults";
import {
    fromDirectoryKey,
    getFallbackProjectDirectory,
    resolveConfigDirectory,
    resolveInitialDirectoryKey,
    toConfigDirectoryKey,
    toDirectoryKey,
} from "./config/directoryScope";
import { ADD_PROVIDER_SENTINEL, resolveProviderModelSelection, type ProviderWithModelList } from "./config/selection";
import { NO_CONFIG, readSavedConfig, toSavedConfig, type ConfigStore, type DirectoryScopedConfig } from "./config/configTypes";
import { fetchProviders, readPiHealth } from "./config/configLoaders";

export type { ConfigStore };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const CONNECTION_ATTEMPTS = 5;
const PROVIDER_LOAD_ATTEMPTS = 3;
// How often to ask again while the daemon is on its first start, and the
// longest to wait for that before retrying as for any failure.
const DAEMON_STARTING_POLL_MS = 500;
const DAEMON_STARTING_WAIT_MS = 120_000;
/** How long a folder's providers are shown without looking them up again. */
const PROVIDERS_FRESH_MS = 30_000;
const PROJECT_CONFIG_PREWARM_DELAY_MS = 1_000;

const providersLoadedAt = new Map<string, number>();
const providerLoads = new Map<string, Promise<void>>();
let appStart: Promise<void> | null = null;

const folderConfig = (state: ConfigStore, key: string): DirectoryScopedConfig => {
    if (key !== state.activeDirectoryKey) return state.directoryScoped[key] ?? NO_CONFIG;
    const { providers, currentProviderId, currentModelId, currentVariant, selectedProviderId } = state;
    return { providers, currentProviderId, currentModelId, currentVariant, selectedProviderId };
};

/** Changes a folder's config, and what is on screen when that folder is. */
const changeFolder = (state: ConfigStore, key: string, change: Partial<DirectoryScopedConfig>): Partial<ConfigStore> => ({
    ...(key === state.activeDirectoryKey ? change : {}),
    directoryScoped: { ...state.directoryScoped, [key]: { ...folderConfig(state, key), ...change } },
});

const choose = (choice: Partial<DirectoryScopedConfig>) => (state: ConfigStore) =>
    changeFolder(state, state.activeDirectoryKey, choice);

/** Gives a folder its providers. Its model stays when it is still offered, else the default is taken. */
const offerProviders = (key: string, providers: ProviderWithModelList[]) => (state: ConfigStore) => {
    const { settingsDefaultModel, settingsDefaultVariant } = state;
    const folder = folderConfig(state, key);
    const model = resolveProviderModelSelection({ ...folder, providers, settingsDefaultModel, settingsDefaultVariant });
    const isSelectedProviderKnown = folder.selectedProviderId === ADD_PROVIDER_SENTINEL
        || providers.some((provider) => provider.id === folder.selectedProviderId);
    return changeFolder(state, key, {
        providers,
        currentProviderId: model?.providerId ?? "",
        currentModelId: model?.modelId ?? "",
        currentVariant: model?.variant,
        selectedProviderId: isSelectedProviderKnown ? folder.selectedProviderId : model?.providerId ?? providers[0]?.id ?? "",
    });
};

/** Chooses a project's own default model. Before the providers are known it is only wanted: loading them checks it. */
const startWith = (startModel: string | undefined) => (state: ConfigStore) => {
    const model = parseModelIdentifier(startModel);
    if (!model || (model.providerId === state.currentProviderId && model.modelId === state.currentModelId)) return state;
    const { providerId, modelId } = model;
    const isOffered = state.providers.some(({ id, models }) => id === providerId && models.some((entry) => entry.id === modelId));
    if (state.providers.length > 0 && !isOffered) return state;
    return choose({ currentProviderId: providerId, currentModelId: modelId, currentVariant: undefined, selectedProviderId: providerId })(state);
};

const disconnected = (lastDisconnectReason: string) => (state: ConfigStore) => ({
    isConnected: false,
    connectionPhase: state.hasEverConnected ? "reconnecting" as const : "connecting" as const,
    lastDisconnectReason,
});

const CONNECTED = { isConnected: true, hasEverConnected: true, connectionPhase: "connected" as const };

export const useConfigStore = create<ConfigStore>()(devtools(persist((set, get) => {
    const metadataAccess = [
        () => get().modelsMetadata,
        (modelsMetadata: Map<string, ModelMetadata>) => set({ modelsMetadata }),
    ] as const;

    if (typeof window !== "undefined") {
        useDirectoryStore.subscribe(({ currentDirectory }, previous) => {
            if (toDirectoryKey(currentDirectory) === toDirectoryKey(previous.currentDirectory)) return;
            void get().activateDirectory(currentDirectory);
        });
    }

    const loadFolderProviders = async (key: string): Promise<void> => {
        let lastError: unknown;
        for (let attempt = 1; attempt <= PROVIDER_LOAD_ATTEMPTS; attempt += 1) {
            try {
                const providers = await fetchProviders();
                set(offerProviders(key, providers));
                providersLoadedAt.set(key, Date.now());
                return;
            } catch (error) {
                lastError = error;
                await sleep(200 * attempt);
            }
        }
        console.error("Failed to load providers:", lastError);
        // The ones known before stay. They can still supply a model when none was chosen.
        const { providers } = folderConfig(get(), key);
        if (providers.length > 0) set(offerProviders(key, providers));
    };

    /** Loads the other projects' providers one by one, so switching to them shows models at once. */
    const prewarmProjects = async (openKey: string): Promise<void> => {
        const keys = new Set(useProjectsStore.getState().projects.map((project) => toConfigDirectoryKey(project.path)));
        keys.delete(openKey);
        const isMissing = (key: string) => !get().directoryScoped[key]?.providers.length;
        for (const key of [...keys].filter(isMissing)) {
            await sleep(PROJECT_CONFIG_PREWARM_DELAY_MS);
            if (!get().isConnected) return;
            if (isMissing(key)) await get().loadProviders({ directory: fromDirectoryKey(key) });
        }
    };

    const startApp = async (): Promise<void> => {
        try {
            if (!await get().checkConnection()) return;

            const directory = useDirectoryStore.getState().currentDirectory ?? fromDirectoryKey(get().activeDirectoryKey);
            const project = resolveProjectForSessionDirectory(useProjectsStore.getState().projects, null, directory);
            const knownDirectory = resolveConfigDirectory(project?.path ?? directory);
            const configDirectory = knownDirectory ?? getFallbackProjectDirectory();
            if (configDirectory && !knownDirectory && directory !== configDirectory) {
                useDirectoryStore.getState().setDirectory(configDirectory);
            }
            const activeDirectoryKey = toDirectoryKey(configDirectory);
            set({ activeDirectoryKey });
            await get().loadProviders({ directory: configDirectory });

            const defaults = await fetchPiChamberDefaults();
            set({
                settingsDefaultModel: defaults.defaultModel,
                settingsDefaultVariant: defaults.defaultVariant,
                settingsDefaultThinking: defaults.defaultThinking,
                settingsDefaultThinkingByModel: defaults.defaultThinkingByModel ?? {},
                isInitialized: true,
                ...CONNECTED,
            });
            scheduleModelMetadataLoad(...metadataAccess);
            void prewarmProjects(activeDirectoryKey);
        } catch (error) {
            console.error("Failed to initialize app:", error);
            set({ isInitialized: false, ...disconnected("init_error")(get()) });
        }
    };

    return {
        activeDirectoryKey: resolveInitialDirectoryKey(),
        directoryScoped: {},
        ...NO_CONFIG,
        isConnected: false,
        hasEverConnected: false,
        connectionPhase: "connecting",
        lastDisconnectReason: null,
        isInitialized: false,
        modelsMetadata: new Map<string, ModelMetadata>(),
        settingsDefaultModel: undefined,
        settingsDefaultVariant: undefined,
        settingsDefaultThinking: undefined,
        settingsDefaultThinkingByModel: {},

        activateDirectory: async (directory, startModel) => {
            const configDirectory = resolveConfigDirectory(directory);
            if (!configDirectory && directory?.trim()) return;
            const key = toDirectoryKey(configDirectory);
            set((state) => ({ activeDirectoryKey: key, ...(state.directoryScoped[key] ?? NO_CONFIG) }));
            set(startWith(startModel));
            if (!get().isConnected) return;

            const load = () => get().loadProviders({ directory: configDirectory });
            if (get().providers.length === 0) await load();
            else if (Date.now() - (providersLoadedAt.get(key) ?? 0) >= PROVIDERS_FRESH_MS) void load();
        },

        invalidateProviderCache: () => set((state) => ({
            providers: [],
            directoryScoped: Object.fromEntries(
                Object.entries(state.directoryScoped).map(([key, folder]) => [key, { ...folder, providers: [] }]),
            ),
        })),

        loadProviders: async (options) => {
            const directory = options?.directory ?? fromDirectoryKey(get().activeDirectoryKey);
            const configDirectory = resolveConfigDirectory(directory);
            if (!configDirectory && directory?.trim()) return;
            const key = toDirectoryKey(configDirectory);
            const load = providerLoads.get(key) ?? loadFolderProviders(key).finally(() => providerLoads.delete(key));
            providerLoads.set(key, load);
            return load;
        },

        selectModel: (providerId, modelId) => {
            if (!get().providers.some((provider) => provider.id === providerId)) return;
            set(choose({ currentProviderId: providerId, currentModelId: modelId, selectedProviderId: providerId }));
        },

        setCurrentVariant: (variant) => {
            if (get().currentVariant !== variant) set(choose({ currentVariant: variant }));
        },

        getCurrentModelVariants: () => configurableThinkingLevels(get().getCurrentModel()),

        cycleCurrentVariant: () => {
            get().setCurrentVariant(cycleThinkingLevel(get().getCurrentModelVariants(), get().currentVariant, 1));
        },

        setSelectedProvider: (providerId) => set(choose({ selectedProviderId: providerId })),

        invalidateModelMetadataCache: () => {
            invalidateModelMetadataLoad();
            set({ modelsMetadata: new Map() });
        },

        ensureModelMetadata: () => ensureModelMetadataLoaded(...metadataAccess),

        setSettingsDefaultModel: (model) => set({ settingsDefaultModel: model }),
        setSettingsDefaultThinking: (thinking) => set({ settingsDefaultThinking: thinking }),
        setSettingsDefaultThinkingByModel: (map) => set({ settingsDefaultThinkingByModel: map }),

        checkConnection: async () => {
            // The server answers "starting" at once while its Pi daemon is on
            // its first start. Those answers do not count as attempts, which a
            // slow machine would use up in seconds. The server ends that state
            // itself; the deadline is for one that never does.
            const startingDeadline = Date.now() + DAEMON_STARTING_WAIT_MS;
            let lastError: unknown;
            for (let attempt = 1; ;) {
                const health = await readPiHealth().catch((error) => {
                    lastError = error;
                    return null;
                });
                if (health === "ready") {
                    set(CONNECTED);
                    return true;
                }
                if (health === "starting" && Date.now() < startingDeadline) {
                    set(disconnected("daemon_starting"));
                    await sleep(DAEMON_STARTING_POLL_MS);
                    continue;
                }
                const isLastAttempt = attempt === CONNECTION_ATTEMPTS;
                // One lost request does not mean the server is gone: a phone may just be waking up.
                if (health || isLastAttempt) set(disconnected("health_check_unhealthy"));
                if (isLastAttempt) {
                    if (lastError) console.warn("[ConfigStore] Failed to reach Pi after retrying:", lastError);
                    return false;
                }
                await sleep(400 * attempt);
                attempt += 1;
            }
        },

        initializeApp: () => {
            appStart ??= startApp().finally(() => { appStart = null; });
            return appStart;
        },

        getCurrentProvider: () => get().providers.find((provider) => provider.id === get().currentProviderId),

        getCurrentModel: () => get().getCurrentProvider()?.models.find((model) => model.id === get().currentModelId),

        getModelMetadata: (providerId, modelId) => {
            // Looking at a model is reason enough not to wait for the idle load.
            get().ensureModelMetadata();
            const model = get().providers
                .find((provider) => provider.id === providerId)
                ?.models.find((candidate) => candidate.id === modelId);
            return resolveModelMetadata(get().modelsMetadata, providerId, modelId, model);
        },
    };
}, {
    name: "config-store",
    storage: createDeferredSafeJSONStorage(),
    merge: (saved, current) => ({ ...current, ...readSavedConfig(saved) }),
    partialize: toSavedConfig,
})));
