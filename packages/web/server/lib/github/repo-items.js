/** What pull requests, issues and checks share: input checks, GitHub's common shapes, lists and comments. See DOCUMENTATION.md. */

import { createRepoCache } from './repo-cache.js';
import { FULL_ACCEPT } from './client.js';
import { inputError } from './errors.js';

export const LIST_TTL_MS = 30_000;
/** Details, files, comments and checks: short enough to follow a running build. */
export const DETAIL_TTL_MS = 15_000;

const MAX_PER_PAGE = 100;
const DEFAULT_PER_PAGE = 30;
const MAX_BODY_CHARS = 200_000;

export const asArray = (value) => (Array.isArray(value) ? value : []);

/** A positive whole number from a param, or a 400. */
export const requirePositive = (value, message) => {
  const number = /^\s*\d+\s*$/.test(value) ? Number(value) : 0;
  if (!Number.isSafeInteger(number) || number < 1) throw inputError(message);
  return number;
};

const isMissing = (value) => value === undefined || value === null || value === '';

/** A fixed-set value; unknown ones never reach the API. */
export const requireOneOf = (value, allowed, message) => {
  if (!allowed.includes(value)) throw inputError(message);
  return value;
};

export const requireTitle = (title, what) => {
  if (typeof title !== 'string' || !title.trim() || title.trim().length > 300) {
    throw inputError(`${what} title is required (max 300 characters).`);
  }
  return title.trim();
};

export const requireBody = (body, what) => {
  if (typeof body !== 'string' || body.length > MAX_BODY_CHARS) throw inputError(`${what} body is too long.`);
  return body;
};

export const requireComment = (body, what = 'comment') => {
  if (typeof body !== 'string' || !body.trim() || body.length > MAX_BODY_CHARS) {
    throw inputError(`A ${what} body is required (max 200,000 characters).`);
  }
  return body;
};

/** The fields a change names, or a 400 when it names none. */
export const requireChanges = (changes) => {
  if (Object.values(changes).every((value) => value === undefined)) throw inputError('Nothing to update.');
  return changes;
};

/** An opaque page cursor: the page number. */
const readPage = (cursor) => {
  const page = isMissing(cursor) ? 1 : Number.parseInt(String(cursor), 10);
  if (!(page >= 1 && page <= 100)) throw inputError('Invalid pagination cursor.');
  return page;
};

/** The next page's cursor. It follows GitHub's raw page, so one filtered down to nothing still leads on. */
const nextCursor = (rawItems, page, perPage) => (rawItems.length === perPage ? String(page + 1) : null);

export const mapUser = (user) => (user && typeof user === 'object' ? {
  login: user.login || null,
  id: typeof user.id === 'number' ? user.id : undefined,
  avatarUrl: user.avatar_url || null,
} : null);

const mapLabel = (label) => (typeof label === 'string' ? { name: label } : { name: label.name, color: label.color });

const count = (value) => (typeof value === 'number' ? value : undefined);

export const mapBody = (item) => ({
  body: typeof item.body === 'string' ? item.body : '',
  bodyHtml: typeof item.body_html === 'string' ? item.body_html : null,
});

export const mapMilestone = ({ milestone }) => (milestone ? { title: milestone.title, number: milestone.number } : null);

/** The fields list rows of issues and pull requests share. */
export const mapItem = (item) => ({
  number: item.number,
  title: item.title || '',
  url: item.html_url || '',
  state: item.state === 'closed' ? 'closed' : 'open',
  author: mapUser(item.user),
  labels: (item.labels || []).map(mapLabel),
  assignees: (item.assignees || []).map(mapUser),
  comments: count(item.comments),
  createdAt: item.created_at || null,
  updatedAt: item.updated_at || null,
});

export const mapComment = (item) => ({
  id: item.id,
  ...mapBody(item),
  author: mapUser(item.user),
  createdAt: item.created_at || null,
  updatedAt: item.updated_at || null,
  url: item.html_url || '',
});

/** Runs `work` for every item, a few at a time, and keeps the items' order. */
export const mapInBatches = async (items, size, work) => {
  const results = [];
  for (let start = 0; start < items.length; start += size) {
    results.push(...await Promise.all(items.slice(start, start + size).map(work)));
  }
  return results;
};

