import React from 'react';
import type { Part } from '@/lib/chat/types';

import { Icon } from '@/components/icon/Icon';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { cn } from '@/lib/utils';
import { getMessagePreview } from '../lib/messagePreview';

type PromptNavigatorRailProps = {
  turnIds: string[];
  previewsByTurnId: Map<string, Part[]>;
  activeTurnId: string | null;
  onSelectTurn: (turnId: string) => void;
  canLoadEarlier: boolean;
  isLoadingOlder: boolean;
  onLoadEarlier: () => void;
};

type Prompt = { turnId: string; preview: string };

const PREVIEW_MAX_CHARS = 160;
/** The whole gutter takes the pointer, whose height picks the nearest tick. */
const GUTTER_WIDTH_PX = 28;
/** Used when the message column runs under the gutter, so clicks on the bubbles' right edge still land. */
const GUTTER_NARROW_WIDTH_PX = 12;
const GUTTER_RIGHT_PX = 6;
const COLUMN_GAP_PX = 8;
/** At most this many ticks show; resting on either end moves the window along. */
const MAX_VISIBLE_TICKS = 30;
const TICK_PITCH_PX = 12;
const EDGE_ZONE_PX = 18;
const EDGE_STEP_MS = 80;
/** Rows and ticks drawn past the visible window, so they slide in instead of popping up. */
const OVERSCAN = 4;
const ROW_HEIGHT_PX = 54;
const ROW_INSET_PX = 4;
const PANEL_MAX_ROWS = 8;
/** Rows kept in view above and below the highlighted one. */
const PANEL_MARGIN_ROWS = 2;
/** Time for the pointer to cross from the gutter into the panel. */
const HIDE_DELAY_MS = 160;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** The highlighted tick is longest and its neighbours taper off. */
const tickWidth = (distance: number, active: boolean) => {
  const base = active ? 14 : 10;
  return Math.round(base + (20 - base) * ([1, 0.6, 0.35, 0.15][distance] ?? 0));
};

/** Fades the ends that have more behind them. */
const fadeMask = (above: boolean, below: boolean, percent: number): React.CSSProperties => {
  if (!above && !below) return {};
  const maskImage = `linear-gradient(to bottom, ${above ? `transparent, black ${percent}%` : 'black'}, ${below ? `black ${100 - percent}%, transparent` : 'black'})`;
  return { maskImage, WebkitMaskImage: maskImage };
};

