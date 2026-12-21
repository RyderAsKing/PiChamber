import React from 'react';
import type { GitAPI } from '@/lib/api/types';
import type { ToolPart } from '@/lib/chat/types';
import type { ChatMessageEntry } from '@/components/chat/lib/turns/types';
import { extractChangedFiles } from '@/components/chat/changedFiles';
import { projectTurnRecords } from '@/components/chat/lib/turns/projectTurnRecords';
import type { DiffData, DiffScope, TurnSnapshotDiff } from './diffTypes';
import { createTextDiffDataFromPatch } from './diffFormatters';
import { DEFAULT_CONTEXT_DIFF_LINES } from './diffConstants';
import { parseRangeDiff } from './diffTurnUtils';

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

  const lastTurnDiffs = React.useMemo<TurnSnapshotDiff[]>(() => {
    for (const turn of projectTurnRecords(sessionMessageRecords).turns.reverse()) {
      const toolParts = turn.activityParts
        .map((activity) => activity.part)
        .filter((part): part is ToolPart => part.type === 'tool');
      const changedFiles = extractChangedFiles(toolParts);
      if (changedFiles.length > 0) {
        return changedFiles.map((file) => ({
          file: file.path,
          status: 'modified' as const,
          additions: file.additions,
          deletions: file.deletions,
          patch: file.patch,
        }));
      }
    }

    return [];
  }, [sessionMessageRecords]);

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
        setBranchDiffError(error instanceof Error ? error.message : String(error));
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
