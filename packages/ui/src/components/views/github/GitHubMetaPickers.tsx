/* eslint-disable react-refresh/only-export-components -- pickers colocated with their repo-meta hook by design */
import React from 'react';
import { Button } from '@/components/ui/button';
import type { GitHubAPI, GitHubIssueLabel, GitHubUserSummary } from '@/lib/api/types';
import { errorMessage } from '@/lib/errorMessage';

const LOADING = { labels: [], assignees: [], loading: true, error: null };

type RepoMeta = {
  labels: GitHubIssueLabel[];
  assignees: GitHubUserSummary[];
  loading: boolean;
  /** Why they could not be read, which is not the same as there being none. */
  error: string | null;
  retry: () => void;
};

/** The labels and people of a repository, for the pickers of the issue editor and the new issue form. */
export const useRepoMeta = (directory: string, repo: string, github: GitHubAPI): RepoMeta => {
  const [attempt, setAttempt] = React.useState(0);
  const [answer, setAnswer] = React.useState<Pick<RepoMeta, 'labels' | 'assignees' | 'loading' | 'error'>>(LOADING);

  React.useEffect(() => {
    let current = true;
    setAnswer(LOADING);
    github.repoMeta(directory, repo).then(
      ({ labels = [], assignees = [] }) => {
        if (current) setAnswer({ labels, assignees, loading: false, error: null });
      },
      (error: unknown) => {
        if (current) setAnswer({ ...LOADING, loading: false, error: errorMessage(error, 'GitHub did not answer') });
      },
    );
    return () => { current = false; };
  }, [github, directory, repo, attempt]);

  return { ...answer, retry: () => setAttempt((count) => count + 1) };
};

const PickerNote: React.FC<React.PropsWithChildren> = ({ children }) => (
  <p className="typography-micro text-muted-foreground">{children}</p>
);

/** What stands in for the choices of a picker: they load, could not be read, or there are none. */
const pickerNote = ({ loading, error, retry }: RepoMeta, name: string, hasNone: string | false) => {
  if (loading) return <PickerNote>Loading {name}…</PickerNote>;
  if (error) {
    return (
      <PickerNote>
        Could not load {name}: {error.replace(/\.$/, '')}.{' '}
        <button type="button" className="underline" aria-label={`Retry loading ${name}`} onClick={retry}>Retry</button>
      </PickerNote>
    );
  }
  return hasNone ? <PickerNote>{hasNone}</PickerNote> : null;
};

const toggleInList = (list: string[], value: string): string[] =>
  list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];

export const GitHubLabelPicker: React.FC<{
  meta: RepoMeta;
  selected: string[];
  onChange: (next: string[]) => void;
}> = ({ meta, selected, onChange }) => {
  const note = pickerNote(meta, 'labels', meta.labels.length === 0 && 'No labels in this repository.');
  if (note) return note;
  return (
    <div className="flex flex-wrap gap-1">
      {meta.labels.map((label) => {
        const active = selected.includes(label.name);
        return (
          <Button
            key={label.name}
            type="button"
            variant="chip"
            size="xs"
            aria-pressed={active}
            onClick={() => onChange(toggleInList(selected, label.name))}
          >
            {label.name}
          </Button>
        );
      })}
    </div>
  );
};

export const GitHubAssigneePicker: React.FC<{
  meta: RepoMeta;
  selected: string[];
  onChange: (next: string[]) => void;
}> = ({ meta, selected, onChange }) => {
  const note = pickerNote(meta, 'assignees', meta.assignees.length === 0 && 'No assignable users found.');
  if (note) return note;
  return (
    <div className="flex flex-wrap gap-1">
      {meta.assignees.map((user) => {
        const login = user.login;
        const active = login ? selected.includes(login) : false;
        return (
          <Button
            key={login}
            type="button"
            variant="chip"
            size="xs"
            aria-pressed={active}
            onClick={() => {
              if (!login) return;
              onChange(toggleInList(selected, login));
            }}
          >
            {login}
          </Button>
        );
      })}
    </div>
  );
};
