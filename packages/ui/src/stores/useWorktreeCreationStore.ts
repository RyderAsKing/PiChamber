import { create } from 'zustand';

import { getRuntimeKey } from '@/lib/runtime-switch';
import { normalizePath } from '@/lib/pathNormalization';
import type { GitAPI } from '@/lib/api/types';
import { cloneAttachmentSnapshot } from '@/sync/attachment-snapshots';
import type {
  DraftWorktreeIntent,
  DraftWorktreeCreationReceipt,
} from '@/sync/session-ui-types';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { deriveWorktreeName } from '@/components/chat/composer/state/worktreeName';
import { errorMessage } from '@/lib/errorMessage';

const BOOTSTRAP_POLL_MS = 500;

export const WORKTREE_CREATION_SUPERSEDED = 'Worktree creation superseded.';

type WorktreeCreationPhase =
  | 'naming'
  | 'creating'
  | 'checking-out'
  | 'setting-up'
  | 'failed';

export type WorktreeCreationState = {
  phase: WorktreeCreationPhase;
  label: string;
  error?: string;
};

export type WorktreeFailedSend = {
  prompt: string;
  confirmedMentions: string[];
  attachments: AttachedFile[];
};

export type WorktreeCreationEntry = {
  key: string;
  intent: DraftWorktreeIntent;
  state: WorktreeCreationState | null;
  receipt: DraftWorktreeCreationReceipt | null;
  /**
   * Task-owned prompt/mentions/attachment snapshot retained through receipt
   * until prompt dispatch settles. Pre-receipt failure exposes it as a failed
   * recovery; post-receipt prompt failure transitions the same entry to failed
   * with the snapshot intact; prompt acceptance consumes the exact generation.
   * Memory-only.
   */
  failedSend: WorktreeFailedSend | null;
  notificationSent: boolean;
  path?: string | null;
  branch?: string | null;
  startedAt: number;
};

type WorktreeCreationRequestParams = {
  taskId?: string;
  intent: DraftWorktreeIntent;
  prompt: string;
  /**
   * Task-owned prompt recovery payload retained through receipt until prompt
   * dispatch settles. Pre-receipt failure exposes it as failed recovery;
   * post-receipt prompt failure transitions the same entry; prompt acceptance
   * consumes the exact generation.
   */
  failedSend?: {
    prompt: string;
    confirmedMentions: readonly string[] | Set<string>;
    attachments: readonly AttachedFile[];
  };
  /** Nullable: a missing runtime git still retains `failedSend` in task state. */
  git: GitAPI | null | undefined;
  refreshProject: (projectRoot: string, git: GitAPI, options?: { force?: boolean }) => Promise<unknown>;
  pollIntervalMs?: number;
};

type WorktreeCreationStore = {
  runtimeKey: string;
  entries: Map<string, WorktreeCreationEntry>;
  getEntry: (intent: DraftWorktreeIntent | null | undefined) => WorktreeCreationEntry | null;
  getEntryByKey: (key: string) => WorktreeCreationEntry | null;
  clearEntry: (key: string) => void;
  /**
   * Guarded restore consume: delete only the same failed entry/payload that
   * was read. Refuses when the key now holds a newer in-flight, completed,
   * or re-failed generation (different `failedSend` identity).
   */
  consumeFailedSend: (key: string, expected: WorktreeFailedSend) => boolean;
  /**
   * Prompt acceptance: delete the task only when the live entry still holds
   * the exact snapshot captured at receipt. A late success never clears a
   * newer generation. Requires a receipt so in-flight entries are preserved.
   */
  markWorktreePromptSucceeded: (key: string, expected: WorktreeFailedSend) => boolean;
  /**
   * Post-receipt prompt failure: transition the same receipt entry into an
   * explicit failed-send recovery with the snapshot intact. Guarded to the
   * exact generation like `consumeFailedSend`; a late failure never
   * overwrites a newer generation.
   */
  markWorktreePromptFailed: (key: string, expected: WorktreeFailedSend, error: string) => boolean;
  markNotificationSent: (key: string) => void;
  dismissFailed: (key: string) => void;
  resetForRuntimeSwitch: (runtimeKey: string) => void;
  request: (params: WorktreeCreationRequestParams) => Promise<DraftWorktreeCreationReceipt>;
};

/** The task key of an intent that was given none. */
export function getWorktreeCreationKey(intent: DraftWorktreeIntent): string;
export function getWorktreeCreationKey(intent: DraftWorktreeIntent | null | undefined): string | null;
export function getWorktreeCreationKey(intent: DraftWorktreeIntent | null | undefined): string | null {
  if (!intent) return null;
  const projectRoot = normalizePath(intent.projectRoot) ?? intent.projectRoot;
  const sourceDirectory = normalizePath(intent.sourceDirectory) ?? intent.sourceDirectory;
  return JSON.stringify([intent.runtimeKey, projectRoot, sourceDirectory, intent.startRef]);
}

