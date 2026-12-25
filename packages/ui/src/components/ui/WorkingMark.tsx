import React from 'react';
import { ShimmerGlint } from '@/components/chat/ShimmerGlint';

// A leaf with no app imports (no `@/lib/utils`): about a hundred files draw
// it, and their tests mock app modules around it.
const cn = (...classes: Array<string | false | undefined>) => classes.filter(Boolean).join(' ');

/* ─────────────────────────────────────────────────────────
 * The one "working" mark: the agent's pixel grid. Every place that shows
 * something in progress (a send, a save, a load, a running sub-agent) draws
 * this instead of a spinner, so work reads as one signal across the app.
 *
 * 3x3 chevron wavefront driving right; the 650ms cycle is shorter than the
 * sweep, so two fronts are always in flight. Opacity only (compositor
 * friendly, see the theme-system animation contract). Reduced motion freezes
 * the cells at their dim state (`.pixel-loader-cell` in index.css).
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

export interface WorkingMarkProps {
  size?: 'sm' | 'md';
  className?: string;
  /** Read out instead of hiding the mark, for a mark with no label beside it. */
  label?: string;
}

export const WorkingMark: React.FC<WorkingMarkProps> = ({ size = 'md', className, label }) => {
  const small = size === 'sm';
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
            style={{
              opacity: 0.15,
              animation: `pixel-on ${GRID_CYCLE_MS}ms ease-in-out ${delay}ms infinite`,
            }}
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
