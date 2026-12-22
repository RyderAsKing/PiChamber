import { runtimeFetch } from './runtime-fetch';
import { getRuntimeKey } from './runtime-switch';

export interface ProjectFileSearchHit {
  name: string;
  path: string;
  relativePath: string;
  extension?: string;
}

/** The server's home folder, and where PiChamber keeps its own files there. */
export interface FilesystemHomeState {
  home: string | null;
  pichamberDataDir: string | null;
}

const nonEmpty = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

/**
 * Answers by server. Startup asks for the home several times; those share one
 * request. A failure, or an answer without a home, is asked for again.
 */
const homes = new Map<string, Promise<FilesystemHomeState>>();

/** Forgets the server being left. */
export const resetFilesystemCaches = (): void => {
  homes.clear();
  searches.clear();
};

const readHome = async (): Promise<FilesystemHomeState> => {
  // `no-store`: a conditional request would be answered 304 with an empty body.
  const response = await runtimeFetch('/api/fs/home', { cache: 'no-store' }).catch(() => null);
  const answer = response?.ok ? await response.json().catch(() => null) as Record<string, unknown> | null : null;
  return { home: nonEmpty(answer?.home), pichamberDataDir: nonEmpty(answer?.pichamberDataDir) };
};

export const getFilesystemHomeState = (): Promise<FilesystemHomeState> => {
  const server = getRuntimeKey();
  const known = homes.get(server);
  if (known) return known;
  const reading = readHome();
  homes.set(server, reading);
  void reading.then(({ home }) => { if (!home && homes.get(server) === reading) homes.delete(server); });
  return reading;
};

/** `fresh` asks the server now, and leaves the shared answer as it is. */
export const getFilesystemHome = async ({ fresh = false } = {}): Promise<string | null> =>
  (await (fresh ? readHome() : getFilesystemHomeState())).home;

const SEARCH_KEPT_MS = 30_000;
const SEARCHES_KEPT = 40;
const searches = new Map<string, { at: number; hits: Promise<ProjectFileSearchHit[]> }>();

/** The files or folders of a folder that match, remembered for half a minute. */
export const searchFiles = (text: string, options: {
  directory: string;
  limit: number;
  includeHidden: boolean;
  respectGitignore: boolean;
  type: 'file' | 'directory';
}): Promise<ProjectFileSearchHit[]> => {
  const query = { ...options, query: text.trim() };
  const key = JSON.stringify([getRuntimeKey(), query]);
  const known = searches.get(key);
  if (known && Date.now() - known.at < SEARCH_KEPT_MS) return known.hits;

  const hits = runtimeFetch('/api/fs/find', { query }).then(async (response) => {
    if (!response.ok) throw new Error('File search failed');
    const { files } = await response.json() as { files?: ProjectFileSearchHit[] };
    return Array.isArray(files) ? files : [];
  });
  searches.delete(key);
  searches.set(key, { at: Date.now(), hits });
  if (searches.size > SEARCHES_KEPT) searches.delete(searches.keys().next().value!);
  hits.catch(() => { if (searches.get(key)?.hits === hits) searches.delete(key); });
  return hits;
};

/** Asks with the folder dialog of the server's own screen. Null when it is cancelled. */
export const pickLocalDirectory = async (from: string): Promise<string | null> => {
  const response = await runtimeFetch('/api/fs/pick-directory', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: from || undefined }),
  });
  const answer = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (answer?.cancelled === true) return null;
  const path = response.ok ? nonEmpty(answer?.path) : null;
  if (path) return path;
  throw new Error(nonEmpty(answer?.error) ?? 'Failed to select directory.');
};
