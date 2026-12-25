import React from 'react';
import { Popover } from '@base-ui/react/popover';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import { Input } from '@/components/ui/input';
import type { GitHubAPI, GitHubErrorBody, GitHubPullRequestFile, GitHubReviewThread } from '@/lib/api/types';
import { cn } from '@/lib/utils';
import { usePendingReview } from '@/stores/github/useGitHubPendingReviewStore';
import { setFileViewed, useViewedFiles } from '@/stores/github/useGitHubViewedFilesStore';
import { useGitHubPullRequestsStore, usePullFilesEntry } from '@/stores/useGitHubPullRequestsStore';
import { GitHubDiffStat } from '../GitHubDetailScaffold';
import { GitHubListSkeleton, SectionError } from '../GitHubListPrimitives';
import type { ViewerAccess } from '../githubPermissions';
import { PullReviewControl } from './PullComposer';
import { FileCard } from './PullFileReview';
import { fileStatus, githubFileUrl, groupFilesByFolder, splitFilePath, startsCollapsed } from './pullFilesLogic';

/** Files drawn at a time. GitHub's own pages come on top, through "Load more files". */
const FILE_WINDOW = 20;

const NO_FILES: GitHubPullRequestFile[] = [];
const NO_THREADS: GitHubReviewThread[] = [];

const anchorOf = (filename: string): string => `pr-file-${encodeURIComponent(filename)}`;

interface JumpListProps {
  files: GitHubPullRequestFile[];
  viewed: readonly string[];
  threadsByPath: ReadonlyMap<string, GitHubReviewThread[]>;
  pendingPaths: readonly string[];
  onPick: (filename: string) => void;
}

