import { create } from 'zustand';

import { piClient } from '@/lib/pi/client';
import type { PiPluginStateValue } from '@/lib/pi/protocol';
import { createServerCache, EMPTY_ENTRY, withPending, type CacheEntry } from './serverCache';
import { usePluginsStore } from './store';

/**
 * Composer switches: a session's own plugin values, layered over the
 * defaults the plugins store holds. A session keeps a value only while it
 * differs from the default; switching back clears it. See `DOCUMENTATION.md`.
 */
export type PluginOverrides = Record<string, Record<string, PiPluginStateValue>>;

interface PluginSessionEntry extends CacheEntry {
  /** `null` until the first successful read. */
  overrides: PluginOverrides | null;
}

/** One switch of one plugin. No value: the default applies. */
interface SwitchWrite {
  id: string;
  key: string;
  value: PiPluginStateValue | undefined;
}

interface PluginSessionStore {
  sessions: Record<string, PluginSessionEntry>;
  /** Switches flipped in a new-session draft, applied once the session exists. */
  draft: { draftId: string; overrides: PluginOverrides } | null;
  /** Writes in flight, keyed `sessionId\nid\nkey`. */
  pending: Record<string, true>;
  load: (sessionId: string, options?: { force?: boolean }) => Promise<void>;
  /**
   * Set one session's value. `settingsValue` is what Settings resolves for
   * the session's folder: a value equal to it is cleared instead of stored.
   */
  set: (sessionId: string, id: string, key: string, value: PiPluginStateValue, settingsValue: PiPluginStateValue | undefined) => Promise<boolean>;
  /** The same for a draft; nothing is written until the session exists. */
  setDraft: (draftId: string, id: string, key: string, value: PiPluginStateValue, settingsValue: PiPluginStateValue | undefined) => void;
  /**
   * Write a draft's switches to the session created from it and forget the
   * draft. Resolves the switches that could not be written.
   */
  applyDraft: (draftId: string, sessionId: string) => Promise<Array<{ id: string; key: string }>>;
  resetForRuntimeSwitch: () => void;
}

const FRESH_MS = 5_000;

const cache = createServerCache();

const writeKey = (sessionId: string, id: string, key: string) => `${sessionId}\n${id}\n${key}`;

/** `overrides` with one value set, or removed when `value` is undefined. */
const withOverride = (overrides: PluginOverrides, { id, key, value }: SwitchWrite): PluginOverrides => {
  const values = { ...overrides[id] };
  if (value === undefined) delete values[key];
  else values[key] = value;
  const next = { ...overrides, [id]: values };
  if (Object.keys(values).length === 0) delete next[id];
  return next;
};

