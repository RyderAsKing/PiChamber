import React from 'react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { toast } from '@/components/ui';
import { Icon } from '@/components/icon/Icon';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { useLoaded } from '@/hooks/useLoaded';
import type { GitAPI } from '@/lib/api/types';
import { errorMessage } from '@/lib/errorMessage';
import { cn } from '@/lib/utils';
import { ConfirmRow } from './ConfirmRow';
import type { GitRepository } from './useGitRepository';

const files = (count: number) => `${count} ${count === 1 ? 'file' : 'files'}`;

const ACTIONS = [
  { label: 'Apply', done: 'Stash applied', icon: 'inbox-unarchive', run: (git: GitAPI, directory: string, ref: string) => git.applyGitStash(directory, { ref }) },
  { label: 'Pop', done: 'Stash popped', icon: 'inbox-unarchive-fill', run: (git: GitAPI, directory: string, ref: string) => git.popGitStash(directory, { ref }) },
  { label: 'Drop', done: 'Stash dropped', icon: 'delete-bin', run: (git: GitAPI, directory: string, ref: string) => git.dropGitStash(directory, { ref }) },
] as const;

const Stashes: React.FC<{ repository: GitRepository }> = ({ repository }) => {
  const { git, directory, files: changed, refresh } = repository;
  const { data: stashes, error, reload } = useLoaded(React.useMemo(() => async () => (await git.listGitStashes(directory)).stashes, [directory, git]));
  const { data: counts } = useLoaded(React.useMemo(() => (
    stashes?.length ? async () => (await git.countGitStashFiles(directory, stashes.map(({ ref }) => ref))).counts : null
  ), [directory, git, stashes]));
  const [query, setQuery] = React.useState('');
  const [message, setMessage] = React.useState('');
  /** `Pop:stash@{0}`, or 'create'. */
  const [running, setRunning] = React.useState<string | null>(null);
  const [dropping, setDropping] = React.useState<string | null>(null);

  const run = async (name: string, action: () => Promise<void>) => {
    setRunning(name);
    try {
      await action();
    } catch (failure) {
      toast.error(errorMessage(failure));
    }
    reload();
    await refresh();
    setRunning(null);
    setDropping(null);
  };

  const create = () => run('create', async () => {
    const { created } = await git.stashGitChanges(directory, { message: message.trim() || undefined });
    if (!created) return void toast.info('No local changes to stash');
    toast.success('Changes stashed');
    setMessage('');
  });

  const act = (action: (typeof ACTIONS)[number], ref: string) => run(`${action.label}:${ref}`, async () => {
    await action.run(git, directory, ref);
    toast.success(action.done);
  });

  const search = query.trim().toLowerCase();
  const shown = stashes?.map((stash, index) => ({ ...stash, place: index === 0 ? 'Latest' : `#${index + 1}` }))
    .filter((stash) => `${stash.ref} ${stash.message} ${stash.relativeTime}`.toLowerCase().includes(search));

  return (
    <>
      <form
        className="mt-2 flex flex-col gap-2 sm:flex-row"
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <Input value={message} onChange={(event) => setMessage(event.target.value)} placeholder="Stash name" disabled={running !== null || changed.length === 0} className="flex-1" />
        <Button type="submit" disabled={running !== null || changed.length === 0}>
          {running === 'create' ? <WorkingMark className="size-4" /> : null}
          {`Stash ${files(changed.length)}`}
        </Button>
      </form>
      <p className="typography-meta text-muted-foreground">Untracked files are included automatically.</p>
      <div className="relative mt-2">
        <Icon name="search" className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search stashes" className="pl-9" />
      </div>
      <div className="flex-1 overflow-y-auto">
        {error ? (
          <div className="flex items-center gap-2 py-2">
            <p className="min-w-0 flex-1 break-words typography-meta text-status-error">{`Failed to load stashes: ${error}`}</p>
            <Button variant="outline" size="xs" onClick={reload}>Retry</Button>
          </div>
        ) : null}
        {!shown && !error ? <div className="flex items-center justify-center py-10 text-muted-foreground"><WorkingMark className="size-5" /></div> : null}
        {shown?.length === 0 ? <p className="py-8 text-center text-muted-foreground">{search ? 'No matching stashes.' : 'No stashes yet.'}</p> : null}
        <ul>
          {shown?.map(({ ref, message: name, relativeTime, place }) => (
            <li key={ref} className="group flex min-h-14 items-center gap-2 rounded px-2 py-1.5 transition-colors hover:bg-interactive-hover/30">
              {dropping === ref ? (
                <ConfirmRow
                  question={`Drop "${name || ref}"? Its changes cannot be restored.`}
                  confirmLabel="Drop"
                  isWorking={running !== null}
                  onConfirm={() => void act(ACTIONS[2], ref)}
                  onCancel={() => setDropping(null)}
                />
              ) : (
                <>
                  <div className="min-w-0 flex-1">
                    <p className="truncate typography-small text-foreground">{name || 'Untitled stash'}</p>
                    <p className="truncate typography-meta text-muted-foreground">
                      <span title={ref}>{place}</span>
                      {` · ${relativeTime}`}
                      {counts?.[ref] === undefined ? null : ` · ${files(counts[ref])}`}
                    </p>
                  </div>
                  <div className={cn(
                    'flex shrink-0 items-center gap-1 sm:opacity-0 sm:group-focus-within:opacity-100 sm:group-hover:opacity-100',
                    running?.endsWith(`:${ref}`) && 'sm:opacity-100',
                  )}>
                    {ACTIONS.map((action) => (
                      <Tooltip key={action.label}>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            aria-label={action.label}
                            className={cn('flex size-6 items-center justify-center rounded transition-colors disabled:opacity-50', action.label === 'Drop' ? 'text-status-error' : 'text-muted-foreground hover:text-foreground')}
                            onClick={() => (action.label === 'Drop' ? setDropping(ref) : void act(action, ref))}
                            disabled={running !== null}
                          >
                            {running === `${action.label}:${ref}` ? <WorkingMark className="size-4" /> : <Icon name={action.icon} className="size-4" />}
                          </button>
                        </TooltipTrigger>
                        <TooltipContent sideOffset={6}>{action.label}</TooltipContent>
                      </Tooltip>
                    ))}
                  </div>
                </>
              )}
            </li>
          ))}
        </ul>
      </div>
    </>
  );
};

export const StashesDialog: React.FC<{ open: boolean; repository: GitRepository; onClose: () => void }> = ({ open, repository, onClose }) => (
  <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
    <DialogContent className="flex max-h-[70vh] max-w-2xl flex-col">
      <DialogHeader>
        <DialogTitle>Stashes</DialogTitle>
        <DialogDescription>Save, restore, and clean up Git stashes for this repository.</DialogDescription>
      </DialogHeader>
      <Stashes repository={repository} />
    </DialogContent>
  </Dialog>
);
