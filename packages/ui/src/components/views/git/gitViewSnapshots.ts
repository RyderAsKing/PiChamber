type GitViewSnapshot = {
  commitMessage: string;
};

/** Folders whose unfinished commit message is kept. */
const MAX_SNAPSHOTS = 20;

const gitViewSnapshots = new Map<string, GitViewSnapshot>();

export function getGitViewSnapshot(directory: string): GitViewSnapshot | null {
  return gitViewSnapshots.get(directory) ?? null;
}

export function rememberGitViewSnapshot(directory: string, snapshot: GitViewSnapshot): void {
  // Last written, last in the map: the first one is the oldest.
  gitViewSnapshots.delete(directory);
  gitViewSnapshots.set(directory, snapshot);
  if (gitViewSnapshots.size > MAX_SNAPSHOTS) {
    gitViewSnapshots.delete(gitViewSnapshots.keys().next().value!);
  }
}
