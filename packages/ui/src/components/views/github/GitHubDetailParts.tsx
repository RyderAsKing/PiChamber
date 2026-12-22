/* eslint-disable react-refresh/only-export-components -- detail helpers colocated with the components they serve */
import React from 'react';
import { Popover } from '@base-ui/react/popover';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui';
import type { GitHubErrorBody, GitHubIssueComment, GitHubIssueLabel, GitHubUserSummary } from '@/lib/api/types';
import { copyTextToClipboard } from '@/lib/clipboard';
import { useDeviceInfo } from '@/lib/device';
import { cn } from '@/lib/utils';
import { useDebouncedCommentDraft, useGitHubPendingReviewStore } from '@/stores/github/useGitHubPendingReviewStore';
import { useGitHubScope } from '@/stores/useGitHubScopeStore';
import { GitHubCommentForm } from './GitHubCommentForm';
import {
  GitHubAvatar,
  GitHubCollapsibleBody,
  GitHubDetailScaffold,
  GitHubDetailSkeleton,
  GitHubLabelChip,
  GitHubSection,
  GitHubThreadComment,
  formatGitHubRelativeTime,
  gitHubStateGlyph,
} from './GitHubDetailScaffold';
import { isBotLogin, shortRepoRef } from './githubBody';
import type { ActionGate } from './githubPermissions';
import { SectionError } from './GitHubListPrimitives';
import { GitHubUnavailableState, toUnavailableInfo } from './GitHubUnavailableState';

/** Everything the issue and pull request pages draw the same way. */

export type GitHubItemKind = 'issue' | 'pr';
const NAMES = { issue: 'issue', pr: 'pull request' } as const;

export type GitHubActionResult = { ok: boolean; error?: GitHubErrorBody | null };

/** Says why GitHub refused, in its own words when it gave any. */
export const gitHubErrorText = (result: GitHubActionResult, fallback: string): string =>
  result.error?.kind === 'failed' && result.error.message ? result.error.message : fallback;

/** What a list row and a full read both know, so the row can stand in until the read arrives. */
type HeaderItem = {
  title: string;
  url: string;
  state: string;
  draft?: boolean;
  stateReason?: string | null;
  author?: GitHubUserSummary | null;
  createdAt?: string | null;
  updatedAt?: string | null;
};

