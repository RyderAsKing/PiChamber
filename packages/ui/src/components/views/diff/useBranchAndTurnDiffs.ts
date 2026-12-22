import React from 'react';
import type { GitAPI } from '@/lib/api/types';
import type { ChatMessageEntry } from '@/components/chat/lib/turns/types';
import type { DiffData, DiffScope, TurnSnapshotDiff } from './diffTypes';
import { createTextDiffDataFromPatch } from './diffFormatters';
import { DEFAULT_CONTEXT_DIFF_LINES } from './diffConstants';
import { getLastTurnDiffs, parseRangeDiff } from './diffTurnUtils';
import { errorMessage } from '@/lib/errorMessage';

const patchesToDiffData = (diffs: TurnSnapshotDiff[]): Map<string, DiffData> => {
  const map = new Map<string, DiffData>();
  for (const { file, patch } of diffs) {
    if (file && typeof patch === 'string') {
      map.set(file, createTextDiffDataFromPatch(file, patch, 'patch'));
    }
  }
  return map;
};

export function useBranchAndTurnDiffs({
  activeDiffScope,
  effectiveDirectory,
  branchBase,
  branchHead,
  git,
  sessionMessageRecords,
}: {
  activeDiffScope: DiffScope;
  effectiveDirectory: string | null | undefined;
  branchBase: string | null;
  branchHead: string | null;
  git: GitAPI;
  sessionMessageRecords: ChatMessageEntry[];
}) {
  const [branchDiffs, setBranchDiffs] = React.useState<TurnSnapshotDiff[]>([]);
  const [branchDiffError, setBranchDiffError] = React.useState<string | null>(null);
  const [branchDiffLoading, setBranchDiffLoading] = React.useState(false);

  const lastTurnDiffs = React.useMemo(
    () => getLastTurnDiffs(sessionMessageRecords, effectiveDirectory ?? ''),
    [effectiveDirectory, sessionMessageRecords],
  );

  React.useEffect(() => {
    if (
      activeDiffScope !== 'branch' ||
      !effectiveDirectory ||
      !branchBase ||
      !branchHead ||
      !git.getGitRangeDiff
    ) {
      setBranchDiffs([]);
      setBranchDiffError(null);
      setBranchDiffLoading(false);
      return;
    }

    let cancelled = false;
    setBranchDiffLoading(true);
    setBranchDiffError(null);
    void git
      .getGitRangeDiff(effectiveDirectory, {
        base: branchBase,
        head: branchHead,
        contextLines: DEFAULT_CONTEXT_DIFF_LINES,
      })
      .then((response) => {
        if (cancelled) return;
        setBranchDiffs(parseRangeDiff(response.diff ?? ''));
        setBranchDiffLoading(false);
      })
      .catch((error) => {
        if (cancelled) return;
        setBranchDiffs([]);
        setBranchDiffLoading(false);
        setBranchDiffError(errorMessage(error));
      });

    return () => {
      cancelled = true;
    };
  }, [activeDiffScope, branchBase, branchHead, effectiveDirectory, git]);

  const lastTurnDiffData = React.useMemo(() => patchesToDiffData(lastTurnDiffs), [lastTurnDiffs]);
  const branchDiffData = React.useMemo(() => patchesToDiffData(branchDiffs), [branchDiffs]);

  return {
    branchDiffs,
    branchDiffError,
    branchDiffLoading,
    lastTurnDiffs,
    lastTurnDiffData,
    branchDiffData,
  };
}
