import React from 'react';
import { useUIStore } from '@/stores/useUIStore';

/**
 * Keeps a header's left edge free for TitlebarLeftControls, which is drawn over
 * it while the sidebar is closed. The first part, beside the OS window
 * controls, still drags the window; the second must not, so those buttons can
 * be clicked.
 */
export const TitlebarSpacer: React.FC<{ controlsWidth: string }> = ({ controlsWidth }) => {
  const isSidebarOpen = useUIStore((state) => state.isSidebarOpen);
  return (
    <>
      <div aria-hidden className="shrink-0 self-stretch" style={{ width: isSidebarOpen ? '0.75rem' : 'var(--oc-titlebar-left-inset, 0.75rem)' }} />
      <div aria-hidden className="app-region-no-drag shrink-0 self-stretch" style={{ width: isSidebarOpen ? 0 : controlsWidth }} />
    </>
  );
};
