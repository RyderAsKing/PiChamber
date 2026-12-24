import React from 'react';
import type { DiffLineAnnotation, SelectedLineRange } from '@pierre/diffs';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Icon } from '@/components/icon/Icon';
import { toast } from '@/components/ui';
import type { GitHubAPI, GitHubPullRequestFile, GitHubReviewThread } from '@/lib/api/types';
import { fileDiffFromPatch } from '@/lib/diff/patchFileDiff';
import { getLanguageFromExtension } from '@/lib/fileTypes';
import { isIMECompositionEvent } from '@/lib/ime';
import { onSubmitChord } from '@/lib/submitChord';
import { cn } from '@/lib/utils';
import { createBrowserUuid } from '@/lib/uuid';
import { updatePendingReview, usePendingReview, type PendingReviewLineComment } from '@/stores/github/useGitHubPendingReviewStore';
import { useGitHubPullRequestsStore } from '@/stores/useGitHubPullRequestsStore';
import { GitHubDiffStat, GitHubMarkdownBody } from '../GitHubDetailScaffold';
import { gate, gateComment, needsPush, type ActionGate, type ViewerAccess } from '../githubPermissions';
import { PierreDiffViewer } from '../../PierreDiffViewer';
import { changedLines, fileStatus, isLargeFile, splitFilePath } from './pullFilesLogic';
import { useSendGitHubContextToComposer } from './useSendGitHubContextToComposer';

/** A line of the diff: a removed line is counted in the old file, any other in the new one. */
type DiffLine = { side: 'deletions' | 'additions'; lineNumber: number };

/** What one diff line carries: conversations on GitHub, comments not sent yet, and the open draft. */
type LineTalk = { threads: GitHubReviewThread[]; pendings: PendingReviewLineComment[]; isDrafting: boolean };

const CARD = 'rounded-md border border-border/60 bg-[var(--surface-elevated)] p-2.5 typography-ui text-foreground';

