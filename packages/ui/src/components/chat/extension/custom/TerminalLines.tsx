import * as React from 'react';

import { AnsiLink, AnsiText } from '@/components/chat/AnsiText';
import { toast } from '@/components/ui';
import { parseAnsiSegments, renderSegmentStyle, safeHyperlink } from '@/lib/pi/ansi';
import type { PiExtensionSurfaceLineCells } from '@/lib/pi/protocol';
import type { PiExtensionSurfaceState } from '@/lib/pi/reducers/customSurfaceReducers';
import { bracketedPaste, encodeTerminalKey } from '@/lib/pi/terminal-keys';
import { cn } from '@/lib/utils';
import { blockRunStyle, hasBlocks, isBlockRun, splitBlockRuns } from './blockGlyphs';
import { LINE_HEIGHT, MONO } from './surfaceDom';
import { MAX_SURFACE_INPUT_CHARS, claimSurfaceSize, sendSurfaceInput } from './surfaceTransport';
import { useSurfacePointer } from './useSurfacePointer';

/** Ten cells of the surface font, unseen, to measure the width of one by. */
export const CellProbe: React.FC<{ ref: React.Ref<HTMLSpanElement> }> = ({ ref }) => (
  <span ref={ref} aria-hidden className={cn('invisible absolute left-0 top-0', MONO)}>0000000000</span>
);

const graphemes = typeof Intl !== 'undefined' && 'Segmenter' in Intl
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;

/**
 * One terminal line on a fixed cell grid. Graphemes Pi counts as two cells
 * (emoji, CJK) get a 2ch box and zero-width ones none, so borders after them
 * stay aligned whatever width the font draws them at. Block elements
 * (`▀▄█`) fill their cells as in a terminal (`blockGlyphs.ts`).
 */
const CellLine: React.FC<{ line: string; cells: PiExtensionSurfaceLineCells | undefined }> = React.memo(({ line, cells }) => {
  if (line === '') return ' ';
  const grid = cells && graphemes ? cells : undefined;
  if (!grid && !hasBlocks(line)) return <AnsiText text={line} links />;
  let index = 0;
  return (
    <>
      {parseAnsiSegments(line).map((segment, segmentIndex) => {
        const style = renderSegmentStyle(segment);
        const href = safeHyperlink(segment.href);
        // One block element in one colour (each of pi-doom's cells): the
        // segment's own span draws the fill.
        if (!href && isBlockRun(segment.text)) {
          index += segment.text.length;
          return <span key={segmentIndex} style={blockRunStyle(segment.text, style, LINE_HEIGHT)}>{segment.text}</span>;
        }
        const parts: React.ReactNode[] = [];
        const pushText = (text: string) => {
          for (const run of splitBlockRuns(text)) {
            parts.push(run.block
              ? <span key={`block-${parts.length}`} style={blockRunStyle(run.text, style, LINE_HEIGHT)}>{run.text}</span>
              : run.text);
          }
        };
        if (!grid || !graphemes) {
          pushText(segment.text);
        } else {
          let run = '';
          for (const { segment: grapheme } of graphemes.segment(segment.text)) {
            const width = grid[index++] ?? 1;
            if (width === 1) {
              run += grapheme;
              continue;
            }
            if (run) pushText(run);
            run = '';
            parts.push(
              <span
                key={index}
                className="inline-block overflow-hidden text-center align-top"
                style={{ width: `${width}ch`, height: LINE_HEIGHT }}
              >
                {width === 0 ? null : grapheme}
              </span>,
            );
          }
          if (run) pushText(run);
        }
        if (href) return <AnsiLink key={segmentIndex} segment={segment} href={href}>{parts}</AnsiLink>;
        return (
          <span key={segmentIndex} style={style}>
            {parts}
          </span>
        );
      })}
    </>
  );
});
CellLine.displayName = 'CellLine';

