import React from 'react';

import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { useWorktreeStore } from '@/stores/useWorktreeStore';
import {
  getWorktreeCreationKey,
  useWorktreeCreationStore,
  type WorktreeFailedSend,
} from '@/stores/useWorktreeCreationStore';
import type {
  DraftWorktreeCreationReceipt,
  DraftWorktreeIntent,
} from '@/sync/session-ui-types';

/** Tracks and requests the worktree task owned by one submitted draft. */
export function useDraftWorktreeCreation(input: {
  taskId: string | null | undefined;
  intent: DraftWorktreeIntent | null | undefined;
}) {
  const { taskId, intent } = input;
  const { git } = useRuntimeAPIs();
  const refreshProject = useWorktreeStore((state) => state.refreshProject);

  const entryKey = taskId ?? getWorktreeCreationKey(intent);
  const storeEntry = useWorktreeCreationStore(
    React.useCallback((state) => (entryKey ? state.entries.get(entryKey) ?? null : null), [entryKey]),
  );

  const state = storeEntry?.state ?? null;

  const request = React.useCallback(async (params: {
    intent: DraftWorktreeIntent;
    prompt: string;
    failedSend?: WorktreeFailedSend;
  }): Promise<DraftWorktreeCreationReceipt | null> => {
    // No early return when git is unavailable: the store owns the failure
    // entry (including `failedSend`) so Background tasks can Restore draft
    // after ChatInput has already rotated the draft. A missing git still
    // records a failed task instead of dropping the submitted prompt.
    try {
      const receipt = await useWorktreeCreationStore.getState().request({
        taskId: taskId ?? undefined,
        intent: params.intent,
        prompt: params.prompt,
        ...(params.failedSend ? { failedSend: params.failedSend } : {}),
        git: git ?? undefined,
        refreshProject,
      });
      if (params.intent.runtimeKey !== getRuntimeKey()) return null;
      return receipt;
    } catch {
      return null;
    }
  }, [git, refreshProject, taskId]);

  const getReceipt = React.useCallback(
    (candidate: DraftWorktreeIntent | null | undefined): DraftWorktreeCreationReceipt | null => {
      const candidateKey = getWorktreeCreationKey(candidate);
      const receipt = useWorktreeCreationStore.getState().getEntryByKey(taskId ?? candidateKey ?? '')?.receipt;
      return receipt && candidateKey === getWorktreeCreationKey(receipt) ? receipt : null;
    },
    [taskId],
  );

  return {
    state,
    request,
    getReceipt,
  };
}
