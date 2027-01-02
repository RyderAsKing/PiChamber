import React from 'react';
import { useDurationTickerNow } from '@/hooks/useDurationTicker';
import { useMotionPaused } from '@/hooks/useMotionPaused';
import { cn } from '@/lib/utils';
import { ShimmerGlint } from './ShimmerGlint';
import { WorkingMark } from '@/components/ui/WorkingMark';

/** The one line that says Pi is working: the working mark, what it is doing, and for how long. */

function useElapsed(enabled: boolean, startedAt?: number | null): string | null {
  const paused = useMotionPaused();
  // Pinned origin: the authoritative turn start when provided, so remounts
  // (and background-throttled intervals) never reset or undercount — the
  // same contract as the tool-call timers. Falls back to mount time, which
  // preserves every existing caller that omits `startedAt`.
  const [mountAt] = React.useState(() => Date.now());
  const active = enabled && startedAt !== null;
  const now = useDurationTickerNow(active, paused ? 1000 : 100);
  // `null` means the caller has a live turn but has not received its
  // authoritative start yet. Do not display a made-up zero while that
  // bootstrap finishes. `undefined` remains the legacy mount-relative mode for
  // callers that do not have session timing at all.
  if (!active) return null;
  const origin = startedAt ?? mountAt;
  const total = Math.max(0, (now - origin) / 1000);
  if (paused) {
    const seconds = Math.floor(total);
    if (seconds < 60) return `${seconds}s`;
    return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  }
  if (total < 60) return `${total.toFixed(1)}s`;
  return `${Math.floor(total / 60)}m ${(total % 60).toFixed(1)}s`;
}

interface AgentThinkingLoaderProps {
  text: string;
  className?: string;
  /** Show the live elapsed timer next to the label. */
  showElapsed?: boolean;
  /** Animate the label when a live phase replaces it. */
  animateText?: boolean;
  /** When Pi started (unix ms); null hides the timer until that is known. */
  startedAt?: number | null;
}

export const AgentThinkingLoader: React.FC<AgentThinkingLoaderProps> = ({
  text,
  className,
  showElapsed = true,
  animateText = false,
  startedAt,
}) => {
  const elapsed = useElapsed(showElapsed, startedAt);
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-2.5', className)} role="status" aria-live="polite">
      <WorkingMark size="md" />
      <span
        key={animateText ? text : undefined}
        className={cn(
          'pixel-loader-label min-w-0 truncate whitespace-nowrap typography-ui-label font-medium',
          animateText && 'agent-thinking-label-enter',
        )}
      >
        {text}
        <ShimmerGlint text={text} />
      </span>
      {elapsed !== null ? (
        <span className="shrink-0 whitespace-nowrap font-mono typography-code text-muted-foreground tabular-nums">{elapsed}</span>
      ) : null}
    </span>
  );
};
