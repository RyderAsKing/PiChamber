/** Pull request reads and actions. See DOCUMENTATION.md (§5.2 caching, routes). */

import { createRepoCache } from './repo-cache.js';
import { FULL_ACCEPT } from './client.js';
import { failed, inputError, sectionErrorsOf } from './errors.js';
import {
  DETAIL_TTL_MS,
  asArray,
  createComments,
  createItemList,
  createPagedReader,
  mapBody,
  mapComment,
  mapItem,
  mapMilestone,
  mapUser,
  requireBody,
  requireChanges,
  requireComment,
  requireOneOf,
  requirePositive,
  requireTitle,
} from './repo-items.js';

const mapPullSummary = (item) => {
  // A search result keeps the merge time in its `pull_request` part.
  const mergedAt = item.merged_at || item.pull_request?.merged_at || null;
  const summary = mapItem(item);
  return {
    ...summary,
    state: mergedAt ? 'merged' : summary.state,
    draft: item.draft === true,
    base: item.base?.ref || '',
    head: item.head?.ref || '',
    headSha: item.head?.sha || null,
    requestedReviewers: (item.requested_reviewers || []).map(mapUser),
    mergedAt,
    additions: item.additions,
    deletions: item.deletions,
    changedFiles: item.changed_files,
  };
};

const mapReview = (item) => ({
  id: item.id,
  state: item.state || null,
  ...mapBody(item),
  author: mapUser(item.user),
  submittedAt: item.submitted_at || null,
  commitId: item.commit_id || null,
});

const mapReviewComment = (item) => ({
  ...mapComment(item),
  path: item.path || null,
  line: item.line ?? null,
  originalLine: item.original_line ?? null,
});

/** Only a person's last submitted verdict counts. */
const summarizeReviews = (reviews) => {
  const verdicts = new Map(reviews
    .filter((review) => review.author?.login && review.state !== 'PENDING')
    .map((review) => [review.author.login, review.state]));
  const count = (state) => [...verdicts.values()].filter((verdict) => verdict === state).length;
  const approvals = count('APPROVED');
  const changesRequested = count('CHANGES_REQUESTED');
  return {
    approvals,
    changesRequested,
    commented: count('COMMENTED'),
    decision: changesRequested > 0 ? 'changes-requested' : (approvals > 0 ? 'approved' : 'pending'),
  };
};

const REVIEW_THREADS_QUERY = `
query PullRequestThreads($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      id
      reviewThreads(first: 50) {
        nodes {
          id
          isResolved
          path
          line
          originalLine
          diffSide
          comments(first: 20) {
            nodes {
              id
              fullDatabaseId
              body
              bodyHTML
              createdAt
              updatedAt
              url
              path
              line
              originalLine
              author { login avatarUrl }
            }
          }
        }
      }
    }
  }
}`;

const mapThread = (node) => ({
  id: node.id,
  resolved: node.isResolved === true,
  path: node.path || null,
  line: node.line ?? null,
  originalLine: node.originalLine ?? null,
  diffSide: node.diffSide || null,
  comments: (node.comments?.nodes || []).map((comment) => ({
    // GraphQL sends this as text: newer ids no longer fit its Int.
    id: comment.fullDatabaseId ? Number(comment.fullDatabaseId) : null,
    nodeId: comment.id,
    body: comment.body || '',
    bodyHtml: typeof comment.bodyHTML === 'string' ? comment.bodyHTML : null,
    author: comment.author ? { login: comment.author.login || null, avatarUrl: comment.author.avatarUrl || null } : null,
    createdAt: comment.createdAt || null,
    updatedAt: comment.updatedAt || null,
    url: comment.url || '',
    path: comment.path || null,
    line: comment.line ?? null,
  })),
});

const mapFile = (file) => ({
  filename: file.filename,
  status: file.status || null,
  additions: file.additions ?? 0,
  deletions: file.deletions ?? 0,
  changes: file.changes ?? 0,
  patch: typeof file.patch === 'string' ? file.patch : null,
});

const requireBranch = (branch, message) => {
  if (typeof branch !== 'string' || !branch.trim() || branch.length > 300) throw inputError(message);
  return branch.trim();
};

const REVIEW_EVENTS = ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'];

