import { getRegisteredRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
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
    autoCreateWorktree?: boolean;
    zenModel?: string;
}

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

const loadSidecarDefaults = async (): Promise<{
    ok: false;
} | {
    ok: true;
    defaultModel?: string;
    defaultThinking?: string;
    defaultThinkingByModel?: Record<string, string>;
}> => {
    try {
        const response = await runtimeFetch('/api/pi/settings', {
            method: 'GET',
            headers: { Accept: 'application/json' },
        });
        if (!response.ok) {
            return { ok: false };
        }
        const data = await response.json();
        const pichamber = data?.pichamber;
        const model = pichamber?.defaultModel;
        let defaultModel: string | undefined;
        if (model && typeof model.providerId === 'string' && typeof model.modelId === 'string') {
            const providerId = model.providerId.trim();
            const modelId = model.modelId.trim();
            if (providerId && modelId) defaultModel = `${providerId}/${modelId}`;
        }
        return {
            ok: true,
            defaultModel,
            defaultThinking: parsePiThinkingLevel(pichamber?.defaultThinking) ?? undefined,
            defaultThinkingByModel: parseSidecarThinkingByModel(pichamber?.defaultThinkingByModel),
        };
    } catch {
        return { ok: false };
    }
};

const parseSettingsDefaults = (data: Record<string, unknown>): PiChamberDefaults => {
    const defaultModel = typeof data.defaultModel === 'string' ? data.defaultModel.trim() : '';
    const defaultVariant = typeof data.defaultVariant === 'string' ? data.defaultVariant.trim() : '';
    const zenModel = typeof data.zenModel === 'string' ? data.zenModel.trim() : '';
    return {
        defaultModel: defaultModel.length > 0 ? defaultModel : undefined,
        defaultVariant: defaultVariant.length > 0 ? defaultVariant : undefined,
        autoCreateWorktree: typeof data.autoCreateWorktree === 'boolean' ? data.autoCreateWorktree : undefined,
        zenModel: zenModel.length > 0 ? zenModel : undefined,
    };
};

export const fetchPiChamberDefaults = async (): Promise<PiChamberDefaults> => {
    markStartupTrace('config.defaults:start');
    const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const finish = (source: string, result: PiChamberDefaults) => {
        const ended = typeof performance !== 'undefined' ? performance.now() : Date.now();
        markStartupTrace('config.defaults:end', {
            source,
            durationMs: Math.round(ended - started),
            hasDefaultModel: Boolean(result.defaultModel),
        });
        return result;
    };
    try {
        const sidecarDefaults = await loadSidecarDefaults();
        const withSidecarModel = (source: string, result: PiChamberDefaults): PiChamberDefaults => {
            if (!sidecarDefaults.ok) {
                return finish(source, result);
            }
            return finish(source, {
                ...result,
                defaultModel: sidecarDefaults.defaultModel,
                defaultThinking: sidecarDefaults.defaultThinking,
                defaultThinkingByModel: sidecarDefaults.defaultThinkingByModel,
            });
        };

        // 0. Shared settings GET (the same cached request `syncDesktopSettings`
        //    makes at startup). Falls through to the direct paths on failure.
        const shared = await loadSharedSettingsDocument().catch(() => null);
        if (shared) {
            return withSidecarModel('shared-settings', parseSettingsDefaults(shared));
        }

        // 1. Runtime settings API (desktop/embedded surfaces)
        const runtimeSettings = getRegisteredRuntimeAPIs()?.settings;
        if (runtimeSettings) {
            try {
                const result = await runtimeSettings.load();
                const data = result?.settings;
                if (data) {
                    return withSidecarModel('runtime-settings', parseSettingsDefaults(data as Record<string, unknown>));
                }
            } catch {
                // Fall through to fetch
            }
        }

        // 2. Fetch API (Web/server)
        const response = await runtimeFetch('/api/pi/ui-settings', {
            method: 'GET',
            headers: { Accept: 'application/json' },
        });
        if (!response.ok) {
            return withSidecarModel('settings-route-not-ok', {});
        }
        const data: unknown = await response.json();
        return withSidecarModel(
            'settings-route',
            data && typeof data === 'object' && !Array.isArray(data) ? parseSettingsDefaults(data as Record<string, unknown>) : {},
        );
    } catch (error) {
        markStartupTrace('config.defaults:error', { error: error instanceof Error ? error.message : String(error) });
        return finish('error', {});
    }
};