const delay = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });

export const worktreeCreationIntentMatches = (
  left: DraftWorktreeIntent | null | undefined,
  right: DraftWorktreeIntent | null | undefined,
): boolean =>
  Boolean(
    left
      && right
      && left.runtimeKey === right.runtimeKey
      && normalizePath(left.projectRoot) === normalizePath(right.projectRoot)
      && normalizePath(left.sourceDirectory) === normalizePath(right.sourceDirectory)
      && left.startRef === right.startRef,
  );

const generations = new Map<string, number>();
const inFlight = new Map<string, Promise<DraftWorktreeCreationReceipt>>();

const cloneFailedSend = (
  failedSend: NonNullable<WorktreeCreationRequestParams["failedSend"]>,
): WorktreeFailedSend => ({
  prompt: failedSend.prompt,
  confirmedMentions: Array.from(new Set(Array.isArray(failedSend.confirmedMentions) ? failedSend.confirmedMentions : [...failedSend.confirmedMentions])),
  attachments: failedSend.attachments.map(cloneAttachmentSnapshot),
});

export const useWorktreeCreationStore = create<WorktreeCreationStore>()((set, get) => {
  /** Changes, starts or (with null) removes an entry; the same entry back changes nothing. */
  const patchEntry = (
    key: string,
    patch: (existing: WorktreeCreationEntry | undefined) => WorktreeCreationEntry | null | undefined,
  ): void => {
    set((state) => {
      const existing = state.entries.get(key);
      const next = patch(existing) ?? undefined;
      if (next === existing) return state;
      const entries = new Map(state.entries);
      if (next) {
        entries.set(key, next);
      } else {
        entries.delete(key);
        generations.delete(key);
      }
      return { entries };
    });
  };

  /** Applies the change only to an entry in the expected state, and says whether it did. */
  const patchExpected = (
    key: string,
    isExpected: (entry: WorktreeCreationEntry) => boolean,
    patch: (entry: WorktreeCreationEntry) => WorktreeCreationEntry | null,
  ): boolean => {
    const entry = get().entries.get(key);
    if (!entry || !isExpected(entry)) return false;
    patchEntry(key, () => patch(entry));
    return true;
  };

  const setEntry = (
    key: string,
    intent: DraftWorktreeIntent,
    change: Pick<WorktreeCreationEntry, 'state' | 'failedSend'> & Partial<WorktreeCreationEntry>,
  ): void => {
    patchEntry(key, (existing) => ({
      key,
      intent,
      receipt: null,
      notificationSent: false,
      startedAt: Date.now(),
      ...existing,
      ...change,
    }));
  };

  // Structural stale-failure clear: re-entering naming/in-flight must not
  // retain a previous generation's `failedSend`, or a deferred restore
  // could read the old payload and a stale failure could linger in the UI.
  const setProgress = (key: string, intent: DraftWorktreeIntent, phase: WorktreeCreationPhase, label: string): void =>
    setEntry(key, intent, { state: { phase, label }, failedSend: null });

  const runRequest = async (params: WorktreeCreationRequestParams): Promise<DraftWorktreeCreationReceipt> => {
    const { intent, prompt, git, refreshProject } = params;
    const failedSendSnapshot = params.failedSend ? cloneFailedSend(params.failedSend) : null;
    const pollIntervalMs = params.pollIntervalMs ?? BOOTSTRAP_POLL_MS;
    const key = params.taskId ?? getWorktreeCreationKey(intent);
    const generation = (generations.get(key) ?? 0) + 1;
    generations.set(key, generation);

    const isStale = (): boolean =>
      generations.get(key) !== generation || intent.runtimeKey !== getRuntimeKey();

    const fail = (error: string, label = 'Worktree creation failed'): void =>
      setEntry(key, intent, {
        intent,
        receipt: null,
        state: { phase: 'failed', label, error },
        failedSend: failedSendSnapshot,
      });

    setProgress(key, intent, 'naming', 'Naming worktree...');

    if (!git?.createGitWorktree || !git.getGitWorktreeBootstrapStatus) {
      const error = 'Git worktrees are unavailable for this runtime.';
      fail(error);
      throw new Error(error);
    }

    if (intent.runtimeKey !== getRuntimeKey()) {
      const error = 'The runtime changed. Select New worktree again.';
      fail(error, 'Worktree creation stopped');
      throw new Error(error);
    }

    try {
      const worktreeName = await deriveWorktreeName(prompt, intent.sourceDirectory);
      if (isStale()) throw new Error(WORKTREE_CREATION_SUPERSEDED);

      const createInput = {
        mode: 'new' as const,
        startRef: intent.startRef,
        ...(worktreeName ? { worktreeName } : {}),
        returnAfterDirectoryCreated: true,
      };

      if (git.validateGitWorktree) {
        const validation = await git.validateGitWorktree(intent.sourceDirectory, createInput);
        if (!validation.ok) {
          throw new Error(
            validation.errors.map((error) => error.message).filter(Boolean).join('\n') || 'The worktree request is invalid.',
          );
        }
      }
      if (isStale()) throw new Error(WORKTREE_CREATION_SUPERSEDED);

      setProgress(key, intent, 'creating', 'Creating worktree...');
      const created = await git.createGitWorktree(intent.sourceDirectory, createInput);
      const receipt = { ...intent, path: created.path, branch: created.branch };
      if (isStale()) return receipt;

      patchEntry(key, (existing) => existing && { ...existing, path: created.path, branch: created.branch });

      let bootstrap = created.bootstrapStatus;
      while (bootstrap.status === 'pending') {
        if (isStale()) return receipt;
        if (bootstrap.phase === 'directory-created') {
          setProgress(key, intent, 'checking-out', 'Checking out files...');
        } else {
          setProgress(key, intent, 'setting-up', 'Setting up project...');
        }
        await delay(pollIntervalMs);
        if (isStale()) return receipt;
        bootstrap = await git.getGitWorktreeBootstrapStatus(created.path);
      }
      if (bootstrap.status === 'failed' || bootstrap.phase !== 'setup-ready') {
        throw new Error(bootstrap.error || 'Worktree setup failed.');
      }

      try {
        // Forced: this follows a setup-ready mutation, not background polling.
        await refreshProject(intent.projectRoot, git, { force: true });
      } catch {
        // The worktree is already setup-ready; discovery refresh is best-effort.
      }
      if (isStale()) return receipt;

      // Retain the task-owned snapshot through receipt while prompt
      // materialization/dispatch is pending. Prompt acceptance consumes the
      // exact generation; post-receipt failure transitions this same entry
      // to failed with the snapshot intact.
      setEntry(key, intent, {
        intent,
        receipt,
        state: null,
        failedSend: failedSendSnapshot,
        path: created.path,
        branch: created.branch,
      });
      return receipt;
    } catch (error) {
      if (isStale()) throw error;
      const message = errorMessage(error, 'Failed to create the worktree.');
      if (message === WORKTREE_CREATION_SUPERSEDED) throw error;
      // Forced: creation may have partially completed, so the freshness
      // window must not hide the new topology.
      void refreshProject(intent.projectRoot, git, { force: true }).catch(() => undefined);
      fail(message);
      throw error;
    }
  };

  return {
    runtimeKey: getRuntimeKey(),
    entries: new Map(),

    getEntry: (intent) => get().entries.get(getWorktreeCreationKey(intent) ?? '') ?? null,

    getEntryByKey: (key) => get().entries.get(key) ?? null,

    clearEntry: (key) => patchEntry(key, () => null),

    consumeFailedSend: (key, expected) =>
      patchExpected(key, (entry) => entry.state?.phase === 'failed' && entry.failedSend === expected, () => null),

    markWorktreePromptSucceeded: (key, expected) =>
      patchExpected(key, (entry) => Boolean(entry.receipt) && entry.failedSend === expected, () => null),

    markWorktreePromptFailed: (key, expected, error) =>
      patchExpected(
        key,
        (entry) => Boolean(entry.receipt) && entry.failedSend === expected,
        (entry) => ({ ...entry, state: { phase: 'failed', label: 'Prompt failed to send', error } }),
      ),

    markNotificationSent: (key) => {
      patchExpected(key, (entry) => !entry.notificationSent, (entry) => ({ ...entry, notificationSent: true }));
    },

    dismissFailed: (key) => {
      patchExpected(key, (entry) => entry.state?.phase === 'failed', () => null);
    },

    resetForRuntimeSwitch: (runtimeKey) => {
      generations.clear();
      inFlight.clear();
      set({ runtimeKey, entries: new Map() });
    },

    request: (params) => {
      const key = params.taskId ?? getWorktreeCreationKey(params.intent);
      const existing = inFlight.get(key);
      if (existing) return existing;

      const run = runRequest(params).finally(() => {
        if (inFlight.get(key) === run) inFlight.delete(key);
      });
      inFlight.set(key, run);
      return run;
    },
  };
});
