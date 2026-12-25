import { parseModelIdentifier } from '@/lib/modelIdentifier';
import { configurableThinkingLevels, parsePiThinkingLevel } from '@/lib/pi/thinking';

export const ADD_PROVIDER_SENTINEL = "__add_provider__";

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

/** The model to use: the current one while it is offered, else the default, else the first of a usable provider. */
export const resolveProviderModelSelection = ({
    providers,
    currentProviderId,
    currentModelId,
    currentVariant,
    settingsDefaultModel,
    settingsDefaultVariant,
}: {
    providers: ProviderWithModelList[];
    currentProviderId: string;
    currentModelId: string;
    currentVariant?: string;
    settingsDefaultModel?: string;
    settingsDefaultVariant?: string;
}): { providerId: string; modelId: string; variant?: string } | null => {
    const wanted = [
        { providerId: currentProviderId, modelId: currentModelId, level: currentVariant },
        { ...parseModelIdentifier(settingsDefaultModel), level: settingsDefaultVariant },
    ];
    for (const { providerId, modelId, level } of wanted) {
        const model = providers.find((provider) => provider.id === providerId)?.models.find((entry) => entry.id === modelId);
        if (!model || !providerId) continue;
        const variant = parsePiThinkingLevel(level);
        const isOffered = variant && configurableThinkingLevels(model).includes(variant);
        return { providerId, modelId: model.id, variant: isOffered ? variant : undefined };
    }

    const usable = providers.filter((provider) => provider.models.length > 0);
    const first = usable.find((provider) => provider.authenticated) ?? usable[0];
    return first ? { providerId: first.id, modelId: first.models[0].id } : null;
};
