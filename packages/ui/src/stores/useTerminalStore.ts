import { create } from 'zustand';
import { devtools, persist, createJSONStorage } from 'zustand/middleware';
import type { PersistStorage } from 'zustand/middleware';

import { TERMINAL_TABS_KEY } from '@/lib/tabStorage';
import { getSafeSessionStorage } from '@/stores/utils/safeStorage';

export interface TerminalChunk {
  id: number;
  data: string;
  replayData?: string;
  byteLength: number;
}

/**
 * Scrollback lives outside `sessions` because PTY output arrives at streaming
 * frequency. Keeping it here leaves tab metadata referentially stable, so
 * output cannot rerender the tab strip or rewrite the persisted snapshot.
 */
type TerminalBuffer = {
  chunks: TerminalChunk[];
  byteLength: number;
  lastSequence: number;
};

const EMPTY_TERMINAL_BUFFER: TerminalBuffer = Object.freeze({
  chunks: Object.freeze([]) as unknown as TerminalChunk[],
  byteLength: 0,
  lastSequence: -1,
});

type TerminalTabLifecycle = 'idle' | 'running' | 'exited';

export type TerminalTab = {
  id: string;
  terminalSessionId: string | null;
  lifecycle: TerminalTabLifecycle;
  label: string;
  iconKey: string | null;
  isConnecting: boolean;
  createdAt: number;
  previewUrl: string | null;
  previewUrlLocked: boolean;
};

type DirectoryTerminalState = {
  tabs: TerminalTab[];
  activeTabId: string | null;
};

type TerminalProjectActionRun = {
  key: string;
  directory: string;
  actionId: string;
  tabId: string;
  sessionId: string;
  status: 'running' | 'waiting-for-preview' | 'stopping';
};

interface TerminalStore {
  sessions: Map<string, DirectoryTerminalState>;
  buffers: Map<string, TerminalBuffer>;
  projectActionRuns: Record<string, TerminalProjectActionRun>;
  ensureDirectory: (directory: string) => void;
  getDirectoryState: (directory: string) => DirectoryTerminalState | undefined;
  getBuffer: (directory: string, tabId: string) => TerminalBuffer;

  createTab: (directory: string) => string;
  setActiveTab: (directory: string, tabId: string) => void;
  setTabLabel: (directory: string, tabId: string, label: string) => void;
  setTabIconKey: (directory: string, tabId: string, iconKey: string | null) => void;
  closeTab: (directory: string, tabId: string) => void;

  setTabSessionId: (directory: string, tabId: string, sessionId: string | null) => void;
  setTabLifecycle: (directory: string, tabId: string, lifecycle: TerminalTabLifecycle) => void;
  setConnecting: (directory: string, tabId: string, isConnecting: boolean) => void;
  replaceBuffer: (directory: string, tabId: string, content: string, sequence: number) => void;
  appendToBuffer: (directory: string, tabId: string, chunk: string, sequence?: number, replayData?: string) => void;
  setTabPreviewUrl: (directory: string, tabId: string, url: string | null, options?: { locked?: boolean }) => void;
  setProjectActionRun: (run: TerminalProjectActionRun) => void;
  updateProjectActionRunStatus: (runKey: string, status: TerminalProjectActionRun['status']) => void;
  removeProjectActionRun: (runKey: string) => void;

  clearAll: () => void;
}

const TERMINAL_BUFFER_LIMIT = 512 * 1024;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
/** One encode per chunk: the trimmed text and its UTF-8 size are needed together. */
const trimToBufferLimit = (value: string): { text: string; byteLength: number } => {
  const bytes = textEncoder.encode(value);
  if (bytes.byteLength <= TERMINAL_BUFFER_LIMIT) return { text: value, byteLength: bytes.byteLength };
  let start = bytes.byteLength - TERMINAL_BUFFER_LIMIT;
  while (start < bytes.byteLength && (bytes[start] & 0xc0) === 0x80) start += 1;
  const retained = bytes.subarray(start);
  return { text: textDecoder.decode(retained), byteLength: retained.byteLength };
};
// NUL cannot appear in a directory path or a tab id, so the composite key is unambiguous.
const bufferKey = (directory: string, tabId: string): string => `${directory}\u0000${tabId}`;
const withoutBuffer = (buffers: Map<string, TerminalBuffer>, key: string): Map<string, TerminalBuffer> => {
  if (!buffers.has(key)) return buffers;
  const next = new Map(buffers);
  next.delete(key);
  return next;
};
let fallbackTabId = 0;
// Viewports tell appended output apart by chunk id, so ids never repeat.
let nextChunkId = 1;

