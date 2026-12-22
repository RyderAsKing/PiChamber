import { projectTurnRecords } from '@/components/chat/lib/turns/projectTurnRecords';
import type { ChatMessageEntry } from '@/components/chat/lib/turns/types';
import { countPatchLines, describeToolCall, getToolPatch, isFileEditTool, normalizeToolName } from '@/lib/chat/tools';
import type { Part, ToolPart } from '@/lib/chat/types';
import type { TurnSnapshotDiff } from './diffTypes';

export const SIDE_BY_SIDE_MIN_WIDTH = 1100;
export const STACKED_DIFF_MOUNT_MARGIN = 300;

export const getStackedViewDefaultExpandedCount = (fileCount: number): number => {
  if (fileCount <= 6) return fileCount;
  if (fileCount <= 12) return 6;
  if (fileCount <= 25) return 4;
  return 2;
};

export const getFirstChangedModifiedLine = (original: string, modified: string): number => {
  const originalLines = original.split('\n');
  const modifiedLines = modified.split('\n');
  const sharedLength = Math.min(originalLines.length, modifiedLines.length);

  for (let index = 0; index < sharedLength; index += 1) {
    if (originalLines[index] !== modifiedLines[index]) {
      return index + 1;
    }
  }

  if (modifiedLines.length > originalLines.length) {
    return originalLines.length + 1;
  }

  if (originalLines.length > modifiedLines.length) {
    return Math.max(1, modifiedLines.length);
  }

  return 1;
};

export const parseRangeDiff = (value: string): TurnSnapshotDiff[] => {
  const chunks = value.split(/^diff --git /m).slice(1);
  return chunks.flatMap((chunk) => {
    const [header = ''] = chunk.split('\n', 1);
    const separator = header.lastIndexOf(' b/');
    if (separator <= 2) return [];

    const fromPath = header.slice(2, separator);
    const toPath = header.slice(separator + 3).trim();
    const body = `diff --git ${chunk}`;
    const status = body.includes('\nnew file mode ')
      ? 'added'
      : body.includes('\ndeleted file mode ')
      ? 'deleted'
      : body.includes('\nrename from ')
      ? 'renamed'
      : 'modified';
    const { added: additions, removed: deletions } = countPatchLines(body);

    return [
      {
        file: status === 'deleted' ? fromPath : toPath,
        status,
        additions,
        deletions,
        patch: body,
      },
    ];
  });
};

/**
 * The files a turn's `edit` and `write` calls changed, with the lines they
 * reported. A file edited once carries that edit's patch; one edited again
 * has no single patch, so its diff comes from Git.
 */
const editedFiles = (parts: Part[], directory: string): TurnSnapshotDiff[] => {
  const files = new Map<string, TurnSnapshotDiff>();
  for (const part of parts) {
    if (part.type !== 'tool') continue;
    const tool = part as ToolPart;
    if (tool.state?.status !== 'completed' || !isFileEditTool(normalizeToolName(tool.tool))) continue;
    const { path } = describeToolCall(tool, directory);
    if (!path) continue;
    const patch = getToolPatch(tool);
    const { added, removed } = countPatchLines(patch);
    const earlier = files.get(path);
    files.set(path, {
      file: path,
      status: 'modified',
      additions: (earlier?.additions ?? 0) + added,
      deletions: (earlier?.deletions ?? 0) + removed,
      patch: earlier || !/^@@ -\d/m.test(patch) ? undefined : patch,
    });
  }
  return [...files.values()];
};

/** What the newest turn that changed any files did to them. */
export const getLastTurnDiffs = (messages: ChatMessageEntry[], directory: string): TurnSnapshotDiff[] => {
  for (const { activityParts } of [...projectTurnRecords(messages).turns].reverse()) {
    const diffs = editedFiles(activityParts.map(({ part }) => part), directory);
    if (diffs.length > 0) return diffs;
  }
  return [];
};

export const statusToGitCode = (status?: string): string => {
  if (status === 'added') return 'A';
  if (status === 'deleted') return 'D';
  return 'M';
};
