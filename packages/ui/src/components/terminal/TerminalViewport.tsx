import React from 'react';
import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';

import { Icon } from '@/components/icon/Icon';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { copyTextToClipboard } from '@/lib/clipboard';
import { isTerminalCopyKey, readClipboardText } from '@/lib/terminalClipboard';
import { getXtermTerminalOptions, type TerminalTheme } from '@/lib/terminalTheme';
import type { TerminalChunk } from '@/stores/useTerminalStore';
import { attachTouchGestures, setSoftKeyboard } from './touchGestures';

/** The page starts its 2 MB symbol font once a terminal needs it. Waits briefly, so that a cached one is measured. */
const loadSymbolFont = () => Promise.race([
  (window as { __pichamberEnsureNerdFonts?: () => Promise<void> }).__pichamberEnsureNerdFonts?.().catch(() => undefined),
  new Promise((resolve) => setTimeout(resolve, 2000)),
]);

/** Roughly how many cells will fit, so that the shell can start at the right size while xterm loads. */
const estimateSize = (container: HTMLElement, fontFamily: string, fontSize: number) => {
  const context = document.createElement('canvas').getContext('2d');
  if (!context || container.clientWidth < 24 || container.clientHeight < 24) return null;
  context.font = `${fontSize}px ${fontFamily}`;
  const { width, fontBoundingBoxAscent, fontBoundingBoxDescent } = context.measureText('M');
  const height = Math.ceil(fontBoundingBoxAscent + fontBoundingBoxDescent);
  if (!width || !height) return null;
  return {
    // The scrollbar takes 15 pixels.
    cols: Math.max(2, Math.floor((container.clientWidth - 15) / width)),
    rows: Math.max(1, Math.floor(container.clientHeight / height)),
  };
};

export type TerminalController = {
  focus: () => void;
  fit: () => void;
  getSelection: () => { text: string; startLine: number; endLine: number } | null;
};

type Props = {
  ref: React.Ref<TerminalController>;
  sessionKey: string;
  chunks: TerminalChunk[];
  onInput: (data: string) => void;
  onResize: (cols: number, rows: number) => void;
  theme: TerminalTheme;
  fontFamily: string;
  fontSize: number;
  enableTouchScroll: boolean;
  autoFocus: boolean;
  isVisible: boolean;
};

