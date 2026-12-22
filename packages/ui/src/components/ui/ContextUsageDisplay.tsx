import React from 'react';
import { formatTokens, type ContextUsage } from '@/lib/contextUsage';
import { cn } from '@/lib/utils';

const toneOf = (percentage: number): string => {
  if (percentage >= 90) return 'var(--status-error)';
  return percentage >= 75 ? 'var(--status-warning)' : 'var(--status-success)';
};

/** A ring that fills as the model's context does. */
export const ContextGauge: React.FC<{ percentage: number; className?: string }> = ({ percentage, className }) => {
  const filled = Math.max(0, Math.min(100, Math.round(percentage)));
  const ring = { cx: 9, cy: 9, r: 7.5, fill: 'none', strokeWidth: 3, pathLength: 100 };
  return (
    <svg
      viewBox="0 0 18 18"
      className={cn('size-[18px] -rotate-90', className)}
      role="progressbar"
      aria-valuenow={filled}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <circle {...ring} stroke="var(--interactive-border)" />
      <circle
        {...ring}
        stroke={toneOf(percentage)}
        strokeLinecap="round"
        strokeDasharray={100}
        strokeDashoffset={100 - filled}
        className="transition-[stroke-dashoffset,stroke] duration-300"
      />
    </svg>
  );
};

/** The numbers behind the gauge, for a tooltip or a popover. */
export const ContextUsageDetails: React.FC<{ usage: ContextUsage & { percentage: number }; className?: string }> = ({ usage, className }) => (
  <dl className={cn('grid grid-cols-[1fr_auto] gap-x-6 gap-y-1 typography-micro tabular-nums', className)}>
    <dt className="text-foreground">Context</dt>
    <dd className="text-right font-semibold" style={{ color: toneOf(usage.percentage) }}>{usage.percentage.toFixed(1)}%</dd>
    {[
      ['Used tokens', formatTokens(usage.tokens)],
      ['Context limit', formatTokens(usage.contextLimit)],
      ...(usage.outputLimit > 0 ? [['Output limit', formatTokens(usage.outputLimit)]] : []),
      ['Cache read', formatTokens(usage.usage.cacheRead)],
      ['Cache write', formatTokens(usage.usage.cacheWrite)],
      ['Cache hit', `${usage.cacheHitPercent.toFixed(1)}%`],
    ].map(([label, value]) => (
      <React.Fragment key={label}>
        <dt className="text-muted-foreground">{label}</dt>
        <dd className="text-right font-medium text-foreground">{value}</dd>
      </React.Fragment>
    ))}
  </dl>
);
