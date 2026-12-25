/* eslint-disable react-refresh/only-export-components -- shared view primitives colocated with their components by design */
import React from 'react';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import type { GitHubIssueComment } from '@/lib/api/types';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { GitHubRichBody, preprocessMarkdownImages } from './GitHubRichBody';
import { isLongCommentBody, LONG_HTML_CHARS } from './githubBody';
import { cn } from '@/lib/utils';
import { WorkingMark } from '@/components/ui/WorkingMark';

/**
 * Detail scaffold shared by PR and issue detail views.
 * Narrow widths stack list → detail; surfaces render this inside the shell.
 */

/** Short relative labels (`just now`, `5m ago`, `3h ago`, `2d ago`, `3w ago`, `2mo ago`, `1y ago`). */
export const formatGitHubRelativeTime = (iso: string | null | undefined): string => {
  if (!iso) return '';
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return '';
  const diffMs = Date.now() - then;
  if (diffMs < 0) return 'just now';
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks}w ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.floor(months / 12)}y ago`;
};

export const GitHubAvatar: React.FC<{ login?: string | null; avatarUrl?: string | null; size?: 'xs' | 'sm' | 'md' }> = ({
  login,
  avatarUrl,
  size = 'sm',
}) => {
  const cls = size === 'md' ? 'size-6' : size === 'xs' ? 'size-3.5' : 'size-5';
  if (!avatarUrl) {
    return (
      <span className={cn('inline-flex shrink-0 items-center justify-center rounded-full bg-[var(--surface-muted)] text-muted-foreground', cls)} aria-hidden="true">
        <Icon name="user" className="size-3" />
      </span>
    );
  }
  // Images load without credentials (plan §9): no referrer, no auth.
  return (
    <img
      src={avatarUrl}
      alt={login ? `${login} avatar` : 'Avatar'}
      loading="lazy"
      referrerPolicy="no-referrer"
      className={cn('shrink-0 rounded-full border border-border/60 bg-muted object-cover', cls)}
    />
  );
};

const pullGlyph = (state: string, draft?: boolean): { icon: IconName; label: string; className: string } => {
  if (state === 'merged') return { icon: 'git-merge', label: 'Merged', className: 'text-[var(--status-info)]' };
  if (state === 'closed') return { icon: 'close-circle', label: 'Closed', className: 'text-[var(--status-error)]' };
  if (draft) return { icon: 'git-pull-request', label: 'Draft', className: 'text-muted-foreground' };
  return { icon: 'git-pull-request', label: 'Open', className: 'text-[var(--status-success)]' };
};

const issueGlyph = (state: string, stateReason?: string | null): { icon: IconName; label: string; className: string } => {
  if (state === 'closed') {
    if (stateReason === 'not_planned') return { icon: 'close-circle', label: 'Not planned', className: 'text-muted-foreground' };
    return { icon: 'checkbox-circle', label: 'Completed', className: 'text-[var(--status-info)]' };
  }
  return { icon: 'checkbox-blank-circle-fill', label: 'Open', className: 'text-[var(--status-success)]' };
};

export const gitHubStateGlyph = (kind: 'pr' | 'issue', state: string, draft?: boolean, stateReason?: string | null) =>
  kind === 'pr' ? pullGlyph(state, draft) : issueGlyph(state, stateReason);

export const GitHubStateGlyph: React.FC<{ kind: 'pr' | 'issue'; state: string; draft?: boolean }> = ({ kind, state, draft }) => {
  const glyph = gitHubStateGlyph(kind, state, draft);
  return (
    <span className={cn('inline-flex items-center gap-1', glyph.className)} title={glyph.label} aria-label={glyph.label}>
      <Icon name={glyph.icon} className="size-4 shrink-0" />
    </span>
  );
};

export const GitHubChecksGlyph: React.FC<{ state?: string | null }> = ({ state }) => {
  if (!state || state === 'unknown') return null;
  if (state === 'success') {
    return (
      <span className="inline-flex items-center gap-1 text-[var(--status-success)]" title="Checks passing" aria-label="Checks passing">
        <Icon name="check" className="size-3.5" />
      </span>
    );
  }
  if (state === 'failure') {
    return (
      <span className="inline-flex items-center gap-1 text-[var(--status-error)]" title="Checks failing" aria-label="Checks failing">
        <Icon name="close" className="size-3.5" />
      </span>
    );
  }
  if (state === 'pending') {
    return (
      <span className="inline-flex items-center gap-1 text-[var(--status-warning)]" title="Checks pending" aria-label="Checks pending">
        <WorkingMark size="sm" className="size-3.5" />
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-muted-foreground" title="Checks" aria-label="Checks">
      <Icon name="subtract" className="size-3.5" />
    </span>
  );
};

/** Label chips use GitHub label colors with accessible contrast per theme rules. */
export const GitHubLabelChip: React.FC<{ name: string; color?: string | null }> = ({ name, color }) => {
  const style = React.useMemo(() => {
    if (!color) return undefined;
    const hex = color.replace('#', '').trim();
    if (!/^[0-9a-fA-F]{6}$/.test(hex)) return undefined;
    // Tinted chip: label color at low mix over the surface so text stays
    // legible in light/dark/high-contrast without hardcoding palette colors.
    return {
      backgroundColor: `color-mix(in srgb, #${hex} 18%, var(--surface-muted))`,
      borderColor: `color-mix(in srgb, #${hex} 45%, transparent)`,
      color: 'var(--surface-foreground)',
    } as React.CSSProperties;
  }, [color]);
  return (
    <span
      className="inline-flex max-w-32 items-center rounded-full border border-border/60 bg-[var(--surface-muted)] px-1.5 py-px typography-micro text-muted-foreground"
      style={style}
      title={name}
    >
      <span className="truncate">{name}</span>
    </span>
  );
};

