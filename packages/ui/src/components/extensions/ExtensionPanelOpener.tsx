import React from 'react';

import { getPiSessionStore } from '@/apps/pi-session-store';
import { MobileOverlayPanel } from '@/components/ui/MobileOverlayPanel';
import { extensionRailId } from '@/lib/surfaces/panels';
import { useUIStore } from '@/stores/useUIStore';
import { OpenerContext, type OpenPanel } from './panelOpenerContext';
import { usePanelSelection } from './panelState';


const ExtensionPanelSurface = React.lazy(() => import('./ExtensionPanelSurface').then((module) => ({ default: module.ExtensionPanelSurface })));

/**
 * Lets the blocks inside open a panel: card `open` actions, a tool view's
 * "Open in panel" and its rows. On desktop the panel opens as a context panel
 * tab; on phones, which have no context panel, as a sheet drawn here.
 */
export function ExtensionPanelOpenerProvider({ sessionId, directory, children }: {
  sessionId: string | null | undefined;
  directory: string | null | undefined;
  children: React.ReactNode;
}) {
  const isMobile = useUIStore((state) => state.isMobile);
  const [sheetPanelId, setSheetPanelId] = React.useState<string | null>(null);

  const open = React.useCallback<OpenPanel>((panelId, itemId) => {
    if (!sessionId) return;
    const railId = extensionRailId(panelId);
    usePanelSelection.getState().select(sessionId, railId, itemId ?? null);
    if (isMobile) {
      setSheetPanelId(panelId);
      return;
    }
    if (!directory) return;
    const title = getPiSessionStore().getState().reducer.bySession.get(sessionId)?.extensionPanels?.get(panelId)?.title;
    useUIStore.getState().openContextRailPanel(directory, railId, title ?? panelId, { toggle: false });
  }, [directory, isMobile, sessionId]);

  const canOpen = Boolean(sessionId && (isMobile || directory));
  const sheetTitle = getSheetTitle(sessionId, sheetPanelId);

  return (
    <OpenerContext.Provider value={canOpen ? open : null}>
      {children}
      {isMobile && sessionId ? (
        <MobileOverlayPanel open={sheetPanelId !== null} title={sheetTitle} onClose={() => setSheetPanelId(null)}>
          {sheetPanelId ? (
            <React.Suspense fallback={null}>
              <ExtensionPanelSurface
                sessionId={sessionId}
                panelId={sheetPanelId}
                onClose={() => setSheetPanelId(null)}
                showBadge
              />
            </React.Suspense>
          ) : null}
        </MobileOverlayPanel>
      ) : null}
    </OpenerContext.Provider>
  );
}

const getSheetTitle = (sessionId: string | null | undefined, panelId: string | null): string => {
  if (!sessionId || !panelId) return '';
  return getPiSessionStore().getState().reducer.bySession.get(sessionId)?.extensionPanels?.get(panelId)?.title ?? panelId;
};
