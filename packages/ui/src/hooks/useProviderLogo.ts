import { useState, useCallback, useEffect, useSyncExternalStore } from 'react';
import { ensureOfflineModeResolved, getKnownOfflineMode, subscribeOfflineMode } from '@/lib/system-info';

interface UseProviderLogoReturn {
    src: string | null;
    onError: () => void;
    hasLogo: boolean;
}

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
    const remoteResolvedId = candidates[0] ?? null;
    const localLogoSrc = localResolvedId ? LOCAL_PROVIDER_LOGO_MAP.get(localResolvedId) ?? null : null;

    const [localFailed, setLocalFailed] = useState(false);
    const [remoteFailed, setRemoteFailed] = useState(false);

    useEffect(() => {
        setLocalFailed(false);
        setRemoteFailed(false);
    }, [localResolvedId, remoteResolvedId]);

    const offlineMode = useSyncExternalStore(subscribeOfflineMode, getKnownOfflineMode, () => null);
    const useLocal = Boolean(localLogoSrc) && !localFailed;
    const wantsRemote = !useLocal && Boolean(remoteResolvedId) && !remoteFailed;

    useEffect(() => {
        if (wantsRemote && offlineMode === null) {
            ensureOfflineModeResolved();
        }
    }, [wantsRemote, offlineMode]);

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

    // Fail closed until `/api/system/info` affirmatively reports online mode so
    // offline runtimes never issue `models.dev/logos/*` requests on first paint.
    if (wantsRemote && offlineMode === false && remoteResolvedId) {
        return {
            src: `https://models.dev/logos/${remoteResolvedId}.svg`,
            onError: handleError,
            hasLogo: true,
        };
    }

    return { src: null, onError: handleError, hasLogo: false };
}
