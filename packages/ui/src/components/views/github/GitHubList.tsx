import React from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Icon } from '@/components/icon/Icon';
import { Input } from '@/components/ui/input';
import { WorkingMark } from '@/components/ui/WorkingMark';
import type { GitHubAPI } from '@/lib/api/types';
import { GitHubCenteredState, GitHubListSkeleton, GitHubSearchInput } from './GitHubListPrimitives';
import { GitHubUnavailableState, toUnavailableInfo } from './GitHubUnavailableState';
import { useGitHubList, type GitHubListData, type GitHubListFilters, type GitHubListSource } from './useGitHubList';

/** The host's header, where Refresh and New issue go while the list is showing. */
export type GitHubSurfaceHeader = {
  headerActionsSlot: HTMLElement | null;
  /** `desktop` is the side panel's 40px bar, `drawer` a phone's, with larger touch targets. */
  headerActionsPresentation: 'desktop' | 'drawer';
};

type Option = { id: string; label: string };

const SORTS: readonly Option[] = [
  { id: 'updated', label: 'Recently updated' },
  { id: 'newest', label: 'Newest' },
  { id: 'oldest', label: 'Oldest' },
];

const RadioItems: React.FC<{ label: string; value: string; options: readonly Option[]; stayOpen?: boolean; onChange: (id: string) => void }> = ({
  label, value, options, stayOpen, onChange,
}) => (
  <DropdownMenuRadioGroup value={value} onValueChange={(next) => onChange(String(next))}>
    <DropdownMenuLabel>{label}</DropdownMenuLabel>
    {options.map((option) => (
      <DropdownMenuRadioItem key={option.id} value={option.id} closeOnClick={!stayOpen}>{option.label}</DropdownMenuRadioItem>
    ))}
  </DropdownMenuRadioGroup>
);