const readInlineComment = (comment) => {
  if (typeof comment?.body !== 'string' || !comment.body.trim()) throw inputError('Each inline comment needs a body.');
  if (typeof comment.path !== 'string' || !comment.path) throw inputError('Each inline comment needs a path.');
  if (comment.line == null && comment.position == null) throw inputError('Each inline comment needs a line or position.');
  const place = comment.line != null ? 'line' : 'position';
  const side = comment.side
    ? requireOneOf(String(comment.side).toUpperCase(), ['LEFT', 'RIGHT'], 'Inline comment side must be LEFT or RIGHT.')
    : undefined;
  return {
    path: comment.path,
    body: comment.body,
    [place]: requirePositive(comment[place], `Inline comment ${place} must be a positive integer.`),
    side,
    ...(comment.startLine == null ? {} : {
      start_line: requirePositive(comment.startLine, 'Inline comment start line must be a positive integer.'),
      start_side: comment.startSide ? String(comment.startSide).toUpperCase() : side,
    }),
  };
};

export const createPullsService = ({ client, resolveViewer, loadViewer }) => {
  const details = createRepoCache({ ttlMs: DETAIL_TTL_MS });
  const files = createRepoCache({ ttlMs: DETAIL_TTL_MS });
  const readFiles = createPagedReader({ client, cache: files });
  const lists = createItemList({
    client,
    resolveViewer,
    path: '/pulls',
    noun: 'pull request',
    type: 'pr',
    states: ['open', 'closed', 'merged', 'all'],
    filters: { mine: 'author', review: 'review-requested', assigned: 'assignee' },
    // GitHub lists merged ones among the closed; its search tells them apart.
    select: (raw, { state, searching }) => raw.map(mapPullSummary)
      .filter((item) => searching || state !== 'merged' || item.state === 'merged'),
  });

  // Every change forgets what it touches, so the UI's re-read observes it.
  const invalidate = (credential, repo, number) => {
    lists.invalidate(credential, repo);
    for (const cache of [details, files, comments]) cache.invalidate(credential, repo, number);
  };
  const comments = createComments({ client, noun: 'pull request', forget: invalidate });

  const change = async (credential, repo, number, method, path, body, operation) => {
    const answer = await client.repoRequest(credential, repo, path, operation, { method, body });
    invalidate(credential, repo, number);
    return answer;
  };
  const mutate = async (credential, repo, number, mutation, id, operation) => {
    await client.graphql(credential, mutation, { id }, operation);
    invalidate(credential, repo, number);
  };

  const getPull = (credential, repo, number) => details.read(credential, repo, `pull:${number}`, async () => {
    // Nothing below depends on the detail body, so every read runs in
    // parallel; only a detail failure fails the whole load.
    const [item, [reviewsRead, threadsRead], viewer] = await Promise.all([
      client.repoRequest(credential, repo, `/pulls/${number}`, 'pull request detail', { accept: FULL_ACCEPT }),
      Promise.allSettled([
        client.repoRequest(credential, repo, `/pulls/${number}/reviews`, 'pull request reviews', { query: { per_page: 100 }, accept: FULL_ACCEPT }),
        client.graphql(credential, REVIEW_THREADS_QUERY, { owner: repo.owner, repo: repo.repo, number }, 'review threads'),
      ]),
      loadViewer(credential, repo),
    ]);
    const reviews = asArray(reviewsRead.value).map(mapReview);
    const pull = threadsRead.value?.repository?.pullRequest;
    return {
      pr: {
        ...mapPullSummary(item),
        ...mapBody(item),
        mergeable: item.mergeable ?? null,
        mergeableState: item.mergeable_state || null,
        milestone: mapMilestone(item),
        reviewSummary: summarizeReviews(reviews),
      },
      reviews,
      threads: (pull?.reviewThreads?.nodes || []).map(mapThread),
      nodeId: pull?.id || null,
      ...viewer,
      sectionErrors: sectionErrorsOf({ reviews: reviewsRead, threads: threadsRead }),
    };
  });

  const setDraft = async (credential, repo, number, draft) => {
    const { nodeId } = await getPull(credential, repo, number);
    if (!nodeId) throw inputError('Could not resolve the pull request to change its draft state.');
    // GitHub offers both only through GraphQL.
    await mutate(credential, repo, number, draft
      ? 'mutation ConvertToDraft($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { id isDraft } } }'
      : 'mutation MarkReady($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { id isDraft } } }',
    nodeId, draft ? 'convert pull request to draft' : 'mark pull request ready');
  };

  return {
    listPulls: lists.list,
    getPull,
    listComments: comments.listComments,
    postComment: comments.postComment,
    invalidate,

    listFiles: (credential, repo, number, { cursor } = {}) => readFiles(credential, repo, number, cursor, {
      path: `/pulls/${number}/files`, field: 'files', map: mapFile, operation: 'pull request files',
    }),

    /** The commit checks run on: one read, not the whole detail fan-out. */
    async getHeadSha(credential, repo, number) {
      const pull = await client.repoRequest(credential, repo, `/pulls/${number}`, 'pull request head');
      if (!pull?.head?.sha) throw failed('Pull request has no head commit to check.');
      return pull.head.sha;
    },

    async createPull(credential, repo, { title, head, base, body, draft }) {
      const created = await change(credential, repo, undefined, 'POST', '/pulls', {
        title: requireTitle(title, 'A pull request'),
        head: requireBranch(head, 'A head branch is required.'),
        base: requireBranch(base, 'A base branch is required.'),
        body: String(body || ''),
        draft: draft === true,
      }, 'create pull request');
      return { repo, pr: mapPullSummary(created || {}), fetchedAt: Date.now() };
    },

    /**
     * Changes answer without the pull request (`pr: null`): the UI re-reads
     * the list and the detail, so reading it here would only fetch it twice.
     */
    async runAction(credential, repo, number, action, { expectedHeadSha }) {
      const path = `/pulls/${number}`;
      const actions = {
        merge: () => change(credential, repo, number, 'PUT', `${path}/merge`, { merge_method: action }, `${action} pull request`),
        ready: () => setDraft(credential, repo, number, false),
        draft: () => setDraft(credential, repo, number, true),
        close: () => change(credential, repo, number, 'PATCH', path, { state: 'closed' }, 'close pull request'),
        reopen: () => change(credential, repo, number, 'PATCH', path, { state: 'open' }, 'reopen pull request'),
        'update-branch': () => change(credential, repo, number, 'PUT', `${path}/update-branch`, { expected_head_sha: expectedHeadSha || undefined }, 'update pull request branch'),
      };
      const merges = ['merge', 'squash', 'rebase'].includes(action);
      const run = merges ? actions.merge : (Object.hasOwn(actions, action) && actions[action]);
      if (!run) throw inputError('Unknown pull request action.');
      const answer = await run();
      return { ok: !merges || answer?.merged === true, action, message: answer?.message || null, pr: null, fetchedAt: Date.now() };
    },

    async updatePull(credential, repo, number, { title, body }) {
      const changes = requireChanges({
        title: title === undefined ? undefined : requireTitle(title, 'A pull request'),
        body: body === undefined ? undefined : requireBody(body, 'Pull request'),
      });
      await change(credential, repo, number, 'PATCH', `/pulls/${number}`, changes, 'update pull request');
      return { ok: true, pr: null, fetchedAt: Date.now() };
    },

    async submitReview(credential, repo, number, { event, body, comments: inline = [], commitId }) {
      const verdict = String(event || 'comment').toUpperCase().replace('-', '_');
      if (!Array.isArray(inline)) throw inputError('Review comments must be an array.');
      if (inline.length > 50) throw inputError('Too many inline comments in one review (max 50).');
      const review = await change(credential, repo, number, 'POST', `/pulls/${number}/reviews`, {
        body: String(body || ''),
        event: requireOneOf(verdict, REVIEW_EVENTS, 'Review event must be approve, request-changes, or comment.'),
        commit_id: commitId || undefined,
        comments: inline.length > 0 ? inline.map(readInlineComment) : undefined,
      }, 'submit pull request review');
      return { ok: true, review: mapReview(review || {}), fetchedAt: Date.now() };
    },

    async replyToThread(credential, repo, number, commentId, { body }) {
      const reply = await change(credential, repo, number, 'POST', `/pulls/${number}/comments/${commentId}/replies`, {
        body: requireComment(body, 'reply'),
      }, 'reply to review thread');
      return { ok: true, comment: mapReviewComment(reply || {}), fetchedAt: Date.now() };
    },

    async setThreadResolved(credential, repo, number, threadId, resolved) {
      const mutation = resolved ? 'resolveReviewThread' : 'unresolveReviewThread';
      await mutate(
        credential, repo, number,
        `mutation SetThreadResolved($id: ID!) { ${mutation}(input: { threadId: $id }) { thread { id isResolved } } }`,
        threadId, resolved ? 'resolve review thread' : 'unresolve review thread',
      );
      return { ok: true, threadId, resolved, fetchedAt: Date.now() };
    },

    /** The pull request from this branch, open ones first, or null. */
    async findPullForBranch(credential, repo, branch) {
      for (const query of [{ state: 'open' }, { state: 'closed', sort: 'updated', direction: 'desc' }]) {
        const [found] = asArray(await client.repoRequest(credential, repo, '/pulls', 'find pull request for branch', {
          query: { head: `${repo.owner}:${requireBranch(branch, 'Branch name is too long.')}`, per_page: 5, ...query },
        }));
        if (found) return mapPullSummary(found);
      }
      return null;
    },
  };
};
