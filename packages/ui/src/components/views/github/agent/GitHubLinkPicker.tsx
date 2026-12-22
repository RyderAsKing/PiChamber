import React from 'react';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import type { GitHubAPI } from '@/lib/api/types';
import { cn } from '@/lib/utils';
import { useGitHubScope, useGitHubScopeStore, useGitHubSelectedRepo } from '@/stores/useGitHubScopeStore';
import { GitHubStateGlyph } from '../GitHubDetailScaffold';
import { GitHubSearchInput } from '../GitHubListPrimitives';
import { RepositoryPicker, toPickerEntries } from '../RepositoryPicker';
import { parseGitHubLinkInput } from '../issues/issueLogic';
import { linkGitHubItemInComposer } from './githubLink';

type Kind = 'issue' | 'pr';
type Item = { number: number; title: string; url: string; state: string; draft?: boolean };

const KINDS = [
  { id: 'issue', tab: 'Issues', noun: 'issue', linked: 'Issue linked' },
  { id: 'pr', tab: 'Pull requests', noun: 'pull request', linked: 'Pull request linked' },
] as const;

const messageOf = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

const findItem = async (github: GitHubAPI, directory: string, repo: string, kind: Kind, number: number): Promise<Item | null> =>
  kind === 'pr'
    ? (await github.pullGet(directory, repo, number)).pr ?? null
    : (await github.issueGet(directory, repo, number)).issue ?? null;

/**
 * Links an issue or pull request into the composer: search for one, or name
 * it with `#123`, `owner/repo#123`, or its URL. Only repositories of this
 * project can be named. Nothing is sent.
 */
export const GitHubLinkPicker: React.FC<{
  directory: string;
  open: boolean;
  onClose: () => void;
  onOpenChangeComplete?: (open: boolean) => void;
}> = ({ directory, open, onClose, onOpenChangeComplete }) => {
  const github = useRuntimeAPIs().github ?? null;
  const { scope } = useGitHubScope(directory);
  const selectedRepo = useGitHubSelectedRepo(directory);
  const [pickedRepo, setPickedRepo] = React.useState<string | null>(null);
  const [kind, setKind] = React.useState<Kind>('issue');
  const [query, setQuery] = React.useState('');
  const [found, setFound] = React.useState<{ items: Item[]; error: string | null } | null>(null);
  /** The number being linked. */
  const [linking, setLinking] = React.useState<number | null>(null);
  const { noun } = KINDS.find((entry) => entry.id === kind)!;

  React.useEffect(() => {
    if (open && github) void useGitHubScopeStore.getState().ensureScope(directory, github);
  }, [open, directory, github]);

  const entries = React.useMemo(
    () => toPickerEntries(scope?.repositories ?? []).filter((entry) => entry.ref && !entry.disabledReason),
    [scope],
  );
  const repo = pickedRepo ?? selectedRepo;
  const { link, outOfScope } = React.useMemo(() => parseGitHubLinkInput(query, entries.map((entry) => entry.ref)), [query, entries]);
  const text = link || outOfScope ? '' : query.trim();

  React.useEffect(() => {
    setFound(null);
    if (!open || !github || !repo || !text) return;
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const search = { state: 'all' as const, q: text };
        const page = await (kind === 'pr' ? github.pullsList(directory, repo, search) : github.issuesList(directory, repo, search));
        if (current) setFound({ items: page.items.slice(0, 60), error: null });
      } catch (error) {
        if (current) setFound({ items: [], error: messageOf(error, 'Search failed') });
      }
    }, 250);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [open, github, directory, repo, kind, text]);

  const attach = async (itemKind: Kind, itemRepo: string, number: number, known?: Item) => {
    if (!github) return;
    setLinking(number);
    try {
      const item = known ?? await findItem(github, directory, itemRepo, itemKind, number);
      if (!item) {
        toast.error('Not found in this repository');
        return;
      }
      const context = await github.agentContext(directory, itemRepo, itemKind, number);
      linkGitHubItemInComposer({ kind: itemKind, number, title: item.title, url: item.url, contextText: context.text });
      toast.success(KINDS.find((entry) => entry.id === itemKind)!.linked);
      onClose();
    } catch (error) {
      toast.error(messageOf(error, 'Failed to link'));
    } finally {
      setLinking(null);
    }
  };

  const linkRepo = link?.ref ?? repo;
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent className="max-w-md w-[calc(100vw-2rem)]">
        <DialogHeader>
          <DialogTitle>Link issue or pull request</DialogTitle>
          <DialogDescription>Search, type #123, or paste the URL of one in this project&apos;s repositories.</DialogDescription>
        </DialogHeader>
        {!github ? (
          <p className="typography-ui text-muted-foreground">GitHub is not available in this runtime.</p>
        ) : (
          <div className="flex flex-col gap-2">
            <div role="tablist" aria-label="What to link" className="flex flex-wrap gap-1">
              {KINDS.map(({ id, tab }) => (
                <Button
                  key={id}
                  type="button"
                  variant="chip"
                  size="xs"
                  role="tab"
                  aria-selected={id === kind}
                  onClick={() => setKind(id)}
                  className={cn(id === kind && 'bg-interactive-selection text-interactive-selection-foreground')}
                >
                  {tab}
                </Button>
              ))}
            </div>
            {entries.length > 1 ? <RepositoryPicker entries={entries} value={repo} onChange={setPickedRepo} /> : null}
            <GitHubSearchInput
              value={query}
              onChange={setQuery}
              placeholder={`Search ${noun}s, #123, or paste a URL`}
              ariaLabel={`Search ${noun}s`}
            />
            {outOfScope && scope ? (
              <p className="typography-micro text-muted-foreground" role="note">That repository is not part of this project.</p>
            ) : null}
            {link && linkRepo ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void attach(link.kind ?? kind, linkRepo, link.number)}
                disabled={linking !== null}
              >
                {linking !== null ? 'Linking…' : `Link #${link.number}`}
              </Button>
            ) : null}
            {text && repo ? (
              <div className="max-h-64 min-h-0 overflow-y-auto">
                {!found ? (
                  <p className="flex items-center gap-2 p-2 typography-ui text-muted-foreground"><WorkingMark className="size-4" /> Searching…</p>
                ) : found.error ? (
                  <p className="p-2 typography-ui text-[var(--status-error)]" role="alert">{found.error}</p>
                ) : found.items.length === 0 ? (
                  <p className="p-2 typography-ui text-muted-foreground">No matches. Try #123 or a GitHub URL.</p>
                ) : (
                  <ul role="list" aria-label="Matches" className="flex flex-col gap-0.5">
                    {found.items.map((item) => (
                      <li key={item.number}>
                        <button
                          type="button"
                          onClick={() => void attach(kind, repo, item.number, item)}
                          disabled={linking !== null}
                          aria-label={`Link ${noun} #${item.number} ${item.title}`}
                          className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left hover:bg-interactive-hover disabled:opacity-60"
                        >
                          <GitHubStateGlyph kind={kind} state={item.state} draft={item.draft} />
                          <span className="shrink-0 font-mono typography-micro text-muted-foreground">#{item.number}</span>
                          <span className="min-w-0 flex-1 truncate typography-ui-label text-foreground" title={item.title}>
                            {linking === item.number ? 'Linking…' : item.title}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : null}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
};