/** A comment being written. Ctrl/Cmd+Enter submits it and Escape gives it up. */
const CommentField: React.FC<Omit<React.ComponentProps<'textarea'>, 'onSubmit' | 'onChange'> & {
  onChange: (text: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}> = ({ onChange, onSubmit, onCancel, ...props }) => (
  <textarea
    // Focus must not scroll the diff: the field opens beside the line just clicked.
    ref={React.useCallback((field: HTMLTextAreaElement | null) => field?.focus({ preventScroll: true }), [])}
    {...props}
    onChange={(event) => onChange(event.target.value)}
    onKeyDown={(event) => {
      onSubmitChord(event, onSubmit);
      if (event.key !== 'Escape' || isIMECompositionEvent(event)) return;
      event.preventDefault();
      onCancel();
    }}
    className="min-h-12 w-full rounded-md border border-border bg-[var(--surface-elevated)] p-2 typography-ui text-foreground"
  />
);

const PendingComment: React.FC<{ body: string; onDiscard: () => void }> = ({ body, onDiscard }) => (
  <div className="rounded-md border border-dashed border-border p-2.5 typography-ui text-foreground">
    <div className="flex items-center gap-1.5 typography-micro text-muted-foreground">
      <Icon name="chat-1" className="size-3.5 shrink-0" />
      <span>Pending — sent when you submit the review</span>
      <Button type="button" variant="ghost" size="icon" aria-label="Discard this comment" title="Discard this comment" onClick={onDiscard} className="ml-auto size-6">
        <Icon name="delete-bin" className="size-3.5" />
      </Button>
    </div>
    <p className="mt-1.5 whitespace-pre-wrap break-words">{body}</p>
  </div>
);

/** A conversation on GitHub. A resolved one is finished work, so it starts as one line. */
const ReviewThread: React.FC<{
  thread: GitHubReviewThread;
  replyGate: ActionGate;
  resolveGate: ActionGate;
  /** Both say whether GitHub took it: a failed reply keeps its text. */
  onReply: (body: string) => Promise<boolean>;
  onToggleResolved: () => Promise<boolean>;
}> = ({ thread, replyGate, resolveGate, onReply, onToggleResolved }) => {
  const { resolved, comments } = thread;
  const [isOpen, setIsOpen] = React.useState(!resolved);
  const [reply, setReply] = React.useState<string | null>(null);
  const [isBusy, setIsBusy] = React.useState(false);
  const body = reply?.trim() ?? '';
  const send = async () => {
    if (!body || isBusy) return;
    setIsBusy(true);
    if (await onReply(body)) setReply(null);
    setIsBusy(false);
  };
  const toggleResolved = async () => {
    setIsBusy(true);
    await onToggleResolved();
    setIsBusy(false);
  };

  return (
    <div className={CARD}>
      <div className="flex items-center gap-1.5 typography-micro text-muted-foreground">
        <Icon name={resolved ? 'check' : 'chat-1'} className={cn('size-3.5 shrink-0', resolved && 'text-[var(--status-success)]')} />
        <button type="button" className="hover:text-foreground" aria-expanded={isOpen} onClick={() => setIsOpen(!isOpen)}>
          {resolved ? 'Resolved' : 'Open'} · {comments.length} {comments.length === 1 ? 'comment' : 'comments'}
        </button>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="ml-auto"
          disabled={!resolveGate.allowed || isBusy}
          title={resolveGate.reason ?? undefined}
          aria-label={resolved ? 'Reopen conversation' : 'Resolve conversation'}
          onClick={() => void toggleResolved()}
        >
          {resolved ? 'Unresolve' : 'Resolve'}
        </Button>
      </div>
      {isOpen ? (
        <>
          <div className="my-2 flex flex-col gap-2">
            {comments.map((comment, index) => (
              <div key={comment.id ?? index} className="min-w-0">
                <p className="typography-micro text-muted-foreground">{comment.author?.login ?? 'ghost'}</p>
                <GitHubMarkdownBody markdown={comment.body} html={comment.bodyHtml ?? null} fallbackUrl={comment.url} />
              </div>
            ))}
          </div>
          {!replyGate.allowed ? <p className="typography-micro text-muted-foreground">{replyGate.reason}</p>
            : reply === null ? <Button type="button" variant="ghost" size="xs" onClick={() => setReply('')}>Reply</Button>
            : (
              <>
                <CommentField
                  value={reply}
                  rows={2}
                  placeholder="Reply"
                  aria-label="Reply to this conversation"
                  disabled={isBusy}
                  onChange={setReply}
                  onSubmit={() => void send()}
                  onCancel={() => setReply(null)}
                />
                <div className="mt-1.5 flex justify-end gap-1.5">
                  <Button type="button" variant="ghost" size="xs" onClick={() => setReply(null)}>Cancel</Button>
                  <Button type="button" size="xs" disabled={isBusy || !body} onClick={() => void send()}>Reply</Button>
                </div>
              </>
            )}
        </>
      ) : null}
    </div>
  );
};

/** The comment opened from a diff line. */
const LineDraft: React.FC<{
  place: string;
  isSending: boolean;
  onCancel: () => void;
  onAdd: (body: string) => void;
  onSendToAgent: (body: string) => void;
}> = ({ place, isSending, onCancel, onAdd, onSendToAgent }) => {
  const [text, setText] = React.useState('');
  const body = text.trim();
  const add = () => { if (body) onAdd(body); };
  return (
    <div className={CARD}>
      <p className="mb-1.5 truncate font-mono typography-micro text-muted-foreground" title={place}>{place}</p>
      <CommentField value={text} rows={3} placeholder="Add a comment…" aria-label={`Comment on ${place}`} onChange={setText} onSubmit={add} onCancel={onCancel} />
      <div className="mt-1.5 flex items-center gap-1.5">
        <span className="mr-auto typography-micro text-muted-foreground">Ctrl/Cmd+Enter to add</span>
        <Button type="button" variant="ghost" size="xs" onClick={onCancel}>Cancel</Button>
        <Button type="button" variant="outline" size="xs" disabled={!body || isSending} title="Send this line to the agent" onClick={() => onSendToAgent(body)}>
          {isSending ? 'Sending…' : 'Send to agent'}
        </Button>
        <Button type="button" size="xs" disabled={!body} onClick={add}>Add to review</Button>
      </div>
    </div>
  );
};

/** Stands where a diff would be, and says why it is not there. */
const NoDiff: React.FC<{ text: string; children?: React.ReactNode }> = ({ text, children }) => (
  <div className="flex items-center gap-2 rounded-md bg-[var(--surface-muted)] px-3 py-3 typography-ui">
    <Icon name="file" className="size-4 shrink-0 text-muted-foreground" />
    <p className="min-w-0 flex-1 text-muted-foreground">{text}</p>
    {children}
  </div>
);

/** One changed file: its header, its diff, and the conversations on the diff's lines. */
const FileCardInner: React.FC<{
  file: GitHubPullRequestFile;
  isCollapsed: boolean;
  onCollapse: (filename: string, isCollapsed: boolean) => void;
  isViewed: boolean;
  onViewed: (filename: string, isViewed: boolean) => void;
  url: string | null;
  threads: GitHubReviewThread[];
  directory: string;
  repo: string;
  number: number;
  github: GitHubAPI;
  access: ViewerAccess;
}> = ({ file, isCollapsed, onCollapse, isViewed, onViewed, url, threads, directory, repo, number, github, access }) => {
  const { filename, patch } = file;
  const pendingComments = usePendingReview(repo, number, 'comments');
  const pendings = React.useMemo(() => pendingComments.filter(({ path }) => path === filename), [pendingComments, filename]);
  const [draft, setDraft] = React.useState<DiffLine | null>(null);
  const [showsLarge, setShowsLarge] = React.useState(false);
  const { send, isSending } = useSendGitHubContextToComposer({ directory, repo, number, github });
  const fileDiff = React.useMemo(() => (patch ? fileDiffFromPatch(filename, patch) : null), [filename, patch]);
  const commentGate = React.useMemo(() => gateComment(access), [access]);
  const resolveGate = React.useMemo(() => gate(needsPush(access, 'resolve threads')), [access]);

  const canDraft = commentGate.allowed && draft === null;
  // GitHub takes one line for each comment, so a selection stands for its last line.
  const draftAt = React.useCallback((range: SelectedLineRange | null) => {
    if (range) setDraft({ side: range.endSide ?? range.side ?? 'additions', lineNumber: range.end });
  }, []);

  const { annotations, lost } = React.useMemo(() => {
    const talks = new Map<string, DiffLineAnnotation<LineTalk>>();
    const talkAt = ({ side, lineNumber }: DiffLine): LineTalk => {
      const key = `${side}:${lineNumber}`;
      let talk = talks.get(key);
      if (!talk) talks.set(key, talk = { side, lineNumber, metadata: { threads: [], pendings: [], isDrafting: false } });
      return talk.metadata;
    };
    const isInDiff = ({ side, lineNumber }: DiffLine) => fileDiff?.hunks.some((hunk) => (side === 'deletions'
      ? lineNumber >= hunk.deletionStart && lineNumber < hunk.deletionStart + hunk.deletionCount
      : lineNumber >= hunk.additionStart && lineNumber < hunk.additionStart + hunk.additionCount));
    const lost: GitHubReviewThread[] = [];
    for (const thread of threads) {
      const lineNumber = thread.line ?? thread.originalLine ?? 0;
      const sides = thread.diffSide === 'LEFT' ? ['deletions'] as const : thread.diffSide === 'RIGHT' ? ['additions'] as const : ['additions', 'deletions'] as const;
      const side = sides.find((candidate) => isInDiff({ side: candidate, lineNumber }));
      if (side) talkAt({ side, lineNumber }).threads.push(thread);
      else lost.push(thread);
    }
    for (const pending of pendings) {
      talkAt({ side: pending.side === 'LEFT' ? 'deletions' : 'additions', lineNumber: pending.line }).pendings.push(pending);
    }
    if (draft) talkAt(draft).isDrafting = true;
    return { annotations: [...talks.values()], lost };
  }, [threads, pendings, draft, fileDiff]);

  const actOnThread = React.useCallback(async (
    thread: GitHubReviewThread,
    action: Parameters<GitHubAPI['pullThread']>[4],
    done: string,
    failed: string,
  ): Promise<boolean> => {
    const { ok } = await useGitHubPullRequestsStore.getState().threadAction(directory, repo, number, thread.id, action, github);
    if (ok) toast.success(done);
    else toast.error(failed);
    return ok;
  }, [directory, repo, number, github]);

  const renderThread = React.useCallback((thread: GitHubReviewThread) => (
    <ReviewThread
      key={thread.id}
      thread={thread}
      replyGate={commentGate}
      resolveGate={resolveGate}
      onReply={async (body) => {
        const commentId = thread.comments.at(-1)?.id;
        if (typeof commentId === 'number') return actOnThread(thread, { action: 'reply', body, commentId }, 'Reply posted', 'Failed to post reply');
        toast.error('Cannot reply to this thread yet');
        return false;
      }}
      onToggleResolved={() => actOnThread(
        thread,
        { action: thread.resolved ? 'unresolve' : 'resolve' },
        thread.resolved ? 'Thread reopened' : 'Thread resolved',
        'Failed to update thread',
      )}
    />
  ), [commentGate, resolveGate, actOnThread]);

  const renderAnnotation = React.useCallback(({ side, lineNumber, metadata }: DiffLineAnnotation<LineTalk>) => (
    <div className="flex flex-col gap-1.5 px-3 py-2 font-sans" contentEditable={false} onPointerDown={(event) => event.stopPropagation()}>
      {metadata.threads.map(renderThread)}
      {metadata.pendings.map(({ id, body }) => (
        <PendingComment
          key={id}
          body={body}
          onDiscard={() => updatePendingReview(repo, number, ({ comments }) => ({ comments: comments.filter((comment) => comment.id !== id) }))}
        />
      ))}
      {metadata.isDrafting ? (
        <LineDraft
          place={`${filename}:${lineNumber}`}
          isSending={isSending}
          onCancel={() => setDraft(null)}
          onAdd={(body) => {
            const comment = { id: createBrowserUuid(), path: filename, body, line: lineNumber, side: side === 'deletions' ? 'LEFT' as const : 'RIGHT' as const };
            updatePendingReview(repo, number, ({ comments }) => ({ comments: [...comments, comment] }));
            setDraft(null);
            toast.success('Added to review');
          }}
          onSendToAgent={(body) => void send('lines', `${filename} line ${lineNumber} ("${body}")`)}
        />
      ) : null}
    </div>
  ), [renderThread, repo, number, filename, isSending, send]);

  const status = fileStatus(file);
  const { dir, base } = splitFilePath(filename);
  const openThreads = threads.filter((thread) => !thread.resolved).length;
  const talkTitle = [
    threads.length > 0 && `${threads.length} ${threads.length === 1 ? 'conversation' : 'conversations'}`,
    pendings.length > 0 && `${pendings.length} pending`,
  ].filter(Boolean).join(', ');

  return (
    <article className="overflow-clip rounded-md border border-border/60">
      <div className="sticky top-8 z-[5] flex items-center gap-1.5 bg-[var(--surface-muted)] px-2 py-1.5">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={() => onCollapse(filename, !isCollapsed)}
          aria-label={isCollapsed ? `Expand ${filename}` : `Collapse ${filename}`}
          title={isCollapsed ? 'Expand' : 'Collapse'}
          className="size-6"
        >
          <Icon name={isCollapsed ? 'arrow-right-s' : 'arrow-down-s'} className="size-4" />
        </Button>
        <Icon name={status.icon} className={cn('size-3.5 shrink-0', status.tint)} />
        <span className="min-w-0 flex-1 truncate font-mono typography-micro" title={filename}>
          {dir ? <span className="text-muted-foreground">{dir}/</span> : null}
          <span className="text-foreground">{base}</span>
        </span>
        {status.letter ? <span className={cn('shrink-0 rounded px-1 font-mono typography-micro', status.tint)} title={file.status ?? undefined}>{status.letter}</span> : null}
        <GitHubDiffStat additions={file.additions} deletions={file.deletions} className="typography-micro" />
        {talkTitle ? (
          <span className="inline-flex shrink-0 items-center gap-1 typography-micro tabular-nums text-muted-foreground" title={talkTitle}>
            <Icon name="chat-1" className="size-3.5" />
            {threads.length > 0 ? <span>{openThreads || threads.length}</span> : null}
            {pendings.length > 0 ? <span>+{pendings.length}</span> : null}
          </span>
        ) : null}
        <span className="inline-flex shrink-0 items-center gap-1.5">
          <Checkbox
            checked={isViewed}
            onChange={(next) => onViewed(filename, next)}
            ariaLabel={isViewed ? `Mark ${filename} as not viewed` : `Mark ${filename} as viewed`}
          />
          <span className="typography-micro text-muted-foreground">Viewed</span>
        </span>
        <Button type="button" variant="ghost" size="xs" onClick={() => void send('file', filename)} disabled={isSending} aria-label={`Send ${filename} to agent`}>
          Send to agent
        </Button>
      </div>
      {!isCollapsed ? (
        <div className="flex flex-col gap-2 p-2">
          {lost.length > 0 ? (
            <div className="flex flex-col gap-1.5 rounded-md bg-[var(--surface-muted)] px-2 py-2">
              <p className="typography-micro text-muted-foreground">
                Other conversations ({lost.length}) — {lost.length === 1 ? 'this line is' : 'these lines are'} no longer in the diff
              </p>
              {lost.map(renderThread)}
            </div>
          ) : null}
          {!fileDiff ? (
            <NoDiff text="Diff not available for this file.">
              {url ? (
                <Button type="button" variant="link" size="sm" asChild>
                  <a href={url} target="_blank" rel="noreferrer">Open on GitHub</a>
                </Button>
              ) : null}
            </NoDiff>
          ) : isLargeFile(file) && !showsLarge && !isViewed ? (
            <NoDiff text={`Large diff — ${changedLines(file)} changed lines`}>
              <Button type="button" variant="outline" size="sm" onClick={() => setShowsLarge(true)}>Load diff</Button>
            </NoDiff>
          ) : (
            <div className="min-h-24 overflow-clip">
              <PierreDiffViewer
                fileDiff={fileDiff}
                language={getLanguageFromExtension(filename) ?? 'text'}
                fileName={filename}
                renderSideBySide={false}
                enableGutterUtility={canDraft}
                enableLineSelection={canDraft}
                onGutterUtilityClick={draftAt}
                onLineSelectionEnd={draftAt}
                lineAnnotations={annotations}
                renderAnnotation={renderAnnotation}
              />
            </div>
          )}
        </div>
      ) : null}
    </article>
  );
};

/** Memoized: collapsing or marking one file must not draw every other diff again. */
export const FileCard = React.memo(FileCardInner);
