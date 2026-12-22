import React from 'react';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubTrigger, ContextMenuTrigger } from '@/components/ui/context-menu';
import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { MiddleTruncate } from '@/components/ui/MiddleTruncate';
import { ProjectIcon } from '@/components/ui/ProjectIcon';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { toast } from '@/components/ui';
import { SessionActivityDuration } from '@/components/session/SessionActivityDuration';
import { SessionSandboxMark } from '@/components/session/SessionSandboxMark';
import { titleSwapClassName, useGeneratedTitleSwap } from '@/components/session/useGeneratedTitleSwap';
import { openPullRequestInSurface } from '@/components/views/github/openPullRequestInSurface';
import { useShiftKeyHeld } from '@/hooks/useShiftKeyHeld';
import { getSessionDisplayTitle } from '@/lib/chat/sessionTitle';
import { copyTextToClipboard } from '@/lib/clipboard';
import { canUseElectronDesktopIPC, invokeDesktop } from '@/lib/desktop';
import { exportSession } from '@/lib/exportSession';
import { getRuntimeBearerTokenSync } from '@/lib/runtime-auth';
import { getRuntimeApiBaseUrl } from '@/lib/runtime-switch';
import { formatSnoozeWake, resolveSnoozePresets } from '@/lib/sessionShelf';
import { cn } from '@/lib/utils';
import { useGitBranchLabel, useIsGitRepo } from '@/stores/useGitStore';
import { getGitHubPrStatusKey, useEnsureGitHubPrStatus, usePrVisualSummary } from '@/stores/useGitHubPrStatusStore';
import { useGitHubSelectedRepo } from '@/stores/useGitHubScopeStore';
import { useSessionMultiSelectStore } from '@/stores/useSessionMultiSelectStore';
import { isSessionPinned, useSessionPinnedStore } from '@/stores/useSessionPinnedStore';
import { useSessionShelfStore } from '@/stores/useSessionShelfStore';
import { streamPerfCount } from '@/stores/utils/streamDebug';
import { useSessionUnseenCount } from '@/sync/notification-store';
import { useHasSessionActivityDuration } from '@/sync/session-activity-timing';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useGlobalSessionStatus, useSessionPendingInput, useSessionTitleGenerating } from '@/sync/sync-context';
import { getForkBackgroundColor, getForkColor } from './forkColor';
import { renderHighlightedText } from './highlightedText';
import { updateSessionShelf } from './hooks/useSessionShelves';
import { formatNeedsInputLabel, resolveSessionAttention } from './sessionAttention';
import { DraggableSessionRow } from './DraggableSessionRow';
import { SessionNeedsInputIndicator } from './SessionNeedsInputIndicator';
import { holdSessionRowPosition } from './sessionRowAnchor';
import { SessionRowVariantContext, treeRowGapClassName, treeRowSpacingClassName } from './sessionRowVariant';
import { SessionShelfRowContext } from './sessionShelfRowContext';
import { SessionUnreadDot } from './SessionUnreadDot';
import { useSidebar } from './sidebarContext';
import { HOME_PROJECT_ID, type SessionNode, type SidebarProject } from './types';
import { formatSessionCompactDateLabel } from './utils';
import { normalizePath } from '@/lib/pathNormalization';

const focusRing = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50';

type PrSummary = NonNullable<ReturnType<typeof usePrVisualSummary>>;

const prStatusLabel = ({ visualState, mergeableState, checksState }: PrSummary): string => {
  switch (visualState) {
    case 'merged': return 'Merged';
    case 'open': return mergeableState === 'clean' || checksState === 'success' ? 'Ready to merge' : 'PR open';
    case 'blocked': return mergeableState === 'dirty' ? 'Merge conflicts' : 'Merge blocked';
    case 'draft': return 'Draft PR';
    case 'closed': return 'Closed';
  }
};

