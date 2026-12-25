import type { CommitFileEntry, GitAPI, GitBranch, GitLogEntry, GitRemote, GitStashEntry, GitStatus } from '@/lib/api/types';

type Conflicted = { conflictFiles: string[] };

const patchOf = (path: string, before: string, after: string) => [
  `diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, '@@ -1 +1 @@', `-${before}`, `+${after}`, '',
].join('\n');

/** A repository that remembers what was done to it. `files` holds git's two status letters per path. */
export class FakeRepo {
  files: Record<string, string>;
  current = 'feature';
  branches = ['feature', 'main', 'remotes/origin/main', 'remotes/origin/feature'];
  remotes: GitRemote[] = [{ name: 'origin', fetchUrl: 'git@host:repo', pushUrl: 'git@host:repo' }];
  tracking: string | null = 'origin/feature';
  ahead = 0;
  behind = 0;
  /** Commits the remote has that a fetch brings to light. */
  unfetched = 0;
  log = ['newest', 'middle', 'base'];
  onlyOnBranch = ['newest', 'middle'];
  /** What each commit changed. */
  commitFiles: Array<Partial<CommitFileEntry> & { path: string }> = [];
  stashed: Record<string, string> | null = null;
  /** Messages of the stashes listed, the latest first. */
  stashes: string[] = [];
  inProgress: 'merge' | 'rebase' | null = null;
  conflictsWith: Conflicted | null = null;
  /** What the files say now. */
  text = 'full change';
  /** Files git calls binary. */
  binary: string[] = [];
  isRepository = true;
  /** What was done, in order; reading is not listed. */
  done: string[] = [];
  /** An action by name, and the error it answers with. */
  broken = new Map<string, string>();
  /** An action by name, and what it waits for. */
  held = new Map<string, Promise<void>>();

  constructor(files: Record<string, string> = {}) {
    this.files = files;
  }

  async #act(name: string, detail = '') {
    this.done.push(detail ? `${name} ${detail}` : name);
    await this.held.get(name);
    const message = this.broken.get(name);
    if (message) throw new Error(message);
    return { success: true };
  }

  async #read(name: string) {
    const message = this.broken.get(name);
    if (message) throw new Error(message);
  }

  #each(paths: string[], change: (letters: string) => string) {
    for (const path of paths) {
      const next = change(this.files[path] ?? '  ');
      if (next.trim()) this.files[path] = next;
      else delete this.files[path];
    }
  }

  async #pick(operation: 'cherry-pick' | 'revert', hash: string) {
    await this.#act(operation, hash);
    return { success: !this.conflictsWith, conflict: this.conflictsWith !== null, ...this.conflictsWith };
  }

  async #useStash(operation: string, ref: string, keep = false) {
    await this.#act(operation, ref);
    if (!keep) this.stashes.splice(Number(ref.replace(/\D/g, '')), 1);
    return { success: true, ref };
  }

  async #integrate(operation: 'merge' | 'rebase', branch: string) {
    if (Object.keys(this.files).length > 0) {
      this.done.push(`${operation} ${branch}, refused`);
      throw new Error('Your local changes would be overwritten');
    }
    await this.#act(operation, branch);
    if (!this.conflictsWith) return { success: true, conflict: false };
    this.inProgress = operation;
    for (const path of this.conflictsWith.conflictFiles) this.files[path] = 'UU';
    return { success: false, conflict: true, ...this.conflictsWith };
  }

  async #continue(operation: 'merge' | 'rebase') {
    await this.#act(`continue ${operation}`);
    if (this.conflictsWith) return { success: false, conflict: true, ...this.conflictsWith };
    this.inProgress = null;
    this.files = {};
    return { success: true, conflict: false };
  }

  async #abort(operation: 'merge' | 'rebase') {
    this.inProgress = null;
    this.files = {};
    return this.#act(`abort ${operation}`);
  }

  #status = () => ({
    current: this.current,
    tracking: this.tracking,
    ahead: this.ahead,
    behind: this.behind,
    files: Object.entries(this.files).map(([path, letters]) => ({ path, index: letters[0]!, working_dir: letters[1]! })),
    isClean: Object.keys(this.files).length === 0,
    diffStats: Object.fromEntries(Object.keys(this.files).map((path) => [path, { insertions: 1, deletions: 1 }])),
    mergeInProgress: this.inProgress === 'merge' ? { head: 'main', message: 'main' } : null,
    rebaseInProgress: this.inProgress === 'rebase' ? { headName: 'feature', onto: 'main' } : null,
  } as GitStatus);

  readonly api: GitAPI = {
    checkIsGitRepository: async () => this.isRepository,
    getGitStatus: async (): Promise<GitStatus> => {
      await this.#read('status');
      const status = this.#status();
      await this.held.get('status');
      return status;
    },
    getGitBranches: async (): Promise<GitBranch> => ({ all: this.branches, current: this.current, branches: {}, defaultBranches: { origin: 'main' } } as GitBranch),
    getRemotes: async () => this.remotes,
    getGitLog: async (_directory, options) => {
      const all = (options?.from ? this.onlyOnBranch : this.log).map((hash) => ({
        hash, parents: [], refs: '', message: `the ${hash} commit`, date: '2026-01-01T00:00:00Z', body: '', author_name: 'Someone', author_email: '', filesChanged: 0, insertions: 0, deletions: 0,
      } as GitLogEntry));
      return { all, latest: all[0] ?? null, total: all.length };
    },
    getGitDiff: async (_directory, { path, source }) => {
      await this.#read('diff');
      return { diff: this.binary.includes(path) ? `Binary files a/${path} and b/${path} differ` : patchOf(path, 'before', `${source} change`) };
    },
    getGitFileDiff: async (_directory, { path, staged }) => {
      await this.#read('diff');
      return { original: 'before', modified: staged ? 'staged change' : this.text, isBinary: this.binary.includes(path), path };
    },
    getGitRangeDiff: async (_directory, { base }) => ({ diff: patchOf('committed.ts', 'before', `since ${base}`) }),
    getCommitFiles: async () => {
      await this.#read('commit files');
      return { files: this.commitFiles.map((file) => ({ insertions: 1, deletions: 1, isBinary: false, changeType: 'M', ...file })) };
    },
    getCommitFileDiff: async (_directory, hash, path) => {
      await this.#read('commit diff');
      return { original: '', modified: `${path} in ${hash}`, isBinary: false };
    },
    stageGitFiles: async (_directory, paths) => {
      await this.#act('stage', paths.join(' '));
      this.#each(paths, (letters) => `${letters === '??' ? 'A' : letters[1] === ' ' ? letters[0] : letters[1]} `);
    },
    unstageGitFiles: async (_directory, paths) => {
      await this.#act('unstage', paths.join(' '));
      this.#each(paths, (letters) => (letters[0] === 'A' ? '??' : ` ${letters[0]}`));
    },
    stageGitFile: (directory, path) => this.api.stageGitFiles!(directory, [path]),
    unstageGitFile: (directory, path) => this.api.unstageGitFiles!(directory, [path]),
    revertGitFile: async (_directory, path, options) => {
      await this.#act('revert', `${path} (${options?.scope})`);
      if (this.broken.has(`revert ${path}`)) throw new Error(this.broken.get(`revert ${path}`));
      this.#each([path], (letters) => (options?.scope === 'working' && letters !== '??' ? `${letters[0]} ` : '  '));
    },
    createGitCommit: async (_directory, message, options) => {
      await this.#act('commit', `"${message}" ${options?.files?.join(' ')}`);
      this.#each(options?.files ?? [], (letters) => ` ${letters[1]}`);
      this.log.unshift(message);
      this.ahead += 1;
      return { success: true, commit: 'c0ffee', branch: this.current, summary: { changes: 1, insertions: 1, deletions: 1 } };
    },
    gitFetch: async (_directory, options) => {
      await this.#act('fetch', [options?.remote, options?.branch].filter(Boolean).join('/'));
      this.behind += this.unfetched;
      this.unfetched = 0;
      return { success: true };
    },
    gitPull: async (_directory, options) => {
      await this.#act('pull', `${options?.remote}/${options?.branch}${options?.rebase ? ' (rebase)' : ''}`);
      const files = Array.from({ length: this.behind }, (_, index) => `pulled-${index}.ts`);
      this.behind = 0;
      return { success: true, summary: { changes: files.length, insertions: 0, deletions: 0 }, files, insertions: 0, deletions: 0 };
    },
    gitPush: async (_directory, options) => {
      await this.#act('push', options?.branch ? `${options.remote}/${options.branch} ${String(options.options)}` : '');
      this.ahead = 0;
      if (options?.branch) this.tracking = `${options.remote}/${options.branch}`;
      return { success: true, pushed: [{ local: this.current, remote: 'origin' }], repo: '', ref: null };
    },
    checkoutBranch: async (_directory, branch) => {
      await this.#act('checkout', branch);
      const previousBranch = this.current;
      this.current = branch.replace(/^origin\//, '');
      return { success: true, branch, previousBranch, currentBranch: this.current };
    },
    createBranch: async (_directory, name, from) => {
      await this.#act('branch', `${name} from ${from}`);
      this.branches = [...this.branches, name];
      return { success: true, branch: name };
    },
    merge: (_directory, { branch }) => this.#integrate('merge', branch),
    rebase: (_directory, { onto }) => this.#integrate('rebase', onto),
    abortMerge: () => this.#abort('merge'),
    abortRebase: () => this.#abort('rebase'),
    continueMerge: () => this.#continue('merge'),
    continueRebase: () => this.#continue('rebase'),
    getConflictDetails: async () => ({ statusPorcelain: '', unmergedFiles: Object.keys(this.files).filter((path) => /[UD]{2}|AA|A?U/.test(this.files[path]!)), diff: 'the conflicting diff', headInfo: 'HEAD at newest', operation: this.inProgress ?? 'merge' }),
    stash: async (_directory, options) => {
      await this.#act('stash', options?.includeUntracked ? '(with new files)' : '');
      this.stashed = this.files;
      this.files = {};
      return { success: true };
    },
    stashPop: async () => {
      await this.#act('restore stash');
      this.files = { ...this.stashed, ...this.files };
      this.stashed = null;
      return { success: true };
    },
    listGitWorktrees: async () => [],
    validateGitWorktree: async () => ({ ok: true } as never),
    createGitWorktree: async () => ({} as never),
    deleteGitWorktree: async () => ({ success: true }),
    getGitWorktreeBootstrapStatus: async () => ({} as never),
    listGitStashes: async () => {
      await this.#read('stashes');
      return { stashes: this.stashes.map((message, index) => ({ ref: `stash@{${index}}`, message, relativeTime: '2 days ago' })) as GitStashEntry[] };
    },
    countGitStashFiles: async (_directory, refs) => ({ counts: Object.fromEntries(refs.map((ref) => [ref, 1])) }),
    stashGitChanges: async (_directory, options) => {
      await this.#act('stash', options?.message);
      this.stashes.unshift(options?.message ?? 'WIP');
      this.files = {};
      return { success: true, created: true, message: '', output: '' };
    },
    applyGitStash: (_directory, { ref }) => this.#useStash('apply', ref, true),
    popGitStash: (_directory, { ref }) => this.#useStash('pop', ref),
    dropGitStash: (_directory, { ref }) => this.#useStash('drop', ref),
    checkoutCommit: async (_directory, hash) => ({ ...await this.#act('checkout', hash), conflict: false }),
    cherryPick: (_directory, hash) => this.#pick('cherry-pick', hash),
    revertCommit: (_directory, hash) => this.#pick('revert', hash),
    resetToCommit: async (_directory, hash, mode, force) => ({ ...await this.#act('reset', `${mode}${force ? ' (forced)' : ''} ${hash}`), conflict: false }),
  };
}
