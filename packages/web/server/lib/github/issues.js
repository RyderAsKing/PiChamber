/** Issue reads and actions. See DOCUMENTATION.md (§5.2 caching, routes). */

import { createRepoCache } from './repo-cache.js';
import { FULL_ACCEPT } from './client.js';
import { inputError, sectionErrorsOf } from './errors.js';
import {
  DETAIL_TTL_MS,
  asArray,
  createComments,
  createItemList,
  mapBody,
  mapItem,
  mapMilestone,
  mapUser,
  requireBody,
  requireChanges,
  requireOneOf,
  requirePositive,
  requireTitle,
} from './repo-items.js';
import { isValidOwnerOrRepo } from './repo-scope.js';

const mapIssueSummary = (item) => ({ ...mapItem(item), closedAt: item.closed_at || null });

const mapIssueDetail = (item) => ({
  ...mapIssueSummary(item),
  ...mapBody(item),
  milestone: mapMilestone(item),
  stateReason: item.state_reason || null,
});

/** Trimmed names, or undefined when the field was not sent. */
const readNames = (names, max, what, each) => {
  if (names === undefined) return undefined;
  if (!Array.isArray(names)) throw inputError(`${what} must be an array.`);
  if (names.length > max) throw inputError(`Too many ${what.toLowerCase()} (max ${max}).`);
  if (names.some((name) => typeof name !== 'string' || !name.trim() || name.length > 100)) throw inputError(each);
  return names.map((name) => name.trim());
};

const readPeopleAndLabels = ({ labels, assignees }) => ({
  labels: readNames(labels, 30, 'Labels', 'Each label must be a non-empty name.'),
  assignees: readNames(assignees, 10, 'Assignees', 'Each assignee must be a GitHub login.'),
});

const requireMilestone = (milestone) => requirePositive(milestone, 'Milestone must be a positive integer.');

const LINKED_PULL_REQUESTS_QUERY = `
fragment LinkedPullRequest on PullRequest {
  number
  title
  state
  isDraft
  url
  repository { nameWithOwner }
}
query IssueLinkedPullRequests($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      closedByPullRequestsReferences(first: 10) {
        nodes {
          ...LinkedPullRequest
        }
      }
      timelineItems(first: 50, itemTypes: [CROSS_REFERENCED_EVENT, CONNECTED_EVENT]) {
        nodes {
          __typename
          ... on CrossReferencedEvent {
            source {
              __typename
              ... on PullRequest {
                ...LinkedPullRequest
              }
            }
          }
          ... on ConnectedEvent {
            subject {
              __typename
              ... on PullRequest {
                ...LinkedPullRequest
              }
            }
          }
        }
      }
    }
  }
}`;

const mapLinkedPullRequest = (node, host) => {
  const [owner, repo] = String(node?.repository?.nameWithOwner ?? '').split('/');
  if (typeof node?.number !== 'number' || !owner || !repo) return null;
  const state = String(node.state || '').toLowerCase();
  return {
    number: node.number,
    title: node.title || '',
    state: ['merged', 'closed'].includes(state) ? state : 'open',
    draft: node.isDraft === true,
    url: node.url || '',
    repo: { host, owner, repo },
    repoRef: `${host.toLowerCase()}/${owner}/${repo}`,
  };
};

/**
 * Pull requests linked to an issue, each once: those that closed or will close
 * it, and those its timeline names.
 */
const collectLinkedPullRequests = (issue, host) => {
  const events = (issue?.timelineItems?.nodes || []).map((event) => event?.source ?? event?.subject);
  const nodes = [
    ...(issue?.closedByPullRequestsReferences?.nodes || []),
    ...events.filter((node) => node?.__typename === 'PullRequest'),
  ];
  const linked = new Map();
  for (const pull of nodes.map((node) => mapLinkedPullRequest(node, host)).filter(Boolean)) {
    const key = `${pull.repoRef}#${pull.number}`;
    if (!linked.has(key)) linked.set(key, pull);
  }
  return [...linked.values()].slice(0, 20);
};