/**
 * `+12 −3` diff stat: additions in the success tone, deletions in the error
 * tone (same tokens as the git history change types). Hidden when both are
 * zero or unknown, so a missing count never reads as an empty diff.
 */
export const GitHubDiffStat: React.FC<{
  additions?: number | null;
  deletions?: number | null;
  className?: string;
}> = ({ additions, deletions, className }) => {
  const add = typeof additions === 'number' ? additions : 0;
  const del = typeof deletions === 'number' ? deletions : 0;
  if (add === 0 && del === 0) return null;
  return (
    <span
      className={cn('inline-flex shrink-0 items-baseline gap-1 font-mono tabular-nums', className)}
      aria-label={`${add} ${add === 1 ? 'addition' : 'additions'}, ${del} ${del === 1 ? 'deletion' : 'deletions'}`}
    >
      <span aria-hidden="true" className="text-[var(--status-success)]">+{add}</span>
      <span aria-hidden="true" className="text-[var(--status-error)]">−{del}</span>
    </span>
  );
};

/** Placeholder body while a detail read is in flight (header renders from the list seed). */
export const GitHubDetailSkeleton: React.FC<{ label: string }> = ({ label }) => {
  const widths = ['w-1/3', 'w-full', 'w-11/12', 'w-4/5', 'w-2/3'];
  return (
    <div role="status" aria-label={label} className="flex animate-pulse flex-col gap-2.5 px-4 py-3">
      {widths.map((width, index) => (
        <span key={index} aria-hidden="true" className={cn('block h-3 rounded bg-muted-foreground/15', width, index === 0 && 'mb-1')} />
      ))}
    </div>
  );
};

export const GitHubDetailScaffold: React.FC<{
  header: React.ReactNode;
  /** Underline text tabs: counts render in muted micro, `glyph` prefixes a status glyph (e.g. the checks rollup). */
  tabs: Array<{ id: string; label: string; hint?: string; glyph?: React.ReactNode }>;
  activeTab: string;
  onTabChange: (id: string) => void;
  children: React.ReactNode;
}> = ({ header, tabs, activeTab, onTabChange, children }) => {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 border-b border-border/60">{header}</div>
      {tabs.length > 0 ? (
        <nav aria-label="Detail sections" className="flex min-w-0 shrink-0 items-center gap-2 border-b border-border/60 px-4">
          <div role="tablist" aria-label="Detail sections" className="flex min-w-0 items-stretch gap-4">
            {tabs.map((tab) => {
              const selected = tab.id === activeTab;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => onTabChange(tab.id)}
                  className={cn(
                    'relative flex h-9 shrink-0 items-center gap-1.5 text-xs font-medium leading-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
                    selected ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {tab.glyph}
                  {tab.label}
                  {tab.hint ? <span className="typography-micro tabular-nums text-muted-foreground">{tab.hint}</span> : null}
                  {selected ? <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-0.5 bg-interactive-selection" /> : null}
                </button>
              );
            })}
          </div>
        </nav>
      ) : null}
      {/* Scroll root for virtualized diffs (PR Code tab): without it Pierre's
          virtualizer watches the document, which never scrolls here, and rows
          past the first viewport stay blank. */}
      <div className="min-h-0 flex-1 overflow-y-auto [container-type:size] [overflow-anchor:none]" data-diff-virtual-root>
        {children}
      </div>
    </div>
  );
};

/** `Reviewers` / `Labels` style fact row: `grid-cols-[6rem_minmax(0,1fr)]`. */
export const GitHubMetaRow: React.FC<{
  icon: IconName;
  label: string;
  children: React.ReactNode;
}> = ({ icon, label, children }) => {
  return (
    <div className="grid min-w-0 grid-cols-[6rem_minmax(0,1fr)] items-center gap-2 typography-ui text-foreground">
      <span className="flex items-center gap-1.5 typography-micro text-muted-foreground">
        <Icon name={icon} className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">{label}</span>
      </span>
      <span className="min-w-0">{children}</span>
    </div>
  );
};