const FilterMenus: React.FC<{
  noun: string;
  states: readonly Option[];
  involvements: readonly Option[];
  filters: GitHubListFilters;
  onChange: (patch: Partial<GitHubListFilters>) => void;
}> = ({ noun, states, involvements, filters, onChange }) => {
  const active = [filters.state !== states[0].id, filters.involvement !== involvements[0].id, Boolean(filters.labels?.trim())].filter(Boolean).length;
  const submenu = (label: string, key: 'state' | 'involvement', options: readonly Option[]) => (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <span className="flex-1">{label}</span>
        <span className="min-w-0 max-w-32 truncate typography-micro text-muted-foreground">
          {options.find((option) => option.id === filters[key])?.label}
        </span>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="min-w-48">
        <RadioItems label={label} value={filters[key]} options={options} stayOpen onChange={(id) => onChange({ [key]: id })} />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
  return (
    <>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" size="sm" className="h-8 shrink-0 gap-1.5 px-2 normal-case">
            <Icon name="equalizer" className="size-4" aria-hidden="true" />
            <span>Filters</span>
            {active > 0 ? (
              <span className="rounded-full bg-[var(--surface-muted)] px-1.5 typography-micro tabular-nums text-muted-foreground">{active}</span>
            ) : null}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          {submenu('State', 'state', states)}
          {submenu('Involvement', 'involvement', involvements)}
          {filters.labels !== undefined ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel>Labels</DropdownMenuLabel>
              <div className="px-2 pb-2">
                <Input
                  value={filters.labels}
                  onChange={(event) => onChange({ labels: event.target.value })}
                  placeholder="bug, enhancement"
                  aria-label="Filter by labels"
                  className="h-7"
                />
                <p className="mt-1 typography-micro text-muted-foreground">Comma-separated. Or type label:bug in search.</p>
              </div>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" size="sm" aria-label={`Sort ${noun}s`} title={`Sort ${noun}s`} className="h-8 w-8 shrink-0 p-0">
            <Icon name="expand-up-down" className="size-4" aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          <RadioItems label="Sort" value={filters.sort} options={SORTS} onChange={(sort) => onChange({ sort: sort as GitHubListFilters['sort'] })} />
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
};

const LoadMore: React.FC<{ busy: boolean; onClick: () => void }> = ({ busy, onClick }) => (
  <div className="flex justify-center px-2 py-2">
    <Button type="button" variant="outline" size="sm" onClick={onClick} disabled={busy}>{busy ? 'Loading…' : 'Load more'}</Button>
  </div>
);

/** What GitHub found that was not loaded. An error here leaves the rows above alone. */
const RemoteRows = <TItem extends { number: number }>({ list, renderRow }: { list: GitHubListData<TItem>; renderRow: (item: TItem) => React.ReactNode }) => {
  const { items, hasMore, isSearching, error } = list.remote;
  if (!isSearching && !error && items.length === 0) return null;
  return (
    <section aria-label="More results from GitHub" className="border-t border-border/60">
      <p className="px-3 pb-0.5 pt-1.5 typography-micro font-medium text-muted-foreground">More results from GitHub</p>
      {error ? (
        <div className="flex flex-wrap items-center gap-2 px-3 py-2 typography-micro text-muted-foreground" role="alert">
          <span className="min-w-0 flex-1">
            {error.kind === 'rate-limited' ? 'GitHub rate limit reached. Try again in a little while.' : "Couldn't search GitHub."}
          </span>
          <Button type="button" variant="outline" size="xs" onClick={list.searchGitHub}>Retry</Button>
        </div>
      ) : isSearching && items.length === 0 ? (
        <p className="px-3 py-2 typography-micro text-muted-foreground" role="status">Searching GitHub…</p>
      ) : null}
      {items.length > 0 ? (
        <ul role="list" className="flex flex-col p-1 pt-0.5">{items.map((item) => <li key={item.number}>{renderRow(item)}</li>)}</ul>
      ) : null}
      {hasMore && !error && items.length > 0 ? <LoadMore busy={isSearching} onClick={list.loadMoreRemote} /> : null}
    </section>
  );
};

/** Search, filters, and rows of a repository's issues or pull requests. */
export const GitHubList = <TItem extends { number: number }, TFilters extends GitHubListFilters, TQuery>({
  source, directory, repo, github, renderRow, onOpen, onNew, headerActionsSlot, headerActionsPresentation,
}: {
  source: GitHubListSource<TItem, TFilters, TQuery>;
  directory: string;
  repo: string;
  github: GitHubAPI;
  renderRow: (item: TItem) => React.ReactNode;
  onOpen: (number: number) => void;
  /** Adds a New button; pull requests are made in the Git panel instead. */
  onNew?: () => void;
} & GitHubSurfaceHeader) => {
  const { noun } = source;
  const filters = source.useFilters(directory, repo);
  const list = useGitHubList(source, directory, repo, github, filters);
  const setFilters = (patch: Partial<GitHubListFilters>) => source.actions().setFilters(directory, repo, patch as Partial<TFilters>);
  const { items } = list;
  const refreshing = list.isRefreshing || list.isLoading;
  const unfiltered = filters.state === 'open' && filters.involvement === 'all' && !filters.search.trim() && !filters.labels?.trim();
  const blocked = list.error !== null && items.length === 0;
  const waiting = !blocked && list.isLoading && items.length === 0;
  const newButton = (size: 'sm' | 'default', variant: 'ghost' | 'outline') => onNew ? (
    <Button type="button" variant={variant} size={size} onClick={onNew}>
      <Icon name="add" className="size-4" />
      New {noun}
    </Button>
  ) : null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {headerActionsSlot ? createPortal(
        <>
          {newButton(headerActionsPresentation === 'desktop' ? 'sm' : 'default', 'ghost')}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={list.refresh}
            disabled={refreshing}
            title="Refresh"
            aria-label="Refresh GitHub data"
            className={headerActionsPresentation === 'desktop' ? 'size-8 shrink-0' : 'shrink-0'}
          >
            {refreshing ? <WorkingMark className="size-4" /> : <Icon name="refresh" className="size-4" aria-hidden="true" />}
          </Button>
        </>,
        headerActionsSlot,
      ) : null}
      {list.stale ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-[var(--status-warning-border)] bg-[var(--status-warning-background)] px-3 py-1.5 typography-micro text-foreground">
          <Icon name="error-warning" className="size-3.5 shrink-0 text-[var(--status-warning)]" />
          <span className="min-w-0 flex-1 truncate">Showing saved results. The last refresh failed.</span>
          <button type="button" onClick={list.refresh} className="shrink-0 underline" aria-label="Retry GitHub refresh">Retry</button>
        </div>
      ) : null}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-3 py-2">
        <GitHubSearchInput
          value={filters.search}
          onChange={(search) => setFilters({ search })}
          placeholder={`Search ${noun}s, or label:bug`}
          ariaLabel={`Search ${noun}s`}
        />
        <FilterMenus noun={noun} states={source.states} involvements={source.involvements} filters={filters} onChange={setFilters} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {blocked ? (
          <GitHubUnavailableState info={toUnavailableInfo(list.error)} onRetry={list.refresh} isRetrying={refreshing} />
        ) : waiting ? (
          <GitHubListSkeleton label={`Loading ${noun}s`} />
        ) : (
          <>
            {items.length > 0 ? (
              <ul role="list" aria-label={`${noun}s`} className="flex flex-col p-1">
                {items.map((item) => <li key={item.number}>{renderRow(item)}</li>)}
              </ul>
            ) : list.jumpTo === null ? (
              unfiltered ? (
                <GitHubCenteredState
                  icon={onNew ? 'inbox-archive' : 'git-pull-request'}
                  title={`No open ${noun}s`}
                  description={`The ${noun}s of this repository appear here.`}
                  action={newButton('sm', 'outline')}
                />
              ) : (
                <GitHubCenteredState
                  icon="search"
                  title="Nothing matches these filters"
                  description="Try fewer words, or search by number, author, or label."
                  action={<Button type="button" variant="outline" size="sm" onClick={() => source.actions().resetFilters(directory, repo)}>Clear filters</Button>}
                />
              )
            ) : null}
            {list.jumpTo !== null ? (
              <button
                type="button"
                onClick={() => onOpen(list.jumpTo as number)}
                className="m-1 flex w-[calc(100%-0.5rem)] items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-interactive-hover"
              >
                <Icon name="external-link" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate typography-ui-label text-foreground">Open {noun} #{list.jumpTo}</span>
                <span className="shrink-0 typography-micro text-muted-foreground">Not in this list</span>
              </button>
            ) : null}
            {list.hasMore ? <LoadMore busy={list.isLoadingMore || list.isLoading} onClick={list.loadMore} /> : null}
            <RemoteRows list={list} renderRow={renderRow} />
          </>
        )}
      </div>
      {!blocked && !waiting && list.incomplete ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/60 px-2 py-1.5 typography-micro text-muted-foreground">
          <span className="min-w-0 flex-1 truncate" title={list.incomplete}>{list.incomplete}</span>
          <Button type="button" variant="ghost" size="xs" onClick={list.searchGitHub} disabled={list.remote.isSearching}>
            {list.remote.isSearching ? 'Searching…' : 'Search all on GitHub'}
          </Button>
        </div>
      ) : null}
    </div>
  );
};
