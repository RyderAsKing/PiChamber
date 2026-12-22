import type { GitHubIssue } from '@/lib/api/types';
import type { IssueStatePatch } from '@/stores/useGitHubIssuesStore';
import {
  gateCommentAccess,
  requiresPush,
  requiresPushOrAuthor,
  titleValidationError,
  type ActionGate,
  type ViewerAccess,
} from '../githubPermissions';

/**
 * Pure list/detail helpers for the Issues surface.
 * Kept free of React/store imports so unit tests stay self-contained.
 */

export type IssueStateAction = 'close-completed' | 'close-not-planned' | 'reopen';

export const CLOSE_OPTIONS: Array<{ id: Exclude<IssueStateAction, 'reopen'>; label: string }> = [
  { id: 'close-completed', label: 'Close as completed' },
  { id: 'close-not-planned', label: 'Close as not planned' },
];

/**
 * Permission gating for issue actions. Close/reopen and title/body edits
 * allow the author on their own issue; labels/assignees require push;
 * comments require read access.
 */
export const gateIssueAction = (
  action: 'close' | 'reopen' | 'edit' | 'labels' | 'comment',
  issue: Pick<GitHubIssue, 'state'> | null,
  access?: ViewerAccess,
): ActionGate => {
  if (!issue && action !== 'comment') return { allowed: false, reason: 'Issue is still loading' };
  switch (action) {
    case 'close':
      if (issue?.state === 'closed') return { allowed: false, reason: 'Already closed' };
      if (requiresPushOrAuthor(access)) return { allowed: false, reason: 'You need write access or be the author to close' };
      return { allowed: true, reason: null };
    case 'reopen':
      if (issue?.state !== 'closed') return { allowed: false, reason: 'Already open' };
      if (requiresPushOrAuthor(access)) return { allowed: false, reason: 'You need write access or be the author to reopen' };
      return { allowed: true, reason: null };
    case 'edit':
      if (requiresPushOrAuthor(access)) return { allowed: false, reason: 'You need write access or be the author to edit' };
      return { allowed: true, reason: null };
    case 'labels':
      if (requiresPush(access)) return { allowed: false, reason: 'You need write access to change labels and assignees' };
      return { allowed: true, reason: null };
    case 'comment':
      return gateCommentAccess(access);
    default:
      return { allowed: true, reason: null };
  }
};

/** Confirm-popover copy for issue Close/Reopen (same titles/consequences/progress shape as the PR actions). */
export const issueStateConfirmCopy = (
  action: IssueStateAction,
  number: number,
): { title: string; detail: string; confirm: string; progress: string } => {
  switch (action) {
    case 'close-not-planned':
      return {
        title: `Close issue #${number} as not planned?`,
        detail: 'The issue will close without being completed. You can reopen it later.',
        confirm: 'Close as not planned',
        progress: 'Closing…',
      };
    case 'reopen':
      return {
        title: `Reopen issue #${number}?`,
        detail: 'The issue will return to its previous open state.',
        confirm: 'Reopen issue',
        progress: 'Reopening…',
      };
    case 'close-completed':
    default:
      return {
        title: `Close issue #${number} as completed?`,
        detail: 'The issue will be recorded as completed. You can reopen it later.',
        confirm: 'Close as completed',
        progress: 'Closing…',
      };
  }
};

/** Build the state patch the store sends for Close/Reopen. */
export const buildIssueStatePatch = (
  action: IssueStateAction,
): IssueStatePatch => {
  if (action === 'reopen') return { state: 'open' };
  return { state: 'closed', stateReason: action === 'close-not-planned' ? 'not_planned' : 'completed' };
};

export type CreateIssueValidation = {
  ok: boolean;
  errors: Partial<Record<'title' | 'body', string>>;
};

export const validateCreateIssue = (input: { title: string; body?: string }): CreateIssueValidation => {
  const errors: CreateIssueValidation['errors'] = {};
  const titleError = titleValidationError(input.title, 300);
  if (titleError) errors.title = titleError;
  if (input.body !== undefined && input.body.length > 200_000) errors.body = 'Body is too long';
  return { ok: Object.keys(errors).length === 0, errors };
};

/** Apply a repository template body to the new-issue draft. The server
 * already strips front matter; a template never overwrites text the user
 * already typed — it fills an empty body or appends after a blank line. */
export const applyIssueTemplateBody = (currentBody: string, templateBody: string): string => {
  if (!currentBody.trim()) return templateBody;
  if (!templateBody.trim()) return currentBody;
  return `${currentBody.replace(/\s+$/, '')}\n\n${templateBody}`;
};

/** Branch slug for "start session from issue": `issue-<n>-<slug>`. */
export const slugifyIssueBranchPart = (title: string): string =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'issue';

export const issueWorktreeBranchName = (number: number, title: string): string =>
  `issue-${number}-${slugifyIssueBranchPart(title)}`;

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

export const buildIssueAgentPromptText = (input: {
  repo: string;
  number: number;
  title: string;
  url: string;
  contextText: string;
}): string => {
  return `Work on this GitHub issue. Read the quoted context below, then propose a plan and wait for confirmation before changing code.\n\nIssue #${input.number}: ${input.title}\n${input.url}\n\n${input.contextText}`;
};

