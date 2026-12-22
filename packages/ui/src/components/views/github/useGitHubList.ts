import React from 'react';
import type { GitHubAPI, GitHubErrorBody } from '@/lib/api/types';
import type { GitHubResourceEntry } from '@/stores/github/githubAsyncResource';
import type { GitHubCollectionPage } from '@/stores/github/githubListCore';
import { useGitHubLogin } from '@/stores/useGitHubStatusStore';
import { excludeNumbers, parseNumberQuery, type ListSort } from './githubListFiltering';

export type GitHubListFilters = { state: string; involvement: string; search: string; sort: ListSort; labels?: string };
type Collection = 'open' | 'closed';
type Entry<TItem> = GitHubResourceEntry<GitHubCollectionPage<TItem>> | null;
type Option = { id: string; label: string };

/** What tells the issue list and the pull request list apart. */
export type GitHubListSource<TItem extends { number: number }, TFilters extends GitHubListFilters, TQuery> = {
  noun: 'issue' | 'pull request';
  /** The first of each is the default. */
  states: readonly Option[];
  involvements: readonly Option[];
  useFilters: (directory: string, repo: string) => TFilters;
  useCollection: (repo: string, collection: Collection) => Entry<TItem>;
  useRemote: (repo: string, query: TQuery) => Entry<TItem>;
  loaded: (repo: string) => TItem[];
  filter: (items: TItem[], filters: TFilters & { viewerLogin: string | null }) => TItem[];
  query: (filters: TFilters) => TQuery;
  /** An involvement no loaded row can prove, so GitHub is always asked. */
  remoteInvolvement?: string;
  actions: () => {
    setFilters: (directory: string, repo: string, patch: Partial<TFilters>) => void;
    resetFilters: (directory: string, repo: string) => void;
    ensureCollectionsFresh: (directory: string, repo: string, need: Collection | 'both', github: GitHubAPI) => Promise<unknown>;
    refreshAllForScope: (directory: string, repo: string, github: GitHubAPI) => Promise<unknown>;
    loadMoreCollection: (directory: string, repo: string, collection: Collection, github: GitHubAPI) => Promise<unknown>;
    searchRemote: (directory: string, repo: string, query: TQuery, github: GitHubAPI) => Promise<unknown>;
    loadMoreRemote: (directory: string, repo: string, query: TQuery, github: GitHubAPI) => Promise<unknown>;
  };
};

const useBusy = () => {
  const [busy, setBusy] = React.useState(false);
  const run = React.useCallback((work: Promise<unknown>) => {
    setBusy(true);
    void work.catch(() => null).finally(() => setBusy(false));
  }, []);
  return [busy, run] as const;
};

export type GitHubListData<TItem> = {
  items: TItem[];
  hasMore: boolean;
  isLoading: boolean;
  isRefreshing: boolean;
  isLoadingMore: boolean;
  stale: boolean;
  error: GitHubErrorBody | null;
  /** Says how much was searched, while a filter runs over a list that is not all here. */
  incomplete: string | null;
  /** The `#123` in the search box, unless its row is showing. */
  jumpTo: number | null;
  remote: { items: TItem[]; hasMore: boolean; isSearching: boolean; error: GitHubErrorBody | null };
  refresh: () => void;
  loadMore: () => void;
  searchGitHub: () => void;
  loadMoreRemote: () => void;
};

/**
 * The rows of one repository's list. State, involvement, labels, text, and sort
 * filter what is already loaded, without a request. GitHub is asked only for
 * what that cannot answer: nothing matched while more could be loaded, or an
 * involvement the rows cannot prove.
 */
