import React from 'react';
import { create } from 'zustand';

import { piClient } from '@/lib/pi/client';
import type { PiCommand } from '@/lib/pi/protocol';
import { getRuntimeKey, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { createDirectoryListCache, directoryListKey } from './utils/directoryListCache';

export interface CatalogCommand {
  id: string;
  /** The resource's own name. For a skill this leaves out the `skill:` prefix. */
  name: string;
  /** What Pi runs, without the leading `/`: `review`, `skill:code-review`, or an extension's `hello:2`. */
  invocationName: string;
  source: 'system' | PiCommand['source'];
  description?: string;
}

const system = (name: string, description: string): CatalogCommand =>
  ({ id: `system:${name}`, name, invocationName: name, source: 'system', description });

/** PiChamber's own commands. They never reach Pi. */
const SYSTEM_COMMANDS = [
  system('undo', 'Undo the last message'),
  system('redo', 'Redo previously undone messages'),
  system('timeline', 'Open the conversation timeline'),
  system('compact', 'Compress session history using AI to reduce context size'),
];

const toCatalogCommand = ({ name, source, scope, description }: PiCommand): CatalogCommand => {
  const bareName = source === 'skill' ? name.replace(/^skill:/, '') : name;
  const invocationName = source === 'skill' ? `skill:${bareName}` : name;
  return { id: `${source}:${scope ?? 'runtime'}:${invocationName}`, name: bareName, invocationName, source, ...(description ? { description } : {}) };
};

const cache = createDirectoryListCache<CatalogCommand>(30_000);

/** Pi's commands per server and folder. `revision` moves when they should be read again. */
const useCommandCatalogStore = create<{ lists: Record<string, CatalogCommand[]>; revision: number }>()(() => ({ lists: {}, revision: 0 }));

/** Reads the commands again, of one folder or without one of all. What is shown stays until the answer arrives. */
export const invalidateCommandCatalog = (directory?: string | null): void => {
  cache.invalidate(directory);
  useCommandCatalogStore.setState((state) => ({ revision: state.revision + 1 }));
};

export const resetCommandCatalogForRuntimeSwitch = (): void => {
  cache.clear();
  useCommandCatalogStore.setState((state) => ({ lists: {}, revision: state.revision + 1 }));
};

/** Commands currently cached for `directory` on the active runtime. */
export const getCachedCommandCatalog = (directory?: string | null): readonly CatalogCommand[] => {
  const folder = directory?.trim();
  if (!folder) return SYSTEM_COMMANDS;
  const list = useCommandCatalogStore.getState().lists[directoryListKey(getRuntimeKey(), folder)];
  return list ? [...SYSTEM_COMMANDS, ...list] : SYSTEM_COMMANDS;
};

/** The slash commands of a folder: PiChamber's own, then what Pi lists. A failed read keeps the last list. */
export function useCommandCatalog(directory?: string): { commands: CatalogCommand[]; isLoading: boolean } {
  const runtimeKey = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeKey);
  const folder = directory?.trim();
  const key = directoryListKey(runtimeKey, folder);
  const list = useCommandCatalogStore((state) => state.lists[key]);
  const revision = useCommandCatalogStore((state) => state.revision);

  React.useEffect(() => {
    if (!folder) return;
    void cache.load(
      key,
      async () => (await piClient.listCommands(folder, { runtimeKey })).commands.map(toCatalogCommand),
      (commands) => useCommandCatalogStore.setState(({ lists }) =>
        commands || !lists[key] ? { lists: { ...lists, [key]: commands ?? cache.get(key) ?? [] } } : {}),
    );
  }, [folder, key, revision, runtimeKey]);

  return {
    commands: React.useMemo(() => (list ? [...SYSTEM_COMMANDS, ...list] : SYSTEM_COMMANDS), [list]),
    isLoading: Boolean(folder) && !list,
  };
}
