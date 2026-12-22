import { normalizePath } from '@/lib/pathNormalization';
import { resolveProjectForSessionDirectory } from '@/lib/projectResolution';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { getSafeStorage } from '@/stores/utils/safeStorage';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { buildAvailableWorktreesByProject, useWorktreeStore } from '@/stores/useWorktreeStore';

const DIRECTORY_KEY_GLOBAL = "__global__";

export const toDirectoryKey = (directory: string | null | undefined): string => {
    const trimmed = typeof directory === 'string' ? directory.trim() : '';
    return trimmed.length > 0 ? trimmed : DIRECTORY_KEY_GLOBAL;
};

export const fromDirectoryKey = (key: string): string | null => (key === DIRECTORY_KEY_GLOBAL ? null : key);

export const resolveInitialDirectoryKey = (): string =>
    toConfigDirectoryKey(useDirectoryStore.getState().currentDirectory);

// Persisted worktree→project mapping. The runtime `useWorktreeStore` topology
// is populated by async Git discovery and isn't
// ready when initializeApp runs on startup — so without this, a worktree's first
// config load can't resolve to its project and duplicates the project's load.
// We cache resolved mappings to localStorage so subsequent launches resolve the
// project synchronously at init time. worktree→project is effectively immutable,
// so a cached entry is safe to trust.
const WORKTREE_PROJECT_MAP_KEY = 'oc.worktreeProjectMap.v2';
const LEGACY_WORKTREE_PROJECT_MAP_KEY = 'oc.worktreeProjectMap';
const MAX_WORKTREE_PROJECT_RUNTIME_MAPS = 8;
type WorktreeProjectMap = Record<string, string>;
type WorktreeProjectMapEnvelope = {
    version: 2;
    /** Whether a server already took over the older map, which was not kept per server. */
    legacyClaimed: boolean;
    runtimes: Record<string, { updatedAt: number; entries: WorktreeProjectMap }>;
};

const worktreeProjectMaps = new Map<string, WorktreeProjectMap>();

const readStoredJson = <T>(key: string): Partial<T> | null => {
    try {
        return JSON.parse(getSafeStorage().getItem(key) ?? 'null') as Partial<T> | null;
    } catch {
        return null;
    }
};

const readWorktreeProjectEnvelope = (): WorktreeProjectMapEnvelope => {
    const stored = readStoredJson<WorktreeProjectMapEnvelope>(WORKTREE_PROJECT_MAP_KEY);
    return stored?.version === 2 && stored.runtimes && typeof stored.runtimes === 'object'
        ? { version: 2, legacyClaimed: stored.legacyClaimed === true, runtimes: stored.runtimes }
        : { version: 2, legacyClaimed: false, runtimes: {} };
};

const saveWorktreeProjectMap = (runtimeKey: string, entries: WorktreeProjectMap): void => {
    const runtimes = { ...readWorktreeProjectEnvelope().runtimes, [runtimeKey]: { updatedAt: Date.now(), entries } };
    const newest = Object.entries(runtimes)
        .sort(([, left], [, right]) => right.updatedAt - left.updatedAt)
        .slice(0, MAX_WORKTREE_PROJECT_RUNTIME_MAPS);
    const envelope: WorktreeProjectMapEnvelope = {
        version: 2,
        legacyClaimed: true,
        runtimes: Object.fromEntries(newest),
    };
    getSafeStorage().setItem(WORKTREE_PROJECT_MAP_KEY, JSON.stringify(envelope));
    getSafeStorage().removeItem(LEGACY_WORKTREE_PROJECT_MAP_KEY);
};

const getWorktreeProjectMap = (runtimeKey: string): WorktreeProjectMap => {
    const loaded = worktreeProjectMaps.get(runtimeKey);
    if (loaded) return loaded;

    const envelope = readWorktreeProjectEnvelope();
    let map = envelope.runtimes[runtimeKey]?.entries;
    if (!map && !envelope.legacyClaimed) {
        map = (readStoredJson<WorktreeProjectMap>(LEGACY_WORKTREE_PROJECT_MAP_KEY) ?? {}) as WorktreeProjectMap;
        saveWorktreeProjectMap(runtimeKey, map);
    }
    map ??= {};
    worktreeProjectMaps.set(runtimeKey, map);
    return map;
};

export const getFallbackProjectDirectory = (): string | null => {
    const { projects, activeProjectId } = useProjectsStore.getState();
    const active = projects.find((project) => project.id === activeProjectId);
    return normalizePath((active ?? projects[0])?.path);
};

/**
 * Map a directory to its CONFIG scope. Providers/agents/defaults are defined at
 * the PROJECT level (Pi.json), so a worktree must inherit its parent
 * project's config instead of maintaining — and re-fetching — its own
 * per-worktree snapshot. Returns the directory itself for a project, the owning project's path for a
 * known worktree, else null.
 */
export const resolveConfigDirectory = (directory: string | null | undefined): string | null => {
    const dir = normalizePath(directory);
    if (!dir) return null;
    const { projects } = useProjectsStore.getState();
    if (projects.some((project) => normalizePath(project.path) === dir)) return dir;

    // 1. Persisted mapping — resolves synchronously when the async worktree
    //    discovery has not populated the runtime map yet.
    const runtimeKey = getRuntimeKey() || 'default';
    const map = getWorktreeProjectMap(runtimeKey);
    const cached = normalizePath(map[dir]);
    if (cached) return cached;
    // 2. Live resolution via projects + discovered worktree map; cache the hit.
    const project = resolveProjectForSessionDirectory(
        projects,
        buildAvailableWorktreesByProject(projects, useWorktreeStore.getState()),
        dir,
    );
    const projectPath = normalizePath(project?.path);
    if (!projectPath) return null;
    map[dir] = projectPath;
    saveWorktreeProjectMap(runtimeKey, map);
    return projectPath;
};

export const toConfigDirectoryKey = (directory: string | null | undefined): string =>
    toDirectoryKey(resolveConfigDirectory(directory));