/**
 * Collapsible detail section (Description / Checks / Review / Comments).
 * Sticky header in `text-xs font-medium text-muted-foreground` with a
 * rotating chevron (transform-only animation). Sections sit directly on the
 * tab background — never inside another bordered box.
 */
export const GitHubSection: React.FC<{
  id: string;
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}> = ({ id, title, action, children }) => {
  const [open, setOpen] = React.useState(true);
  return (
    <section aria-label={title}>
      <div className="sticky top-0 z-10 flex w-full items-center bg-[var(--surface-background)]">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          aria-controls={`${id}-panel`}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 py-2 text-left text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          <span className="truncate">{title}</span>
          <Icon
            name="arrow-down-s"
            aria-hidden="true"
            className={cn('size-3.5 shrink-0 text-subtle-foreground transition-transform duration-150', !open && '-rotate-90')}
          />
        </button>
        {action}
      </div>
      {open ? <div id={`${id}-panel`} className="min-w-0 px-1 pb-1">{children}</div> : null}
    </section>
  );
};

/**
 * GitHub body: renders GitHub's `bodyHTML` when present (signed image URLs
 * for attachments/private images, sanitized via `GitHubRichBody`), else the
 * markdown fallback with raw `<img>` tags preprocessed into images. `html`
 * is empty for older caches and optimistic posts. `fallbackUrl` backs the
 * expired-image link (the comment/PR URL) when the image has no anchor href.
 */
export const GitHubMarkdownBody: React.FC<{ markdown: string; html?: string | null; fallbackUrl?: string | null }> = ({
  markdown,
  html,
  fallbackUrl,
}) => {
  if (html && html.trim()) {
    return (
      <div className="min-w-0 break-words">
        <GitHubRichBody html={html} fallbackUrl={fallbackUrl} />
      </div>
    );
  }
  const content = preprocessMarkdownImages(markdown);
  if (!content.trim()) return null;
  return (
    <div className="min-w-0 break-words">
      <MarkdownRenderer content={content} className="max-w-none" />
    </div>
  );
};

/**
 * Long-body collapse shared by issue/PR descriptions and comments: long
 * bodies render clipped with a fade until expanded. The rendered body is kept
 * while collapsed (a raw-markdown excerpt read as broken formatting);
 * sanitized HTML is cached, so this stays cheap on re-render.
 */
export const GitHubCollapsibleBody: React.FC<{
  markdown: string;
  html?: string | null;
  fallbackUrl?: string | null;
  label: string;
}> = ({ markdown, html, fallbackUrl, label }) => {
  const [expanded, setExpanded] = React.useState(false);
  const long = isLongCommentBody(markdown) || (html != null && html.length > LONG_HTML_CHARS);
  if (!long) {
    return <GitHubMarkdownBody markdown={markdown} html={html} fallbackUrl={fallbackUrl} />;
  }
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className={expanded ? 'min-w-0' : 'relative min-w-0 max-h-64 overflow-hidden'}>
        <GitHubMarkdownBody markdown={markdown} html={html} fallbackUrl={fallbackUrl} />
        {expanded ? null : (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-[var(--surface-background)] to-transparent"
          />
        )}
      </div>
      <div>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
          aria-label={expanded ? `Show less of ${label}` : `Show more of ${label}`}
        >
          {expanded ? 'Show less' : 'Show more'}
        </Button>
      </div>
    </div>
  );
};

/** One comment: who, when (a link to it on GitHub), and the body. The only bordered card on these pages. */
export const GitHubThreadComment: React.FC<{ comment: GitHubIssueComment; bot?: boolean }> = ({ comment, bot }) => {
  const login = comment.author?.login ?? (bot ? 'bot' : 'ghost');
  const time = formatGitHubRelativeTime(comment.createdAt);
  return (
    <article aria-label={`${bot ? 'Bot comment' : 'Comment'} by ${login}`} className="min-w-0 overflow-hidden rounded-md border border-border/60">
      <header className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 bg-muted/25 px-3 py-2 typography-micro text-foreground">
        <GitHubAvatar login={comment.author?.login} avatarUrl={comment.author?.avatarUrl} size="sm" />
        <span className="truncate font-medium">{login}</span>
        {bot ? <span className="shrink-0 rounded bg-[var(--surface-muted)] px-1 text-muted-foreground">bot</span> : null}
        {time ? <span aria-hidden="true" className="text-subtle-foreground">·</span> : null}
        {time && comment.url ? (
          <a
            href={comment.url}
            target="_blank"
            rel="noopener noreferrer"
            title="Open comment on GitHub"
            className="shrink-0 text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          >
            {time}
          </a>
        ) : time ? <span className="shrink-0 text-muted-foreground">{time}</span> : null}
      </header>
      <div className="min-w-0 px-3 py-3">
        <GitHubCollapsibleBody markdown={comment.body} html={comment.bodyHtml ?? null} fallbackUrl={comment.url} label={`${bot ? 'bot comment' : 'comment'} by ${login}`} />
      </div>
    </article>
  );
};
