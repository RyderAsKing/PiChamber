import { create } from 'zustand';

import { piClient } from '@/lib/pi/client';
import type { PiPluginStateValue, PiPluginView } from '@/lib/pi/protocol';
import { createServerCache, EMPTY_ENTRY, withPending, type CacheEntry } from './serverCache';

/**
 * Plugin list per directory, as the server resolves it. `''` holds the
 * global view (no directory). See `DOCUMENTATION.md` for the contract.
 */
export interface PluginsEntry extends CacheEntry {
  /** `null` until the first successful read. */
  plugins: PiPluginView[] | null;
}

interface PluginsStore {
  entries: Record<string, PluginsEntry>;
  /** Writes in flight, keyed `id` (enable) or `id\nkey` (state). */
  pending: Record<string, true>;
  load: (directory?: string | null, options?: { force?: boolean }) => Promise<void>;
  setEnabled: (id: string, enabled: boolean) => Promise<boolean>;
  setState: (id: string, key: string, value: PiPluginStateValue, directory?: string | null) => Promise<boolean>;
  resetForRuntimeSwitch: () => void;
}

interface PluginWrite {
  id: string;
  pendingKey: string;
  /** The only entry the write shows in; every entry when left out. */
  entryKey?: string;
  /** `plugin` with the written value taken from `source`. */
  take: (plugin: PiPluginView, source: PiPluginView) => PiPluginView;
  /** The written value, shown before the server answers. */
  wanted: Partial<PiPluginView>;
  send: (runtimeKey: string) => Promise<PiPluginView>;
}

const FRESH_MS = 5_000;

const keyFor = (directory?: string | null): string => directory?.trim() ?? '';

const cache = createServerCache();

export const usePluginsStore = create<PluginsStore>()((set, get) => {
  const updatePlugin = (id: string, entryKey: string | undefined, update: (plugin: PiPluginView, key: string) => PiPluginView) => {
    set((state) => ({
      entries: Object.fromEntries(Object.entries(state.entries).map(([key, entry]) => [key, (
        entryKey === undefined || key === entryKey
          ? { ...entry, plugins: entry.plugins?.map((plugin) => (plugin.id === id ? update(plugin, key) : plugin)) ?? null }
          : entry
      )])),
    }));
  };

  /** Read every loaded entry but one again, after any read that may predate the write. */
  const reloadEntries = (except?: string) => {
    for (const key of Object.keys(get().entries)) {
      if (key !== except) void cache.settled(key).then(() => get().load(key, { force: true }));
    }
  };

  const write = async ({ id, pendingKey, entryKey, take, wanted, send }: PluginWrite): Promise<boolean> => {
    if (get().pending[pendingKey]) return false;
    const { runtimeKey, isCurrent } = cache.run();
    cache.noteWrite(id);
    const before = new Map<string, PiPluginView>();
    set((state) => ({ pending: withPending(state.pending, pendingKey, true) }));
    updatePlugin(id, entryKey, (plugin, key) => {
      before.set(key, plugin);
      return take(plugin, { ...plugin, ...wanted });
    });
    let view: PiPluginView | null = null;
    try {
      view = await send(runtimeKey);
    } catch {
      // Put back below, then the server decides: the write may have landed.
    }
    if (!isCurrent()) return view !== null;
    updatePlugin(id, entryKey, (plugin, key) => (view
      ? { ...take(plugin, view), impact: view.impact, impactError: view.impactError }
      : take(plugin, before.get(key) ?? plugin)));
    set((state) => ({ pending: withPending(state.pending, pendingKey, false) }));
    if (!view) reloadEntries();
    return view !== null;
  };

  return {
    entries: {},
    pending: {},

    load: (directory, options) => {
      const key = keyFor(directory);
      return cache.load<PluginsEntry, { plugins: PiPluginView[] }>({
        key,
        force: options?.force,
        maxAgeMs: FRESH_MS,
        empty: { ...EMPTY_ENTRY, plugins: null },
        get: () => get().entries[key],
        put: (entry) => set((state) => ({ entries: { ...state.entries, [key]: entry } })),
        read: (runtimeKey) => piClient.listPlugins(key || undefined, { runtimeKey }),
        merge: (answer, current, overtakenBy) => ({
          plugins: answer.plugins.map((plugin) => (
            overtakenBy.includes(plugin.id) ? current.plugins?.find(({ id }) => id === plugin.id) ?? plugin : plugin
          )),
        }),
      });
    },

    setEnabled: (id, enabled) => write({
      id,
      pendingKey: id,
      wanted: { enabled },
      take: (plugin, source) => ({ ...plugin, enabled: source.enabled }),
      send: (runtimeKey) => piClient.setPluginEnabled(id, enabled, { runtimeKey }),
    }),

    setState: async (id, key, value, directory) => {
      const entryKey = keyFor(directory);
      const scope = Object.values(get().entries)
        .flatMap((entry) => entry.plugins ?? [])
        .find((plugin) => plugin.id === id)?.stateSchema[key]?.scope;
      if (!scope || (scope === 'project' && !entryKey)) return false;
      const { isCurrent } = cache.run();
      const saved = await write({
        id,
        pendingKey: `${id}\n${key}`,
        entryKey,
        wanted: { state: { [key]: value } },
        take: (plugin, source) => ({ ...plugin, state: { ...plugin.state, [key]: source.state[key] } }),
        send: (runtimeKey) => piClient.setPluginState(id, { key, value, ...(entryKey ? { directory: entryKey } : {}) }, { runtimeKey }),
      });
      // Other folders show a new global value unless they have their own, which
      // only the server knows.
      if (saved && scope === 'global' && isCurrent()) reloadEntries(entryKey);
      return saved;
    },

    resetForRuntimeSwitch: () => {
      cache.reset();
      set({ entries: {}, pending: {} });
    },
  };
});

const EMPTY_PLUGINS: PiPluginView[] = [];

/**
 * The UI ids (`contributes.ui`) of the plugins that are on, for a directory
 * (or the global list), joined by newlines so equality is exact. Empty before
 * the first read: until then no plugin counts as on.
 */
export const selectOnPluginUis = (directory?: string | null) => (state: PluginsStore): string => (
  (state.entries[keyFor(directory)]?.plugins ?? state.entries['']?.plugins ?? EMPTY_PLUGINS)
    .flatMap((plugin) => (plugin.enabled && plugin.contributes.ui ? [plugin.contributes.ui] : []))
    .join('\n')
);

/** Plugins for a directory, or `[]` before the first read. */
export const selectPlugins = (directory?: string | null) => (state: PluginsStore): PiPluginView[] => (
  state.entries[keyFor(directory)]?.plugins ?? EMPTY_PLUGINS
);