export const createIssuesService = ({ client, resolveViewer, loadViewer }) => {
  const details = createRepoCache({ ttlMs: DETAIL_TTL_MS });
  const metas = createRepoCache({ ttlMs: DETAIL_TTL_MS, maxEntries: 200 });
  const lists = createItemList({
    client,
    resolveViewer,
    path: '/issues',
    noun: 'issue',
    type: 'issue',
    states: ['open', 'closed', 'all'],
    filters: { mine: 'author', assigned: 'assignee', mentioned: 'mentions' },
    // GitHub's issue reads also return pull requests.
    select: (raw) => raw.filter((item) => !item.pull_request).map(mapIssueSummary),
  });

  // Every change forgets what it touches, so the UI's re-read observes it.
  const invalidate = (credential, repo, number) => {
    lists.invalidate(credential, repo);
    metas.invalidate(credential, repo);
    details.invalidate(credential, repo, number);
    comments.invalidate(credential, repo, number);
  };
  const comments = createComments({ client, noun: 'issue', forget: invalidate });

  return {
    listIssues: lists.list,
    listComments: comments.listComments,
    postComment: comments.postComment,
    invalidate,

    getIssue: (credential, repo, number) => details.read(credential, repo, `issue:${number}`, async () => {
      const [issue, [linked], viewer] = await Promise.all([
        client.repoRequest(credential, repo, `/issues/${number}`, 'issue detail', { accept: FULL_ACCEPT }),
        Promise.allSettled([
          client.graphql(credential, LINKED_PULL_REQUESTS_QUERY, { owner: repo.owner, repo: repo.repo, number }, 'issue linked pull requests'),
        ]),
        loadViewer(credential, repo),
      ]);
      return {
        issue: mapIssueDetail(issue || {}),
        linkedPullRequests: collectLinkedPullRequests(linked.value?.repository?.issue, repo.host),
        ...viewer,
        sectionErrors: sectionErrorsOf({ linkedPullRequests: linked }),
      };
    }),

    async createIssue(credential, repo, { title, body = '', milestone, ...rest }) {
      const created = await client.repoRequest(credential, repo, '/issues', 'create issue', {
        method: 'POST',
        body: {
          title: requireTitle(title, 'An issue'),
          body: requireBody(body, 'Issue'),
          ...readPeopleAndLabels(rest),
          milestone: milestone == null ? undefined : requireMilestone(milestone),
        },
      });
      invalidate(credential, repo);
      return { repo, issue: mapIssueDetail(created || {}), fetchedAt: Date.now() };
    },

    /** Answers without the issue (`issue: null`): the UI re-reads the list and the detail. */
    async updateIssue(credential, repo, number, { title, body, state, stateReason, milestone, ...rest }) {
      const changes = requireChanges({
        title: title === undefined ? undefined : requireTitle(title, 'An issue'),
        body: body === undefined ? undefined : requireBody(body, 'Issue'),
        state: state === undefined ? undefined : requireOneOf(state, ['open', 'closed'], 'Issue state must be open or closed.'),
        state_reason: state === 'closed' && stateReason !== undefined
          ? requireOneOf(stateReason, ['completed', 'not_planned'], 'Close reason must be completed or not_planned.')
          : undefined,
        ...readPeopleAndLabels(rest),
        milestone: milestone == null ? milestone : requireMilestone(milestone),
      });
      await client.repoRequest(credential, repo, `/issues/${number}`, 'update issue', { method: 'PATCH', body: changes });
      invalidate(credential, repo, number);
      return { ok: true, issue: null, fetchedAt: Date.now() };
    },

    /** The labels and people an issue can be given; `kinds` picks one of the two. */
    listMeta(credential, repo, kinds) {
      const read = (kind) => (kinds.includes(kind)
        ? client.repoRequest(credential, repo, `/${kind}`, `repository ${kind}`, { query: { per_page: 100 } }).then(asArray)
        : undefined);
      return metas.read(credential, repo, `meta:${[...kinds].sort().join('+')}`, async () => {
        const [labels, assignees] = await Promise.all([read('labels'), read('assignees')]);
        return {
          labels: labels?.map((label) => ({ name: label.name, color: label.color || null, description: label.description || null })),
          assignees: assignees?.filter((user) => isValidOwnerOrRepo(user?.login)).map(mapUser),
        };
      });
    },
  };
};
