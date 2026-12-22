import { getRuntimeKey } from '@/lib/runtime-switch';

const CACHE_TTL_MS = 5_000;

export const directoryListKey = (runtimeKey: string, directory?: string): string =>
  `${runtimeKey}\n${directory?.trim() ?? ''}`;

/**
 * A list the server answers per folder, kept per server and folder. A load reuses a list younger than a few seconds
 * and joins a request already on its way; an answer that a save or an invalidation overtook is thrown away.
 */
export const createDirectoryListCache = <Item>() => {
  const lists = new Map<string, Item[]>();
  const loadedAt = new Map<string, number>();
  const inFlight = new Map<string, Promise<boolean>>();
  const revisions = new Map<string, number>();

  const expire = (key: string): void => {
    loadedAt.delete(key);
    inFlight.delete(key);
    revisions.set(key, (revisions.get(key) ?? 0) + 1);
  };

  /** Makes the next load ask the server again: for one folder, or without one for every folder of this server. */
  const invalidate = (directory?: string | null): void => {
    const runtimeKey = getRuntimeKey();
    if (directory?.trim()) {
      expire(directoryListKey(runtimeKey, directory));
      return;
    }
    for (const key of new Set([...loadedAt.keys(), ...inFlight.keys(), ...lists.keys()])) {
      if (key.startsWith(`${runtimeKey}\n`)) expire(key);
    }
  };

  return {
    get: (key: string): Item[] | undefined => lists.get(key),
    invalidate,

    clear: (): void => {
      for (const map of [lists, loadedAt, inFlight, revisions]) map.clear();
    },

    /** Keeps the list a save answered with. Other folders may show the saved entry too, so they load again. */
    replace: (key: string, items: Item[]): void => {
      invalidate();
      expire(key);
      lists.set(key, items);
      loadedAt.set(key, Date.now());
    },

    /** `settle` gets the new list, or nothing when the shown one stays. It is not called after a server switch. */
    load: async (key: string, fetchItems: () => Promise<Item[]>, settle: (items?: Item[]) => void): Promise<boolean> => {
      if (Date.now() - (loadedAt.get(key) ?? 0) < CACHE_TTL_MS) {
        settle();
        return true;
      }
      const existing = inFlight.get(key);
      if (existing) return existing;

      const runtimeKey = getRuntimeKey();
      const revision = revisions.get(key) ?? 0;
      const request = (async () => {
        try {
          const items = await fetchItems();
          if (getRuntimeKey() !== runtimeKey) return false;
          if ((revisions.get(key) ?? 0) !== revision) {
            settle();
            return true;
          }
          lists.set(key, items);
          loadedAt.set(key, Date.now());
          settle(items);
          return true;
        } catch {
          settle();
          return false;
        }
      })();
      inFlight.set(key, request);
      try {
        return await request;
      } finally {
        if (inFlight.get(key) === request) inFlight.delete(key);
      }
    },
  };
};
