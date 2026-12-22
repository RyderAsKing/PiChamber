/**
 * Shares one read of `GET /api/pi/resources` between the stores that need it
 * (prompt templates and skills load one after the other at startup).
 *
 * A read is kept per server and folder for a few seconds. A failed one is
 * not kept, and a change to the resources forgets every read of that server,
 * also the ones on their way: those still answer whoever waits for them.
 * Every caller gets its own copy.
 */

import { getRuntimeKey } from '@/lib/runtime-switch';
import type { PiResourceListResponse } from './protocol';

const KEEP_MS = 5_000;
const MAX_READS = 32;

interface ResourceRead {
  response: Promise<PiResourceListResponse>;
  /** Unset while it is on its way. */
  settledAt?: number;
}

const reads = new Map<string, ResourceRead>();

export const readResources = async (
  { runtimeKey, directory, reload, load }: {
    runtimeKey: string;
    directory?: string;
    /** Do not reuse an answer that has already arrived. */
    reload?: boolean;
    load: () => Promise<PiResourceListResponse>;
  },
): Promise<PiResourceListResponse> => {
  const key = `${runtimeKey}\n${directory?.trim() ?? ''}`;
  const known = reads.get(key);
  if (known && (known.settledAt === undefined || (!reload && Date.now() - known.settledAt < KEEP_MS))) {
    return structuredClone(await known.response);
  }
  const read: ResourceRead = { response: load() };
  reads.delete(key);
  reads.set(key, read);
  if (reads.size > MAX_READS) reads.delete([...reads.keys()][0]);
  const forget = () => {
    if (reads.get(key) === read) reads.delete(key);
  };
  try {
    const response = await read.response;
    // A retry after a server switch may have reached the new server.
    if (getRuntimeKey() === runtimeKey) read.settledAt = Date.now();
    else forget();
    return structuredClone(response);
  } catch (error) {
    forget();
    throw error;
  }
};

/** Make the next load of this server's resources read them again. */
export const invalidateResourcesCache = (runtimeKey = getRuntimeKey()): void => {
  for (const key of [...reads.keys()]) {
    if (key.startsWith(`${runtimeKey}\n`)) reads.delete(key);
  }
};
