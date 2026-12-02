import React from 'react';
import { cn } from '@/lib/utils';
import { ShimmerGlint } from './ShimmerGlint';
import { WorkingMark } from '@/components/ui/WorkingMark';

/* ─────────────────────────────────────────────────────────
 * Pixel-grid loader for long-running work: `WorkingMark`
 * (the app's one working mark).
 *
 * Paired with a shimmering label and a live elapsed timer
 * in mono tabular figures when text is present. Sidebar rows
 * pass text={null} so they render the compact grid only with
 * no timer or re-renders. Reduced motion freezes the grid and label to
 * their static dim state; the timer still ticks.
 *
 * The label shimmer is `ShimmerGlint` (transform-only, see
 * theme-system animation contract), bounded to the single
 * main-chat status line; sidebar indicators render grid-only
 * with no shimmer.
 * ───────────────────────────────────────────────────────── */

function useElapsed(enabled: boolean, startedAt?: number | null): string | null {
  const [tick, setTick] = React.useState(0);
  // Pinned origin: the authoritative turn start when provided, so remounts
  // (and background-throttled intervals) never reset or undercount — the
  // same contract as the tool-call timers. Falls back to mount time, which
  // preserves every existing caller that omits `startedAt`.
  const [mountAt] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (!enabled || startedAt === null) return;
    const t = setInterval(() => setTick((d) => d + 1), 100);
    return () => clearInterval(t);
  }, [enabled, startedAt]);
  void tick;
  // `null` means the caller has a live turn but has not received its
  // authoritative start yet. Do not display a made-up zero while that
  // bootstrap finishes. `undefined` remains the legacy mount-relative mode for
  // callers that do not have session timing at all.
  if (!enabled || startedAt === null) return null;
  const origin = startedAt ?? mountAt;
  const total = Math.max(0, (Date.now() - origin) / 1000);
  if (total < 60) return `${total.toFixed(1)}s`;
  return `${Math.floor(total / 60)}m ${(total % 60).toFixed(1)}s`;
}

export interface AgentThinkingLoaderProps {
  text?: string | null;
  className?: string;
  variant?: 'inline' | 'badge' | 'full';
  /** Deprecated: old braille-frame selector, ignored by the pixel-grid loader. */
  animationType?: 'spinner' | 'wave' | 'matrix';
  /** Deprecated: old frame interval, ignored (grid runs on CSS, timer on 100ms). */
  speedMs?: number;
  showText?: boolean;
  /** Show the live elapsed timer next to the label. Defaults to true when text is shown. */
  showElapsed?: boolean;
  /** Animate the label when a live phase replaces it. */
  animateText?: boolean;
  /**
   * Authoritative turn start (unix ms, local clock — see
   * `useSessionActivityStartedAt`). Pins the elapsed counter so remounts
   * continue it instead of restarting. `null` hides elapsed time until the
   * caller has an authoritative start; omitted callers keep mount-relative
   * timing exactly as before.
   */
  startedAt?: number | null;
}

export const AgentThinkingLoader: React.FC<AgentThinkingLoaderProps> = ({
  text = 'Thinking',
  className,
  variant = 'inline',
  showText = true,
  showElapsed = true,
  animateText = false,
  startedAt,
}) => {
  const hasText = showText && text != null && text !== '';
  const elapsed = useElapsed(hasText && showElapsed, startedAt);
  // Grid-only usages (sidebar rows) render compact so the 3x3 fits dense row
  // chrome; labeled usages (main chat) keep the full-size grid.

  const labelEl = hasText ? (
    <span
      key={animateText ? text : undefined}
      className={cn(
        'pixel-loader-label min-w-0 truncate whitespace-nowrap typography-markdown font-medium',
        animateText && 'agent-thinking-label-enter',
      )}
    >
      {text}
      <ShimmerGlint text={text} />
    </span>
  ) : null;
  const elapsedEl =
    hasText && showElapsed && elapsed !== null ? (
      <span className="shrink-0 whitespace-nowrap font-mono typography-code text-muted-foreground tabular-nums">{elapsed}</span>
    ) : null;

  if (variant === 'badge') {
    return (
      <span
        className={cn(
          'inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-normal',
          'bg-primary/10 text-primary border border-primary/20',
          'transition-opacity duration-300',
          className,
        )}
        role="status"
        aria-live="polite"
      >
        <WorkingMark size={hasText ? 'md' : 'sm'} />
        {labelEl}
        {elapsedEl}
      </span>
    );
  }

  if (variant === 'full') {
    return (
      <div
        className={cn(
          'flex items-center gap-2.5 rounded-lg border border-primary/25 bg-primary/5 px-3 py-1.5 text-sm text-foreground',
          className,
        )}
        role="status"
        aria-live="polite"
      >
        <WorkingMark size={hasText ? 'md' : 'sm'} />
        {labelEl}
        {elapsedEl}
      </div>
    );
  }

  return (
    <span
      className={cn('inline-flex min-w-0 items-center gap-2.5', className)}
      role="status"
      aria-live="polite"
    >
      <WorkingMark size={hasText ? 'md' : 'sm'} />
      {labelEl}
      {elapsedEl}
    </span>
  );
};
