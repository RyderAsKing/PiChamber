import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { MiddleTruncate } from '@/components/ui/MiddleTruncate';
import { MobileOverlayPanel } from '@/components/ui/MobileOverlayPanel';
import { ProjectIcon } from '@/components/ui/ProjectIcon';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { copyWithToast } from '@/lib/copyWithToast';
import { normalizePath } from '@/lib/pathNormalization';
import { getProjectDisplayLabel } from '@/lib/projectDisplayLabel';
import { sessionEvents } from '@/lib/sessionEvents';
import { cn } from '@/lib/utils';
import { useGitStore, useIsGitRepo } from '@/stores/useGitStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useIsMiniChat } from '../../chatSurfaceContext';
import { PendingChangesBar } from '../../PendingChangesBar';
import { GLOBAL_PROJECT_ID } from '@/sync/global-session-directory';
import type { DraftTargetProject } from '../state/draftTargetProjects';
import { useDraftTarget, type DraftTarget } from '../state/useDraftTarget';

type Target = DraftTarget & { project: DraftTargetProject };

const MAX_PROJECT_LENGTH = 20;
const MAX_BRANCH_LENGTH = 24;

const shorten = (name: string, length: number) => (name.length <= length ? name : `${name.slice(0, length - 1)}…`);

function ProjectLabel({ project, short = false }: { project: DraftTargetProject; short?: boolean }) {
  const name = getProjectDisplayLabel(project);
  const isWorktree = project.kind === 'worktree';
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-muted-foreground" title={name}>
      {isWorktree || project.id === GLOBAL_PROJECT_ID
        ? <Icon name={isWorktree ? 'git-branch' : 'home'} className="size-3.5 shrink-0" />
        : <ProjectIcon directory={project.path} label={name} className="size-3.5" />}
      {isWorktree
        // A worktree is named by its branch, whose end tells it apart.
        ? <MiddleTruncate value={name} showTitle={false} style={short ? { maxWidth: `${MAX_PROJECT_LENGTH}ch` } : undefined} />
        : <span className="truncate">{short ? shorten(name, MAX_PROJECT_LENGTH) : name}</span>}
    </span>
  );
}

function BranchLabel({ target: { branchLabel, newWorktree }, short = false }: { target: Target; short?: boolean }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5" title={branchLabel ?? undefined}>
      <Icon name="git-branch" className="size-3.5 shrink-0 text-muted-foreground" />
      {newWorktree && branchLabel ? <span className="shrink-0 text-subtle-foreground">from</span> : null}
      {branchLabel
        ? <MiddleTruncate value={branchLabel} showTitle={false} style={short ? { maxWidth: `${MAX_BRANCH_LENGTH}ch` } : undefined} />
        : <span className="truncate">Branch</span>}
    </span>
  );
}

function WorktreeToggle({ target: { newWorktree, setNewWorktree }, isPhone = false }: { target: Target; isPhone?: boolean }) {
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <Button
          variant={isPhone ? 'ghost' : 'chip'}
          size="xs"
          className={isPhone ? 'min-w-0 max-w-[48vw] shrink aria-pressed:bg-interactive-hover aria-pressed:text-foreground sm:max-w-none' : 'shrink-0 font-normal not-aria-pressed:border-transparent not-aria-pressed:text-muted-foreground'}
          aria-pressed={newWorktree}
          onClick={() => setNewWorktree(!newWorktree)}
        >
          <Icon name="git-branch" className="size-3.5" />
          <span className="truncate">New worktree</span>
          {newWorktree && !isPhone ? <Icon name="check" className="size-3.5" /> : null}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={6} className="max-w-72">
        Starts from the selected branch's latest commit. Uncommitted changes are not copied.
      </TooltipContent>
    </Tooltip>
  );
}

const SELECT_CLASS = 'h-7 min-w-0 w-fit max-w-[48vw] gap-1 border-transparent bg-transparent px-1.5 text-muted-foreground typography-meta font-normal hover:bg-transparent hover:text-foreground data-[popup-open]:bg-transparent [&_svg]:size-3.5 [&_svg]:opacity-70 sm:max-w-none';

