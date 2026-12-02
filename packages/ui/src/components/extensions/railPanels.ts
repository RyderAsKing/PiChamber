import React from 'react';

import type { PiReducerSessionState } from '@/lib/pi/reducers/reducerTypes';
import { EXTENSION_PANEL_MODE, buildRailPanels, type RailPanels } from '@/lib/surfaces/panels';
import { getNativeRailPanels } from '@/plugins/registry';
import type { ContextPanelDirectoryState } from '@/stores/ui/contextPanel';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import type { PiSessionTopic } from '@/sync/pi-session-store-types';
import { useSessionExtensionPanels } from './panelState';

type RailShowing = { railId: string; label: string | null } | null;

/**
 * The rail panel the folder's context panel shows right now (open, on an
 * extension-panel tab), the only tab that keeps a panel on the rail.
 */
export const showingRailPanel = (
  panelState: Pick<ContextPanelDirectoryState, 'isOpen' | 'tabs' | 'activeTabId'> | null | undefined,
): RailShowing => {
  if (!panelState?.isOpen) return null;
  const tab = panelState.tabs.find((entry) => entry.id === panelState.activeTabId);
  return tab?.mode === EXTENSION_PANEL_MODE && tab.targetPath ? { railId: tab.targetPath, label: tab.label ?? null } : null;
};

/** The rail's panels for a session, outside React (the digit shortcut). */
export const selectRailPanels = (
  session: PiReducerSessionState | undefined,
  railOrder: readonly string[],
  hidden: readonly string[],
  showing: RailShowing,
): RailPanels => buildRailPanels({
  native: getNativeRailPanels(session),
  live: [...(session?.extensionPanels?.values() ?? [])],
  railOrder,
  hidden,
  showing,
});

/** The rail's panels for the selected session; re-renders only when one of them changes. */
export const useRailPanels = (
  sessionId: string | null | undefined,
  railOrder: readonly string[],
  hidden: readonly string[],
  showing: RailShowing,
): RailPanels => {
  const topic: PiSessionTopic = sessionId ? `session:${sessionId}` : 'chrome';
  // Which native panels have content, as a string so equality is exact.
  const nativeKey = usePiSessionSnapshot<string>(
    (state) => getNativeRailPanels(sessionId ? state.reducer.bySession.get(sessionId) : undefined)
      .filter((panel) => panel.available)
      .map((panel) => panel.railId)
      .join('\n'),
    undefined,
    topic,
  );
  const live = useSessionExtensionPanels(sessionId);
  // Primitives, so a caller's fresh object does not rebuild the list.
  const showingId = showing?.railId ?? null;
  const showingLabel = showing?.label ?? null;
  return React.useMemo(() => {
    const available = new Set(nativeKey ? nativeKey.split('\n') : []);
    return buildRailPanels({
      native: getNativeRailPanels(undefined).map((panel) => ({ ...panel, available: available.has(panel.railId) })),
      live: [...live.values()],
      railOrder,
      hidden,
      showing: showingId ? { railId: showingId, label: showingLabel } : null,
    });
  }, [hidden, live, nativeKey, railOrder, showingId, showingLabel]);
};