const createTerminalTabId = (): string => {
  if (typeof globalThis.crypto?.randomUUID === 'function') return `tab-${globalThis.crypto.randomUUID()}`;
  fallbackTabId += 1;
  return `tab-${Date.now().toString(36)}-${fallbackTabId.toString(36)}`;
};

type PersistedTerminalTab = Pick<TerminalTab, 'id' | 'label' | 'iconKey' | 'createdAt'>;

type PersistedDirectoryTerminalState = {
  tabs: PersistedTerminalTab[];
  activeTabId: string | null;
};

type PersistedTerminalStoreState = {
  sessions: Array<[string, PersistedDirectoryTerminalState]>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

function normalizeDirectory(dir: string): string {
  let normalized = dir.trim();
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

const DEFAULT_TAB_LABEL_PATTERN = /^Terminal(?: (\d+))?$/;

/**
 * Default labels must stay unique among the directory's open tabs even after
 * closes (#2718), so number from the highest existing "Terminal N" suffix
 * instead of the live tab count. Labels are persisted with the tabs, so the
 * derivation also survives reloads without a dedicated counter. User-renamed
 * labels only participate when they match the default pattern; they are never
 * rewritten.
 */
const nextDefaultTabLabel = (tabs: readonly TerminalTab[]): string => {
  let highest = 0;
  for (const tab of tabs) {
    const match = DEFAULT_TAB_LABEL_PATTERN.exec(tab.label);
    if (!match) continue;
    const value = match[1] ? Number.parseInt(match[1], 10) : 1;
    if (Number.isSafeInteger(value)) highest = Math.max(highest, value);
  }
  return highest === 0 ? 'Terminal' : `Terminal ${highest + 1}`;
};

const createEmptyTab = (id: string, label: string): TerminalTab => ({
  id,
  terminalSessionId: null,
  lifecycle: 'idle',
  label,
  iconKey: null,
  isConnecting: false,
  createdAt: Date.now(),
  previewUrl: null,
  previewUrlLocked: false,
});

const createEmptyDirectoryState = (firstTab: TerminalTab): DirectoryTerminalState => ({
  tabs: [firstTab],
  activeTabId: firstTab.id,
});

/**
 * Zustand persist runs `partialize` and writes storage after every `set`, and
 * terminal output calls `set` at streaming frequency. Only `sessions` is
 * persisted, so reuse the previous projection while it is referentially
 * unchanged and skip the write for an unchanged projection.
 */
let lastPartialized: { sessions: TerminalStore['sessions']; result: PersistedTerminalStoreState } | null = null;

const partializeTerminalStore = ({ sessions }: TerminalStore): PersistedTerminalStoreState => {
  if (lastPartialized?.sessions !== sessions) {
    lastPartialized = {
      sessions,
      result: {
        sessions: [...sessions].map(([directory, { activeTabId, tabs }]) => [
          directory,
          { activeTabId, tabs: tabs.map(({ id, label, iconKey, createdAt }) => ({ id, label, iconKey, createdAt })) },
        ]),
      },
    };
  }
  return lastPartialized.result;
};

const createDedupedTerminalStorage = (): PersistStorage<PersistedTerminalStoreState> | undefined => {
  const base = createJSONStorage<PersistedTerminalStoreState>(() => getSafeSessionStorage());
  if (!base) return undefined;

  let lastWrittenState: PersistedTerminalStoreState | null = null;
  return {
    getItem: (name) => base.getItem(name),
    setItem: (name, value) => {
      if (value.state === lastWrittenState) return;
      lastWrittenState = value.state;
      return base.setItem(name, value);
    },
    removeItem: (name) => {
      lastWrittenState = null;
      return base.removeItem(name);
    },
  };
};

const readPersistedTabs = (value: unknown): { tabs: TerminalTab[]; activeTabId: string } | null => {
  if (!isRecord(value)) return null;
  let activeTabId: string | undefined;
  const tabs: TerminalTab[] = [];
  for (const saved of Array.isArray(value.tabs) ? value.tabs : []) {
    if (!isRecord(saved) || typeof saved.id !== 'string' || !saved.id) continue;
    // Tabs used to be counted; such an id could meet another tab's.
    const id = /^tab-\d+$/.test(saved.id) ? createTerminalTabId() : saved.id;
    if (saved.id === value.activeTabId) activeTabId = id;
    tabs.push({
      ...createEmptyTab(id, typeof saved.label === 'string' ? saved.label : 'Terminal'),
      iconKey: typeof saved.iconKey === 'string' ? saved.iconKey : null,
      createdAt: typeof saved.createdAt === 'number' ? saved.createdAt : Date.now(),
    });
  }
  return tabs.length > 0 ? { tabs, activeTabId: activeTabId ?? tabs[0].id } : null;
};

export const useTerminalStore = create<TerminalStore>()(
  devtools(
    persist(
      (set, get) => {
        const updateDirectory = (
          directory: string,
          update: (current: DirectoryTerminalState | undefined) => DirectoryTerminalState | undefined,
        ): void => {
          const key = normalizeDirectory(directory);
          const { sessions } = get();
          const current = sessions.get(key);
          const next = key ? update(current) : current;
          if (next && next !== current) set({ sessions: new Map(sessions).set(key, next) });
        };

        const updateTab = (directory: string, tabId: string, patch: (tab: TerminalTab) => Partial<TerminalTab>): void =>
          updateDirectory(directory, (current) => {
            const tab = current?.tabs.find(({ id }) => id === tabId);
            if (!current || !tab) return current;
            const changes = patch(tab);
            const isSame = (Object.keys(changes) as Array<keyof TerminalTab>).every((name) => tab[name] === changes[name]);
            if (isSame) return current;
            return { ...current, tabs: current.tabs.map((entry) => (entry === tab ? { ...tab, ...changes } : entry)) };
          });

        /** Output of a tab that is gone is dropped. */
        const updateBuffer = (directory: string, tabId: string, update: (buffer: TerminalBuffer) => TerminalBuffer): void => {
          if (!get().getDirectoryState(directory)?.tabs.some(({ id }) => id === tabId)) return;
          const current = get().getBuffer(directory, tabId);
          const next = update(current);
          if (next !== current) {
            set({ buffers: new Map(get().buffers).set(bufferKey(normalizeDirectory(directory), tabId), next) });
          }
        };

        const dropBuffer = (directory: string, tabId: string): void => {
          const buffers = withoutBuffer(get().buffers, bufferKey(normalizeDirectory(directory), tabId));
          if (buffers !== get().buffers) set({ buffers });
        };

        return {
          sessions: new Map(),
          buffers: new Map(),
          projectActionRuns: {},

          ensureDirectory: (directory) => updateDirectory(directory, (current) =>
            current ?? createEmptyDirectoryState(createEmptyTab(createTerminalTabId(), 'Terminal'))),

          getDirectoryState: (directory) => get().sessions.get(normalizeDirectory(directory)),

          getBuffer: (directory, tabId) =>
            get().buffers.get(bufferKey(normalizeDirectory(directory), tabId)) ?? EMPTY_TERMINAL_BUFFER,

          createTab: (directory) => {
            const id = createTerminalTabId();
            updateDirectory(directory, (current) => {
              const tab = createEmptyTab(id, nextDefaultTabLabel(current?.tabs ?? []));
              return current ? { ...current, tabs: [...current.tabs, tab] } : createEmptyDirectoryState(tab);
            });
            return id;
          },

          setActiveTab: (directory, tabId) => updateDirectory(directory, (current) => (
            current && current.activeTabId !== tabId && current.tabs.some(({ id }) => id === tabId)
              ? { ...current, activeTabId: tabId }
              : current
          )),

          setTabLabel: (directory, tabId, label) => updateTab(directory, tabId, (tab) => ({ label: label.trim() || tab.label })),

          setTabIconKey: (directory, tabId, iconKey) => updateTab(directory, tabId, () => ({ iconKey: iconKey?.trim() || null })),

          closeTab: (directory, tabId) => {
            const key = normalizeDirectory(directory);
            const { buffers, projectActionRuns, sessions } = get();
            const current = sessions.get(key);
            const index = current?.tabs.findIndex(({ id }) => id === tabId) ?? -1;
            if (!current || index < 0) return;

            const tabs = current.tabs.filter(({ id }) => id !== tabId);
            const neighbour = tabs[Math.min(index, tabs.length - 1)];
            set({
              // The last tab gives way to a fresh one.
              sessions: new Map(sessions).set(key, neighbour
                ? { tabs, activeTabId: current.activeTabId === tabId ? neighbour.id : current.activeTabId }
                : createEmptyDirectoryState(createEmptyTab(createTerminalTabId(), 'Terminal'))),
              buffers: withoutBuffer(buffers, bufferKey(key, tabId)),
              projectActionRuns: Object.fromEntries(
                Object.entries(projectActionRuns).filter(([, run]) => run.directory !== key || run.tabId !== tabId),
              ),
            });
          },

          setTabSessionId: (directory, tabId, sessionId) => {
            const previous = get().getDirectoryState(directory)?.tabs.find(({ id }) => id === tabId)?.terminalSessionId;
            // Scrollback belongs to the session that printed it.
            if (sessionId !== null && previous !== sessionId) dropBuffer(directory, tabId);
            updateTab(directory, tabId, (tab) => ({
              terminalSessionId: sessionId,
              lifecycle: sessionId ? 'running' : tab.terminalSessionId ? 'exited' : tab.lifecycle,
              isConnecting: false,
            }));
          },

          setTabLifecycle: (directory, tabId, lifecycle) =>
            updateTab(directory, tabId, () => ({ lifecycle, isConnecting: false })),

          setConnecting: (directory, tabId, isConnecting) => updateTab(directory, tabId, () => ({ isConnecting })),

          replaceBuffer: (directory, tabId, content, sequence) => updateBuffer(directory, tabId, (buffer) => {
            if (buffer.lastSequence > sequence) return buffer;
            const { text, byteLength } = trimToBufferLimit(content);
            const isSame = buffer.lastSequence === sequence
              && buffer.byteLength === byteLength
              && buffer.chunks.map((chunk) => chunk.data).join('') === text;
            if (isSame) return buffer;
            return {
              chunks: text ? [{ id: nextChunkId++, data: text, byteLength }] : [],
              byteLength,
              lastSequence: sequence,
            };
          }),

          appendToBuffer: (directory, tabId, chunk, sequence, replayData) => updateBuffer(directory, tabId, (buffer) => {
            if (!chunk || (sequence !== undefined && sequence <= buffer.lastSequence)) return buffer;
            const { text, byteLength } = trimToBufferLimit(chunk);
            const chunks: TerminalChunk[] = [...buffer.chunks, {
              id: nextChunkId++,
              data: text,
              ...(replayData !== undefined && replayData !== chunk ? { replayData: trimToBufferLimit(replayData).text } : {}),
              byteLength,
            }];
            let total = buffer.byteLength + byteLength;
            while (total > TERMINAL_BUFFER_LIMIT && chunks.length > 1) total -= chunks.shift()?.byteLength ?? 0;
            return { chunks, byteLength: total, lastSequence: sequence ?? buffer.lastSequence };
          }),

          setTabPreviewUrl: (directory, tabId, url, options = {}) => updateTab(directory, tabId, (tab) => ({
            previewUrl: url,
            previewUrlLocked: options.locked ?? tab.previewUrlLocked,
          })),

          setProjectActionRun: (run) => {
            const existing = get().projectActionRuns[run.key];
            const isSame = existing && (Object.keys(run) as Array<keyof TerminalProjectActionRun>)
              .every((name) => existing[name] === run[name]);
            if (!isSame) set({ projectActionRuns: { ...get().projectActionRuns, [run.key]: run } });
          },

          updateProjectActionRunStatus: (runKey, status) => {
            const existing = get().projectActionRuns[runKey];
            if (existing) get().setProjectActionRun({ ...existing, status });
          },

          removeProjectActionRun: (runKey) => {
            const { [runKey]: removed, ...others } = get().projectActionRuns;
            if (removed) set({ projectActionRuns: others });
          },

          clearAll: () => set({ sessions: new Map(), buffers: new Map(), projectActionRuns: {} }),
        };
      },
      {
        name: TERMINAL_TABS_KEY,
        storage: createDedupedTerminalStorage(),
        partialize: partializeTerminalStore,
        merge: (persistedState, currentState) => {
          const saved = isRecord(persistedState) && Array.isArray(persistedState.sessions) ? persistedState.sessions : [];
          const sessions = new Map<string, DirectoryTerminalState>();
          for (const entry of saved) {
            const state = Array.isArray(entry) && typeof entry[0] === 'string' ? readPersistedTabs(entry[1]) : null;
            if (state) sessions.set(entry[0], state);
          }
          return { ...currentState, sessions };
        },
      },
    ),
  ),
);
