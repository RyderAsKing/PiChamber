import React from 'react';
import { ShimmerGlint } from '@/components/chat/ShimmerGlint';
import { isMotionPaused, subscribeMotionPaused } from '@/lib/motionPause';
import { subscribeToTicker } from '@/lib/ticker';

// A leaf with no app imports (no `@/lib/utils`): about a hundred files draw
// it, and their tests mock app modules around it.
const cn = (...classes: Array<string | false | undefined>) => classes.filter(Boolean).join(' ');

/* ─────────────────────────────────────────────────────────
 * The one "working" mark: the agent's pixel grid. Every place that shows
 * something in progress (a send, a save, a load, a running sub-agent) draws
 * this instead of a spinner, so work reads as one signal across the app.
 *
 * 3x3 chevron wavefront driving right; the 650ms cycle is shorter than the
 * sweep, so two fronts are always in flight. The cells step by hand, not in a
 * browser CSS animation: one shared 90ms interval (the `CHEVRON_DELAYS_MS`
 * beat) advances a module-level clock that every mounted mark reads through
 * `useSyncExternalStore`, and each cell's opacity is sampled from the same
 * `pixel-on` curve (0.15 dim, 1 bright, `ease-in-out` per half). One timer for
 * the whole page, started with the first mark and cleared with the last, so
 * the grid costs a handful of opacity writes a second instead of a 60 fps
 * compositor animation for the life of a long turn. While `isMotionPaused()`
 * is true (the `pauseAnimationsWhenUnfocused` setting while the window is in
 * the background) the interval stops and the clock beats once a second on the
 * shared 1000 ms ticker instead, the channel live duration counters use; CSS
 * holds the cells still while paused. Reduced motion freezes the grid outright
 * (`.pixel-loader-cell` in index.css).
 *
 * `className` sizes the box the grid sits in (pass the icon size it
 * replaces, such as `size-4`), so swapping it for an icon never moves
 * layout. `size` picks the grid: `sm` (11px) for 12-14px spots, `md` (15px)
 * for 16px and up. The colour is the text colour. In a line of text it centres
 * itself: the grid has no baseline of its own and would hang below the words.
 * ───────────────────────────────────────────────────────── */

const CHEVRON_DELAYS_MS: ReadonlyArray<number> = Array.from({ length: 9 }, (_, i) => {
  const r = Math.floor(i / 3);
  const c = i % 3;
  return (c + Math.abs(r - 1)) * 90;
});

const GRID_CYCLE_MS = 650;

/** One step of the wavefront: the smallest stagger between cells. */
const STEP_MS = Math.min(...CHEVRON_DELAYS_MS.filter((delay) => delay > 0));

/** Paused cadence: one step a second, on the shared ticker the counters read. */
const PAUSED_STEP_MS = 1000;

const DIM_OPACITY = 0.15;
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

const prefersReducedMotion = (): boolean =>
  typeof window !== 'undefined' && window.matchMedia?.(REDUCED_MOTION_QUERY).matches === true;

/* One clock for every mounted mark: the timer runs while something is
   listening, and each beat moves every subscribed mark on by one step. */
let tick = 0;
const subscribers = new Set<() => void>();
let stopClock: (() => void) | null = null;
let stopListeningForPause: (() => void) | null = null;

const advance = () => {
  if (prefersReducedMotion()) return;
  tick += 1;
  for (const notify of [...subscribers]) notify();
};

/** Runs the 90 ms interval, or while paused the shared one-second ticker. */
const startClock = () => {
  stopClock?.();
  if (isMotionPaused()) {
    // The ticker's immediate baseline call is a starting point, not a beat.
    let baseline = true;
    stopClock = subscribeToTicker(PAUSED_STEP_MS, () => {
      if (baseline) {
        baseline = false;
        return;
      }
      advance();
    });
    return;
  }
  const timer = setInterval(advance, STEP_MS);
  stopClock = () => clearInterval(timer);
};

const subscribe = (notify: () => void): (() => void) => {
  subscribers.add(notify);
  if (subscribers.size === 1) {
    startClock();
    stopListeningForPause = subscribeMotionPaused(startClock);
  }
  return () => {
    subscribers.delete(notify);
    if (subscribers.size > 0) return;
    stopClock?.();
    stopClock = null;
    stopListeningForPause?.();
    stopListeningForPause = null;
  };
};

const currentTick = () => tick;
const serverTick = () => 0;

/** CSS `ease-in-out`, the timing function of the `pixel-on` keyframes. */
const easeInOut = (x: number): number => {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  // cubic-bezier(0.42, 0, 0.58, 1): x(t) and y(t), solved for t by bisection.
  const sampleX = (t: number) => 3 * (1 - t) ** 2 * t * 0.42 + 3 * (1 - t) * t ** 2 * 0.58 + t ** 3;
  const sampleY = (t: number) => 3 * (1 - t) * t ** 2 + t ** 3;
  let low = 0;
  let high = 1;
  for (let i = 0; i < 24; i += 1) {
    const mid = (low + high) / 2;
    if (sampleX(mid) < x) low = mid;
    else high = mid;
  }
  return sampleY((low + high) / 2);
};

/** A cell's opacity on the `pixel-on` curve: 0.15 at the ends, 1 halfway. */
const opacityAt = (step: number, delayMs: number): number => {
  const elapsed = step * STEP_MS - delayMs;
  const phase = ((elapsed % GRID_CYCLE_MS) + GRID_CYCLE_MS) % GRID_CYCLE_MS;
  const half = phase / (GRID_CYCLE_MS / 2);
  const level = half <= 1 ? easeInOut(half) : easeInOut(2 - half);
  return DIM_OPACITY + (1 - DIM_OPACITY) * level;
};

export interface WorkingMarkProps {
  size?: 'sm' | 'md';
  className?: string;
  /** Read out instead of hiding the mark, for a mark with no label beside it. */
  label?: string;
}

export const WorkingMark: React.FC<WorkingMarkProps> = ({ size = 'md', className, label }) => {
  const small = size === 'sm';
  const step = React.useSyncExternalStore(subscribe, currentTick, serverTick);
  return (
    <span
      className={cn('inline-flex shrink-0 items-center justify-center align-middle', className)}
      {...(label ? { role: 'status', 'aria-label': label } : { 'aria-hidden': true })}
      data-working-mark=""
    >
      <span
        className={small
          ? 'grid grid-cols-[repeat(3,3px)] gap-[1px]'
          : 'grid grid-cols-[repeat(3,4px)] gap-[1.5px]'}
      >
        {CHEVRON_DELAYS_MS.map((delay, index) => (
          <span
            key={index}
            className={cn('pixel-loader-cell rounded-full bg-current', small ? 'size-[3px]' : 'size-[4px]')}
            style={{ opacity: opacityAt(step, delay) }}
          />
        ))}
      </span>
    </span>
  );
};

/**
 * A status word for work in progress, drawn like the agent's own working
 * line: muted, with the `ShimmerGlint` sweep (transform only; reduced
 * motion keeps the static muted word).
 */
export const WorkingLabel: React.FC<{ text: string; className?: string }> = ({ text, className }) => (
  <span className={cn('oc-shimmer-host min-w-0 truncate', className)}>
    {text}
    <ShimmerGlint text={text} />
  </span>
);
