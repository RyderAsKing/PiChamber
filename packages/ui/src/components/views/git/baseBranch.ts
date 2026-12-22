import type { GitBranch, GitRemote, GitStatus } from '@/lib/api/types';

/** The branch a feature branch compares and merges with, by its local name. */
export const deriveBaseBranch = ({ remoteNames, localBranches, defaultBranch, headBranch }: {
  remoteNames: ReadonlySet<string>;
  localBranches: readonly string[];
  /** The repository's own default branch, from a `remote/HEAD` symbolic ref. */
  defaultBranch?: string | null;
  /** The branch being compared, which is never its own base. */
  headBranch?: string | null;
}): string => {
  let name = defaultBranch?.trim() ?? '';
  if (!localBranches.includes(name)) {
    const slash = name.indexOf('/');
    if (slash > 0 && remoteNames.has(name.slice(0, slash))) name = name.slice(slash + 1).trim();
  }
  if (name && name !== 'HEAD' && name !== headBranch?.trim()) return name;
  return ['main', 'master', 'develop'].find((usual) => localBranches.includes(usual)) ?? 'main';
};

/**
 * Whether the repository really has this branch, here or on a remote, so
 * nothing is compared with a `main` that does not exist. The whole name counts:
 * `origin/feature/main` is not `main`.
 */
export const hasResolvableBaseBranch = ({ baseBranch, localBranches, remoteBranches }: {
  baseBranch: string;
  localBranches: readonly string[];
  remoteBranches: readonly string[];
}): boolean => localBranches.includes(baseBranch)
  || remoteBranches.some((branch) => branch.includes('/') && branch.slice(branch.indexOf('/') + 1) === baseBranch);

/** What the Git panel needs to know about a repository's branches. */
export const describeBranches = (branches: GitBranch | null, status: GitStatus | null, storedRemotes: GitRemote[] | null) => {
  const all = [...branches?.all ?? []].sort();
  const localBranches = all.filter((name) => !name.startsWith('remotes/'));
  const remoteBranches = all.filter((name) => name.startsWith('remotes/')).map((name) => name.slice('remotes/'.length));
  const currentBranch = status?.current ?? null;
  const remoteOf = (name: string) => (name.indexOf('/') > 0 ? [name.slice(0, name.indexOf('/'))] : []);
  const trackingRemote = remoteOf(status?.tracking?.trim() ?? '');
  // Branches can name a remote before the list of remotes has loaded.
  const remotes: GitRemote[] = storedRemotes?.length
    ? storedRemotes
    : [...new Set([...trackingRemote, ...remoteBranches.flatMap(remoteOf)])].map((name) => ({ name, fetchUrl: '', pushUrl: '' }));
  const baseBranch = deriveBaseBranch({
    remoteNames: new Set(remotes.map((remote) => remote.name)),
    localBranches,
    defaultBranch: branches?.defaultBranches?.[trackingRemote[0] ?? 'origin'] ?? branches?.defaultBranches?.origin,
    headBranch: currentBranch,
  });
  const canCompare = currentBranch !== null && currentBranch !== baseBranch
    && Boolean(status?.tracking || remotes.length > 0)
    && hasResolvableBaseBranch({ baseBranch, localBranches, remoteBranches });

  return {
    localBranches,
    remoteBranches,
    remotes,
    /** The remote a sync talks to. */
    syncRemote: remotes.find(({ name }) => name === trackingRemote[0]) ?? remotes[0],
    currentBranch,
    /** What the branch is compared with; null when it cannot be. */
    branchBase: canCompare ? baseBranch : null,
    /** What Update branch starts from: the base as a remote has it, if one does. */
    updateTarget: remotes.map((remote) => `${remote.name}/${baseBranch}`).find((name) => remoteBranches.includes(name)) ?? baseBranch,
  };
};
