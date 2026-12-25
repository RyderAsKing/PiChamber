import React from 'react';
import { TerminalViewport, type TerminalController } from '@/components/terminal/TerminalViewport';
import type { TerminalTheme } from '@/lib/terminalTheme';
import { cn } from '@/lib/utils';
import { useTerminalStore, type TerminalTab } from '@/stores/useTerminalStore';

type TerminalTabPaneProps = {
  directory: string;
  tab: TerminalTab;
  isActive: boolean;
  isVisible: boolean;
  theme: TerminalTheme;
  fontFamily: string;
  fontSize: number;
  enableTouchScroll: boolean;
  onInput: (data: string) => void;
  onResize: (sessionId: string | null, cols: number, rows: number) => void;
  /** Holds the shown tab's terminal. */
  controllerRef: React.RefObject<TerminalController | null>;
};

/**
 * One tab's screen. It stays mounted while another tab is shown, so that a
 * full-screen program keeps its state; only the shown one takes focus and
 * tells its size.
 */
export const TerminalTabPane = ({ directory, tab, isActive, isVisible, controllerRef, onResize, ...viewport }: TerminalTabPaneProps) => {
  const chunks = useTerminalStore((state) => state.getBuffer(directory, tab.id).chunks);
  const sessionKey = `${directory}::${tab.id}`;
  const sessionId = tab.terminalSessionId;
  const isShown = isActive && isVisible;
  const ownRef = React.useRef<TerminalController | null>(null);

  React.useEffect(() => {
    if (!isActive) return;
    controllerRef.current = ownRef.current;
    return () => { controllerRef.current = null; };
  }, [controllerRef, isActive]);

  React.useEffect(() => {
    if (!isShown) return;
    const frame = requestAnimationFrame(() => ownRef.current?.fit());
    return () => cancelAnimationFrame(frame);
  }, [isShown, sessionId]);

  const resize = React.useCallback(
    (cols: number, rows: number) => { if (isActive) onResize(sessionId, cols, rows); },
    [isActive, onResize, sessionId],
  );

  return (
    <div className={cn('h-full w-full', isActive ? 'block' : 'hidden')} aria-hidden={!isActive}>
      <TerminalViewport
        ref={ownRef}
        sessionKey={sessionKey}
        chunks={chunks}
        onResize={resize}
        autoFocus={isShown}
        isVisible={isShown}
        {...viewport}
      />
    </div>
  );
};