/** Sits the rail just outside the message column, or on the pane's edge when there is no room. */
function useRailPosition(navRef: React.RefObject<HTMLElement | null>, promptCount: number) {
  const [right, setRight] = React.useState(GUTTER_RIGHT_PX);
  const [narrow, setNarrow] = React.useState(false);

  React.useEffect(() => {
    const container = navRef.current?.parentElement;
    if (!container) return;
    // Asked for again each time: the first column can be a loading row that goes away.
    const findColumn = () => container.querySelector('.chat-message-column');
    const measure = () => {
      const column = findColumn();
      const space = column
        ? container.getBoundingClientRect().right - column.getBoundingClientRect().right
        : GUTTER_RIGHT_PX + GUTTER_WIDTH_PX;
      setRight(Math.max(GUTTER_RIGHT_PX, space - COLUMN_GAP_PX - GUTTER_WIDTH_PX));
      setNarrow(space < GUTTER_RIGHT_PX + GUTTER_WIDTH_PX);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    const column = findColumn();
    if (column) observer.observe(column);
    return () => observer.disconnect();
  }, [navRef, promptCount]);

  return { right, narrow };
}

/**
 * A mark per prompt beside the messages. Pointing at it lists the prompts
 * around the pointer; a click goes to one. It is a pointer shortcut and hidden
 * from assistive technology, which has the Timeline dialog.
 */
export function PromptNavigatorRail({
  turnIds,
  previewsByTurnId,
  activeTurnId,
  onSelectTurn,
  canLoadEarlier,
  isLoadingOlder,
  onLoadEarlier,
}: PromptNavigatorRailProps) {
  const navRef = React.useRef<HTMLElement>(null);
  const { right, narrow } = useRailPosition(navRef, turnIds.length);
  const [highlighted, setHighlighted] = React.useState<number | null>(null);
  const [windowStart, setWindowStart] = React.useState(0);
  /** Which end the pointer rests on. */
  const [edge, setEdge] = React.useState<-1 | 0 | 1>(0);

  const prompts = React.useMemo<Prompt[]>(() => turnIds.map((turnId) => ({
    turnId,
    preview: getMessagePreview(previewsByTurnId.get(turnId) ?? [], PREVIEW_MAX_CHARS).trim() || '[No text content]',
  })), [previewsByTurnId, turnIds]);

  const total = prompts.length;
  const count = Math.min(total, MAX_VISIBLE_TICKS);
  const maxStart = total - count;
  const start = clamp(windowStart, 0, maxStart);
  const activeIndex = activeTurnId ? turnIds.indexOf(activeTurnId) : -1;

  // Earlier prompts loaded at the front shift every index: keep the view on the same ones.
  const firstRef = React.useRef({ turnId: turnIds[0], total });
  React.useLayoutEffect(() => {
    const before = firstRef.current;
    const added = total - before.total;
    if (added > 0 && before.total > 0 && turnIds[0] !== before.turnId) {
      setWindowStart((value) => value + added);
      setHighlighted((index) => (index === null ? null : index + added));
    }
    firstRef.current = { turnId: turnIds[0], total };
  }, [total, turnIds]);

  // Left alone, the rail keeps the prompt being read in its middle.
  React.useEffect(() => {
    if (highlighted !== null) return;
    setWindowStart(clamp((activeIndex >= 0 ? activeIndex : total - 1) - Math.floor(count / 2), 0, maxStart));
  }, [activeIndex, count, highlighted, maxStart, total]);

  React.useEffect(() => {
    if (edge === 0) return;
    const next = clamp(start + edge, 0, maxStart);
    if (next === start) return;
    const timer = window.setTimeout(() => {
      setWindowStart(next);
      setHighlighted((index) => (index === null ? null : index + edge));
    }, EDGE_STEP_MS);
    return () => window.clearTimeout(timer);
  }, [edge, maxStart, start]);

  const hideTimer = React.useRef<number | undefined>(undefined);
  const keepOpen = React.useCallback(() => window.clearTimeout(hideTimer.current), []);
  const hideSoon = React.useCallback(() => {
    keepOpen();
    hideTimer.current = window.setTimeout(() => setHighlighted(null), HIDE_DELAY_MS);
  }, [keepOpen]);
  React.useEffect(() => keepOpen, [keepOpen]);

  /** Highlights a prompt from the list, moving the ticks along when it is out of their window. */
  const highlight = React.useCallback((index: number) => {
    keepOpen();
    setHighlighted(index);
    setWindowStart((value) => clamp(value, index - MAX_VISIBLE_TICKS + 1, index));
  }, [keepOpen]);

  const select = (index: number) => {
    const prompt = prompts[index];
    if (!prompt) return;
    onSelectTurn(prompt.turnId);
    setEdge(0);
    setHighlighted(null);
  };

  const pointerIndex = (event: React.MouseEvent<HTMLDivElement>) => {
    const top = event.currentTarget.getBoundingClientRect().top;
    return start + clamp(Math.floor((event.clientY - top) / TICK_PITCH_PX), 0, count - 1);
  };

  const handlePointerMove = (event: React.MouseEvent<HTMLDivElement>) => {
    keepOpen();
    setHighlighted(pointerIndex(event));
    const bounds = event.currentTarget.getBoundingClientRect();
    const y = event.clientY - bounds.top;
    setEdge(y <= EDGE_ZONE_PX ? -1 : y >= bounds.height - EDGE_ZONE_PX ? 1 : 0);
  };

  if (total === 0) return null;

  const firstTick = Math.max(0, start - OVERSCAN);

  return (
    <nav
      ref={navRef}
      aria-label="Prompt navigation"
      className="pointer-events-none absolute top-1/2 z-20 -translate-y-1/2"
      style={{ right }}
    >
      <div className="pointer-events-auto flex flex-col items-end">
        {canLoadEarlier ? (
          <button
            type="button"
            tabIndex={-1}
            className={cn(
              // Centers the icon over the ticks.
              '-mr-px mb-1.5 flex size-5 shrink-0 items-center justify-center rounded-full',
              'text-[var(--surface-mutedForeground)] transition-colors',
              'hover:bg-[var(--interactive-hover)]/60 hover:text-[var(--surface-foreground)]',
              isLoadingOlder && 'cursor-wait opacity-70',
            )}
            aria-label="Load more prompts"
            title="Load more prompts"
            disabled={isLoadingOlder}
            onClick={onLoadEarlier}
          >
            {isLoadingOlder ? <WorkingMark size="sm" className="size-3.5" /> : <Icon name="arrow-up-s" className="size-3.5" />}
          </button>
        ) : null}
        <div className="relative" aria-hidden="true">
          <div
            className="relative cursor-pointer overflow-hidden"
            style={{
              width: narrow ? GUTTER_NARROW_WIDTH_PX : GUTTER_WIDTH_PX,
              height: count * TICK_PITCH_PX,
              ...fadeMask(start > 0, start < maxStart, 14),
            }}
            onMouseMove={handlePointerMove}
            onMouseLeave={() => {
              setEdge(0);
              hideSoon();
            }}
            onClick={(event) => select(pointerIndex(event))}
            data-prompt-rail="true"
          >
            <div
              // A new strip after earlier prompts load, so the shift is not animated.
              key={turnIds[0]}
              className="absolute inset-x-0 top-0 transition-transform duration-300 ease-out"
              style={{ transform: `translateY(-${start * TICK_PITCH_PX}px)` }}
            >
              {prompts.slice(firstTick, start + count + OVERSCAN).map(({ turnId }, slot) => {
                const index = firstTick + slot;
                const active = index === activeIndex;
                return (
                  <span
                    key={turnId}
                    className={cn(
                      'absolute right-1 block h-0.5 rounded-full transition-all duration-200 ease-out',
                      active
                        ? 'bg-[var(--surface-foreground)]'
                        : index === highlighted ? 'bg-[var(--surface-foreground)]/80' : 'bg-[var(--surface-foreground)]/30',
                    )}
                    style={{
                      top: index * TICK_PITCH_PX + (TICK_PITCH_PX - 2) / 2,
                      width: tickWidth(highlighted === null ? Infinity : Math.abs(index - highlighted), active),
                    }}
                  />
                );
              })}
            </div>
          </div>
          {highlighted !== null && prompts[highlighted] ? (
            <PromptPanel
              prompts={prompts}
              activeIndex={activeIndex}
              highlighted={highlighted}
              onHighlight={highlight}
              onSelect={select}
              onEnter={keepOpen}
              onLeave={hideSoon}
            />
          ) : null}
        </div>
      </div>
    </nav>
  );
}

/** The prompts around the highlighted one. The list only moves once the highlight nears an end. */
function PromptPanel({ prompts, activeIndex, highlighted, onHighlight, onSelect, onEnter, onLeave }: {
  prompts: Prompt[];
  activeIndex: number;
  highlighted: number;
  onHighlight: (index: number) => void;
  onSelect: (index: number) => void;
  onEnter: () => void;
  onLeave: () => void;
}) {
  const panelRef = React.useRef<HTMLDivElement>(null);
  const offsetRef = React.useRef<number | null>(null);
  const total = prompts.length;
  const rows = Math.min(total, PANEL_MAX_ROWS);
  const height = rows * ROW_HEIGHT_PX;
  const maxOffset = total * ROW_HEIGHT_PX - height;
  const centered = highlighted * ROW_HEIGHT_PX - (height - ROW_HEIGHT_PX) / 2;
  const offset = clamp(
    clamp(
      offsetRef.current ?? centered,
      (highlighted + 1 + PANEL_MARGIN_ROWS) * ROW_HEIGHT_PX - height,
      (highlighted - PANEL_MARGIN_ROWS) * ROW_HEIGHT_PX,
    ),
    0,
    maxOffset,
  );
  offsetRef.current = offset;
  const firstRow = Math.max(0, Math.floor(offset / ROW_HEIGHT_PX) - OVERSCAN);

  // The wheel moves the highlight instead of the chat behind, which only a non-passive listener can stop.
  const step = React.useRef<(rows: number) => void>(() => {});
  step.current = (by) => onHighlight(clamp(highlighted + by, 0, total - 1));
  React.useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    let remainder = 0;
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
      remainder += event.deltaY;
      const by = Math.trunc(remainder / ROW_HEIGHT_PX);
      remainder -= by * ROW_HEIGHT_PX;
      if (by !== 0) step.current(by);
    };
    panel.addEventListener('wheel', handleWheel, { passive: false });
    return () => panel.removeEventListener('wheel', handleWheel);
  }, []);

  return (
    <div
      ref={panelRef}
      className={cn(
        'absolute right-full top-1/2 z-30 mr-3 -translate-y-1/2',
        'w-[min(20rem,calc(100vw-6rem))] overflow-hidden rounded-xl',
        'border border-[var(--interactive-border)]/60 bg-[var(--surface-elevated)] py-1 shadow-md',
      )}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
    >
      <div className="relative overflow-hidden" style={{ height, ...fadeMask(offset > 0, offset < maxOffset, 10) }}>
        <div
          className="absolute inset-x-0 top-0 transition-transform duration-200 ease-out"
          style={{ height: total * ROW_HEIGHT_PX, transform: `translateY(-${offset}px)` }}
        >
          {prompts.slice(firstRow, firstRow + rows + 2 * OVERSCAN).map(({ turnId, preview }, slot) => {
            const index = firstRow + slot;
            const active = index === activeIndex;
            return (
              <div
                key={turnId}
                title={active ? 'Current prompt' : undefined}
                className="absolute inset-x-0 cursor-pointer px-1.5"
                style={{ top: index * ROW_HEIGHT_PX + ROW_INSET_PX, height: ROW_HEIGHT_PX - ROW_INSET_PX * 2 }}
                onMouseMove={index === highlighted ? undefined : () => onHighlight(index)}
                onClick={() => onSelect(index)}
              >
                <div
                  className={cn(
                    'flex h-full items-center rounded-lg border px-2 transition-colors',
                    active
                      ? 'border-transparent bg-[var(--interactive-selection)] text-[var(--interactive-selectionForeground)]'
                      : index === highlighted
                        ? 'border-[var(--interactive-border)]/60 bg-[var(--interactive-hover)] text-[var(--surface-mutedForeground)]'
                        : 'border-[var(--interactive-border)]/40 text-[var(--surface-mutedForeground)]',
                  )}
                >
                  <span className="min-w-0 flex-1 line-clamp-2 typography-meta [overflow-wrap:anywhere]">{preview}</span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
