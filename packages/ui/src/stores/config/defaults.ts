import { parseModelIdentifier } from '@/lib/modelIdentifier';
import { parsePiThinkingLevel } from '@/lib/pi/thinking';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { markStartupTrace } from '@/lib/startupTrace';
import { loadSharedSettingsDocument } from '@/lib/persistence';

export interface PiChamberDefaults {
    defaultModel?: string;
    defaultVariant?: string;
    defaultThinking?: string;
    defaultThinkingByModel?: Record<string, string>;
}

const trimmed = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const parseSidecarThinkingByModel = (value: unknown): Record<string, string> | undefined => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const result: Record<string, string> = {};
    for (const [key, level] of Object.entries(value)) {
        if (!parseModelIdentifier(key)) continue;
        const parsed = parsePiThinkingLevel(level);
        if (!parsed) continue;
        result[key] = parsed;
    }
    return result;
};

/** Defaults saved in Pi's own settings, or null when they could not be read. */
const loadSidecarDefaults = async (): Promise<PiChamberDefaults | null> => {
    try {
        const response = await runtimeFetch('/api/pi/settings', { headers: { Accept: 'application/json' } });
        if (!response.ok) return null;
        const pichamber = (await response.json())?.pichamber;
        const providerId = trimmed(pichamber?.defaultModel?.providerId);
        const modelId = trimmed(pichamber?.defaultModel?.modelId);
        return {
            defaultModel: providerId && modelId ? `${providerId}/${modelId}` : undefined,
            defaultThinking: parsePiThinkingLevel(pichamber?.defaultThinking) ?? undefined,
            defaultThinkingByModel: parseSidecarThinkingByModel(pichamber?.defaultThinkingByModel),
        };
    } catch {
        return null;
    }
};

export const fetchPiChamberDefaults = async (): Promise<PiChamberDefaults> => {
    markStartupTrace('config.defaults:start');
    const sidecar = await loadSidecarDefaults();
    // Asked again after a failed read: without the defaults a new session gets the wrong model.
    const settings = await loadSharedSettingsDocument() ?? await loadSharedSettingsDocument();
    const defaults: PiChamberDefaults = {
        defaultModel: trimmed(settings?.defaultModel) || undefined,
        defaultVariant: trimmed(settings?.defaultVariant) || undefined,
        ...sidecar,
    };
    markStartupTrace('config.defaults:end', { hasDefaultModel: Boolean(defaults.defaultModel) });
    return defaults;
};