/** The pull request of the row's branch; opens it when its repository is known. */
const PrBadge: React.FC<{ directory: string; pr: PrSummary; number: number }> = ({ directory, pr, number }) => {
  const repo = useGitHubSelectedRepo(directory);
  const status = prStatusLabel(pr);
  const stop = (event: React.SyntheticEvent) => { event.stopPropagation(); event.preventDefault(); };
  const open = (event: React.SyntheticEvent) => {
    stop(event);
    openPullRequestInSurface(directory, repo!, number);
  };
  // It sits inside the row's <button>, so it cannot be a <button> itself.
  const button = repo ? {
    role: 'button',
    tabIndex: 0,
    onClick: open,
    onDoubleClick: stop,
    onKeyDown: (event: React.KeyboardEvent) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      // A held key must not open the pull request on every repeat.
      if (event.repeat) stop(event);
      else open(event);
    },
    'aria-label': `Open pull request #${number}, ${status}, in Pull requests`,
  } : {};
  return (
    <span
      {...button}
      className={cn('inline-flex shrink-0 items-center gap-1', repo && 'cursor-pointer rounded hover:bg-interactive-hover', repo && focusRing)}
      style={{ color: `var(--pr-${pr.visualState})` }}
      title={`PR #${number} — ${status}${repo ? '. Open in Pull requests' : ''}`}
    >
      <Icon name="git-pull-request" className="size-3.5 shrink-0" />
      <span>#{number}</span>
    </span>
  );
};

/** An action that takes the place of the row's time on hover. */
const QuickAction: React.FC<{ label: string; hint?: string; icon: IconName; danger?: boolean; onPress: (event: React.MouseEvent) => void }> = ({
  label, hint = label, icon, danger, onPress,
}) => {
  // Keeps a press from starting a drag, moving focus, or opening the row.
  const hold = (event: React.SyntheticEvent) => { event.preventDefault(); event.stopPropagation(); };
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          className={cn(
            'inline-flex size-6 items-center justify-center rounded-md transition-colors hover:bg-interactive-active',
            danger ? 'text-destructive' : 'text-muted-foreground hover:text-foreground',
            focusRing,
          )}
          onPointerDown={hold}
          onMouseDown={hold}
          onKeyDown={(event) => event.stopPropagation()}
          onClick={(event) => { hold(event); onPress(event); }}
        >
          <Icon name={icon} className="size-4" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={6}>{hint}</TooltipContent>
    </Tooltip>
  );
};

/** On its own so that Shift re-renders these buttons and not every row. */
const ArchiveOrDelete: React.FC<{ onArchive: () => void; onDelete: () => void }> = ({ onArchive, onDelete }) => {
  const shiftHeld = useShiftKeyHeld();
  return (
    <QuickAction
      label={shiftHeld ? 'Delete' : 'Archive'}
      icon={shiftHeld ? 'delete-bin' : 'inbox-archive'}
      danger={shiftHeld}
      onPress={(event) => (shiftHeld || event.shiftKey ? onDelete() : onArchive())}
    />
  );
};

