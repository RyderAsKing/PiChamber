import React from 'react';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import { toast } from '@/components/ui';
import { WorkingMark } from '@/components/ui/WorkingMark';
import type { GitHubAPI, GitHubCheckRun } from '@/lib/api/types';
import { normalizeDirectoryPathKey } from '@/lib/directoryPathKey';
import { useGitHubPullRequestsStore, usePullChecksEntry } from '@/stores/useGitHubPullRequestsStore';
import { useUIStore } from '@/stores/useUIStore';
import { GitHubChecksGlyph } from '../GitHubDetailScaffold';
import { gitHubErrorText } from '../GitHubDetailParts';
import { SectionError } from '../GitHubListPrimitives';
import { describeChecksRollup, isFailedCheckRun } from './pullLogic';
import { useSendGitHubContextToComposer } from './useSendGitHubContextToComposer';

type PullTarget = { directory: string; repo: string; number: number; github: GitHubAPI };
type RunDetails = {
  steps: Awaited<ReturnType<GitHubAPI['checkJobs']>>['jobs'][number]['steps'];
  annotations: Awaited<ReturnType<GitHubAPI['checkAnnotations']>>['annotations'];
};

const Note: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <span className="typography-micro text-muted-foreground">{children}</span>
);

/** One check run; its steps and annotations are read the first time it is opened. */
const CheckRunRow: React.FC<PullTarget & { run: GitHubCheckRun }> = ({ directory, repo, number, github, run }) => {
  const [open, setOpen] = React.useState(false);
  const [details, setDetails] = React.useState<RunDetails | 'loading' | 'failed' | null>(null);
  const { send, sendingKey } = useSendGitHubContextToComposer();
  const failed = isFailedCheckRun(run);

  const toggle = async () => {
    setOpen(!open);
    if (open || run.id == null || (details && details !== 'failed')) return;
    setDetails('loading');
    try {
      const [{ jobs }, annotations] = await Promise.all([
        // The check-run id of an Actions run is its job id.
        github.checkJobs(directory, repo, run.runId ?? null, run.id),
        github.checkAnnotations(directory, repo, run.id).then((result) => result.annotations, () => []),
      ]);
      setDetails({ steps: jobs[0]?.steps ?? [], annotations });
    } catch {
      setDetails('failed');
    }
  };

  const rerun = async (runId: number) => {
    const result = await useGitHubPullRequestsStore.getState().rerunFailedChecks(directory, repo, runId, github);
    if (result.ok) toast.success('Re-run requested');
    else toast.error(gitHubErrorText(result, 'Re-run failed'));
  };

  return (
    <div className="rounded-md px-2 py-2 hover:bg-interactive-hover">
      <div className="flex flex-wrap items-center gap-1.5">
        <GitHubChecksGlyph state={run.conclusion ?? run.status} />
        <span className="min-w-0 flex-1 truncate typography-ui text-foreground" title={run.name}>{run.name}</span>
        {run.conclusion ? <Note>{run.conclusion}</Note> : null}
        <Button type="button" variant="ghost" size="xs" onClick={() => void toggle()} aria-expanded={open} aria-label={`${open ? 'Collapse' : 'Expand'} ${run.name}`}>
          Details
        </Button>
        {failed && run.runId != null ? (
          <Button type="button" variant="outline" size="xs" onClick={() => void rerun(run.runId as number)}>Re-run</Button>
        ) : null}
        {failed ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => void send({ key: run.name, kind: 'check', directory, repo, number, contextType: 'checks', detail: run.name })}
            disabled={sendingKey !== null}
            aria-label={`Send ${run.name} to agent`}
          >
            Send to agent
          </Button>
        ) : null}
      </div>
      {open ? (
        <div className="mt-1.5 flex flex-col gap-1 border-t border-border/60 pt-1.5">
          {details === 'loading' ? <Note>Loading steps…</Note>
            : details === 'failed' ? <Note>The steps failed to load. Close and open Details to try again.</Note>
            : !details || details.steps.length + details.annotations.length === 0 ? <Note>GitHub has no steps for this check.</Note>
            : (
              <>
                {details.steps.map((step, index) => (
                  <div key={index} className="flex items-center gap-1.5 typography-micro text-muted-foreground">
                    <GitHubChecksGlyph state={step.conclusion ?? step.status} />
                    <span className="truncate">{step.name}</span>
                    {step.conclusion ? <span>· {step.conclusion}</span> : null}
                  </div>
                ))}
                {details.annotations.map(({ path, startLine, title, message }, index) => (
                  <div key={index} className="typography-micro text-muted-foreground">
                    {path && startLine ? (
                      <button
                        type="button"
                        className="font-mono underline"
                        onClick={() => useUIStore.getState().openContextFileAtLine(normalizeDirectoryPathKey(directory), path, startLine)}
                      >
                        {path}:{startLine}
                      </button>
                    ) : <span className="font-mono">{path}</span>}{' '}
                    {title ? <span className="text-foreground">{title} — </span> : null}
                    {message}
                  </div>
                ))}
              </>
            )}
        </div>
      ) : null}
    </div>
  );
};

/** Every check on the pull request's head, under one line that counts them. */
export const PullChecksTab: React.FC<PullTarget> = (target) => {
  const { directory, repo, number, github } = target;
  const entry = usePullChecksEntry(repo, number);
  const { send, sendingKey } = useSendGitHubContextToComposer();
  const checks = entry?.data ?? null;
  const loading = entry?.isLoading ?? false;
  const rollup = describeChecksRollup(checks);
  const refresh = () => void useGitHubPullRequestsStore.getState().refreshChecks(directory, repo, number, github);

  return (
    <div className="flex flex-col gap-1 px-3 py-2">
      <div className="flex flex-wrap items-center gap-1.5 px-1 py-1">
        <p className="min-w-0 flex-1 typography-micro text-muted-foreground" aria-live="polite">
          {rollup?.total ? rollup.text : loading ? 'Loading checks…' : checks ? 'No checks reported for this pull request.' : null}
        </p>
        {rollup?.failed ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => void send({ key: 'failed', kind: 'checks', directory, repo, number, contextType: 'checks' })}
            disabled={sendingKey !== null}
          >
            <Icon name="send-plane-2" className="size-3.5" />
            Send failures to agent
          </Button>
        ) : null}
        <Button type="button" variant="ghost" size="xs" onClick={refresh} aria-label="Refresh checks" title="Refresh checks">
          {loading ? <WorkingMark size="sm" className="size-3.5" /> : <Icon name="refresh" className="size-3.5" />}
          Refresh
        </Button>
      </div>
      <SectionError error={entry?.error} onRetry={refresh} label="Checks" />
      {checks?.sectionErrors?.runs || checks?.sectionErrors?.statuses ? (
        <div className="rounded-md border border-[var(--status-warning-border)] bg-[var(--status-warning-background)] px-2 py-1 typography-micro text-foreground" role="alert">
          Some checks failed to load, so this list and its counts are incomplete.
        </div>
      ) : null}
      {checks?.runs.map((run) => <CheckRunRow key={run.id ?? run.name} run={run} {...target} />)}
      {checks?.statuses.map((status, index) => (
        <div key={`${status.context}-${index}`} className="flex items-center gap-1.5 rounded-md px-2 py-2 hover:bg-interactive-hover">
          <GitHubChecksGlyph state={status.state} />
          <span className="min-w-0 flex-1 truncate typography-ui text-foreground" title={status.context}>{status.context}</span>
          {status.description ? <span className="truncate typography-micro text-muted-foreground">{status.description}</span> : null}
        </div>
      ))}
    </div>
  );
};
