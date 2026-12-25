import React from 'react';
import { toast } from '@/components/ui';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import type { GitAPI, GitHubAPI } from '@/lib/api/types';
import { errorMessage } from '@/lib/errorMessage';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { issueBranchName } from '../issues/issueLogic';
import { refreshWorktreeTopology } from './refreshWorktreeTopology';

export type StartSessionTarget = 'current' | 'worktree';
type Issue = { directory: string; repo: string; number: number; title: string; url: string };

/** The issue's worktree. A branch left from last time is used again, with its worktree if it still has one. */
const worktreeFor = async (git: GitAPI, { directory, number, title }: Issue): Promise<string> => {
  const branch = issueBranchName(number, title);
  const { current, all } = await git.getGitBranches(directory);
  if (all?.includes(branch)) {
    const worktrees = await git.listGitWorktrees(directory).catch(() => []);
    const kept = worktrees.find((worktree) => worktree.branch === branch && !worktree.prunable);
    return kept?.path ?? (await git.createGitWorktree(directory, { mode: 'existing', existingBranch: branch })).path;
  }
  if (!current) throw new Error('Could not determine the current branch to start the worktree from');
  return (await git.createGitWorktree(directory, { mode: 'new', startRef: current, branchName: branch })).path;
};

/** Opens a new-session draft about an issue, here or in its own worktree. The prompt is filled in and not sent. */
export const useStartIssueSession = (github: GitHubAPI) => {
  const { git } = useRuntimeAPIs();
  const [isStarting, setIsStarting] = React.useState(false);

  const start = async (issue: Issue, target: StartSessionTarget): Promise<void> => {
    setIsStarting(true);
    try {
      const { text } = await github.agentContext(issue.directory, issue.repo, 'issue', issue.number);
      const directory = target === 'worktree' ? await worktreeFor(git, issue) : issue.directory;
      // The sidebar has to list the worktree before the draft opens in it.
      if (target === 'worktree') await refreshWorktreeTopology(issue.directory, git);
      const name = `Issue #${issue.number}: ${issue.title.trim() || '(untitled)'}`;
      useSessionUIStore.getState().openNewSessionDraft({
        directoryOverride: directory,
        title: name,
        initialPrompt: `Work on this GitHub issue. Read the quoted context below, then propose a plan and wait for confirmation before changing code.\n\n${name}\n${issue.url}\n\n${text}`,
      });
      toast.success(target === 'worktree' ? 'Worktree ready — session draft opened' : 'Session draft opened');
    } catch (error) {
      toast.error(errorMessage(error, 'The session could not be started'));
    } finally {
      setIsStarting(false);
    }
  };

  return { start, isStarting };
};