/** Enter, the check mark or a press elsewhere saves; Escape and the cross do not. */
const RenameForm: React.FC<{ sessionId: string; title: string; compact: boolean; onDone: () => void }> = ({ sessionId, title, compact, onDone }) => {
  const [draft, setDraft] = React.useState(title);
  const formRef = React.useRef<HTMLFormElement>(null);
  const savingRef = React.useRef(false);
  const save = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    const next = draft.trim();
    try {
      if (next && next !== title) await useSessionUIStore.getState().updateSessionTitle(sessionId, next);
    } catch (error) {
      console.warn('[session-sidebar] rename failed', error);
      toast.error('Could not rename the session');
    }
    onDone();
  };
  const saveRef = React.useRef(save);
  saveRef.current = save;
  React.useEffect(() => {
    const onMouseDown = (event: MouseEvent) => {
      if (!formRef.current?.contains(event.target as Node)) void saveRef.current();
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, []);

  return (
    <form
      ref={formRef}
      data-session-rename-form={sessionId}
      className={cn('flex min-w-0 flex-1 items-center gap-2', compact ? 'min-h-5' : 'min-h-8')}
      onPointerDown={(event) => event.stopPropagation()}
      onSubmit={(event) => { event.preventDefault(); void save(); }}
    >
      <input
        autoFocus
        value={draft}
        placeholder="Rename"
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Escape') onDone();
        }}
        className="min-w-0 flex-1 bg-transparent typography-ui-label text-foreground outline-none placeholder:text-muted-foreground"
      />
      <button type="submit" aria-label="Save session name" title="Save session name" className={cn('shrink-0 text-muted-foreground hover:text-foreground', focusRing)}>
        <Icon name="check" className="size-4" />
      </button>
      <button type="button" onClick={onDone} aria-label="Cancel renaming session" title="Cancel renaming session" className={cn('shrink-0 text-muted-foreground hover:text-foreground', focusRing)}>
        <Icon name="close" className="size-4" />
      </button>
    </form>
  );
};

const MenuItem: React.FC<{ icon: IconName; label: string; disabled?: boolean; danger?: boolean; onClick: () => void }> = ({ icon, label, danger, ...props }) => (
  <ContextMenuItem {...props} className={danger ? 'text-destructive focus:text-destructive' : undefined}>
    <Icon name={icon} className="mr-1 size-4" />
    {label}
  </ContextMenuItem>
);

const copySessionId = async (sessionId: string) => {
  const result = await copyTextToClipboard(sessionId).catch(() => null);
  if (result?.ok) toast.success('Session ID copied');
  else toast.error('Failed to copy session ID');
};

const restoreSession = async (sessionId: string) => {
  if (await useSessionUIStore.getState().unarchiveSession(sessionId)) toast.success('Session unarchived');
  else toast.error('Could not unarchive the session');
};

const openMiniChatWindow = (sessionId: string, directory: string) => {
  invokeDesktop('desktop_open_session_mini_chat_window', {
    sessionId,
    directory,
    apiBaseUrl: getRuntimeApiBaseUrl(),
    clientToken: getRuntimeBearerTokenSync(),
  }).catch((error) => console.warn('[session-sidebar] failed to open mini chat window', error));
};

interface SessionRowProps {
  node: SessionNode;
  project: SidebarProject;
  /** Lists that mix folders name each session's folder. */
  showFolder?: boolean;
}