/** The changed files by folder, with a filter. Holds the filter itself, so typing draws no diff. */
const FileJumpList: React.FC<JumpListProps> = ({ files, viewed, threadsByPath, pendingPaths, onPick }) => {
  const [filter, setFilter] = React.useState('');
  const query = filter.trim().toLowerCase();
  const groups = React.useMemo(() => groupFilesByFolder(files.filter(({ filename }) => filename.toLowerCase().includes(query))), [files, query]);
  const hasFolders = React.useMemo(() => new Set(files.map(({ filename }) => splitFilePath(filename).dir)).size > 1, [files]);

  const row = (file: GitHubPullRequestFile) => {
    const { filename } = file;
    const { icon, tint } = fileStatus(file);
    const { dir, base } = splitFilePath(filename);
    const threadCount = threadsByPath.get(filename)?.length ?? 0;
    const pendingCount = pendingPaths.filter((path) => path === filename).length;
    return (
      <button
        key={filename}
        type="button"
        onClick={() => onPick(filename)}
        title={filename}
        aria-label={`Go to ${filename}`}
        className="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left typography-micro text-muted-foreground hover:bg-interactive-hover"
      >
        <Icon name={icon} className={cn('size-3.5 shrink-0', tint)} />
        <span className="min-w-0 flex-1 truncate font-mono">
          {dir && !hasFolders ? `${dir}/` : null}
          <span className="text-foreground">{base}</span>
        </span>
        <GitHubDiffStat additions={file.additions} deletions={file.deletions} />
        {threadCount > 0 ? (
          <span className="inline-flex shrink-0 items-center gap-0.5 tabular-nums" title={`${threadCount} ${threadCount === 1 ? 'conversation' : 'conversations'}`}>
            <Icon name="chat-1" className="size-3" />
            {threadCount}
          </span>
        ) : null}
        {pendingCount > 0 ? <span className="shrink-0 tabular-nums" title={`${pendingCount} pending`}>+{pendingCount}</span> : null}
        {viewed.includes(filename) ? <Icon name="check" className="size-3.5 shrink-0 text-[var(--status-success)]" aria-label="Viewed" /> : null}
      </button>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1">
      <Input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Filter files" aria-label="Filter files" className="h-7 shrink-0 typography-micro" />
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain" role="list" aria-label="Changed files">
        {groups.length === 0 ? <p className="px-1.5 py-2 typography-micro text-muted-foreground">No files match</p> : null}
        {groups.map(({ folder, files: inFolder }) => (
          <div key={folder} role="group" aria-label={folder || 'Repository root'}>
            {hasFolders ? <p className="truncate px-1.5 pt-1.5 pb-0.5 typography-micro text-muted-foreground" title={folder || '/'}>{folder || '/'}</p> : null}
            {inFolder.map(row)}
          </div>
        ))}
      </div>
    </div>
  );
};

/** The same list behind a button, where there is no room for it beside the diffs. */
const FileJumpButton: React.FC<JumpListProps> = ({ onPick, ...props }) => {
  const [isOpen, setIsOpen] = React.useState(false);
  return (
    <Popover.Root open={isOpen} onOpenChange={setIsOpen}>
      <Popover.Trigger render={<Button type="button" variant="ghost" size="xs" className="shrink-0" aria-label="Jump to file" title="Jump to file" />}>
        <Icon name="file" className="size-3.5" />
        Files
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner className="z-50" side="bottom" align="start" sideOffset={4} collisionPadding={8}>
          <Popover.Popup
            aria-label="Jump to file"
            className="flex max-h-[min(28rem,calc(100dvh-4rem))] w-[min(22rem,calc(100vw-2rem))] flex-col rounded-lg border border-border/60 bg-[var(--surface-elevated)] p-1.5 shadow-lg"
          >
            <FileJumpList {...props} onPick={(filename) => { setIsOpen(false); onPick(filename); }} />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
};

/** The pull request's "Code" tab: a line of totals over one diff for each file, with the file list beside them. */
export const PullFilesTab: React.FC<{
  threads: GitHubReviewThread[];
  threadsError: GitHubErrorBody | null;
  onRetryDetail: () => void;
  directory: string;
  repo: string;
  number: number;
  github: GitHubAPI;
  access: ViewerAccess;
  headSha: string | null;
}> = ({ threads, threadsError, onRetryDetail, directory, repo, number, github, access, headSha }) => {
  const store = useGitHubPullRequestsStore.getState;
  const entry = usePullFilesEntry(repo, number);
  const files = entry?.data?.files ?? NO_FILES;
  const isLoading = entry?.isLoading ?? false;
  const viewed = useViewedFiles(repo, number, headSha);
  const pendingComments = usePendingReview(repo, number, 'comments');
  /** Files opened or closed by hand; the others follow `startsCollapsed`. */
  const [collapsed, setCollapsed] = React.useState<Record<string, boolean>>({});
  const [shownCount, setShownCount] = React.useState(FILE_WINDOW);

  const threadsByPath = React.useMemo(() => {
    const byPath = new Map<string, GitHubReviewThread[]>();
    for (const thread of threads) if (thread.path) byPath.set(thread.path, [...(byPath.get(thread.path) ?? []), thread]);
    return byPath;
  }, [threads]);

  // Stable, so that one file's change draws only its own card.
  const collapse = React.useCallback((filename: string, isCollapsed: boolean) => {
    setCollapsed((now) => ({ ...now, [filename]: isCollapsed }));
  }, []);
  const markViewed = React.useCallback((filename: string, isViewed: boolean) => {
    setFileViewed(repo, number, headSha, filename, isViewed);
    collapse(filename, isViewed);
  }, [repo, number, headSha, collapse]);
  const collapseAll = (isCollapsed: boolean) => setCollapsed(Object.fromEntries(files.map(({ filename }) => [filename, isCollapsed])));
  const goTo = (filename: string) => {
    collapse(filename, false);
    setShownCount(Math.max(shownCount, files.findIndex((file) => file.filename === filename) + 1));
    requestAnimationFrame(() => document.getElementById(anchorOf(filename))?.scrollIntoView({ block: 'start' }));
  };

  const jumpList: JumpListProps = { files, viewed, threadsByPath, pendingPaths: pendingComments.map(({ path }) => path), onPick: goTo };
  const total = (count: 'additions' | 'deletions') => files.reduce((sum, file) => sum + (file[count] ?? 0), 0);

  return (
    <section aria-label="Changed files" className="@container flex flex-col gap-2" data-diff-virtual-content>
      <SectionError error={entry?.error} onRetry={() => void store().ensureFiles(directory, repo, number, github)} label="Changed files" />
      <SectionError error={threadsError} onRetry={onRetryDetail} label="Review threads" />
      <div className="sticky top-0 z-10 flex h-8 shrink-0 items-center gap-2 border-b border-border/60 bg-[var(--surface-background)] px-1 text-[12px]">
        <span className="shrink-0 text-muted-foreground">{files.length === 1 ? '1 file' : `${files.length} files`}</span>
        <GitHubDiffStat additions={total('additions')} deletions={total('deletions')} />
        <span className="shrink-0 tabular-nums text-muted-foreground">{viewed.length}/{files.length} viewed</span>
        <span className="ml-auto flex shrink-0 items-center gap-0.5">
          <PullReviewControl directory={directory} repo={repo} number={number} github={github} access={access} />
          <span className="@4xl:hidden"><FileJumpButton {...jumpList} /></span>
          <Button type="button" variant="ghost" size="icon" onClick={() => collapseAll(false)} aria-label="Expand all files" title="Expand all files" className="size-7">
            <Icon name="expand-up-down" className="size-3.5" />
          </Button>
          <Button type="button" variant="ghost" size="icon" onClick={() => collapseAll(true)} aria-label="Collapse all files" title="Collapse all files" className="size-7">
            <Icon name="collapse-vertical" className="size-3.5" />
          </Button>
        </span>
      </div>
      {files.length > 0 ? (
        <div className="flex min-h-0 items-start gap-3">
          {/* As tall as the page around it, less the line of totals, so it scrolls on its own. */}
          <aside aria-label="Changed files" className="sticky top-10 hidden h-[max(10rem,calc(100cqh-3rem))] w-60 shrink-0 flex-col @4xl:flex">
            <FileJumpList {...jumpList} />
          </aside>
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            {files.slice(0, shownCount).map((file, index) => (
              <div key={file.filename} id={anchorOf(file.filename)} className="scroll-mt-12">
                <FileCard
                  file={file}
                  isCollapsed={collapsed[file.filename] ?? startsCollapsed(file, index)}
                  onCollapse={collapse}
                  isViewed={viewed.includes(file.filename)}
                  onViewed={markViewed}
                  url={headSha && githubFileUrl(repo, headSha, file.filename)}
                  threads={threadsByPath.get(file.filename) ?? NO_THREADS}
                  directory={directory}
                  repo={repo}
                  number={number}
                  github={github}
                  access={access}
                />
              </div>
            ))}
          </div>
        </div>
      ) : isLoading ? <GitHubListSkeleton rows={5} label="Loading changed files" />
        : !entry?.error ? <p className="px-1 py-4 typography-micro text-muted-foreground">No changed files</p>
        : null}
      {files.length > shownCount ? (
        <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => setShownCount(shownCount + FILE_WINDOW)}>Show more files</Button>
      ) : null}
      {entry?.data?.nextCursor != null ? (
        <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => void store().loadMoreFiles(directory, repo, number, github)} disabled={isLoading}>
          {isLoading ? 'Loading…' : 'Load more files'}
        </Button>
      ) : null}
    </section>
  );
};
