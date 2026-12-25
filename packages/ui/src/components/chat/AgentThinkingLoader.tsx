import React from 'react';
import { cn } from '@/lib/utils';
import { ShimmerGlint } from './ShimmerGlint';
import { WorkingMark } from '@/components/ui/WorkingMark';

/** The one line that says Pi is working: the working mark, what it is doing, and for how long. */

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
          'pixel-loader-label min-w-0 truncate whitespace-nowrap typography-markdown font-medium',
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
