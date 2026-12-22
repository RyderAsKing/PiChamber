import React from 'react';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import type { GitHubErrorBody } from '@/lib/api/types';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

/**
 * Reusable list primitives shared by the PR and Issues surfaces.
 */

/** Debounced (80 ms) search input with an icon addon. Filtering is
 * client-side over the loaded collections, so typing never fetches. */
export const GitHubSearchInput: React.FC<{
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel: string;
}> = ({ value, onChange, placeholder, ariaLabel }) => {
  const [draft, setDraft] = React.useState(value);
  React.useEffect(() => setDraft(value), [value]);
  // Lists pass inline arrows that change identity every parent render; a
  // changing `onChange` must not reset the debounce timer on every keystroke.
  const onChangeRef = React.useRef(onChange);
  onChangeRef.current = onChange;
  React.useEffect(() => {
    if (draft === value) return;
    const timer = setTimeout(() => onChangeRef.current(draft), 80);
    return () => clearTimeout(timer);
  }, [draft, value]);
  return (
    <span className="relative block min-w-0 flex-1">
      <Icon
        name="search"
        aria-hidden="true"
        className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        placeholder={placeholder}
        aria-label={ariaLabel}
        className="h-8 pl-7"
      />
    </span>
  );
};

/** Skeleton rows for first load — never a spinner. */
export const GitHubListSkeleton: React.FC<{ rows?: number; label: string }> = ({ rows = 7, label }) => {
  const widths = ['w-3/5', 'w-2/5', 'w-1/2', 'w-2/3', 'w-2/5', 'w-3/5', 'w-1/2'];
  const metaWidths = ['w-2/5', 'w-1/3', 'w-2/5', 'w-1/4', 'w-1/3', 'w-2/5', 'w-1/3'];
  return (
    <div role="status" aria-label={label} className="flex animate-pulse flex-col p-1">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="flex items-center gap-2 rounded-md px-2 py-2">
          <span aria-hidden="true" className="size-4 shrink-0 rounded-full bg-muted-foreground/15" />
          <span className="min-w-0 flex-1 space-y-1.5">
            <span aria-hidden="true" className={cn('block h-3.5 rounded bg-muted-foreground/15', widths[index % widths.length])} />
            <span aria-hidden="true" className={cn('block h-3 rounded bg-muted-foreground/15', metaWidths[index % metaWidths.length])} />
          </span>
          <span className="flex shrink-0 flex-col items-end gap-1.5">
            <span aria-hidden="true" className="block h-3 w-12 rounded bg-muted-foreground/15" />
            <span aria-hidden="true" className="block h-3 w-10 rounded bg-muted-foreground/15" />
          </span>
        </div>
      ))}
    </div>
  );
};

/**
 * Centered list state: glyph, title, description, optional action.
 */
export const GitHubCenteredState: React.FC<{
  icon: IconName;
  title: string;
  description?: string;
  action?: React.ReactNode;
}> = ({ icon, title, description, action }) => {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-1.5 p-6 text-center">
      <Icon name={icon} aria-hidden="true" className="size-6 text-subtle-foreground" />
      <p className="typography-ui-label font-medium text-foreground">{title}</p>
      {description ? (
        <p className="max-w-60 typography-micro text-muted-foreground">{description}</p>
      ) : null}
      {action}
    </div>
  );
};

const describeSectionError = (error: GitHubErrorBody): string => {
  if (error.kind === 'rate-limited') return 'Rate limited';
  return error.kind === 'failed' ? error.message || 'Request failed' : 'Unavailable';
};

/** Per-section failure row: a failed section never renders as an empty one. */
export const SectionError: React.FC<{ error: GitHubErrorBody | null | undefined; onRetry: () => void; label: string }> = ({
  error,
  onRetry,
  label,
}) => {
  if (!error) return null;
  return (
    <div
      className="flex items-center gap-2 rounded-md border border-[var(--status-error-border)] bg-[var(--status-error-background)] px-3 py-2 typography-micro text-foreground"
      role="alert"
      aria-label={`${label} failed to load`}
    >
      <Icon name="error-warning" className="size-4 shrink-0 text-[var(--status-error)]" />
      <span className="min-w-0 flex-1 truncate">
        {label} failed to load — {describeSectionError(error)}
      </span>
      <Button type="button" variant="outline" size="xs" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
};
