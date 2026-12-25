import type { GitHubAPI, GitHubErrorBody, GitHubIssueComment } from '@/lib/api/types';
import { mergeCommentsById, mergeItemsByNumber } from '@/components/views/github/githubListFiltering';
import { getRegisteredRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import { normalizeDirectoryPathKey } from '@/lib/directoryPathKey';
import {
  buildGitHubResourceKey,
  createKeyedAsyncResource,
  toGitHubError,
  useKeyedResourceEntry,
} from './githubAsyncResource';

/**
 * What the pull request and issue stores share: two wide lists per repo (`open` and `closed`, 100 a page), searches on
 * GitHub for what those lists have not reached, and one entry per item for its detail and its comments.
 *
 * State tabs, involvement, labels, text search and sort are local views over the lists, so typing and switching tabs
 * never fetch. A list younger than `FRESH_WINDOW_MS` is shown as it is; an older one is shown and read again behind
 * it. Nothing polls: lists are read when the page opens, on focus, on a repo change and on refresh.
 */

export type GitHubCollection = 'open' | 'closed';

export type GitHubListPage<TItem> = { items: TItem[]; nextCursor: string | null; fetchedAt: number };
type CommentsPage = { comments: GitHubIssueComment[]; nextCursor: string | null; fetchedAt: number };
type Selection = { repo: string | null; number: number | null };
type SearchQuery = { state: string; involvement: string; labels?: string; q: string };

/** One page of a list as the API takes it. */
type ListQuery<TSearch extends SearchQuery> = {
  state: TSearch['state'];
  filter?: TSearch['involvement'];
  labels?: string;
  q?: string;
  perPage: number;
  cursor?: string;
};

export type GitHubActionResult = { ok: boolean; error?: GitHubErrorBody };

export type GitHubListSlice<TFilters> = {
  filtersByScope: Record<string, TFilters>;
  selectionByDirectory: Record<string, Selection>;
  actionErrorByDetail: Record<string, GitHubErrorBody | null>;
  actingActions: Record<string, boolean>;
};

type ListCoreConfig<TItem, TSearch extends SearchQuery, TFilters, TDetail> = {
  kind: 'pulls' | 'issues';
  /** Names the item in an error that carries no message of its own. */
  errorFallback: string;
  /** Answers a change while another one to the same item runs. */
  busyMessage: string;
  defaultFilters: TFilters;
  fetchList: (github: GitHubAPI, directory: string, repo: string, query: ListQuery<TSearch>) => Promise<GitHubListPage<TItem>>;
  fetchDetail: (github: GitHubAPI, directory: string, repo: string, number: number) => Promise<TDetail>;
  fetchComments: (github: GitHubAPI, directory: string, repo: string, number: number, cursor?: string) => Promise<CommentsPage>;
  postComment: (github: GitHubAPI, directory: string, repo: string, number: number, body: string) => Promise<unknown>;
};

const FRESH_WINDOW_MS = 30_000;
const COLLECTION_PAGE_SIZE = 100;
const SEARCH_PAGE_SIZE = 50;
/** Searches kept per repo; older ones go first. */
const MAX_SEARCHES_PER_REPO = 10;

const COLLECTIONS: GitHubCollection[] = ['open', 'closed'];

/** Stable fallback: a fresh object per selector call loops zustand snapshots. */
const EMPTY_SELECTION: Selection = Object.freeze({ repo: null, number: null });

/** Repo segment of a runtime-scoped key (`runtime\nrepo\n...`). */
const repoOfKey = (key: string): string => key.split('\n')[1] ?? '';

const scopeKeyFor = (directory: string, repo: string): string => `${normalizeDirectoryPathKey(directory)}\n${repo}`;

const detailScopeKey = (repo: string, number: number): string => `${repo}#${number}`;

/** Best effort: without it the next read is answered from the server's cache until that expires. */
const invalidateServer = (github: GitHubAPI, input: Parameters<GitHubAPI['invalidate']>[0]): Promise<unknown> =>
  github.invalidate(input).catch(() => null);

export const createGitHubListCore = <
  TItem extends { number: number },
  TSearch extends SearchQuery,
  TFilters extends object,
  TDetail,
>(config: ListCoreConfig<TItem, TSearch, TFilters, TDetail>) => {
  type Slice = GitHubListSlice<TFilters>;

  const collections = createKeyedAsyncResource<GitHubListPage<TItem>>();
  const searches = createKeyedAsyncResource<GitHubListPage<TItem>>({ maxEntries: 60 });
  const details = createKeyedAsyncResource<{ detail: TDetail }>();
  const comments = createKeyedAsyncResource<CommentsPage>();

  /** Items found by a search, per repo, so they can be opened and found again without one. */
  const foundByRepoKey = new Map<string, Map<number, TItem>>();

  const keyFor = (repo: string, name: string, ...parts: Array<string | number | undefined>): string =>
    buildGitHubResourceKey([repo, `${config.kind}-${name}`, ...parts]);
  const collectionKey = (repo: string, collection: GitHubCollection) => keyFor(repo, 'collection', collection);
  const detailKey = (repo: string, number: number) => keyFor(repo, 'detail', number);
  const commentsKey = (repo: string, number: number) => keyFor(repo, 'comments', number);
  const searchKey = (repo: string, query: TSearch) =>
    keyFor(repo, 'search', query.state, query.involvement, query.labels?.trim(), query.q.trim());

  const appendItems = (current: GitHubListPage<TItem>, page: GitHubListPage<TItem>): GitHubListPage<TItem> =>
    ({ ...page, items: mergeItemsByNumber(current.items, page.items) });

  const loadCollection = (github: GitHubAPI, directory: string, repo: string, collection: GitHubCollection, cursor?: string) =>
    config.fetchList(github, directory, repo, { state: collection, perPage: COLLECTION_PAGE_SIZE, cursor });

  const loadSearch = (github: GitHubAPI, directory: string, repo: string, query: TSearch, cursor?: string) =>
    config.fetchList(github, directory, repo, {
      state: query.state,
      filter: query.involvement,
      labels: query.labels?.trim() || undefined,
      q: query.q.trim() || undefined,
      perPage: SEARCH_PAGE_SIZE,
      cursor,
    });

  const keepFound = (repo: string, page: GitHubListPage<TItem> | null | undefined): void => {
    if (!page) return;
    const repoKey = keyFor(repo, 'found');
    const found = foundByRepoKey.get(repoKey) ?? new Map<number, TItem>();
    for (const item of page.items) found.set(item.number, item);
    foundByRepoKey.set(repoKey, found);

    // Least recently used first.
    const settled = searches.keys().filter((key) => repoOfKey(key) === repo && !searches.getEntry(key)?.isLoading);
    for (const key of settled.slice(0, -MAX_SEARCHES_PER_REPO)) searches.remove(key);
  };

  const forgetSearches = (repo: string): void => {
    for (const key of searches.keys()) {
      if (repoOfKey(key) === repo) searches.remove(key);
    }
    foundByRepoKey.delete(keyFor(repo, 'found'));
  };

  /** Every item known for the repo: both lists plus what searches found, whose copy wins. */
  const getLocalIndex = (repo: string): TItem[] => {
    const [open, closed] = COLLECTIONS.map((name) => collections.getEntry(collectionKey(repo, name))?.data?.items ?? []);
    return mergeItemsByNumber(mergeItemsByNumber(open, closed), [...foundByRepoKey.get(keyFor(repo, 'found'))?.values() ?? []]);
  };

  /** The store's shared half. `set` and `get` are the store's own; it only touches the slice's fields. */
  const createSlice = (
    set: (update: Partial<Slice> | ((state: Slice) => Partial<Slice>)) => void,
    get: () => Slice,
  ) => {
    const refreshCollections = async (
      directory: string, repo: string, need: GitHubCollection | 'both', github: GitHubAPI,
    ): Promise<void> => {
      await Promise.all(COLLECTIONS
        .filter((name) => need === 'both' || need === name)
        .map((name) => collections.refresh(collectionKey(repo, name), () => loadCollection(github, directory, repo, name))));
    };

    const loadDetail = async (github: GitHubAPI, directory: string, repo: string, number: number) =>
      ({ detail: await config.fetchDetail(github, directory, repo, number) });

    const refreshDetail = (directory: string, repo: string, number: number, github: GitHubAPI) =>
      details.refresh(detailKey(repo, number), () => loadDetail(github, directory, repo, number));

    const refreshComments = (directory: string, repo: string, number: number, github: GitHubAPI) =>
      comments.refresh(commentsKey(repo, number), () => config.fetchComments(github, directory, repo, number));

    /** Reads both lists again and forgets the searches: an item may have moved between them. */
    const refreshLists = async (directory: string, repo: string, github: GitHubAPI): Promise<void> => {
      forgetSearches(repo);
      await refreshCollections(directory, repo, 'both', github);
    };

    const setFilters = (directory: string, repo: string, patch: Partial<TFilters>): void => {
      const key = scopeKeyFor(directory, repo);
      set((state) => ({
        filtersByScope: {
          ...state.filtersByScope,
          [key]: { ...(state.filtersByScope[key] ?? config.defaultFilters), ...patch },
        },
      }));
    };

    const failAction = (repo: string, number: number, cause: unknown): GitHubActionResult => {
      const error = toGitHubError(cause, config.errorFallback);
      set((state) => ({
        actionErrorByDetail: { ...state.actionErrorByDetail, [detailScopeKey(repo, number)]: error },
      }));
      return { ok: false, error };
    };

    /**
     * Sends one change to an item and reads it again. It is sent once: a failure may still have reached GitHub, so
     * repeating it is up to the user.
     */
    const change = async (
      target: { directory: string; repo: string; number: number; github: GitHubAPI },
      send: () => Promise<unknown>,
      options: {
        /** Shown until the detail is read again, and taken back when the change fails. */
        optimistic?: (detail: TDetail) => TDetail | null;
        /** One at a time, with the item marked as acting meanwhile. */
        exclusive?: boolean;
        /** The change can move the item between the lists. */
        lists?: boolean;
        alsoRefresh?: () => Promise<unknown>;
      } = {},
    ): Promise<GitHubActionResult> => {
      const { directory, repo, number, github } = target;
      const scope = detailScopeKey(repo, number);
      if (options.exclusive) {
        if (get().actingActions[scope]) return { ok: false, error: { kind: 'failed', message: config.busyMessage } };
        set((state) => ({
          actingActions: { ...state.actingActions, [scope]: true },
          actionErrorByDetail: { ...state.actionErrorByDetail, [scope]: null },
        }));
      }
      const key = detailKey(repo, number);
      const before = details.getEntry(key)?.data;
      const optimistic = before && options.optimistic?.(before.detail);
      if (optimistic) details.write(key, { detail: optimistic });
      try {
        await send();
        await invalidateServer(github, { directory, repo, kind: config.kind, number });
        if (options.lists) await refreshLists(directory, repo, github);
        await refreshDetail(directory, repo, number, github);
        await options.alsoRefresh?.();
        return { ok: true };
      } catch (error) {
        if (optimistic) details.write(key, before);
        return failAction(repo, number, error);
      } finally {
        if (options.exclusive) set((state) => ({ actingActions: { ...state.actingActions, [scope]: false } }));
      }
    };

    return {
      filtersByScope: {} as Slice['filtersByScope'],
      selectionByDirectory: {} as Slice['selectionByDirectory'],
      actionErrorByDetail: {} as Slice['actionErrorByDetail'],
      actingActions: {} as Slice['actingActions'],

      change,
      setFilters,
      resetFilters: (directory: string, repo: string): void => setFilters(directory, repo, config.defaultFilters),

      select: (directory: string, repo: string | null, number: number | null): void => {
        const directoryKey = normalizeDirectoryPathKey(directory);
        if (!directoryKey) return;
        set((state) => ({ selectionByDirectory: { ...state.selectionByDirectory, [directoryKey]: { repo, number } } }));
      },

      refreshCollections,
      refreshDetail,
      refreshComments,

      ensureCollectionsFresh: async (
        directory: string, repo: string, need: GitHubCollection | 'both', github: GitHubAPI,
      ): Promise<void> => {
        const ensure = (name: GitHubCollection) =>
          collections.ensure(collectionKey(repo, name), () => loadCollection(github, directory, repo, name));
        await Promise.all(COLLECTIONS.filter((name) => {
          if (need !== 'both' && need !== name) return false;
          const entry = collections.getEntry(collectionKey(repo, name));
          return !entry?.data || entry.stale || Date.now() - (entry.fetchedAt ?? 0) >= FRESH_WINDOW_MS;
        }).map(ensure));
        // The closed list follows in the background, so the other tabs are there when they are opened.
        if (need === 'open' && !collections.getEntry(collectionKey(repo, 'closed'))?.data) void ensure('closed');
      },

      loadMoreCollection: (directory: string, repo: string, collection: GitHubCollection, github: GitHubAPI) =>
        collections.loadMore(
          collectionKey(repo, collection),
          (cursor) => loadCollection(github, directory, repo, collection, cursor),
          appendItems,
        ),

      searchRemote: async (directory: string, repo: string, query: TSearch, github: GitHubAPI) => {
        // Each query has its own entry, so a slow answer to an older one never replaces the latest.
        const entry = await searches.refresh(searchKey(repo, query), () => loadSearch(github, directory, repo, query));
        keepFound(repo, entry.data);
        return entry;
      },

      loadMoreRemote: async (directory: string, repo: string, query: TSearch, github: GitHubAPI) => {
        const entry = await searches.loadMore(
          searchKey(repo, query),
          (cursor) => loadSearch(github, directory, repo, query, cursor),
          appendItems,
        );
        keepFound(repo, entry?.data);
        return entry;
      },

      refreshAllForScope: async (directory: string, repo: string, github: GitHubAPI): Promise<void> => {
        await invalidateServer(github, { directory, repo, kind: config.kind });
        await refreshLists(directory, repo, github);
        const selection = get().selectionByDirectory[normalizeDirectoryPathKey(directory)];
        if (selection?.repo === repo && selection.number !== null) {
          await refreshDetail(directory, repo, selection.number, github);
        }
      },

      ensureDetail: (directory: string, repo: string, number: number, github: GitHubAPI) =>
        details.ensure(detailKey(repo, number), () => loadDetail(github, directory, repo, number)),

      ensureComments: (directory: string, repo: string, number: number, github: GitHubAPI) =>
        comments.ensure(commentsKey(repo, number), () => config.fetchComments(github, directory, repo, number)),

      loadMoreComments: (directory: string, repo: string, number: number, github: GitHubAPI) =>
        comments.loadMore(
          commentsKey(repo, number),
          (cursor) => config.fetchComments(github, directory, repo, number, cursor),
          // Pages overlap when a comment lands between two reads.
          (current, page) => ({ ...page, comments: mergeCommentsById(current.comments, page.comments) }),
        ),

      addComment: async (
        directory: string, repo: string, number: number, rawBody: string, github: GitHubAPI,
      ): Promise<GitHubActionResult> => {
        const key = commentsKey(repo, number);
        const body = rawBody.trim();
        const before = comments.getEntry(key)?.data;
        if (before) {
          // The negative id marks it as unconfirmed until the comments are read again.
          const added = { id: -Date.now(), url: '', body, author: null, createdAt: new Date().toISOString(), updatedAt: null };
          comments.write(key, { ...before, comments: [...before.comments, added] });
        }
        try {
          await config.postComment(github, directory, repo, number, body);
          await invalidateServer(github, { directory, repo, kind: config.kind, number });
          await refreshComments(directory, repo, number, github);
          await refreshDetail(directory, repo, number, github);
          return { ok: true };
        } catch (error) {
          if (before) comments.write(key, before);
          return failAction(repo, number, error);
        }
      },

      /** Creates an item and reads the lists again; `create` answers with its number. */
      create: async (
        directory: string, repo: string, github: GitHubAPI, create: () => Promise<number>,
      ): Promise<GitHubActionResult & { number?: number }> => {
        try {
          const number = await create();
          await invalidateServer(github, { directory, repo, kind: config.kind });
          await refreshLists(directory, repo, github);
          return { ok: true, number };
        } catch (error) {
          return { ok: false, error: toGitHubError(error, config.errorFallback) };
        }
      },

      /**
       * An agent may have changed the open item: its detail is read again, and the repo's lists the next time they show.
       * Other repos of the folder wait for their next visit, as the notice names only the folder.
       */
      notifyAgentTurnComplete: (directory: string): void => {
        const directoryKey = normalizeDirectoryPathKey(directory.trim());
        const { repo, number } = get().selectionByDirectory[directoryKey] ?? EMPTY_SELECTION;
        if (!repo || number === null) return;
        for (const name of COLLECTIONS) collections.markStale(collectionKey(repo, name));
        const github = getRegisteredRuntimeAPIs()?.github;
        if (github) void refreshDetail(directoryKey, repo, number, github);
      },

      resetForRuntimeSwitch: (): void => {
        for (const resource of [collections, searches, details, comments]) resource.reset();
        foundByRepoKey.clear();
        set({ filtersByScope: {}, selectionByDirectory: {}, actionErrorByDetail: {}, actingActions: {} });
      },
    };
  };

  return {
    createSlice,
    getLocalIndex,
    findItem: (repo: string, number: number): TItem | null =>
      getLocalIndex(repo).find((item) => item.number === number) ?? null,

    getCollectionEntry: (repo: string, collection: GitHubCollection) => collections.getEntry(collectionKey(repo, collection)),
    getSearchEntry: (repo: string, query: TSearch) => searches.getEntry(searchKey(repo, query)),
    getDetailEntry: (repo: string, number: number) => details.getEntry(detailKey(repo, number)),
    getCommentsEntry: (repo: string, number: number) => comments.getEntry(commentsKey(repo, number)),

    useCollectionEntry: (repo: string | null, collection: GitHubCollection) =>
      useKeyedResourceEntry(collections, repo ? collectionKey(repo, collection) : null),
    useSearchEntry: (repo: string | null, query: TSearch) =>
      useKeyedResourceEntry(searches, repo ? searchKey(repo, query) : null),
    useDetailEntry: (repo: string | null, number: number | null) =>
      useKeyedResourceEntry(details, repo && number !== null ? detailKey(repo, number) : null),
    useCommentsEntry: (repo: string | null, number: number | null) =>
      useKeyedResourceEntry(comments, repo && number !== null ? commentsKey(repo, number) : null),

    selectFilters: (state: Slice, directory: string | null, repo: string | null): TFilters =>
      (directory && repo && state.filtersByScope[scopeKeyFor(directory, repo)]) || config.defaultFilters,
    selectSelection: (state: Slice, directory: string | null): Selection =>
      (directory && state.selectionByDirectory[normalizeDirectoryPathKey(directory)]) || EMPTY_SELECTION,
  };
};