/** A session's own project and branch are in the header, so only a new session shows them here. */
function DesktopTarget({ target, changes }: { target: Target; changes: React.ReactNode }) {
  const { isDraft, projects, project, branch, branches, loadingBranches, hasBranches, pickProject, pickBranch } = target;
  // An editor has one folder open, and works there.
  const hasEditor = Boolean(useRuntimeAPIs().editor);
  return (
    <div className="mb-3 flex min-w-0 w-full flex-wrap items-center justify-between gap-2 pl-2 pr-1">
      {/* The changes go below when they would leave this less than its basis. */}
      <div className={cn('flex min-w-0 items-center gap-1', isDraft && 'grow basis-80')}>
        {isDraft && !hasEditor ? (
          <Select value={project.id} onValueChange={pickProject}>
            {/* Folder and worktree keep their width; the branch middle-truncates instead. */}
            <SelectTrigger size="sm" className={cn(SELECT_CLASS, 'shrink-0')}>
              <SelectValue><ProjectLabel project={project} short /></SelectValue>
            </SelectTrigger>
            <SelectContent className="w-max min-w-48">
              {projects.map((option) => (
                <SelectItem key={option.id} value={option.id} className={cn('max-w-[24rem] truncate', option.kind === 'worktree' && 'pl-7')}>
                  <ProjectLabel project={option} />
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
        {isDraft && hasBranches ? (
          <>
            <Select value={branch ?? undefined} onValueChange={pickBranch} disabled={loadingBranches && branches.length === 0}>
              <SelectTrigger size="sm" className={SELECT_CLASS}>
                <SelectValue><BranchLabel target={target} /></SelectValue>
              </SelectTrigger>
              <SelectContent className="w-max min-w-56">
                <SelectGroup>
                  <SelectLabel>{loadingBranches ? 'Loading branches...' : 'Local branches'}</SelectLabel>
                  {branches.map(({ value, label }) => (
                    <SelectItem key={value} value={value} className="max-w-[28rem] truncate">{label}</SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            <WorktreeToggle target={target} />
          </>
        ) : null}
      </div>
      {changes ? <div className="ml-auto min-w-0 shrink-0">{changes}</div> : null}
    </div>
  );
}

interface SheetOption {
  id: string;
  /** What a search looks through. */
  text: string;
  label: React.ReactNode;
  indented?: boolean;
}

/** A phone's list of projects or branches, with a search once it is long. */
function TargetSheet({ title, searchLabel, options, selected, onPick, onClose }: {
  title: string;
  searchLabel: string;
  options: SheetOption[];
  selected: string | null;
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = React.useState('');
  const typed = query.trim().toLowerCase();
  return (
    <MobileOverlayPanel open title={title} onClose={onClose}>
      <div className="flex flex-col py-1">
        {options.length > 5 ? (
          <div className="px-3 pb-2 pt-1">
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={searchLabel}
              aria-label={searchLabel}
              className="h-8 typography-meta"
              autoFocus
            />
          </div>
        ) : null}
        <div className="max-h-[60vh] overflow-y-auto px-2">
          {options.filter(({ text }) => text.toLowerCase().includes(typed)).map(({ id, label, indented }) => (
            <button
              key={id}
              type="button"
              aria-pressed={id === selected}
              onClick={() => { onPick(id); onClose(); }}
              className={cn(
                'flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-3 py-2 text-left typography-ui-label text-foreground/80 hover:bg-interactive-hover aria-pressed:bg-interactive-hover aria-pressed:text-foreground',
                indented && 'pl-7',
              )}
            >
              {label}
              {id === selected ? <Icon name="check" className="size-4 shrink-0 text-muted-foreground" /> : null}
            </button>
          ))}
        </div>
      </div>
    </MobileOverlayPanel>
  );
}

const PHONE_PICKER_CLASS = 'inline-flex h-7 min-w-0 shrink cursor-pointer items-center gap-1 rounded-lg px-1.5 typography-meta font-medium text-foreground/80 hover:bg-interactive-hover';

function PhoneTarget({ target, changes }: { target: Target; changes: React.ReactNode }) {
  const { isDraft, projects, project, branch, branches, hasBranches, pickProject, pickBranch } = target;
  const [picking, setPicking] = React.useState<'project' | 'branch' | null>(null);
  const close = () => setPicking(null);
  const arrow = <Icon name="arrow-down-s" className="size-3.5 shrink-0 text-muted-foreground" />;

  if (!isDraft) {
    return (
      <div className="mb-1.5 flex min-w-0 w-full items-center gap-x-1 pl-2 pr-1">
        <div className="inline-flex h-7 min-w-0 flex-1 items-center gap-1 px-1.5 typography-meta text-muted-foreground">
          <BranchLabel target={target} short />
          {branch ? (
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6 shrink-0 text-muted-foreground hover:text-foreground"
              aria-label="Copy branch name"
              onClick={() => { void copyWithToast(branch, 'branch name'); }}
            >
              <Icon name="file-copy" className="size-3.5" />
            </Button>
          ) : null}
        </div>
        {changes ? <div className="min-w-0 shrink-0">{changes}</div> : null}
      </div>
    );
  }
  return (
    <div className="mb-1.5 flex min-w-0 w-full flex-col gap-0.5 pl-2 pr-1">
      {hasBranches ? <div className="flex w-full justify-end"><WorktreeToggle target={target} isPhone /></div> : null}
      <div className="flex min-w-0 w-full items-center gap-x-1">
        <button type="button" className={cn(PHONE_PICKER_CLASS, 'max-w-[44%]')} onClick={() => setPicking('project')}>
          <ProjectLabel project={project} short />
          {arrow}
        </button>
        {hasBranches ? (
          <button type="button" className={cn(PHONE_PICKER_CLASS, 'ml-auto max-w-[54%]')} onClick={() => setPicking('branch')}>
            <BranchLabel target={target} short />
            {arrow}
          </button>
        ) : null}
      </div>
      {picking === 'project' ? (
        <TargetSheet
          title="Project"
          searchLabel="Search projects..."
          options={projects.map((option) => ({
            id: option.id,
            text: `${getProjectDisplayLabel(option)}\n${option.path}`,
            label: <ProjectLabel project={option} />,
            indented: option.kind === 'worktree',
          }))}
          selected={project.id}
          onPick={pickProject}
          onClose={close}
        />
      ) : picking === 'branch' ? (
        <TargetSheet
          title="Branch"
          searchLabel="Search branches..."
          options={branches.map(({ value, label }) => ({ id: value, text: label, label: <span className="truncate">{label}</span> }))}
          selected={branch}
          onPick={pickBranch}
          onClose={close}
        />
      ) : null}
    </div>
  );
}

/** Whether the open folder has uncommitted changes; keeps its git status current. */
function usePendingChanges(): boolean {
  const directory = useEffectiveDirectory();
  const { git } = useRuntimeAPIs();
  const isGitRepo = useIsGitRepo(directory ?? null);
  const changed = useGitStore((state) => {
    const status = directory ? state.directories.get(directory)?.status : null;
    return Boolean(status && !status.isClean && status.files.length > 0);
  });
  React.useEffect(() => {
    if (!directory || !git) return;
    void useGitStore.getState().ensureStatus(directory, git);
    return sessionEvents.onGitRefreshHint((hint) => {
      if (normalizePath(hint.directory) !== normalizePath(directory)) return;
      void useGitStore.getState().rereadStatus(directory, git, hint.paths);
    });
  }, [directory, git]);
  return changed && isGitRepo === true;
}

/**
 * The row above the message box: where a new session will work, and the
 * uncommitted changes of the folder. Mini Chat has no room for it.
 */
export const ComposerTargetRow = React.memo(function ComposerTargetRow({ isPhone, locked }: { isPhone: boolean; locked: boolean }) {
  const isMiniChat = useIsMiniChat();
  const hasSession = useSessionUIStore((state) => Boolean(state.currentSessionId || state.newSessionDraft?.open));
  const hasChanges = usePendingChanges();
  const target = useDraftTarget(hasSession && !isMiniChat);
  const { isDraft, project, hasBranches } = target;
  if (isMiniChat) return null;

  if (!hasSession || !project || (!isDraft && !hasBranches)) {
    return hasChanges && !isDraft ? (
      <div className={cn('mb-1 flex min-h-5 items-center py-0.5 pl-2', isPhone && 'mt-2')} style={{ containerType: 'inline-size', containerName: 'status-row' }}>
        <PendingChangesBar />
      </div>
    ) : null;
  }
  const Row = isPhone ? PhoneTarget : DesktopTarget;
  return (
    <div inert={locked || undefined} className={cn(locked && 'pointer-events-none opacity-60')}>
      <Row target={{ ...target, project }} changes={hasChanges ? <PendingChangesBar align="end" /> : null} />
    </div>
  );
});
