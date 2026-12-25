import React from 'react';
import { createPortal } from 'react-dom';
import { MobileSurfaceHeader } from '@/apps/MobileSurfaceHeader';
import { Icon } from '@/components/icon/Icon';
import type { TerminalController } from '@/components/terminal/TerminalViewport';
import { Button } from '@/components/ui/button';
import { useThemeSystem } from '@/contexts/useThemeSystem';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useFontPreferences } from '@/hooks/useFontPreferences';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { useDeviceInfo } from '@/lib/device';
import { CODE_FONT_OPTION_MAP, DEFAULT_MONO_FONT } from '@/lib/fontOptions';
import { convertThemeToXterm } from '@/lib/terminalTheme';
import { useUIStore } from '@/stores/useUIStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { TerminalQuickKeys } from './terminal/TerminalQuickKeys';
import { TerminalSandboxNote } from './terminal/TerminalSandboxNote';
import { TerminalTabDropdown } from './terminal/TerminalTabDropdown';
import { TerminalTabPane } from './terminal/TerminalTabPane';
import { useQuickKeys } from './terminal/useQuickKeys';
import { useShells } from './terminal/useShells';

type TerminalViewProps = {
  visible: boolean;
  /** Where the tab controls go when the host has a header of its own. */
  terminalHeaderSlot?: HTMLDivElement | null;
};

const monoFontStack = (font: string): string => (
  getComputedStyle(document.documentElement).getPropertyValue('--font-family-mono').trim()
  || (CODE_FONT_OPTION_MAP[font as keyof typeof CODE_FONT_OPTION_MAP] ?? CODE_FONT_OPTION_MAP[DEFAULT_MONO_FONT]).stack
);

