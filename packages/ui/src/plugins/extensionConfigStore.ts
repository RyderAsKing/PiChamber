import { create } from 'zustand';

import { piClient } from '@/lib/pi/client';
import type {
  PiExtensionConfigItem,
  PiExtensionConfigResponse,
  PiExtensionConfigWrite,
  PiExtensionOverrideState,
} from '@/lib/pi/protocol';
import { createServerCache, EMPTY_ENTRY, withPending, type CacheEntry } from './serverCache';

/**
 * Pi's extensions and packages per directory, as the server resolves them.
 * `''` holds the global view (no directory, project settings left out); a
 * directory key holds that project's view. See `DOCUMENTATION.md`.
 */
export interface ExtensionConfigEntry extends CacheEntry {
  /** `null` until the first successful read. */
  config: PiExtensionConfigResponse | null;
}

export type ExtensionConfigWriteResult =
  /** `deferred`: saved, and it applies once the running sessions are idle. */
  | { ok: true; deferred: boolean }
  | { ok: false; error: unknown };

interface ExtensionConfigStore {
  entries: Record<string, ExtensionConfigEntry>;
  /** Writes in flight, keyed by extension or package id. */
  pending: Record<string, true>;
  load: (directory?: string | null, options?: { force?: boolean }) => Promise<void>;
  /** Turn an extension on or off in global settings. */
  setGlobal: (id: string, enabled: boolean) => Promise<ExtensionConfigWriteResult>;
  /**
   * Turn an extension on or off in one project. The server stores a choice
   * for the project only when it differs from what the project gets anyway.
   */
  setProjectEnabled: (id: string, enabled: boolean, directory: string) => Promise<ExtensionConfigWriteResult>;
  /** Set one project's own choice for an extension. */
  setProjectState: (id: string, state: PiExtensionOverrideState, directory: string) => Promise<ExtensionConfigWriteResult>;
  /** Remove a package; a project's package needs its `directory`. */
  removePackage: (id: string, directory?: string | null) => Promise<ExtensionConfigWriteResult>;
  /**
   * Install an npm package for every project (`directory` null) or for one
   * project. Pending under `installKey(name)` while npm runs.
   */
  installPackage: (name: string, directory?: string | null) => Promise<ExtensionConfigWriteResult>;
  /** Update an installed package; a project's package needs its `directory`. */
  updatePackage: (id: string, directory?: string | null) => Promise<ExtensionConfigWriteResult>;
  /**
   * Age every view so the shown ones are read again. For a change made
   * elsewhere that moves what Pi loads, such as a plugin's switch.
   */
  invalidate: () => void;
  resetForRuntimeSwitch: () => void;
}

interface ConfigWrite {
  pendingKey: string;
  /** The view the write is made from, and the one the server answers with. */
  entryKey: string;
  busyMessage: string;
  send: (options: { runtimeKey: string }) => Promise<PiExtensionConfigResponse>;
  /** An item to change at once. Left out for packages: only the server knows what the list becomes. */
  item?: { id: string; change: (item: PiExtensionConfigItem) => PiExtensionConfigItem };
}

/** The `pending` key of an install in flight, by npm name. */
export const installKey = (name: string): string => `install:${name}`;

const FRESH_MS = 5_000;

const keyFor = (directory?: string | null): string => directory?.trim() ?? '';

const cache = createServerCache();

