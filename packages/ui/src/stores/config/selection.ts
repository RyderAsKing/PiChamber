import { parseModelIdentifier } from '@/lib/modelIdentifier';
import { configurableThinkingLevels, parsePiThinkingLevel } from '@/lib/pi/thinking';

export const ADD_PROVIDER_SENTINEL = "__add_provider__";

export const parseModelString = (modelString: string): { providerId: string; modelId: string } | null => {
    return parseModelIdentifier(modelString);
};

export type ProviderModel = {
    id: string;
    name?: string;
    providerID?: string;
    reasoning?: boolean;
    thinkingLevels?: string[];
    limit?: { context?: number; output?: number };
    [key: string]: unknown;
};

export type ProviderWithModelList = {
    id: string;
    name?: string;
    authenticated?: boolean;
    models: ProviderModel[];
    [key: string]: unknown;
};

export const resolveThinkingVariant = (model: ProviderModel | undefined, variant: string | undefined): string | undefined => {
    const parsed = parsePiThinkingLevel(variant);
    return parsed && configurableThinkingLevels(model).includes(parsed) ? parsed : undefined;
};

type ProviderModelSelection = { providerId: string; modelId: string; variant?: string } | null;

export const sanitizePersistedSelectedProviderId = (providerId: string | undefined): string => (
    providerId === ADD_PROVIDER_SENTINEL ? "" : (providerId ?? "")
);

const hasProviderModel = (
    providers: ProviderWithModelList[],
    providerId: string,
    modelId: string
): boolean => {
    const provider = providers.find((item) => item.id === providerId);
    if (!provider) {
        return false;
    }
    return provider.models.some((model) => model.id === modelId);
};

export const resolveProviderModelSelection = ({
    providers,
    currentProviderId,
    currentModelId,
    currentVariant,
    settingsDefaultModel,
    settingsDefaultVariant,
}: {
    providers: ProviderWithModelList[];
    currentProviderId?: string;
    currentModelId?: string;
    currentVariant?: string;
    settingsDefaultModel?: string;
    settingsDefaultVariant?: string;
}): ProviderModelSelection => {
    const resolveVariant = (providerId: string, modelId: string, variant?: string): string | undefined => {
        if (!variant) {
            return undefined;
        }

        const model = providers
            .find((provider) => provider.id === providerId)
            ?.models.find((entry) => entry.id === modelId);

        return resolveThinkingVariant(model, variant);
    };

    if (currentProviderId && currentModelId && hasProviderModel(providers, currentProviderId, currentModelId)) {
        return {
            providerId: currentProviderId,
            modelId: currentModelId,
            variant: resolveVariant(currentProviderId, currentModelId, currentVariant),
        };
    }

    if (settingsDefaultModel) {
        const parsed = parseModelString(settingsDefaultModel);
        if (parsed && hasProviderModel(providers, parsed.providerId, parsed.modelId)) {
            return {
                providerId: parsed.providerId,
                modelId: parsed.modelId,
                variant: resolveVariant(parsed.providerId, parsed.modelId, settingsDefaultVariant),
            };
        }
    }

    const firstProvider = providers.find((p) => p.authenticated && p.models.length > 0) || providers.find((p) => p.models.length > 0) || providers[0];
    const firstModel = firstProvider?.models[0];
    if (firstProvider && firstModel) {
        return { providerId: firstProvider.id, modelId: firstModel.id };
    }

    return null;
};