export const useGitHubList = <TItem extends { number: number }, TFilters extends GitHubListFilters, TQuery>(
  source: GitHubListSource<TItem, TFilters, TQuery>,
  directory: string,
  repo: string,
  github: GitHubAPI,
  filters: TFilters,
): GitHubListData<TItem> => {
  const viewerLogin = useGitHubLogin();
  const [isRefreshing, runRefresh] = useBusy();
  const [isLoadingMore, runLoadMore] = useBusy();
  const [isSearching, runSearch] = useBusy();
  const open = source.useCollection(repo, 'open');
  const closed = source.useCollection(repo, 'closed');
  // Merged pull requests come with the closed ones.
  const need = filters.state === 'open' ? 'open' : filters.state === 'all' ? 'both' : 'closed';

  // On opening, on a state change, and when the window comes back: what is
  // here shows at once and is re-read when it is older than the fresh window.
  React.useEffect(() => {
    const ensure = () => source.actions().ensureCollectionsFresh(directory, repo, need, github);
    runRefresh(ensure());
    const onFocus = () => {
      if (!document.hidden) void ensure().catch(() => null);
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [source, directory, repo, need, github, runRefresh]);

  const loaded = React.useMemo(
    () => source.loaded(repo),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the rows live outside React; these entries say when they changed
    [source, repo, open?.data, closed?.data],
  );
  const items = React.useMemo(() => source.filter(loaded, { ...filters, viewerLogin }), [source, loaded, filters, viewerLogin]);

  const entries = need === 'both' ? [open, closed] : [need === 'open' ? open : closed];
  const hasData = entries.some((entry) => entry?.data != null);
  const complete = entries.every((entry) => entry?.data != null && entry.data.nextCursor == null);

  const typed = filters.search.trim() !== '' || (filters.labels ?? '').trim() !== '';
  const unprovable = filters.involvement !== 'all' && (!viewerLogin || filters.involvement === source.remoteInvolvement);
  const askGitHub = hasData && !complete && (unprovable || (typed && items.length === 0));
  const queryKey = JSON.stringify(source.query(filters));
  const query = React.useMemo(() => JSON.parse(queryKey) as TQuery, [queryKey]);
  const remote = source.useRemote(repo, query);
  const searchGitHub = React.useCallback(
    () => runSearch(source.actions().searchRemote(directory, repo, query, github)),
    [source, directory, repo, query, github, runSearch],
  );
  // One search per query: a failed one waits for Retry instead of repeating.
  const searched = remote !== null;
  React.useEffect(() => {
    if (!askGitHub || searched || isSearching) return;
    const timer = setTimeout(searchGitHub, 400);
    return () => clearTimeout(timer);
  }, [askGitHub, searched, isSearching, searchGitHub]);

  const remoteItems = React.useMemo(
    () => excludeNumbers(remote?.data?.items ?? [], new Set(loaded.map((item) => item.number))),
    [remote?.data?.items, loaded],
  );
  const number = parseNumberQuery(filters.search);
  const count = entries.reduce((total, entry) => total + (entry?.data?.items.length ?? 0), 0);

  return {
    items,
    hasMore: entries.some((entry) => entry?.data?.nextCursor != null),
    isLoading: entries.some((entry) => entry?.isLoading),
    isRefreshing,
    isLoadingMore,
    stale: entries.some((entry) => entry?.stale),
    error: entries.find((entry) => entry?.error)?.error ?? null,
    incomplete: hasData && !complete && (typed || filters.involvement !== 'all')
      ? `Showing ${items.length === 1 ? '1 match' : `${items.length} matches`} from the ${count} most recent loaded ${source.noun}${count === 1 ? '' : 's'}`
      : null,
    jumpTo: number !== null && !items.some((item) => item.number === number) ? number : null,
    remote: {
      items: remoteItems,
      hasMore: remote?.data?.nextCursor != null,
      isSearching: isSearching || (remote?.isLoading ?? false),
      error: remote?.error ?? null,
    },
    refresh: () => runRefresh(source.actions().refreshAllForScope(directory, repo, github)),
    loadMore: () => {
      const wanted: Collection[] = need === 'both' ? ['open', 'closed'] : [need];
      runLoadMore(Promise.all(wanted.map((collection) => source.actions().loadMoreCollection(directory, repo, collection, github))));
    },
    searchGitHub,
    loadMoreRemote: () => runSearch(source.actions().loadMoreRemote(directory, repo, query, github)),
  };
};