/** One page of a paginated repository read, cached: `{ [field]: items, nextCursor }`. */
export const createPagedReader = ({ client, cache }) => (credential, repo, number, cursor, { path, field, map, accept, operation }) => {
  const page = readPage(cursor);
  return cache.read(credential, repo, `${path}:${number}:${page}`, async () => {
    const raw = asArray(await client.repoRequest(credential, repo, path, operation, { query: { per_page: MAX_PER_PAGE, page }, accept }));
    return { number, [field]: raw.map(map), nextCursor: nextCursor(raw, page, MAX_PER_PAGE) };
  });
};

/**
 * Conversation comments of an issue or a pull request, which share one API.
 * Posting forgets the number, so the immediate re-read sees the new comment.
 */
export const createComments = ({ client, noun, forget }) => {
  const cache = createRepoCache({ ttlMs: DETAIL_TTL_MS });
  const readPageOf = createPagedReader({ client, cache });
  return {
    listComments: (credential, repo, number, { cursor } = {}) => readPageOf(credential, repo, number, cursor, {
      path: `/issues/${number}/comments`, field: 'comments', map: mapComment, accept: FULL_ACCEPT, operation: `${noun} comments`,
    }),
    async postComment(credential, repo, number, { body }) {
      const created = await client.repoRequest(credential, repo, `/issues/${number}/comments`, `comment on ${noun}`, {
        method: 'POST', body: { body: requireComment(body) }, accept: FULL_ACCEPT,
      });
      forget(credential, repo, number);
      return { ok: true, comment: mapComment(created || {}), fetchedAt: Date.now() };
    },
    invalidate: cache.invalidate,
  };
};

/**
 * The list of issues or pull requests: GitHub's list read, or its search when
 * there is text or a filter. `filters` names the search term that takes the
 * viewer's login; `select` maps the raw page.
 */
export const createItemList = ({ client, resolveViewer, path, noun, type, states, filters, select }) => {
  const cache = createRepoCache({ ttlMs: LIST_TTL_MS });

  const list = async (credential, repo, query) => {
    const page = readPage(query.cursor);
    const state = requireOneOf(query.state || 'open', states, 'Invalid state parameter.');
    const filter = requireOneOf(query.filter || 'all', ['all', ...Object.keys(filters)], 'Invalid filter parameter.');
    const sort = requireOneOf(query.sort || 'updated', ['updated', 'created'], 'Invalid sort parameter.');
    const perPage = isMissing(query.perPage) ? DEFAULT_PER_PAGE : requirePositive(query.perPage, 'perPage must be an integer between 1 and 100.');
    if (perPage > MAX_PER_PAGE) throw inputError('perPage must be an integer between 1 and 100.');
    const text = typeof query.q === 'string' ? query.q.trim() : '';
    if (text.length > 500) throw inputError('Search query is too long.');
    const labels = typeof query.labels === 'string' ? query.labels.split(',').map((label) => label.trim()).filter(Boolean) : [];
    const paging = { sort, per_page: perPage, page };

    const search = async () => {
      // GitHub knows who asks even when it does not tell us the login.
      const viewer = filter === 'all' ? null : await resolveViewer(credential) ?? '@me';
      const terms = [
        `repo:${repo.owner}/${repo.repo}`,
        `type:${type}`,
        state === 'merged' ? 'is:merged' : (state !== 'all' && `state:${state}`),
        viewer && `${filters[filter]}:${viewer}`,
        ...labels.map((label) => `label:"${label.replaceAll('"', '')}"`),
        text,
      ];
      const found = await client.request({
        credential, path: '/search/issues', operation: `${noun} search`, query: { q: terms.filter(Boolean).join(' '), order: 'desc', ...paging },
      });
      return asArray(found?.items);
    };
    const readList = async () => asArray(await client.repoRequest(credential, repo, path, `${noun} list`, {
      query: { state: state === 'merged' ? 'closed' : state, labels: labels.join(','), direction: 'desc', ...paging },
    }));

    const searching = Boolean(text) || filter !== 'all';
    return cache.read(credential, repo, JSON.stringify([state, filter, text, labels, page, sort, perPage]), async () => {
      const raw = await (searching ? search() : readList());
      return { items: select(raw, { state, searching }), nextCursor: nextCursor(raw, page, perPage) };
    });
  };

  return { list, invalidate: (credential, repo) => cache.invalidate(credential, repo) };
};