/** A surface's lines, which take its keys and pointer. */
export const TerminalLines: React.FC<{
  sessionId: string;
  surface: PiExtensionSurfaceState;
  /** Leave swipes to the browser: the box around the lines scrolls. */
  nativeTouchScroll?: boolean;
  /** CSS zoom this surface is drawn at (`fitScale`), here or on an ancestor. */
  scale?: number;
  /** Apply `scale` on this element (inline); overlays zoom their whole box. */
  zoomSelf?: boolean;
}> = ({ sessionId, surface, nativeTouchScroll = false, scale = 1, zoomSelf = false }) => {
  const ref = React.useRef<HTMLDivElement | null>(null);
  const probe = React.useRef<HTMLSpanElement | null>(null);
  const frame = surface.frame;
  // A non-capturing overlay takes keys while it holds focus (it called
  // `handle.focus()`), as in Pi; otherwise it is view-only.
  const interactive = surface.capturing || surface.focused;
  const pointer = useSurfacePointer({
    ref,
    measureCell: () => (probe.current?.getBoundingClientRect().width ?? 0) / 10,
    columns: frame?.columns ?? 0,
    rows: frame?.lines.length ?? 0,
    lineHeight: LINE_HEIGHT * scale,
    nativeTouchScroll,
    send: (item) => sendSurfaceInput(sessionId, surface.surfaceId, [item]),
    onPress: () => {
      if (interactive) ref.current?.focus({ preventScroll: true });
    },
  });

  // The daemon moves key focus (open, close, a nested overlay); follow it.
  React.useEffect(() => {
    if (!surface.focused || !interactive || !ref.current) return;
    if (ref.current.contains(document.activeElement)) return;
    // Arrowing through a tab stack moves the daemon's focus; keep the tab.
    if (document.activeElement?.closest('[data-extension-tabs]')) return;
    ref.current.focus({ preventScroll: true });
  }, [surface.focused, interactive]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === 'c' && (window.getSelection()?.toString() ?? '') !== '') return;
    if (mod && event.key.toLowerCase() === 'v') return; // onPaste
    const data = encodeTerminalKey(event);
    if (data === null) return;
    event.preventDefault();
    event.stopPropagation();
    sendSurfaceInput(sessionId, surface.surfaceId, [data]);
  };

  const onPaste = (event: React.ClipboardEvent<HTMLDivElement>) => {
    const text = event.clipboardData.getData('text/plain');
    if (!text) return;
    event.preventDefault();
    const item = bracketedPaste(text);
    if (item.length > MAX_SURFACE_INPUT_CHARS) {
      toast.error('That paste is too long for the extension (64 KB at most).');
      return;
    }
    sendSurfaceInput(sessionId, surface.surfaceId, [item]);
  };

  return (
    <div
      ref={ref}
      data-extension-surface={surface.surfaceId}
      data-has-keys={surface.focused || undefined}
      role="application"
      aria-label={`Extension: ${surface.title}`}
      tabIndex={interactive ? 0 : -1}
      onKeyDown={interactive ? onKeyDown : undefined}
      onPaste={interactive ? onPaste : undefined}
      onPointerDown={(event) => {
        // A tap or click makes this device's width the one the extension draws at.
        claimSurfaceSize(sessionId);
        pointer.onPointerDown(event);
      }}
      onPointerMove={pointer.onPointerMove}
      onPointerUp={pointer.onPointerUp}
      onPointerCancel={pointer.onPointerCancel}
      onMouseDown={pointer.onMouseDown}
      style={{ touchAction: pointer.touchAction, ...(zoomSelf && scale !== 1 ? { zoom: scale } : {}) }}
      className={cn('relative whitespace-pre text-[color:var(--term-foreground,var(--foreground))] outline-none', MONO)}
    >
      <CellProbe ref={probe} />
      {(frame?.lines ?? []).map((line, index) => (
        <div key={index} style={{ height: LINE_HEIGHT }}>
          <CellLine line={line} cells={frame?.cells[index]} />
        </div>
      ))}
      {frame?.cursor && surface.focused ? (
        <span
          aria-hidden
          className="pointer-events-none absolute bg-[var(--term-foreground,var(--foreground))] opacity-70"
          style={{
            left: `${frame.cursor.col}ch`,
            top: frame.cursor.row * LINE_HEIGHT + 1,
            width: '1ch',
            height: LINE_HEIGHT - 2,
          }}
        />
      ) : null}
    </div>
  );
};
