import type { IssueStatePatch } from '@/stores/useGitHubIssuesStore';

export type IssueStateAction = 'close-completed' | 'close-not-planned' | 'reopen';

export const CLOSE_OPTIONS: Array<{ id: Exclude<IssueStateAction, 'reopen'>; label: string }> = [
  { id: 'close-completed', label: 'Close as completed' },
  { id: 'close-not-planned', label: 'Close as not planned' },
];

/** Closing and reopening: what to ask first, and what to send. */
export const ISSUE_STATE_ACTIONS: Record<IssueStateAction, {
  patch: IssueStatePatch;
  copy: (number: number) => { title: string; detail: string; confirm: string; progress: string };
}> = {
  'close-completed': {
    patch: { state: 'closed', stateReason: 'completed' },
    copy: (number) => ({
      title: `Close issue #${number} as completed?`,
      detail: 'The issue will be recorded as completed. You can reopen it later.',
      confirm: 'Close as completed',
      progress: 'Closing…',
    }),
  },
  'close-not-planned': {
    patch: { state: 'closed', stateReason: 'not_planned' },
    copy: (number) => ({
      title: `Close issue #${number} as not planned?`,
      detail: 'The issue will close without being completed. You can reopen it later.',
      confirm: 'Close as not planned',
      progress: 'Closing…',
    }),
  },
  reopen: {
    patch: { state: 'open' },
    copy: (number) => ({
      title: `Reopen issue #${number}?`,
      detail: 'The issue will return to its previous open state.',
      confirm: 'Reopen issue',
      progress: 'Reopening…',
    }),
  },
};

/** The branch a session about an issue works on: `issue-<number>-<title>`. */
export const issueBranchName = (number: number, title: string): string => {
  const slug = title.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return `issue-${number}-${slug || 'issue'}`;
};

/** What someone typed to name one issue or pull request. `ref` is null for a
 * bare `#123` (the picked repository), `kind` null when the text does not say. */
export type ParsedGitHubLink = { number: number; ref: string | null; kind: 'issue' | 'pr' | null };

/**
 * Reads `#123`, `owner/repo#123`, or a GitHub URL. A repository outside
 * `refs` (`host/owner/repo`) comes back as `outOfScope`, so the picker can
 * explain instead of guessing.
 */
export const parseGitHubLinkInput = (
  raw: string,
  refs: readonly string[],
): { link: ParsedGitHubLink | null; outOfScope: boolean } => {
  const input = raw.trim();
  const found = (number: string, ref: string | null | undefined, kind: ParsedGitHubLink['kind']) =>
    ref === undefined ? { link: null, outOfScope: true } : { link: { number: Number(number), ref, kind }, outOfScope: false };

  const short = input.match(/^#(\d{1,7})$/);
  if (short) return found(short[1], null, null);

  const qualified = input.match(/^([\w.-]+\/[\w.-]+)#(\d{1,7})$/);
  if (qualified) {
    const name = `/${qualified[1].toLowerCase()}`;
    return found(qualified[2], refs.find((ref) => ref.toLowerCase().endsWith(name)), null);
  }

  const url = input.match(/^https?:\/\/([^/]+\/[\w.-]+\/[\w.-]+)\/(issues|pull)\/(\d{1,7})(?:[/?#].*)?$/i);
  if (url) {
    const name = url[1].toLowerCase().replace(/\.git$/, '');
    return found(url[3], refs.find((ref) => ref.toLowerCase() === name), url[2].toLowerCase() === 'pull' ? 'pr' : 'issue');
  }
  return { link: null, outOfScope: false };
};
