import { getPiSessionStore } from '@/apps/pi-session-store';
import { normalizePath } from '@/lib/pathNormalization';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { listKnownSessionDirectories } from '@/sync/known-session-directories';
import type { PiSessionCatalogState } from '@/sync/pi-session-catalog';

export interface SessionCatalogLoadResult {
  runtimeKey: string;
  catalog: PiSessionCatalogState;
  readyDirectories: ReadonlySet<string>;
  failedDirectories: ReadonlySet<string>;
  /** Every folder was listed, on this server. Nothing may be deleted on less. */
  complete: boolean;
  /** The server changed or was reset meanwhile. */
  stale: boolean;
}

const inflightLoads = new Map<string, Promise<SessionCatalogLoadResult>>();

/**
 * Every known folder, the one in focus, and the folders that hold sessions in
 * the catalog. The last include removed projects and worktrees: their sessions
 * are shown and counted, so a cleanup must load them before acting on them (the
 * server lists a removed folder's sessions from Pi's session store).
 */
const defaultDirectories = (): string[] => {
  const { directory, catalog } = getPiSessionStore().getState();
  const holdingSessions = [...catalog.byDirectory].filter(([, ids]) => ids.length > 0).map(([path]) => path);
  return [...listKnownSessionDirectories(), ...(directory ? [directory] : []), ...holdingSessions.filter((path) => path !== '~')];
};

const load = async (runtimeKey: string, directories: readonly string[], isExplicit: boolean): Promise<SessionCatalogLoadResult> => {
  const store = getPiSessionStore();
  const generation = store.getRuntimeGeneration();
  const listed = store.getState().catalog.listStatusByDirectory;
  const missing = directories.filter((directory) => listed.get(directory) !== 'ready');
  if (missing.length > 0) await store.refreshAllDirectoryCatalogs(missing).catch(() => undefined);

  const stale = getRuntimeKey() !== runtimeKey || store.getRuntimeGeneration() !== generation;
  const { catalog } = store.getState();
  const withStatus = (status: 'ready' | 'failed') => (
    new Set(directories.filter((directory) => catalog.listStatusByDirectory.get(directory) === status))
  );
  const readyDirectories = withStatus('ready');
  return {
    runtimeKey,
    catalog,
    readyDirectories,
    failedDirectories: withStatus('failed'),
    complete: !stale && readyDirectories.size === directories.length && (isExplicit || directories.length > 0),
    stale,
  };
};

/** Lists the folders not listed yet, without changing what is in focus. Callers that want the same share one listing. */
export const loadSessionCatalog = (directories?: Iterable<string>): Promise<SessionCatalogLoadResult> => {
  const runtimeKey = getRuntimeKey();
  const wanted = [...new Set([...(directories ?? defaultDirectories())].map((path) => normalizePath(path)))]
    .filter((path) => path !== null)
    .sort();
  const key = JSON.stringify([runtimeKey, getPiSessionStore().getRuntimeGeneration(), wanted]);
  let loading = inflightLoads.get(key);
  if (!loading) {
    loading = load(runtimeKey, wanted, directories !== undefined).finally(() => inflightLoads.delete(key));
    inflightLoads.set(key, loading);
  }
  return loading;
};