/** The shells of the open session's folder. */
export const TerminalView = ({ visible, terminalHeaderSlot }: TerminalViewProps) => {
  const { runtime } = useRuntimeAPIs();
  const { currentTheme } = useThemeSystem();
  const theme = React.useMemo(() => convertThemeToXterm(currentTheme), [currentTheme]);
  const { monoFont } = useFontPreferences();
  const fontFamily = React.useMemo(() => monoFontStack(monoFont), [monoFont]);
  const fontSize = useUIStore((state) => state.terminalFontSize);
  const { isMobile, isTablet, hasTouchOnlyPointer } = useDeviceInfo();
  const isTouch = isMobile || isTablet;
  // A touch keyboard opens on a tap, never by itself.
  const takesFocus = !((isTouch || hasTouchOnlyPointer) && runtime.platform === 'web');
  const showQuickKeysOnDesktop = useUIStore((state) => state.showTerminalQuickKeysOnDesktop);
  const showQuickKeys = isTouch || showQuickKeysOnDesktop;

  const hasSession = useSessionUIStore((state) => state.currentSessionId !== null || state.newSessionDraft?.open === true);
  const directory = useEffectiveDirectory() ?? null;
  // No shell starts before the terminal is first looked at.
  const [wasShown, setWasShown] = React.useState(visible);
  if (visible && !wasShown) setWasShown(true);

  const controller = React.useRef<TerminalController | null>(null);
  const focus = React.useCallback(() => {
    if (takesFocus && document.hasFocus()) controller.current?.focus();
  }, [takesFocus]);
  const shells = useShells({ directory, isOpen: wasShown && hasSession, onReady: focus });
  const { activeTab, trouble } = shells;
  const activeTabId = activeTab?.id;
  const sessionId = activeTab?.terminalSessionId;
  const quickKeys = useQuickKeys({ enabled: showQuickKeys && Boolean(sessionId), send: shells.send, focus });

  // Measured again while the panel around it opens.
  React.useEffect(() => {
    if (!visible || !takesFocus) return;
    const fit = () => controller.current?.fit();
    const frame = requestAnimationFrame(() => {
      fit();
      focus();
    });
    const timers = [220, 400].map((delay) => setTimeout(fit, delay));
    return () => {
      cancelAnimationFrame(frame);
      timers.forEach(clearTimeout);
    };
  }, [activeTabId, focus, sessionId, takesFocus, visible]);
  React.useEffect(() => {
    if (!visible || takesFocus) return;
    let frame = 0;
    const fit = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => controller.current?.fit());
    };
    window.addEventListener('oc:keyboard-settled', fit);
    return () => {
      window.removeEventListener('oc:keyboard-settled', fit);
      cancelAnimationFrame(frame);
    };
  }, [takesFocus, visible]);

  if (!hasSession || !directory) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-center text-sm text-muted-foreground">
        {hasSession ? 'No working directory available for this session.' : 'Select a session to open the terminal.'}
      </div>
    );
  }

  const tabPicker = (
    <TerminalTabDropdown
      tabs={shells.tabs}
      activeTab={activeTab}
      onSelect={shells.selectTab}
      onClose={(tab) => void shells.closeTab(tab)}
      onCreate={shells.addTab}
    />
  );
  const iconButton = isTouch
    ? { type: 'button', variant: 'ghost', size: 'icon' } as const
    : { type: 'button', variant: 'ghost', size: 'xs', className: 'h-8 w-8 shrink-0 p-0' } as const;
  const previewUrl = activeTab?.previewUrl;
  const actions = (
    <>
      <Button {...iconButton} onClick={shells.addTab} title="New tab" aria-label="New tab">
        <Icon name="add" className="size-4" />
      </Button>
      <Button {...iconButton} onClick={() => void shells.restart()} disabled={shells.isRestarting} title="Restart terminal" aria-label="Restart terminal">
        <Icon name="restart" className="size-4" />
      </Button>
      {previewUrl ? (
        <Button
          type="button"
          size={isTouch ? 'sm' : 'xs'}
          variant="outline"
          className="shrink-0 gap-1 px-2"
          onClick={() => useUIStore.getState().openContextPreview(directory, previewUrl)}
          title="Open preview pane"
        >
          <Icon name="global" className="size-3.5 shrink-0" />
          Preview
        </Button>
      ) : null}
    </>
  );
  const header = (
    <>
      <div className="min-w-0 flex-1">{tabPicker}</div>
      {actions}
    </>
  );
  const keys = showQuickKeys ? (
    <TerminalQuickKeys
      isTouch={isTouch}
      modifier={quickKeys.modifier}
      disabled={!shells.canType}
      onKey={quickKeys.pressKey}
      onModifier={quickKeys.toggleModifier}
    />
  ) : null;

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background">
      {terminalHeaderSlot
        ? createPortal(<div className="flex min-w-0 flex-1 items-center gap-1.5">{header}</div>, terminalHeaderSlot)
        : isTouch
          ? <MobileSurfaceHeader leading={<div className="-ml-2 min-w-0 flex-1">{tabPicker}</div>} actions={actions} />
          : <div className="app-region-no-drag flex shrink-0 items-center gap-2 px-4 py-2 text-xs">{header}</div>}
      {keys && !isTouch ? <div className="app-region-no-drag flex shrink-0 flex-wrap items-center gap-1 px-4 pb-2 pt-1 text-xs">{keys}</div> : null}

      <TerminalSandboxNote directory={directory} />
      <div className="relative flex-1 overflow-hidden" style={{ backgroundColor: theme.background }}>
        <div className="box-border h-full w-full pb-4 pl-4 pr-1.5 pt-3">
          {wasShown ? shells.tabs.map((tab) => (
            <TerminalTabPane
              key={`${directory}::${tab.id}`}
              directory={directory}
              tab={tab}
              isActive={tab === activeTab}
              isVisible={visible}
              theme={theme}
              fontFamily={fontFamily}
              fontSize={fontSize}
              enableTouchScroll={!takesFocus}
              onInput={quickKeys.type}
              onResize={shells.resize}
              controllerRef={controller}
            />
          )) : null}
        </div>
        {trouble?.message ? (
          <div className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 border-t border-[var(--status-error-border)] bg-[var(--status-error-background)] px-3 py-2 text-xs text-foreground">
            <span>{trouble.message}</span>
            {trouble.isLost && isTouch ? (
              <Button type="button" size="xs" variant="secondary" onClick={() => void shells.restart()} disabled={shells.isRestarting}>
                Start a new shell
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {keys && isTouch ? (
        <div
          className="shrink-0 overflow-x-auto border-t border-border/40 bg-[var(--surface-background)] px-2 pt-1.5 pb-[max(0.375rem,calc(var(--oc-app-bottom-safe,0px)-var(--oc-keyboard-inset,0px)))] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          data-no-drawer-swipe="true"
        >
          <div className="flex min-w-max items-center gap-1.5">{keys}</div>
        </div>
      ) : null}
    </div>
  );
};
