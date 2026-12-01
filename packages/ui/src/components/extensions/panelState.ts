import { create } from 'zustand';

import type { ExtensionPanel } from '@/lib/pi/extension-blocks';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';

const NO_PANELS: ReadonlyMap<string, ExtensionPanel> = new Map();

/**
 * The session's live extension panels. The reducer replaces the map
 * copy-on-write, so reference equality is exact and streaming text does not
 * re-render panel readers.
 */
export const useSessionExtensionPanels = (sessionId: string | null | undefined): ReadonlyMap<string, ExtensionPanel> => (
  usePiSessionSnapshot(
    (state) => (sessionId ? state.reducer.bySession.get(sessionId)?.extensionPanels ?? NO_PANELS : NO_PANELS),
    (a, b) => a === b,
    sessionId ? `session:${sessionId}` : 'chrome',
  )
);

/**
 * Whether this client has the session loaded at all. Before then its panels
 * are unknown, not absent, so nothing should say a panel is not running.
 */
export const useSessionLoaded = (sessionId: string | null | undefined): boolean => (
  usePiSessionSnapshot(
    (state) => (sessionId ? state.reducer.bySession.has(sessionId) : false),
    (a, b) => a === b,
    sessionId ? `session:${sessionId}` : 'chrome',
  )
);

/** One live panel, or null when the session has none by that id. */
export const useExtensionPanel = (sessionId: string | null | undefined, panelId: string | null | undefined): ExtensionPanel | null => {
  const panels = useSessionExtensionPanels(sessionId);
  return panelId ? panels.get(panelId) ?? null : null;
};

const selectionKey = (sessionId: string, railId: string) => `${sessionId}\u0000${railId}`;

interface PanelSelectionState {
  /** The row each panel shows on its own; absent lists the panel. Not persisted. */
  selected: Record<string, string>;
  select: (sessionId: string, railId: string, itemId: string | null) => void;
}

export const usePanelSelection = create<PanelSelectionState>((set) => ({
  selected: {},
  select: (sessionId, railId, itemId) => set((state) => {
    const key = selectionKey(sessionId, railId);
    if ((state.selected[key] ?? null) === itemId) return state;
    const selected = { ...state.selected };
    if (itemId) selected[key] = itemId;
    else delete selected[key];
    return { selected };
  }),
}));

export const useSelectedPanelItem = (sessionId: string | null | undefined, railId: string): string | null => (
  usePanelSelection((state) => (sessionId ? state.selected[selectionKey(sessionId, railId)] ?? null : null))
);