export const usePluginSessionStore = create<PluginSessionStore>()((set, get) => {
  const putEntry = (sessionId: string, entry: PluginSessionEntry) => (
    set((state) => ({ sessions: { ...state.sessions, [sessionId]: entry } }))
  );

  const override = (sessionId: string, change: SwitchWrite) => {
    const entry = get().sessions[sessionId] ?? { ...EMPTY_ENTRY, status: 'ready', overrides: null };
    putEntry(sessionId, { ...entry, overrides: withOverride(entry.overrides ?? {}, change) });
  };

  /** Show the value at once, then take the server's, or put the old one back. Resolves whether it was saved. */
  const write = async (sessionId: string, change: SwitchWrite): Promise<boolean> => {
    const { id, key, value } = change;
    const { runtimeKey, isCurrent } = cache.run();
    const written = writeKey(sessionId, id, key);
    const writeNumber = cache.noteWrite(written);
    const before = get().sessions[sessionId]?.overrides?.[id]?.[key];
    override(sessionId, change);
    let saved = true;
    let result = before;
    try {
      const answer = await piClient.setPluginSessionState(id, sessionId, { key, value: value ?? null }, { runtimeKey });
      result = answer.overrides[key];
    } catch {
      saved = false;
    }
    if (isCurrent() && cache.isLatestWrite(written, writeNumber)) override(sessionId, { id, key, value: result });
    return saved;
  };

  return {
    sessions: {},
    draft: null,
    pending: {},

    load: (sessionId, options) => cache.load<PluginSessionEntry, { overrides: PluginOverrides }>({
      key: sessionId,
      force: options?.force,
      maxAgeMs: FRESH_MS,
      empty: { ...EMPTY_ENTRY, overrides: null },
      get: () => get().sessions[sessionId],
      put: (entry) => putEntry(sessionId, entry),
      read: (runtimeKey) => piClient.getPluginSessionState(sessionId, { runtimeKey }),
      // A switch written since the read began keeps its local value until its own answer lands.
      merge: (answer, current, overtakenBy) => ({
        overrides: overtakenBy
          .map((written) => written.split('\n'))
          .filter(([writtenSession]) => writtenSession === sessionId)
          .reduce((merged, [, id, key]) => withOverride(merged, { id, key, value: current.overrides?.[id]?.[key] }), answer.overrides),
      }),
    }),

    set: async (sessionId, id, key, value, settingsValue) => {
      const pendingKey = writeKey(sessionId, id, key);
      if (get().pending[pendingKey]) return false;
      const { isCurrent } = cache.run();
      set((state) => ({ pending: withPending(state.pending, pendingKey, true) }));
      const saved = await write(sessionId, { id, key, value: value === settingsValue ? undefined : value });
      if (isCurrent()) set((state) => ({ pending: withPending(state.pending, pendingKey, false) }));
      return saved;
    },

    setDraft: (draftId, id, key, value, settingsValue) => {
      set((state) => {
        // Only the open draft's switches are kept.
        const current = state.draft?.draftId === draftId ? state.draft.overrides : {};
        return { draft: { draftId, overrides: withOverride(current, { id, key, value: value === settingsValue ? undefined : value }) } };
      });
    },

    applyDraft: async (draftId, sessionId) => {
      const { draft } = get();
      if (draft?.draftId !== draftId) return [];
      set({ draft: null });
      const switches = Object.entries(draft.overrides).flatMap(([id, values]) => (
        Object.entries(values).map(([key, value]) => ({ id, key, value }))
      ));
      const saved = await Promise.all(switches.map((change) => write(sessionId, change)));
      return switches.filter((_, index) => !saved[index]).map(({ id, key }) => ({ id, key }));
    },

    resetForRuntimeSwitch: () => {
      cache.reset();
      set({ sessions: {}, draft: null, pending: {} });
    },
  };
});

/** What a composer switch changes: a session, a new-session draft, or nothing yet. */
export type ComposerTarget =
  | { kind: 'session'; sessionId: string }
  | { kind: 'draft'; draftId: string }
  | { kind: 'none' };

const EMPTY_OVERRIDES: PluginOverrides = {};

/**
 * The overrides the composer shows: a session's (`{}` when it has none, and
 * before its first read, which `selectComposerOverridesKnown` tells apart),
 * or the open draft's.
 */
export const selectComposerOverrides = (target: ComposerTarget) => (state: PluginSessionStore): PluginOverrides => {
  if (target.kind === 'session') return state.sessions[target.sessionId]?.overrides ?? EMPTY_OVERRIDES;
  if (target.kind === 'draft' && state.draft?.draftId === target.draftId) return state.draft.overrides;
  return EMPTY_OVERRIDES;
};

/**
 * Whether the composer knows the target's overrides. A session's are unknown
 * until its first successful read: the defaults drawn meanwhile are a guess,
 * so its switches take no clicks until then. A draft's live only here.
 */
export const selectComposerOverridesKnown = (target: ComposerTarget) => (state: PluginSessionStore): boolean => (
  target.kind !== 'session' || state.sessions[target.sessionId]?.overrides != null
);

/** The composer label of a plugin switch, from any folder's plugin list. */
const switchLabel = (id: string, key: string): string => {
  const plugin = Object.values(usePluginsStore.getState().entries)
    .flatMap((entry) => entry.plugins ?? [])
    .find((candidate) => candidate.id === id);
  return plugin?.contributes.composerToggles?.find((toggle) => toggle.state === key)?.label ?? plugin?.name ?? id;
};

/**
 * Write a draft's switches to the session created from it, telling the user
 * which ones did not save (the session then uses their defaults).
 */
export const applyDraftSwitches = async (draftId: string, sessionId: string): Promise<void> => {
  const failed = await usePluginSessionStore.getState().applyDraft(draftId, sessionId);
  if (failed.length === 0) return;
  const labels = [...new Set(failed.map(({ id, key }) => switchLabel(id, key)))];
  const { toast } = await import('sonner');
  toast.error(`Could not save ${labels.join(' and ')} for this session`, {
    description: 'It uses the default instead.',
  });
};