/** The page around an issue or pull request: header, tabs, and what shows until it has loaded. */
export const GitHubDetailPage: React.FC<{
  kind: GitHubItemKind;
  directory: string;
  repo: string;
  number: number;
  /** The full read, or the list row while that is on its way; null when neither is here. */
  item: HeaderItem | null;
  loaded: boolean;
  error: GitHubErrorBody | null;
  stale: boolean;
  /** Permissions could not be read, so nothing is disabled for them. */
  permissionsUnknown: boolean;
  onRetry: () => void;
  onBack: () => void;
  branches?: React.ReactNode;
  primary?: React.ReactNode;
  /** Buttons and notices under the header. */
  actions?: React.ReactNode;
  tabs?: React.ComponentProps<typeof GitHubDetailScaffold>['tabs'];
  activeTab?: string;
  onTabChange?: (id: string) => void;
  children?: React.ReactNode;
}> = ({
  kind, directory, repo, number, item, loaded, error, stale, permissionsUnknown, onRetry, onBack,
  branches, primary, actions, tabs = [], activeTab = '', onTabChange = () => {}, children,
}) => {
  const { isMobile, isTablet } = useDeviceInfo();
  const isTouch = isMobile || isTablet;
  const name = NAMES[kind];
  // Naming the repository only helps when there is more than one to choose from.
  const { scope } = useGitHubScope(directory);
  const repositories = (scope?.repositories ?? []).filter((entry) => entry.host && entry.owner && entry.repo && !entry.disabledReason);
  const repoName = repositories.length > 1 ? shortRepoRef(repo) : null;
  const glyph = item ? gitHubStateGlyph(kind, item.state, item.draft, item.stateReason) : null;
  const openLabel = `Open ${name} #${number} on GitHub`;

  const header = (
    <>
      <div className="min-w-0 px-2 pt-1 pb-2">
        <div className={cn('flex min-w-0 items-center gap-1', isTouch ? 'h-9' : 'h-7')}>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onBack}
            title={`Back to ${name}s`}
            aria-label={`Back to ${name}s`}
            className={cn('shrink-0', isTouch ? 'size-9' : 'size-6')}
          >
            <Icon name="arrow-left" className="size-4" />
          </Button>
          {repoName ? (
            <span className="min-w-0 shrink truncate typography-micro text-muted-foreground" title={repoName}>{repoName}</span>
          ) : null}
          {item ? (
            <a
              href={item.url}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={openLabel}
              title={openLabel}
              className={cn('inline-flex shrink-0 items-center gap-0.5 font-medium typography-micro underline-offset-2 hover:underline', glyph?.className)}
            >
              #{number}
              <Icon name="external-link" className="size-2.5" aria-hidden="true" />
            </a>
          ) : (
            <span className="shrink-0 font-medium typography-micro">#{number}</span>
          )}
          {glyph ? (
            <span className={cn('inline-flex shrink-0 items-center gap-1 rounded-full border border-border/60 bg-[var(--surface-muted)] px-1.5 py-px typography-micro', glyph.className)}>
              <Icon name={glyph.icon} className="size-3 shrink-0" aria-hidden="true" />
              {glyph.label}
            </span>
          ) : null}
          <span className="min-w-0 flex-1" />
          {primary}
        </div>
        <div className="mt-0.5 flex min-w-0 items-center px-1">
          {item || error ? (
            <h1 className="min-w-0 flex-1 truncate text-base font-semibold text-foreground" title={item?.title}>
              {item?.title ?? `${kind === 'pr' ? 'Pull request' : 'Issue'} #${number}`}
            </h1>
          ) : (
            <span aria-hidden="true" className="my-1 block h-4 w-3/5 animate-pulse rounded bg-muted-foreground/15" />
          )}
        </div>
        {item ? (
          <p className="mt-0.5 truncate px-1 typography-micro text-muted-foreground">
            <span className="inline-flex items-center gap-1">
              <GitHubAvatar login={item.author?.login} avatarUrl={item.author?.avatarUrl} size="xs" />
              {item.author?.login ?? 'ghost'}
            </span>
            {item.createdAt ? ` · opened ${formatGitHubRelativeTime(item.createdAt)}` : ''}
            {item.updatedAt && item.updatedAt !== item.createdAt ? ` · updated ${formatGitHubRelativeTime(item.updatedAt)}` : ''}
          </p>
        ) : null}
        {branches ? (
          <p className="mt-0.5 flex min-w-0 items-center gap-1.5 px-1 typography-micro text-muted-foreground">{branches}</p>
        ) : null}
      </div>
      {actions}
    </>
  );

  return (
    <GitHubDetailScaffold header={header} tabs={tabs} activeTab={activeTab} onTabChange={onTabChange}>
      {loaded ? (
        <div className="flex flex-col gap-1 px-3 py-2">
          {stale ? (
            <p className="typography-micro text-muted-foreground" role="note">
              Showing the saved {name}. The last refresh failed.{' '}
              <button type="button" className="underline" onClick={onRetry}>Retry</button>
            </p>
          ) : null}
          {permissionsUnknown ? (
            <p className="typography-micro text-muted-foreground" role="note">
              Permissions could not be loaded — actions stay enabled and any failure will be shown after you act.
            </p>
          ) : null}
          {children}
        </div>
      ) : error ? (
        <GitHubUnavailableState info={toUnavailableInfo(error)} onRetry={onRetry} />
      ) : (
        <GitHubDetailSkeleton label={`Loading ${name}`} />
      )}
    </GitHubDetailScaffold>
  );
};

/** A small labelled button in the row under the header. */
export const GitHubActionButton: React.FC<{
  icon: IconName;
  label: string;
  /** Longer name for the tooltip and screen readers. */
  title?: string;
  disabled?: boolean;
  variant?: 'outline' | 'ghost';
  onClick: () => void;
}> = ({ icon, label, title = label, disabled, variant = 'outline', onClick }) => (
  <Button type="button" variant={variant} size="xs" className="shrink-0" onClick={onClick} disabled={disabled} title={title} aria-label={title}>
    <Icon name={icon} className="size-3.5" aria-hidden="true" />
    {label}
  </Button>
);

export type GitHubConfirmCopy = { title: string; detail: string; confirm: string; progress: string };

