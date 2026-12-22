import React from 'react';
import { toast } from '@/components/ui';
import type { GitRemote } from '@/lib/api/types';
import { errorMessage } from '@/lib/errorMessage';
import type { GitRepository } from './useGitRepository';

export type SyncAction = 'fetch' | 'sync' | null;

/** Unfinished commit messages by folder, the last written last. */
const messages = new Map<string, string>();
const MESSAGES_KEPT = 20;

const keepMessage = (directory: string, message: string) => {
  messages.delete(directory);
  if (message) messages.set(directory, message);
  if (messages.size > MESSAGES_KEPT) messages.delete(messages.keys().next().value!);
};

/** Takes in what the remote has and sends what it lacks. */
const syncWith = async ({ git, directory, status }: GitRepository, remote: string) => {
  const tracked = status?.tracking?.startsWith(`${remote}/`) ? status.tracking.slice(remote.length + 1) : undefined;
  await git.gitFetch(directory, { remote });
  const before = await git.getGitStatus(directory);
  let { ahead } = before;
  let pulled = 0;
  if (before.behind > 0) {
    if (before.files.length > 0) throw new Error('Commit or stash your changes before syncing');
    pulled = (await git.gitPull(directory, { remote, branch: tracked, rebase: true })).files.length;
    ({ ahead } = await git.getGitStatus(directory));
  }
  if (ahead > 0) await git.gitPush(directory);
  return { pulled, pushed: ahead > 0 };
};

/** What the Git panel does besides moving files: sync, commit and branches. */
export function useGitActions(repository: GitRepository, onCommitSynced?: () => void) {
  const { git, directory, status, staged, syncRemote, refresh } = repository;
  const [syncAction, setSyncAction] = React.useState<SyncAction>(null);
  const [commitAction, setCommitAction] = React.useState<'commit' | 'commitAndPush' | null>(null);
  const [commitMessage, showCommitMessage] = React.useState(() => messages.get(directory) ?? '');

  const setCommitMessage = (message: string) => {
    keepMessage(directory, message);
    showCommitMessage(message);
  };

  const runSync = async (action: Exclude<SyncAction, null>, run: () => Promise<string>) => {
    setSyncAction(action);
    try {
      toast.success(await run());
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      await refresh();
      setSyncAction(null);
    }
  };

  const fetchRemote = ({ name }: GitRemote) => runSync('fetch', async () => {
    await git.gitFetch(directory, { remote: name });
    return `Fetched from ${name}`;
  });

  const sync = ({ name }: GitRemote) => runSync('sync', async () => {
    const { pulled, pushed } = await syncWith(repository, name);
    if (pulled === 0) return pushed ? `Pushed to ${name}` : 'Already up to date';
    return `Pulled ${pulled} ${pulled === 1 ? 'file' : 'files'} from ${name}${pushed ? ' and pushed to upstream' : ''}`;
  });

  const commit = async (andSync: boolean) => {
    setCommitAction(andSync ? 'commitAndPush' : 'commit');
    try {
      await git.createGitCommit(directory, commitMessage.trim(), { files: staged.map((file) => file.path), stageFiles: [] });
      toast.success('Commit created');
      setCommitMessage('');
      if (andSync) {
        await refresh();
        if (!syncRemote) throw new Error('No remote available');
        setSyncAction('sync');
        await syncWith(repository, syncRemote.name);
        toast.success(`Pushed to ${syncRemote.name}`);
        onCommitSynced?.();
      }
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      await refresh();
      setCommitAction(null);
      setSyncAction(null);
    }
  };

  const checkout = async (branch: string) => {
    if (status?.current === branch) return;
    try {
      await git.checkoutBranch(directory, branch);
      toast.success(`Checked out ${branch}`);
      await refresh();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  /** Makes a branch here, moves to it and sends it to the remote. Throws when git refuses the name. */
  const createBranch = async (name: string, remote: GitRemote | undefined) => {
    try {
      await git.createBranch(directory, name, status?.current ?? 'HEAD');
      toast.success(`Created branch ${name}`);
      await git.checkoutBranch(directory, name);
    } catch (error) {
      toast.error(errorMessage(error));
      throw error;
    }
    if (remote) {
      try {
        await git.gitPush(directory, { remote: remote.name, branch: name, options: ['--set-upstream'] });
        toast.success(`Set upstream for ${name} to ${remote.name}`);
      } catch (error) {
        toast.warning('Branch created locally, but failed to set upstream.', { description: `Upstream setup failed: ${errorMessage(error)}` });
      }
    }
    await refresh();
  };

  return { syncAction, commitAction, commitMessage, setCommitMessage, fetchRemote, sync, commit, checkout, createBranch };
}

export type GitActions = ReturnType<typeof useGitActions>;
