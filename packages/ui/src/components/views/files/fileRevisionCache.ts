import type { FileContentRevision } from '@/lib/api/types';

/** Which load of which file, on which server, a revision or a running save belongs to. */
export type FileRevisionScope = {
  runtimeKey: string;
  root: string;
  path: string;
  generation: number;
};

/**
 * Whether two scopes are the same load. A revision from another load must not
 * authorize a save, and a save that outlives its load (file switch, reload,
 * server switch) must not touch the document that replaced it.
 */
export const isSameScope = (
  left: FileRevisionScope | null | undefined,
  right: FileRevisionScope | null | undefined,
): boolean => Boolean(
  left
  && right
  && left.runtimeKey === right.runtimeKey
  && left.root === right.root
  && left.path === right.path
  && left.generation === right.generation,
);

/**
 * Write options for a guarded save. `null` means the file must not exist yet;
 * without a known revision the write is unguarded.
 */
export const buildGuardedWriteOptions = (
  expectedRevision: FileContentRevision,
  overwrite?: boolean,
): { expectedRevision?: string | null; overwrite?: boolean } => ({
  ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  ...(overwrite ? { overwrite: true } : {}),
});
