import type { GitHubAPI, GitHubErrorBody } from '@pichamber/ui/lib/api/types';
import { GitHubAPIError } from '@pichamber/ui/lib/api/types';
import { runtimeFetch, type RuntimeFetchOptions } from '@pichamber/ui/lib/runtime-fetch';

const API_BASE = '/api/github';

const readErrorBody = (body: unknown, status: number): GitHubErrorBody => {
  if (body && typeof body === 'object' && 'error' in body) {
    const error = (body as { error: GitHubErrorBody }).error;
    if (error && typeof error.kind === 'string') return error;
  }
  return { kind: 'failed', message: `GitHub request failed (HTTP ${status}).` };
};

const requestJson = async <T>(path: string, init?: RuntimeFetchOptions): Promise<T> => {
  const response = await runtimeFetch(`${API_BASE}${path}`, init);
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok || (body && typeof body === 'object' && 'error' in body)) {
    throw new GitHubAPIError(readErrorBody(body, response.status), response.status);
  }
  return body as T;
};

/** Reads a route; a parameter that is empty or missing stays out of the URL. */
const get = <T>(path: string, params: Record<string, string | number | null | undefined>): Promise<T> => {
  const query = Object.entries(params)
    .filter(([, value]) => value != null && value !== '')
    .map(([key, value]) => [key, String(value)]);
  return requestJson<T>(path, { query: Object.fromEntries(query) });
};

const send = <T>(method: 'POST' | 'PATCH', path: string, body: unknown): Promise<T> => requestJson<T>(path, {
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

/** The server's GitHub routes, one function each. */
export const createWebGitHubAPI = (): GitHubAPI => ({
  status: () => requestJson('/status'),
  scope: (directory) => get('/scope', { directory }),

  pullsList: (directory, repo, { state, filter, q, cursor, sort, perPage } = {}) =>
    get('/pulls', { directory, repo, state, filter, q, cursor, sort, perPage }),
  pullGet: (directory, repo, number) => get(`/pulls/${number}`, { directory, repo }),
  pullFiles: (directory, repo, number, cursor) => get(`/pulls/${number}/files`, { directory, repo, cursor }),
  pullChecks: (directory, repo, number, details) =>
    get(`/pulls/${number}/checks`, { directory, repo, details: details ? 'full' : undefined }),
  prStatus: (directory, branch) => get('/pr-status', { directory, branch }),
  pullCreate: (input) => send('POST', '/pulls', input),
  pullAction: (directory, repo, number, action) => send('POST', `/pulls/${number}/actions`, { directory, repo, action }),
  pullUpdate: (directory, repo, number, patch) => send('PATCH', `/pulls/${number}`, { directory, repo, ...patch }),
  pullComment: (directory, repo, number, body) => send('POST', `/pulls/${number}/comments`, { directory, repo, body }),
  pullComments: (directory, repo, number, cursor) => get(`/pulls/${number}/comments`, { directory, repo, cursor }),
  pullReview: (directory, repo, number, review) => send('POST', `/pulls/${number}/reviews`, { directory, repo, ...review }),
  pullThread: (directory, repo, number, threadId, action) =>
    send('POST', `/pulls/${number}/threads/${encodeURIComponent(threadId)}`, { directory, repo, ...action }),
  pullCheckout: (directory, repo, number, mode = 'worktree') =>
    send('POST', `/pulls/${number}/checkout`, { directory, repo, mode }),

  issuesList: (directory, repo, { state, filter, q, labels, cursor, sort, perPage } = {}) =>
    get('/issues', { directory, repo, state, filter, q, labels, cursor, sort, perPage }),
  issueGet: (directory, repo, number) => get(`/issues/${number}`, { directory, repo }),
  issueComments: (directory, repo, number, cursor) => get(`/issues/${number}/comments`, { directory, repo, cursor }),
  issueCreate: (directory, repo, input) => send('POST', '/issues', { directory, repo, ...input }),
  issueUpdate: (directory, repo, number, patch) => send('PATCH', `/issues/${number}`, { directory, repo, ...patch }),
  issueComment: (directory, repo, number, body) => send('POST', `/issues/${number}/comments`, { directory, repo, body }),

  repoMeta: (directory, repo, kinds) => get('/meta', { directory, repo, kinds: kinds?.join(',') }),
  issueTemplates: (directory, repo) => get('/templates', { directory, repo }),
  checkJobs: (directory, repo, runId, jobId) => get('/checks/jobs', { directory, repo, runId, jobId }),
  checkAnnotations: (directory, repo, checkRunId) => get('/checks/annotations', { directory, repo, checkRunId }),
  checksRerun: (directory, repo, runId) => send('POST', '/checks/rerun', { directory, repo, runId }),
  agentContext: (directory, repo, type, number, { ref, includeDiff } = {}) =>
    get('/context', { directory, repo, type, number, ref, includeDiff: includeDiff ? 'true' : undefined }),
  invalidate: (input = {}) => send('POST', '/invalidate', input),
});