export const useExtensionConfigStore = create<ExtensionConfigStore>()((set, get) => {
  const putEntry = (key: string, entry: ExtensionConfigEntry) => (
    set((state) => ({ entries: { ...state.entries, [key]: entry } }))
  );

  const changeItem = (entryKey: string, id: string, change: (item: PiExtensionConfigItem) => PiExtensionConfigItem) => {
    const entry = get().entries[entryKey];
    if (!entry?.config) return;
    const extensions = entry.config.extensions.map((item) => (item.id === id ? change(item) : item));
    putEntry(entryKey, { ...entry, config: { ...entry.config, extensions } });
  };

  /** Read a view again, after any read already running (it may predate the write). */
  const reload = async (entryKey: string): Promise<void> => {
    await cache.settled(entryKey);
    await get().load(entryKey, { force: true });
  };

  /** Views are read again when next shown. */
  const ageViews = (except?: string) => set((state) => ({
    entries: Object.fromEntries(Object.entries(state.entries).map(([key, entry]) => (
      [key, key === except ? entry : { ...entry, loadedAt: 0 }]
    ))),
  }));

  const write = async ({ pendingKey, entryKey, busyMessage, send, item }: ConfigWrite): Promise<ExtensionConfigWriteResult> => {
    if (get().pending[pendingKey]) return { ok: false, error: new Error(busyMessage) };
    const { runtimeKey, isCurrent } = cache.run();
    const writeNumber = cache.noteWrite(entryKey);
    const before = get().entries[entryKey]?.config?.extensions.find(({ id }) => id === item?.id);
    set((state) => ({ pending: withPending(state.pending, pendingKey, true) }));
    if (item) changeItem(entryKey, item.id, item.change);
    const finish = () => set((state) => ({ pending: withPending(state.pending, pendingKey, false) }));

    try {
      const { deferred, ...config } = await send({ runtimeKey });
      if (isCurrent()) {
        // A global change shows in each project, and a project's change can
        // move what a package loads.
        ageViews(entryKey);
        const answersView = config.project.available === Boolean(entryKey);
        if (cache.isLatestWrite(entryKey, writeNumber)) {
          if (answersView) putEntry(entryKey, { config, status: 'ready', error: null, loadedAt: Date.now() });
          else void reload(entryKey);
        }
        finish();
      }
      return { ok: true, deferred: deferred === true };
    } catch (error) {
      if (isCurrent()) {
        if (before) changeItem(entryKey, before.id, () => before);
        finish();
        // The write may have landed, whole or in part, before it failed; the server decides.
        void reload(entryKey);
      }
      return { ok: false, error };
    }
  };

  const writeItem = (
    id: string,
    input: PiExtensionConfigWrite,
    change: (item: PiExtensionConfigItem) => PiExtensionConfigItem,
  ) => write({
    pendingKey: id,
    entryKey: input.scope === 'project' ? input.directory : '',
    busyMessage: 'A change to this extension is still saving.',
    item: { id, change },
    send: (options) => piClient.setExtensionConfig(id, input, options),
  });

  /** `choose` works out the project's choice from what it inherits; the server has the last word. */
  const writeProjectItem = (
    id: string,
    input: { directory: string } & ({ enabled: boolean } | { state: PiExtensionOverrideState }),
    choose: (inherited: boolean) => { state: PiExtensionOverrideState; enabled: boolean },
  ): Promise<ExtensionConfigWriteResult> => (input.directory
    ? writeItem(
      id,
      { scope: 'project', ...input },
      (item) => (item.project ? { ...item, project: { ...item.project, ...choose(item.project.inherited) } } : item),
    )
    : Promise.resolve({ ok: false, error: new Error('A project setting needs a project.') }));

  return {
    entries: {},
    pending: {},

    load: (directory, options) => {
      const key = keyFor(directory);
      return cache.load<ExtensionConfigEntry, PiExtensionConfigResponse>({
        key,
        force: options?.force,
        maxAgeMs: FRESH_MS,
        empty: { ...EMPTY_ENTRY, config: null },
        get: () => get().entries[key],
        put: (entry) => putEntry(key, entry),
        read: (runtimeKey) => piClient.getExtensionConfig(key || undefined, { runtimeKey }),
        merge: (config, current, overtakenBy) => (
          // A write that started after this read answers with a newer list.
          overtakenBy.includes(key) && current.config ? { loadedAt: current.loadedAt } : { config }
        ),
      });
    },

    setGlobal: (id, enabled) => writeItem(id, { scope: 'global', enabled }, (item) => ({ ...item, global: enabled })),

    setProjectEnabled: (id, enabled, directory) => writeProjectItem(id, { enabled, directory: keyFor(directory) }, (inherited) => ({
      state: enabled === inherited ? 'inherit' : enabled ? 'load' : 'unload',
      enabled,
    })),

    setProjectState: (id, state, directory) => writeProjectItem(id, { state, directory: keyFor(directory) }, (inherited) => ({
      state,
      enabled: state === 'inherit' ? inherited : state === 'load',
    })),

    removePackage: (id, directory) => {
      const entryKey = keyFor(directory);
      return write({
        pendingKey: id,
        entryKey,
        busyMessage: 'This package is already being removed.',
        send: (options) => piClient.removeExtensionPackage(id, entryKey || undefined, options),
      });
    },

    installPackage: (name, directory) => {
      const entryKey = keyFor(directory);
      return write({
        pendingKey: installKey(name),
        entryKey,
        busyMessage: 'This package is already being installed.',
        send: (options) => piClient.installExtensionPackage(
          { name, ...(entryKey ? { scope: 'project', directory: entryKey } : { scope: 'user' }) },
          options,
        ),
      });
    },

    updatePackage: (id, directory) => {
      const entryKey = keyFor(directory);
      return write({
        pendingKey: id,
        entryKey,
        busyMessage: 'This package is already being updated.',
        send: (options) => piClient.updateExtensionPackage(id, entryKey || undefined, options),
      });
    },

    invalidate: () => ageViews(),

    resetForRuntimeSwitch: () => {
      cache.reset();
      set({ entries: {}, pending: {} });
    },
  };
});
