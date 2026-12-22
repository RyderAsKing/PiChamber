import type { GitHubCapabilities } from '@/lib/api/types';

export type ActionGate = { allowed: boolean; reason: string | null };

/**
 * What the viewer may do with one issue or pull request. Without it, or when
 * GitHub's answer could not be read, every action is on and GitHub's own
 * refusal is shown instead.
 */
export type ViewerAccess = {
  capabilities?: GitHubCapabilities | null;
  isAuthor?: boolean;
  /** Reading the permissions failed. */
  permissionFallback?: boolean;
} | null | undefined;

type AccessSource = {
  capabilities?: GitHubCapabilities | null;
  viewerLogin?: string | null;
  viewerPermission?: { fallback?: boolean } | null;
};

/** What the viewer may do, from the detail read of the item they opened. */
export const viewerAccess = (detail: AccessSource | null, authorLogin: string | null | undefined) => ({
  capabilities: detail?.capabilities ?? null,
  isAuthor: Boolean(authorLogin) && authorLogin?.toLowerCase() === detail?.viewerLogin?.toLowerCase(),
  permissionFallback: detail?.viewerPermission?.fallback === true,
});

/** The first reason given turns the action off. */
export const gate = (...reasons: Array<string | false | null | undefined>): ActionGate => {
  const reason = reasons.find(Boolean) || null;
  return { allowed: !reason, reason };
};

const lacks = (access: ViewerAccess, capability: keyof GitHubCapabilities): boolean =>
  Boolean(access && !access.permissionFallback && access.capabilities?.[capability] !== true);

/** For `gate`: why someone without write access cannot do `what`. */
export const needsPush = (access: ViewerAccess, what: string): string | false =>
  lacks(access, 'canPush') && `You need write access to ${what}`;

/** The same, for what authors may also do with their own. */
export const needsPushOrAuthor = (access: ViewerAccess, what: string): string | false =>
  !access?.isAuthor && lacks(access, 'canPush') && `You need write access or be the author to ${what}`;

export const gateComment = (access: ViewerAccess): ActionGate =>
  gate(lacks(access, 'canComment') && 'You need read access to comment');

/** What is wrong with the title of a new pull request or issue. */
export const titleError = (title: string, maxLength: number): string | undefined => {
  if (!title.trim()) return 'Enter a title';
  return title.trim().length > maxLength ? `Title is too long (max ${maxLength} characters)` : undefined;
};
