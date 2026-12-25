/** Check runs + commit statuses rollup, job steps, annotations, re-runs. See DOCUMENTATION.md. */

import { createRepoCache } from './repo-cache.js';
import { inputError, sectionErrorsOf } from './errors.js';
import { DETAIL_TTL_MS, asArray, requirePositive } from './repo-items.js';

const FAILED_CONCLUSIONS = ['failure', 'timed_out', 'action_required', 'cancelled'];
const PASSED_CONCLUSIONS = ['success', 'neutral', 'skipped'];

const stateOfRun = ({ status, conclusion }) => {
  if (['queued', 'in_progress', 'waiting', 'requested'].includes(status)) return 'pending';
  if (!conclusion) return status === 'completed' ? 'unknown' : 'pending';
  if (PASSED_CONCLUSIONS.includes(conclusion)) return 'success';
  return FAILED_CONCLUSIONS.includes(conclusion) ? 'failure' : 'pending';
};

const summarize = (runs, statuses) => {
  const states = [
    ...runs.map((run) => run.state),
    ...statuses.map(({ state }) => (state === 'error' ? 'failure' : state)),
  ];
  const count = (state) => states.filter((candidate) => candidate === state).length;
  const success = count('success');
  const failure = count('failure');
  // Whatever did not say how it ended still counts as running.
  const pending = states.length - success - failure;
  return {
    state: states.length === 0 ? 'unknown' : (failure > 0 ? 'failure' : (pending > 0 ? 'pending' : 'success')),
    total: states.length,
    success,
    failure,
    pending,
    startedAt: runs.map((run) => run.startedAt).filter(Boolean).sort()[0] || null,
  };
};

const mapProgress = (item) => ({
  name: item.name || '',
  status: item.status || null,
  conclusion: item.conclusion || null,
  startedAt: item.started_at || null,
  completedAt: item.completed_at || null,
});

const mapJob = (job) => ({
  id: job.id,
  ...mapProgress(job),
  detailsUrl: job.html_url || null,
  steps: (job.steps || []).map((step) => ({ ...mapProgress(step), number: step.number ?? null })),
});

const mapCheckRun = (run) => {
  const detailsUrl = run.details_url || run.html_url || null;
  // Actions check runs are jobs: the check-run id is the job id, and the
  // workflow run id (needed for re-runs) only appears in the details URL.
  const runId = /\/actions\/runs\/(\d+)/.exec(detailsUrl)?.[1];
  return {
    id: run.id,
    ...mapProgress(run),
    state: stateOfRun(run),
    detailsUrl,
    app: run.app ? { name: run.app.name || null, slug: run.app.slug || null } : null,
    runId: runId ? Number(runId) : null,
  };
};

const mapStatus = (status) => ({
  id: status.id ?? null,
  context: status.context || '',
  state: status.state || null,
  description: status.description || null,
  targetUrl: status.target_url || null,
  creator: status.creator ? { login: status.creator.login || null } : null,
  createdAt: status.created_at || null,
});

const mapAnnotation = (annotation) => ({
  path: annotation.path || null,
  startLine: annotation.start_line ?? null,
  endLine: annotation.end_line ?? null,
  level: annotation.annotation_level || null,
  message: annotation.message || '',
  title: annotation.title || null,
});

const ALL = { query: { per_page: 100 } };

export const createChecksService = ({ client }) => {
  // One cache for all: the short time lets concurrent drill-down mounts share
  // a read, and a re-run forgets the repository so fresh steps are one read away.
  const cache = createRepoCache({ ttlMs: DETAIL_TTL_MS, maxEntries: 900 });

  return {
    invalidate: cache.invalidate,

    async getChecks(credential, repo, sha, { details = false } = {}) {
      const ref = typeof sha === 'string' ? sha.trim() : '';
      if (!ref || ref.length > 200) throw inputError('A commit SHA or ref is required.');
      const commit = `/commits/${encodeURIComponent(ref)}`;
      return cache.read(credential, repo, `checks:${ref}:${details ? 'full' : 'summary'}`, async () => {
        const [runsRead, statusesRead] = await Promise.allSettled([
          client.repoRequest(credential, repo, `${commit}/check-runs`, 'check runs', ALL),
          client.repoRequest(credential, repo, `${commit}/statuses`, 'commit statuses', ALL),
        ]);
        // When both sources fail the whole read fails, so the last good one is
        // served; one failure is named, so it never reads as "no checks".
        if (runsRead.status === 'rejected' && statusesRead.status === 'rejected') throw runsRead.reason;
        const runs = asArray(runsRead.value?.check_runs).map(mapCheckRun);
        const statuses = asArray(statusesRead.value).map(mapStatus);
        return {
          ref,
          summary: summarize(runs, statuses),
          runs: details ? runs : runs.map(({ id, name, state, conclusion, detailsUrl, app, runId }) => ({ id, name, state, conclusion, detailsUrl, app, runId })),
          statuses: details ? statuses : statuses.map(({ context, state }) => ({ context, state })),
          sectionErrors: sectionErrorsOf({ runs: runsRead, statuses: statusesRead }),
        };
      });
    },

    /** The steps of one job (a check-run id), or of every job of a workflow run. */
    async getJobSteps(credential, repo, { runId, jobId }) {
      const id = requirePositive(jobId || runId, 'A workflow job or run id is required.');
      return cache.read(credential, repo, `jobs:${jobId ? 'job' : 'run'}:${id}`, async () => {
        if (jobId) {
          const job = await client.repoRequest(credential, repo, `/actions/jobs/${id}`, 'workflow job');
          return { runId: job?.run_id ?? null, jobs: [mapJob(job || {})] };
        }
        const run = await client.repoRequest(credential, repo, `/actions/runs/${id}/jobs`, 'workflow jobs', ALL);
        return { runId: id, jobs: asArray(run?.jobs).map(mapJob) };
      });
    },

    async getAnnotations(credential, repo, checkRunId) {
      const id = requirePositive(checkRunId, 'A check run id is required.');
      return cache.read(credential, repo, `annotations:${id}`, async () => {
        const annotations = await client.repoRequest(credential, repo, `/check-runs/${id}/annotations`, 'check annotations', ALL);
        return { checkRunId: id, annotations: asArray(annotations).map(mapAnnotation) };
      });
    },

    async rerunFailed(credential, repo, workflowRunId) {
      const runId = requirePositive(workflowRunId, 'A workflow run id is required.');
      await client.repoRequest(credential, repo, `/actions/runs/${runId}/rerun-failed-jobs`, 're-run failed jobs', { method: 'POST' });
      cache.invalidate(credential, repo);
      return { ok: true, runId, fetchedAt: Date.now() };
    },
  };
};