const SessionRowComponent: React.FC<SessionRowProps> = ({ node, project, showFolder = false }) => {
  streamPerfCount('ui.sidebar_session_node.render');
  const { alwaysShowActions, allowQuickArchive, query, select, archive, remove } = useSidebar();
  const { session, worktree } = node;
  const { id } = session;
  const isTree = React.useContext(SessionRowVariantContext) === 'tree';
  const isHome = project.id === HOME_PROJECT_ID;
  const directory = normalizePath(session.directory) ?? (isHome ? null : project.normalizedPath);
  const archived = Boolean(session.time?.archived);
  const isActive = useSessionUIStore((state) => state.currentSessionId === id);
  const isPinned = useSessionPinnedStore((state) => isSessionPinned(state.ids, directory, id));

  const selecting = useSessionMultiSelectStore((state) => state.enabled);
  const isSelected = useSessionMultiSelectStore((state) => state.selectedIds.has(id));

  // The folder's own branch is on the header and composer, so a card names its
  // branch only when the session runs somewhere else on a different one.
  const liveBranch = useGitBranchLabel(directory);
  const directoryIsRepo = useIsGitRepo(directory) === true;
  const folderPath = isHome ? null : project.normalizedPath;
  const folderBranch = useGitBranchLabel(folderPath);
  const branch = worktree?.branch || (liveBranch !== 'HEAD' && liveBranch) || null;
  const sharesFolderBranch = directory === folderPath || (branch !== null && branch === folderBranch);
  const shownBranch = sharesFolderBranch ? null : branch;
  const isRepo = !sharesFolderBranch && (directoryIsRepo || Boolean(branch || worktree));

  const prDirectory = normalizePath(worktree?.path) ?? directory;
  const pr = usePrVisualSummary(branch && prDirectory ? getGitHubPrStatusKey(prDirectory, branch) : null);
  useEnsureGitHubPrStatus(prDirectory, branch);

  const status = useGlobalSessionStatus(id)?.type;
  const isWorking = status === 'busy' || status === 'retry';
  const showTurnTime = useHasSessionActivityDuration(id, isWorking) && isWorking;
  const unseenCount = useSessionUnseenCount(id);
  const pendingInput = useSessionPendingInput(id);
  const attention = resolveSessionAttention({ pendingInput, isStreaming: isWorking, unseenCount, isActive });
  const needsInput = attention === 'needs-input';
  const needsInputDot = needsInput ? (
    <SessionNeedsInputIndicator label={pendingInput ? formatNeedsInputLabel(pendingInput.kind, pendingInput.count) : 'Needs input'} />
  ) : null;

  const shelfRows = React.useContext(SessionShelfRowContext);
  const shelf = archived ? null : shelfRows?.sectionById.get(id) ?? null;
  const isSnoozed = shelf === 'snoozed';
  const snoozedUntil = useSessionShelfStore((state) => (isSnoozed ? state.entries[id]?.snoozedUntil ?? null : null));
  const isBackFromSnooze = shelf !== null && !isSnoozed && Boolean(shelfRows?.wokeIds.has(id));
  const snooze = (until: number) => updateSessionShelf(id, { snoozedUntil: until }, directory, 'Could not snooze the session');
  const wake = () => updateSessionShelf(id, { snoozedUntil: null }, directory, 'Could not wake the session');

  const title = getSessionDisplayTitle(session, 'Untitled session');
  // A generated title fades in over the prompt title it replaces.
  const shownTitle = useGeneratedTitleSwap(id, title, useSessionTitleGenerating(id));
  const time = formatSessionCompactDateLabel(session.time?.updated || session.time?.created || Date.now());
  // A snoozed row shows when it wakes; one back from a snooze says so until opened.
  const snoozeLabel = snoozedUntil !== null ? formatSnoozeWake(snoozedUntil, Date.now()) : isBackFromSnooze ? 'Woke' : null;
  // Snoozed and archived rows are put away, so they read quieter.
  const isPutAway = isSnoozed || archived;

  const [renaming, setRenaming] = React.useState(false);
  const [menuOpen, setMenuOpen] = React.useState(false);
  // Renaming starts once the menu is gone, or the menu takes the focus back.
  const renameNextRef = React.useRef(false);

  const hasQuickAction = !archived && allowQuickArchive;
  const quickActionPinned = hasQuickAction && (alwaysShowActions || menuOpen);
  // Tree rows show the working mark in their leading gutter instead.
  const showWorkingOverlay = isWorking && !isTree && !quickActionPinned && !renaming;
  const showInlineTurnTime = showTurnTime && !showWorkingOverlay;
  const hasBranchMeta = Boolean(shownBranch) || isRepo;
  const hasPrBadge = pr?.number != null && prDirectory !== null;
  const hasTrailingMeta = (showFolder && hasBranchMeta) || hasPrBadge || showInlineTurnTime;

  const highlighted = isActive || isSelected;
  const forkColored = Boolean(getForkColor(node.forkColorId));
  const forkBackground = getForkBackgroundColor(node.forkColorId, { active: highlighted });

  const pressOpensMenuRef = React.useRef(false);
  const handlePress = (event: React.MouseEvent<HTMLElement>) => {
    if (pressOpensMenuRef.current) return;
    if (selecting) {
      const selection = useSessionMultiSelectStore.getState();
      if (event.shiftKey) {
        const rows = [...document.querySelectorAll<HTMLElement>('[data-session-row]')];
        selection.selectRangeTo(id, rows.map((row) => row.dataset.sessionRow ?? ''));
      } else {
        selection.toggle(id);
      }
      return;
    }
    holdSessionRowPosition(event.currentTarget);
    select(id, directory);
  };

  const branchMeta = shownBranch ? (
    <span className={cn('inline-flex min-w-0 items-center gap-1', !showFolder && 'flex-1')}>
      <Icon name="git-branch" className="size-3 shrink-0" style={pr ? { color: `var(--pr-${pr.visualState})` } : undefined} />
      <MiddleTruncate value={shownBranch} />
    </span>
  ) : isRepo ? (
    <span className="inline-flex shrink-0 items-center gap-1">
      <Icon name="git-repository" className="size-3 shrink-0" />
      <span>git</span>
    </span>
  ) : null;

  return (
    <DraggableSessionRow sessionId={id} sessionDirectory={directory} sessionTitle={title}>
      <ContextMenu
        open={menuOpen}
        onOpenChange={setMenuOpen}
        onOpenChangeComplete={(open) => {
          if (open || !renameNextRef.current) return;
          renameNextRef.current = false;
          setRenaming(true);
        }}
      >
        <ContextMenuTrigger
          render={(
            <div
              data-session-row={id}
              data-session-archived={archived ? '1' : '0'}
              data-fork-color={forkColored ? node.forkColorId : undefined}
              data-global-session={isHome ? '1' : undefined}
              data-sidebar-tree-row={isTree ? '' : undefined}
              onMouseDown={(event) => {
                // A right press, or Control on a Mac, opens the menu; the click that may follow is not a press.
                pressOpensMenuRef.current = event.button === 2 || (event.button === 0 && event.ctrlKey && !selecting);
              }}
              onClick={(event) => {
                if (!(event.target as HTMLElement).closest('button, input')) handlePress(event);
              }}
              style={forkBackground ? { backgroundColor: forkBackground } : undefined}
              className={cn(
                'group relative flex cursor-pointer items-start px-3 transition-colors',
                isTree ? treeRowSpacingClassName : 'my-1 rounded-xl py-2.5',
                forkBackground ? 'hover:brightness-[1.07] dark:hover:brightness-[1.18]' : 'hover:bg-interactive-hover',
                !forkBackground && highlighted && 'bg-interactive-selection',
              )}
            />
          )}
        >
          <div
            className={cn('flex min-w-0 flex-1 items-start', showWorkingOverlay && 'oc-session-row-working-fade')}
            data-clear-on-hover={showWorkingOverlay && hasQuickAction ? 'true' : undefined}
            data-working-duration={showWorkingOverlay && showTurnTime ? 'true' : undefined}
          >
            <div className={cn('flex min-w-0 flex-1 items-center', isTree ? treeRowGapClassName : 'gap-1.5')}>
              {isTree ? (
                // As wide as the folder header's icon, so titles start under the folder's name.
                <span data-session-row-gutter className="inline-flex size-4 shrink-0 items-center justify-center">
                  {isWorking && !needsInput ? <WorkingMark size="sm" className="shrink-0 text-primary" /> : null}
                </span>
              ) : null}
              {renaming ? (
                <RenameForm sessionId={id} title={title} compact={isTree} onDone={() => setRenaming(false)} />
              ) : (
                <button
                  type="button"
                  onClick={handlePress}
                  onDoubleClick={(event) => { event.stopPropagation(); setRenaming(true); }}
                  className={cn('flex min-w-0 flex-1 cursor-pointer select-none flex-col gap-1.5 overflow-hidden text-left text-foreground', focusRing)}
                >
                  <div className={cn('flex w-full min-w-0 flex-1 gap-1.5 overflow-hidden', isTree ? 'items-center' : 'items-start')}>
                    {/* The weight never changes with selection: a heavier title is wider, so it would jump. */}
                    <div
                      className={cn(
                        'block min-w-0 flex-1 truncate typography-ui-label font-normal',
                        isPutAway && !isActive ? 'text-muted-foreground group-hover:text-foreground' : 'text-foreground',
                        titleSwapClassName(shownTitle.hidden),
                      )}
                    >
                      {renderHighlightedText(shownTitle.text, query)}
                    </div>
                    <SessionSandboxMark sessionId={id} className={cn(!isTree && 'mt-0.5')} />
                    {isPinned ? <Icon name="pushpin" aria-label="Pinned session" className={cn('size-3 shrink-0 text-primary', !isTree && 'mt-1')} /> : null}
                    {/* Reserves the width of the trailing status, which is laid over
                        the row so the details line can use the full width. */}
                    <span
                      aria-hidden="true"
                      className={cn('invisible ml-1 min-w-6 shrink-0 whitespace-nowrap typography-micro', snoozeLabel && attention !== 'unread' && 'pl-4')}
                    >
                      {attention === 'unread' ? null : snoozeLabel ?? time}
                    </span>
                  </div>

                  {!isTree && (showFolder || hasBranchMeta || hasTrailingMeta) ? (
                    <div className={cn('flex w-full min-w-0 items-center justify-between gap-2 overflow-hidden typography-micro leading-4 font-normal', isPutAway ? 'text-subtle-foreground' : 'text-muted-foreground')}>
                      {showFolder ? (
                        <span className={cn('inline-flex min-w-0 items-center gap-1', hasTrailingMeta ? 'max-w-[60%] shrink-0' : 'flex-1')}>
                          {folderPath
                            ? <ProjectIcon directory={folderPath} label={project.label} className="size-3 shrink-0" />
                            : <Icon name="folder" className="size-3 shrink-0" />}
                          <span className="truncate">{project.label}</span>
                        </span>
                      ) : branchMeta}
                      {hasTrailingMeta ? (
                        <span className={cn('ml-auto flex min-w-0 items-center justify-end gap-2 overflow-hidden', showFolder ? 'flex-1' : 'shrink-0')}>
                          {showFolder ? branchMeta : null}
                          {hasPrBadge ? <PrBadge directory={prDirectory!} pr={pr!} number={pr!.number!} /> : null}
                          {showInlineTurnTime ? <SessionActivityDuration sessionId={id} running className="shrink-0 text-subtle-foreground" /> : null}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </button>
              )}
            </div>

            {renaming ? null : (
              // A tree row is one line, so its status centres on the row; that also
              // holds where touch layouts set the row's height (see mobile.css).
              <div className={cn('absolute right-3 flex h-5 min-w-6 items-center justify-end', isTree ? 'top-1/2 -translate-y-1/2' : 'top-2.5')}>
                <div className={cn('flex items-center justify-end', quickActionPinned ? 'opacity-0' : hasQuickAction && 'group-hover:opacity-0 group-focus-within:opacity-0')}>
                  {needsInputDot && !showWorkingOverlay ? needsInputDot : attention === 'unread' ? (
                    <SessionUnreadDot label="Session complete" />
                  ) : snoozeLabel ? (
                    <span
                      className="inline-flex items-center gap-1 whitespace-nowrap typography-micro text-muted-foreground"
                      title={snoozedUntil !== null ? `Snoozed until ${new Date(snoozedUntil).toLocaleString()}` : 'Back from snooze'}
                    >
                      <Icon name="alarm" className="size-3 shrink-0" />
                      {snoozeLabel}
                    </span>
                  ) : (
                    <span className="whitespace-nowrap typography-micro text-subtle-foreground">{time}</span>
                  )}
                </div>
                {hasQuickAction ? (
                  <div
                    className={cn(
                      'absolute inset-0 flex items-center justify-end',
                      quickActionPinned
                        ? 'opacity-100'
                        : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100',
                    )}
                  >
                    {isSnoozed
                      ? <QuickAction label="Wake" hint="Wake now: back to the list" icon="alarm" onPress={wake} />
                      : <ArchiveOrDelete onArchive={() => archive(session)} onDelete={() => remove(session, { skipConfirm: true })} />}
                  </div>
                ) : null}
              </div>
            )}
          </div>

          {showWorkingOverlay ? (
            <span
              data-session-working
              className={cn(
                'pointer-events-none absolute inset-y-0 right-0 flex items-center rounded-r-[inherit] pr-3 transition-opacity',
                hasQuickAction && 'group-hover:opacity-0 group-focus-within:opacity-0',
              )}
            >
              {needsInput ? null : (
                <span aria-hidden="true" className="oc-session-row-working-aura absolute inset-y-0 right-0 w-24 rounded-r-[inherit] bg-gradient-to-l from-primary/15 to-transparent" />
              )}
              {/* On the row's two lines: the mark stands where the time is, the turn
                  time where the details line ends, so neither moves the row. */}
              <span className="relative flex flex-col items-end gap-1.5">
                <span className="flex h-5 items-center">
                  {needsInputDot
                    ? <span className="inline-flex size-3 shrink-0 items-center justify-center">{needsInputDot}</span>
                    : <WorkingMark size="sm" className="shrink-0 text-primary" />}
                </span>
                {showTurnTime ? <SessionActivityDuration sessionId={id} running className="typography-micro leading-4" /> : null}
              </span>
            </span>
          ) : null}
        </ContextMenuTrigger>
        <ContextMenuContent className="min-w-[180px]" finalFocus={() => !renameNextRef.current}>
          <MenuItem icon="pencil-ai" label="Rename" onClick={() => { renameNextRef.current = true; }} />
          <MenuItem icon="file-copy" label="Copy session ID" onClick={() => void copySessionId(id)} />
          <MenuItem
            icon={isPinned ? 'unpin' : 'pushpin'}
            label={isPinned ? 'Unpin session' : 'Pin session'}
            onClick={() => { if (directory) useSessionPinnedStore.getState().toggle({ directory, sessionId: id }); }}
          />
          {isSnoozed ? <MenuItem icon="alarm" label="Wake session" onClick={wake} /> : shelf ? (
            <ContextMenuSub>
              <ContextMenuSubTrigger>
                <Icon name="alarm" className="mr-1 size-4" />
                Snooze
              </ContextMenuSubTrigger>
              <ContextMenuContent className="min-w-[200px]">
                {resolveSnoozePresets(new Date()).map((preset) => (
                  <ContextMenuItem key={preset.id} onClick={() => snooze(preset.snoozedUntil)}>
                    <span className="flex-1">{preset.label}</span>
                    <span className="ml-4 typography-micro text-muted-foreground tabular-nums">{preset.whenLabel}</span>
                  </ContextMenuItem>
                ))}
              </ContextMenuContent>
            </ContextMenuSub>
          ) : null}
          <MenuItem icon="download" label="Export Markdown" onClick={() => void exportSession({ id, title: session.title, directory })} />
          {canUseElectronDesktopIPC() ? (
            <MenuItem icon="window" label="Open in Mini Chat window" disabled={!directory} onClick={() => openMiniChatWindow(id, directory!)} />
          ) : null}
          <ContextMenuSeparator />
          {archived
            ? <MenuItem icon="inbox-unarchive" label="Unarchive" onClick={() => void restoreSession(id)} />
            : <MenuItem icon="inbox-archive" label="Archive" onClick={() => archive(session)} />}
          <MenuItem icon="delete-bin" label="Delete" danger onClick={() => remove(session)} />
        </ContextMenuContent>
      </ContextMenu>
    </DraggableSessionRow>
  );
};

/** One session in any of the sidebar's lists. Lists rebuild their nodes, so only what a row shows counts as a change. */
export const SessionRow = React.memo(SessionRowComponent, (before, after) => (
  before.node.session === after.node.session
  && before.node.worktree === after.node.worktree
  && before.node.forkColorId === after.node.forkColorId
  && before.project === after.project
  && before.showFolder === after.showFolder
));