export function TerminalViewport({ ref, sessionKey, chunks, theme, fontFamily, fontSize, enableTouchScroll, autoFocus, isVisible, ...handlers }: Props) {
  const containerRef = React.useRef<HTMLDivElement>(null);
  const liveRef = React.useRef<{ terminal: Terminal; addon: FitAddon } | null>(null);
  const sizeRef = React.useRef('');
  const writtenRef = React.useRef<number | null>(null);
  const latest = React.useRef({ ...handlers, theme, fontFamily, fontSize, isVisible });
  latest.current = { ...handlers, theme, fontFamily, fontSize, isVisible };
  /** Set once it has been shown at its real size. */
  const [terminal, setTerminal] = React.useState<Terminal | null>(null);
  const [menu, setMenu] = React.useState({ open: false, canCopy: false });

  const fit = React.useCallback(() => {
    const container = containerRef.current;
    const live = liveRef.current;
    if (!container || !live || !latest.current.isVisible) return;
    if (container.clientWidth < 24 || container.clientHeight < 24) return;
    live.addon.fit();
    const { cols, rows } = live.terminal;
    if (sizeRef.current !== `${cols}x${rows}`) {
      sizeRef.current = `${cols}x${rows}`;
      latest.current.onResize(cols, rows);
    }
    setTerminal(live.terminal);
  }, []);

  React.useLayoutEffect(() => {
    const container = containerRef.current!;
    const estimate = estimateSize(container, latest.current.fontFamily, latest.current.fontSize);
    if (estimate) latest.current.onResize(estimate.cols, estimate.rows);

    let cancelled = false;
    let resizing: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      clearTimeout(resizing);
      resizing = setTimeout(fit, 80);
    });
    // The emulator loads with the first terminal, not with the app.
    void Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit'), loadSymbolFont()]).then(([xterm, { FitAddon }]) => {
      if (cancelled) return;
      const options = latest.current;
      const created = new xterm.Terminal({
        ...getXtermTerminalOptions(options.fontFamily, options.fontSize, options.theme),
        ...estimate,
      });
      const addon = new FitAddon();
      created.loadAddon(addon);
      created.open(container);
      created.onData((data) => latest.current.onInput(data));
      created.attachCustomKeyEventHandler((event) => {
        if (event.type !== 'keydown' || !isTerminalCopyKey(event)) return true;
        const text = created.getSelection();
        if (text.trim()) void copyTextToClipboard(text);
        return false;
      });
      liveRef.current = { terminal: created, addon };
      observer.observe(container);
      fit();
    });

    return () => {
      cancelled = true;
      observer.disconnect();
      clearTimeout(resizing);
      // Removing a focused field while an input method is composing locks up
      // Android's WebView, so it gives up focus first.
      const active = document.activeElement;
      if (active instanceof HTMLElement && container.contains(active)) {
        active.blur();
        setSoftKeyboard(false);
      }
      liveRef.current?.terminal.dispose();
      liveRef.current = null;
      sizeRef.current = '';
      writtenRef.current = null;
      setTerminal(null);
    };
  }, [fit]);

  React.useEffect(() => {
    if (!terminal) return;
    Object.assign(terminal.options, getXtermTerminalOptions(fontFamily, fontSize, theme));
    fit();
  }, [fit, fontFamily, fontSize, terminal, theme]);

  // Chunk ids only grow. When the last one written is gone, the server sent the
  // screen again: clear it with a full reset, which queues behind earlier output.
  React.useEffect(() => {
    if (!terminal) return;
    const written = writtenRef.current;
    let from = 0;
    if (written !== null) {
      from = chunks.length;
      while (from > 0 && chunks[from - 1].id > written) from -= 1;
      if (chunks[from - 1]?.id !== written) {
        terminal.write('\x1bc');
        from = 0;
      }
    }
    const output = chunks.slice(from).map((chunk) => (from === 0 ? chunk.replayData ?? chunk.data : chunk.data)).join('');
    if (output) terminal.write(output);
    writtenRef.current = chunks.at(-1)?.id ?? null;
  }, [chunks, terminal]);

  React.useEffect(() => {
    if (!autoFocus || !isVisible) return;
    const frame = requestAnimationFrame(() => terminal?.focus());
    return () => cancelAnimationFrame(frame);
  }, [autoFocus, isVisible, sessionKey, terminal]);

  React.useEffect(() => {
    if (enableTouchScroll && terminal) return attachTouchGestures(containerRef.current!, terminal);
  }, [enableTouchScroll, terminal]);

  React.useImperativeHandle(ref, () => ({
    focus: () => liveRef.current?.terminal.focus(),
    fit,
    getSelection: () => {
      const range = liveRef.current?.terminal.getSelectionPosition();
      const text = liveRef.current?.terminal.getSelection() ?? '';
      return range && text.trim() ? { text, startLine: range.start.y + 1, endLine: range.end.y + 1 } : null;
    },
  }), [fit]);

  const canCopy = () => Boolean(terminal?.getSelection().trim());
  const copy = () => {
    void copyTextToClipboard(terminal?.getSelection() ?? '');
    terminal?.focus();
  };
  const paste = async () => {
    terminal?.focus();
    const text = await readClipboardText();
    if (text && liveRef.current?.terminal === terminal) terminal?.paste(text);
  };
  const selectAll = () => {
    terminal?.focus();
    terminal?.selectAll();
  };

  return (
    <ContextMenu open={menu.open} onOpenChange={(open) => setMenu({ open, canCopy: canCopy() })}>
      <ContextMenuTrigger
        render={(
          <div
            ref={containerRef}
            data-terminal-owner="main"
            className="terminal-viewport-container h-full w-full touch-none overflow-hidden"
          />
        )}
      />
      <ContextMenuContent className="min-w-[180px]">
        <ContextMenuItem disabled={!menu.canCopy} onClick={copy}>
          <Icon name="file-copy" className="mr-2 h-4 w-4" /> Copy
        </ContextMenuItem>
        <ContextMenuItem onClick={() => void paste()}>
          <Icon name="clipboard" className="mr-2 h-4 w-4" /> Paste
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onClick={selectAll}>Select all</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
