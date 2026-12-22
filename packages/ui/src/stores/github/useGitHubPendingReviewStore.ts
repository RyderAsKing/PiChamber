import { create } from 'zustand';
import { subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import type { PullReviewVerdict } from '@/components/views/github/pulls/pullLogic';

export interface PendingReviewLineComment {
  id: string;
  path: string;
  body: string;
  line: number;
  side: 'LEFT' | 'RIGHT';
}

/** What someone has written about an issue or pull request and not sent yet. */
interface PendingReview {
  comments: PendingReviewLineComment[];
  summary: string;
  verdict: PullReviewVerdict;
  /** The page's own comment field, apart from the review. */
  commentDraft: string;
}

const NOTHING: PendingReview = { comments: [], summary: '', verdict: 'comment', commentDraft: '' };

const keyOf = (repo: string, number: number): string => `${repo}#${number}`;

/**
 * Pending reviews by `repo#number`. In memory only: a review reaches GitHub in
 * one request, so there is no draft there to match a saved one against.
 */
export const useGitHubPendingReviewStore = create<{ reviews: Record<string, PendingReview> }>()(() => ({ reviews: {} }));

subscribeRuntimeEndpointChanged(() => useGitHubPendingReviewStore.setState({ reviews: {} }));

export const usePendingReview = <K extends keyof PendingReview>(repo: string, number: number, field: K): PendingReview[K] =>
  useGitHubPendingReviewStore(({ reviews }) => (reviews[keyOf(repo, number)] ?? NOTHING)[field]);

export const updatePendingReview = (
  repo: string,
  number: number,
  patch: Partial<PendingReview> | ((review: PendingReview) => Partial<PendingReview>),
): void => {
  const key = keyOf(repo, number);
  useGitHubPendingReviewStore.setState(({ reviews }) => {
    const review = reviews[key] ?? NOTHING;
    return { reviews: { ...reviews, [key]: { ...review, ...(typeof patch === 'function' ? patch(review) : patch) } } };
  });
};
