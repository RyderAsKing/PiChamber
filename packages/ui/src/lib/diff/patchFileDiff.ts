import {
  parseDiffFromFile,
  parsePatchFiles,
  processFile,
  trimPatchContext,
  type FileDiffMetadata,
} from '@pierre/diffs';

import { RecentMap } from '@/lib/recentMap';

const DEFAULT_PATCH_CONTEXT_LINES = 3;
const fileDiffs = new RecentMap<FileDiffMetadata>(64);

export const fileDiffFromPatch = (
  file: string,
  patch: string,
  contextLines = DEFAULT_PATCH_CONTEXT_LINES
): FileDiffMetadata => fileDiffs.getOrMake(`${file}\0${contextLines}\0${patch}`, () => {
  // GitHub sends hunks alone. Their lines can look like a header: a removed `-- x` over an added `++ y`.
  const complete = patch.startsWith('@@') ? undefined : completePatchContents(patch);
  if (!complete) return parsePatchFiles(withPatchHeader(file, patch))[0]?.files[0] ?? emptyFileDiff(file);
  return processFile(trimPatchContext(patch, contextLines), {
    oldFile: { name: file, contents: complete.before },
    newFile: { name: file, contents: complete.after },
  }) ?? emptyFileDiff(file);
});

const withPatchHeader = (file: string, patch: string): string => {
  if (!patch.trim()) {
    return patch;
  }

  if (!patch.startsWith('@@') && (patch.startsWith('diff --git ') || /^--- [^\n]*\r?\n\+\+\+ /m.test(patch))) {
    return patch;
  }

  return `Index: ${file}\n===================================================================\n--- ${file}\t\n+++ ${file}\t\n${patch}`;
};

const completePatchContents = (patch: string): { before: string; after: string } | undefined => {
  if (!patch.startsWith('diff --git ') && !/^--- [^\n]*\t?\r?\n\+\+\+ [^\n]*\t?(?:\r?\n|$)/m.test(patch)) {
    return undefined;
  }

  const hunkMatches = [...patch.matchAll(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@[^\n]*(?:\r?\n|$)/gm)];
  if (hunkMatches.length !== 1) {
    return undefined;
  }

  const hunk = hunkMatches[0];
  const oldStart = Number.parseInt(hunk[1] ?? '', 10);
  const newStart = Number.parseInt(hunk[2] ?? '', 10);
  if (oldStart > 1 || newStart > 1 || !Number.isFinite(oldStart) || !Number.isFinite(newStart)) {
    return undefined;
  }

  const hunkStart = (hunk.index ?? 0) + hunk[0].length;
  const body = patch.slice(hunkStart);
  const before: Array<{ text: string; newline: boolean }> = [];
  const after: Array<{ text: string; newline: boolean }> = [];
  let previous: '-' | '+' | ' ' | undefined;

  for (const rawLine of body.split(/\r?\n/)) {
    if (rawLine.startsWith('diff --git ') || rawLine.startsWith('@@ ')) {
      break;
    }

    if (rawLine.startsWith('\\')) {
      if (previous === '-' || previous === ' ') {
        const value = before.at(-1);
        if (value) value.newline = false;
      }
      if (previous === '+' || previous === ' ') {
        const value = after.at(-1);
        if (value) value.newline = false;
      }
      continue;
    }

    if (rawLine.startsWith('-')) {
      before.push({ text: rawLine.slice(1), newline: true });
      previous = '-';
      continue;
    }

    if (rawLine.startsWith('+')) {
      after.push({ text: rawLine.slice(1), newline: true });
      previous = '+';
      continue;
    }

    if (!rawLine.startsWith(' ')) {
      continue;
    }

    before.push({ text: rawLine.slice(1), newline: true });
    after.push({ text: rawLine.slice(1), newline: true });
    previous = ' ';
  }

  return {
    before: joinPatchLines(before),
    after: joinPatchLines(after),
  };
};

const joinPatchLines = (lines: Array<{ text: string; newline: boolean }>): string =>
  lines.map((line) => line.text + (line.newline ? '\n' : '')).join('');

const emptyFileDiff = (file: string): FileDiffMetadata =>
  parseDiffFromFile({ name: file, contents: '' }, { name: file, contents: '' });

/**
 * Split a unified diff patch for a single file into standalone per-hunk patches.
 *
 * Each returned patch preserves the original file header (everything before the
 * first `@@` hunk header) plus exactly one hunk, producing a patch that can be
 * fed to `git apply` on its own.
 *
 * Returns an empty array when no hunk headers are present.
 */
export const splitPatchIntoHunks = (patch: string): string[] => {
  if (!patch) return [];

  const lines = patch.split(/\r?\n/);
  const hunkHeaderRegex = /^@@\s/;
  const headerLines: string[] = [];
  let firstHunk = 0;
  while (firstHunk < lines.length && !hunkHeaderRegex.test(lines[firstHunk] ?? '')) {
    headerLines.push(lines[firstHunk]);
    firstHunk += 1;
  }

  if (firstHunk >= lines.length) {
    return [];
  }

  const hunks: string[][] = [];
  for (let index = firstHunk; index < lines.length; index += 1) {
    const line = lines[index];
    if (hunkHeaderRegex.test(line ?? '')) {
      hunks.push([...headerLines, line]);
    } else if (hunks.length > 0) {
      hunks[hunks.length - 1].push(line ?? '');
    }
  }

  return hunks.map((hunkLines) => hunkLines.join('\n'))
    .filter((hunk) => hunk.trim().length > 0)
    .map((hunk) => (hunk.endsWith('\n') ? hunk : `${hunk}\n`));
};
