import { useState, useCallback, useEffect, useSyncExternalStore } from 'react';
import { ensureOfflineModeResolved, getKnownOfflineMode, subscribeOfflineMode } from '@/lib/system-info';
import { useConfigStore } from '@/stores/useConfigStore';
import type { ModelMetadata } from '@/types';

interface UseProviderLogoReturn {
    src: string | null;
    onError: () => void;
    hasLogo: boolean;
}

const KNOWN_CATALOG_PROVIDERS_CACHE = new WeakMap<Map<string, ModelMetadata>, Set<string>>();

const getKnownCatalogProviders = (metadata: Map<string, ModelMetadata>): Set<string> => {
    const cached = KNOWN_CATALOG_PROVIDERS_CACHE.get(metadata);
    if (cached) return cached;
    const providers = new Set<string>();
    for (const [key, entry] of metadata.entries()) {
        const fromEntry = entry?.providerId?.trim().toLowerCase();
        if (fromEntry) providers.add(fromEntry);
        const slash = key.indexOf('/');
        if (slash > 0) providers.add(key.slice(0, slash).toLowerCase());
    }
    KNOWN_CATALOG_PROVIDERS_CACHE.set(metadata, providers);
    return providers;
};

const loadLocalLogoModules = (): Record<string, string> => {
    try {
        return import.meta.glob<string>('../assets/provider-logos/*.svg', {
            eager: true,
            import: 'default',
        });
    } catch {
        // Running outside Vite (for example Bun unit tests without the glob transform).
        return {};
    }
};

const localLogoModules = loadLocalLogoModules();

const LOCAL_PROVIDER_LOGO_MAP = new Map<string, string>();

const LOGO_ALIAS = new Map<string, string>([
    ['codex', 'openai'],
    ['openai-codex', 'openai'],
    ['openai_codex', 'openai'],
    ['openai.codex', 'openai'],
    ['chatgpt', 'openai'],
    ['claude', 'anthropic'],
    ['gemini', 'google'],
    ['evroc-ai', 'evroc'],
    ['evrocai', 'evroc'],
    ['ollama-cloud', 'ollama'],
    ['wafer-ai', 'wafer.ai'],
    ['wafer', 'wafer.ai'],
]);

const normalizeProviderId = (providerId: string | null | undefined) => {
    return (providerId ?? '')
        .toLowerCase()
        .trim()
        .replace(/^models\./, '')
        .replace(/^provider\./, '')
        .replace(/\s+/g, '-');
};

const buildLogoCandidates = (providerId: string | null | undefined) => {
    const normalized = normalizeProviderId(providerId);
    if (!normalized) {
        return [] as string[];
    }

    const compact = normalized.replace(/[^a-z0-9_\-./:]/g, '');
    const primary = compact.split(/[/:]/)[0] || compact;
    const base = primary.split(/[-_.]/)[0] || primary;
    const candidates = [
        LOGO_ALIAS.get(compact),
        LOGO_ALIAS.get(primary),
        LOGO_ALIAS.get(base),
        normalized.includes('codex') ? 'openai' : undefined,
        compact,
        primary,
        base,
    ]
        .filter((value): value is string => Boolean(value && value.length > 0));

    return [...new Set(candidates)];
};

for (const [path, url] of Object.entries(localLogoModules)) {
    const match = path.match(/provider-logos\/([^/]+)\.svg$/i);
    if (match?.[1] && url) {
        LOCAL_PROVIDER_LOGO_MAP.set(match[1].toLowerCase(), url);
    }
}

/** Test-only: register a bundled logo entry when running outside Vite's glob transform. */
export const setLocalProviderLogoForTests = (providerId: string, src: string | null): void => {
    const key = providerId.toLowerCase();
    if (src === null) LOCAL_PROVIDER_LOGO_MAP.delete(key);
    else LOCAL_PROVIDER_LOGO_MAP.set(key, src);
};

export function useProviderLogo(providerId: string | null | undefined): UseProviderLogoReturn {
    const candidates = buildLogoCandidates(providerId);
    const localResolvedId = candidates.find((candidate) => LOCAL_PROVIDER_LOGO_MAP.has(candidate)) ?? null;
    const localLogoSrc = localResolvedId ? LOCAL_PROVIDER_LOGO_MAP.get(localResolvedId) ?? null : null;

    const [localFailed, setLocalFailed] = useState(false);
    const [remoteFailed, setRemoteFailed] = useState(false);

    const modelsMetadata = useConfigStore((state) => state.modelsMetadata);
    const knownCatalogProviders = modelsMetadata.size > 0 ? getKnownCatalogProviders(modelsMetadata) : null;
    const catalogResolvedId = knownCatalogProviders
        ? (candidates.find((candidate) => knownCatalogProviders.has(candidate)) ?? null)
        : null;

    useEffect(() => {
        setLocalFailed(false);
        setRemoteFailed(false);
    }, [localResolvedId, catalogResolvedId]);

    const offlineMode = useSyncExternalStore(subscribeOfflineMode, getKnownOfflineMode, () => null);
    const useLocal = Boolean(localLogoSrc) && !localFailed;
    const wantsRemote = !useLocal && candidates.length > 0 && !remoteFailed;

    useEffect(() => {
        if (!wantsRemote) return;
        if (offlineMode === null) {
            ensureOfflineModeResolved();
        } else if (offlineMode === false && modelsMetadata.size === 0) {
            useConfigStore.getState().ensureModelMetadata();
        }
    }, [wantsRemote, offlineMode, modelsMetadata.size]);

    const handleError = useCallback(() => {
        if (useLocal) {
            setLocalFailed(true);
            return;
        }
        setRemoteFailed(true);
    }, [useLocal]);

    if (useLocal && localLogoSrc) {
        return {
            src: localLogoSrc,
            onError: handleError,
            hasLogo: true,
        };
    }

    // Fail closed until `/api/system/info` affirmatively reports online mode AND
    // the provider matches a known models.dev catalog entry, so custom/local
    // provider names are never leaked in outbound `models.dev/logos/*` requests.
    if (wantsRemote && offlineMode === false && catalogResolvedId) {
        return {
            src: `https://models.dev/logos/${encodeURIComponent(catalogResolvedId)}.svg`,
            onError: handleError,
            hasLogo: true,
        };
    }

    return { src: null, onError: handleError, hasLogo: false };
}
