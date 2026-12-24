import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { getAbsoluteParentPath } from './directoryExplorerPaths';

const FALLBACK_ERROR = 'Couldn’t create the folder.';

/**
 * Both mean `workspace` cannot hold the new folder but a folder above it may:
 * it does not exist yet, or it is a link, which the server follows before it
 * checks that the new folder is inside.
 */
const TRY_PARENT_ERRORS = new Set(['Directory not found', 'Path is outside of active workspace']);

export const readResponseError = async (response: Response, fallback: string): Promise<string> => {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === 'string' && body.error.trim()) return body.error.trim();
  } catch {
    // Not JSON; the fallback says what failed.
  }
  return fallback;
};

/** Compares the server, not the connection: a phone reconnecting to the same server may carry on. */
export const assertSameServer = (
  runtimeKey: string,
  message = 'You switched servers before this finished. Try again.',
): void => {
  if (getRuntimeKey() !== runtimeKey) throw new Error(message);
};

/**
 * Creates `target`, with any missing folders above it. The server only creates
 * inside a workspace that exists, so this starts at `location`, the folder the
 * user chose, and steps up while the server says that one won't do.
 */
export const createServerFolder = async (target: string, location: string): Promise<void> => {
  const runtimeKey = getRuntimeKey();
  let workspace: string | null = location;
  let lastError = FALLBACK_ERROR;
  while (workspace) {
    assertSameServer(runtimeKey);
    const response = await runtimeFetch('/api/fs/mkdir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      query: { directory: workspace },
      body: JSON.stringify({ path: target }),
    });
    if (response.ok) return;
    lastError = await readResponseError(response, FALLBACK_ERROR);
    if (response.status !== 400 || !TRY_PARENT_ERRORS.has(lastError)) break;
    workspace = getAbsoluteParentPath(workspace);
  }
  throw new Error(lastError);
};