/** A button that asks first, in a small popover of its own. */
export const GitHubConfirmButton: React.FC<{
  icon: IconName;
  label: string;
  copy: GitHubConfirmCopy;
  busy: boolean;
  gate?: ActionGate;
  destructive?: boolean;
  variant?: 'default' | 'outline';
  onConfirm: () => void | Promise<unknown>;
}> = ({ icon, label, copy, busy, gate, destructive, variant = 'outline', onConfirm }) => {
  const [open, setOpen] = React.useState(false);
  return (
    <Popover.Root open={open} onOpenChange={(value) => { if (!busy) setOpen(value); }}>
      <Popover.Trigger
        render={
          <Button
            type="button"
            variant={variant}
            size="xs"
            className="shrink-0"
            disabled={gate?.allowed === false || busy}
            title={gate?.reason ?? label}
            aria-label={label}
          />
        }
      >
        <Icon name={icon} className="size-3.5" aria-hidden="true" />
        {label}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="start" sideOffset={6} collisionPadding={8} className="z-50">
          <Popover.Popup
            aria-label={copy.title}
            className="w-64 rounded-lg border border-border/60 bg-[var(--surface-elevated)] p-3 shadow-lg"
          >
            <p className="typography-ui-label text-foreground">{copy.title}</p>
            <p className="mt-1 typography-micro text-muted-foreground">{copy.detail}</p>
            <div className="mt-3 flex justify-end gap-1.5">
              <Button type="button" variant="outline" size="xs" disabled={busy} onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button
                type="button"
                variant={destructive ? 'destructive' : 'default'}
                size="xs"
                disabled={busy}
                onClick={() => void Promise.resolve(onConfirm()).finally(() => setOpen(false))}
              >
                {busy ? copy.progress : copy.confirm}
              </Button>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
};

/** An action with a menu beside it that picks which way it runs. */
export const GitHubSplitAction = <T extends string>({ label, disabled, variant, options, value, onChange, children }: {
  label: string;
  disabled: boolean;
  variant: 'default' | 'outline';
  options: Array<{ id: T; label: string; description?: string; gate?: ActionGate }>;
  value: T;
  onChange: (id: T) => void;
  children: React.ReactNode;
}) => (
  <span role="group" aria-label={label} className="inline-flex shrink-0 items-center gap-1">
    {children}
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant={variant} size="xs" className="shrink-0 px-1.5" title={`${label} options`} aria-label={`${label} options`} disabled={disabled}>
          <Icon name="arrow-down-s" className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72">
        <DropdownMenuRadioGroup value={value} onValueChange={(next) => onChange(next as T)}>
          {options.map((option) => (
            <DropdownMenuRadioItem key={option.id} value={option.id} disabled={option.gate?.allowed === false} title={option.gate?.reason ?? option.description}>
              <span className="flex min-w-0 flex-col">
                <span className="truncate">{option.label}</span>
                {option.description ? <span className="truncate typography-micro text-muted-foreground">{option.description}</span> : null}
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  </span>
);

/** The quieter actions both kinds share. */
export const GitHubMoreMenu: React.FC<{ kind: GitHubItemKind; url: string; editGate: ActionGate; onEditTitle: () => void }> = ({ kind, url, editGate, onEditTitle }) => {
  const copyLink = () => {
    void copyTextToClipboard(url)
      .catch(() => ({ ok: false }))
      .then(({ ok }) => toast[ok ? 'success' : 'error'](ok ? 'Link copied' : 'Failed to copy link'));
  };
  const label = `More ${NAMES[kind]} actions`;
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="xs" className="shrink-0 px-1.5" aria-label={label} title={label}>
          <Icon name="more-2" className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuItem onClick={onEditTitle} disabled={!editGate.allowed} title={editGate.reason ?? 'Edit title'}>
          <Icon name="pencil" className="size-3.5" />
          Edit title
        </DropdownMenuItem>
        <DropdownMenuItem onClick={copyLink}>
          <Icon name="file-copy" className="size-3.5" />
          Copy link
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

/** Saves an edit and closes the editor, or says why it could not and keeps what was typed. */
const useSave = (onSave: (text: string) => Promise<GitHubActionResult>, onDone: () => void) => {
  const [saving, setSaving] = React.useState(false);
  const save = async (text: string) => {
    setSaving(true);
    const result = await onSave(text);
    setSaving(false);
    if (result.ok) onDone();
    else toast.error(gitHubErrorText(result, 'Update failed'));
  };
  return { saving, save };
};

export const GitHubTitleEditor: React.FC<{
  title: string;
  onSave: (title: string) => Promise<GitHubActionResult>;
  onClose: () => void;
}> = ({ title, onSave, onClose }) => {
  const [draft, setDraft] = React.useState(title);
  const { saving, save } = useSave(onSave, onClose);
  return (
    <form
      className="flex min-w-0 items-center gap-1 py-1"
      onSubmit={(event) => {
        event.preventDefault();
        void save(draft.trim());
      }}
    >
      <Input value={draft} onChange={(event) => setDraft(event.target.value)} aria-label="Title" className="h-7" />
      <Button type="submit" size="xs" disabled={saving || !draft.trim()}>Save</Button>
      <Button type="button" variant="ghost" size="xs" onClick={onClose} disabled={saving}>Cancel</Button>
    </form>
  );
};

export const GitHubDescription: React.FC<{
  id: string;
  body: string;
  html: string | null;
  url: string;
  gate: ActionGate;
  onSave: (body: string) => Promise<GitHubActionResult>;
}> = ({ id, body, html, url, gate, onSave }) => {
  const [draft, setDraft] = React.useState<string | null>(null);
  const { saving, save } = useSave(onSave, () => setDraft(null));
  return (
    <GitHubSection
      id={id}
      title="Description"
      action={draft === null ? (
        <Button type="button" variant="ghost" size="xs" onClick={() => setDraft(body)} aria-label="Edit description" title={gate.reason ?? 'Edit description'} disabled={!gate.allowed}>
          Edit
        </Button>
      ) : undefined}
    >
      {draft !== null ? (
        <div className="flex flex-col gap-2">
          <Textarea value={draft} onChange={(event) => setDraft(event.target.value)} aria-label="Description text" rows={6} />
          <div className="flex gap-2">
            <Button type="button" size="sm" onClick={() => void save(draft)} disabled={saving}>Save</Button>
            <Button type="button" variant="outline" size="sm" onClick={() => setDraft(null)} disabled={saving}>Cancel</Button>
          </div>
        </div>
      ) : body.trim() ? (
        <GitHubCollapsibleBody markdown={body} html={html} fallbackUrl={url} label="description" />
      ) : (
        <p className="typography-micro text-muted-foreground">No description.</p>
      )}
    </GitHubSection>
  );
};

export const GitHubPeople: React.FC<{ users: GitHubUserSummary[]; none: string }> = ({ users, none }) => (
  users.length === 0 ? <span className="typography-micro text-muted-foreground">{none}</span> : users.map((user) => (
    <span key={user.login} className="inline-flex min-w-0 items-center gap-1 typography-micro text-muted-foreground">
      <GitHubAvatar login={user.login} avatarUrl={user.avatarUrl} size="xs" />
      <span className="truncate">{user.login}</span>
    </span>
  ))
);

export const GitHubLabels: React.FC<{ labels: GitHubIssueLabel[] }> = ({ labels }) => (
  labels.length === 0 ? <span className="typography-micro text-muted-foreground">None</span>
    : labels.map((label) => <GitHubLabelChip key={label.name} name={label.name} color={label.color} />)
);

const COMMENTS_AT_ONCE = 20;

/** The conversation: people's comments, bots' behind one button, and the form to add one. */
export const GitHubComments: React.FC<{
  id: string;
  comments: GitHubIssueComment[];
  loading: boolean;
  error: GitHubErrorBody | null;
  hasMore: boolean;
  onLoadMore: () => void;
  onRetry: () => void;
  action?: React.ReactNode;
  /** The comment form. */
  children?: React.ReactNode;
}> = ({ id, comments, loading, error, hasMore, onLoadMore, onRetry, action, children }) => {
  const [newestFirst, setNewestFirst] = React.useState(true);
  const [limit, setLimit] = React.useState(COMMENTS_AT_ONCE);
  const [showBots, setShowBots] = React.useState(false);

  const ordered = React.useMemo(() => {
    const time = (comment: GitHubIssueComment) => (comment.createdAt ? Date.parse(comment.createdAt) : 0);
    return [...comments].sort((a, b) => (newestFirst ? time(b) - time(a) : time(a) - time(b)));
  }, [comments, newestFirst]);
  const shown = ordered.slice(0, limit);
  const bots = shown.filter((comment) => isBotLogin(comment.author?.login));
  const botsLabel = showBots ? 'Hide bot comments' : `Show ${bots.length} ${bots.length === 1 ? 'bot comment' : 'bot comments'}`;
  const moreHere = ordered.length > shown.length;

  return (
    <GitHubSection
      id={id}
      title={`Comments${ordered.length ? ` (${ordered.length})` : ''}`}
      action={
        <span className="inline-flex shrink-0 items-center gap-1">
          {action}
          <Button type="button" variant="ghost" size="xs" onClick={() => setNewestFirst(!newestFirst)} title="Change comment order">
            {newestFirst ? 'Newest first' : 'Oldest first'}
          </Button>
        </span>
      }
    >
      <div className="flex flex-col gap-2">
        <SectionError error={error} onRetry={onRetry} label="Comments" />
        {shown.filter((comment) => !bots.includes(comment)).map((comment) => <GitHubThreadComment key={comment.id} comment={comment} />)}
        {bots.length > 0 ? (
          <Button type="button" variant="ghost" size="xs" onClick={() => setShowBots(!showBots)} aria-expanded={showBots}>{botsLabel}</Button>
        ) : null}
        {showBots ? bots.map((comment) => <GitHubThreadComment key={comment.id} comment={comment} bot />) : null}
        {ordered.length === 0 && !error ? (
          <p className="typography-micro text-muted-foreground">{loading ? 'Loading comments…' : 'No comments yet.'}</p>
        ) : null}
        {moreHere || hasMore ? (
          <div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!moreHere && loading}
              onClick={() => {
                setLimit(limit + COMMENTS_AT_ONCE);
                if (!moreHere) onLoadMore();
              }}
            >
              {!moreHere && loading ? 'Loading…' : 'Show more comments'}
            </Button>
          </div>
        ) : null}
        {children}
      </div>
    </GitHubSection>
  );
};

/** Posts a comment, then closes or reopens the item if that is the button pressed. */
export const GitHubCommentComposer: React.FC<{
  kind: GitHubItemKind;
  repo: string;
  number: number;
  gate: ActionGate;
  followUp: { kind: 'close' | 'reopen'; gate: ActionGate; run: () => Promise<GitHubActionResult> } | null;
  onPost: (body: string) => Promise<GitHubActionResult>;
}> = ({ kind, repo, number, gate, followUp, onPost }) => {
  // What was typed survives leaving the page, until it is posted.
  const { draft, onDraftChange, flushDraft } = useDebouncedCommentDraft(repo, number);
  const [busy, setBusy] = React.useState<'comment' | 'follow-up' | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  if (!gate.allowed) return null;

  const submit = async (alsoFollowUp: boolean) => {
    const body = draft.trim();
    if (!body || busy) return;
    setBusy(alsoFollowUp ? 'follow-up' : 'comment');
    setError(null);
    const fail = (message: string) => {
      setError(message);
      toast.error(message);
    };
    try {
      const posted = await onPost(body);
      if (!posted.ok) return fail(gitHubErrorText(posted, 'Failed to post comment'));
      // The comment is on GitHub now, whatever happens next.
      onDraftChange('');
      useGitHubPendingReviewStore.getState().clearCommentDraft(repo, number);
      if (!alsoFollowUp || !followUp) return void toast.success('Comment posted');
      const done = await followUp.run();
      if (!done.ok) return fail(gitHubErrorText(done, `Failed to ${followUp.kind}`));
      toast.success(followUp.kind === 'close' ? 'Closed with comment' : 'Reopened with comment');
    } finally {
      setBusy(null);
    }
  };

  return (
    <GitHubCommentForm
      label={`Leave a comment on this ${NAMES[kind]}`}
      draft={draft}
      onDraftChange={onDraftChange}
      onDraftBlur={flushDraft}
      busy={busy}
      error={error}
      followUp={followUp?.gate.allowed ? {
        label: followUp.kind === 'close' ? 'Close with comment' : 'Reopen with comment',
        busyLabel: followUp.kind === 'close' ? 'Closing…' : 'Reopening…',
        onRun: () => void submit(true),
      } : null}
      onSubmit={() => void submit(false)}
    />
  );
};
