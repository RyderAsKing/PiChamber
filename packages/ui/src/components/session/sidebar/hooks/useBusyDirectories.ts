import React from 'react';
import { normalizePath } from '@/lib/pathNormalization';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';

const keyOf = (path: string) => (normalizePath(path) ?? path).toLowerCase();

/** Tells whether any session is running in a directory. */
export const useBusyDirectories = (): ((path: string) => boolean) => {
  const busy = usePiSessionSnapshot(({ catalog }) => {
    const directories = new Set<string>();
    for (const { lifecycle, directory } of catalog.byId.values()) {
      if (lifecycle === 'busy' || lifecycle === 'retry') directories.add(keyOf(directory));
    }
    return [...directories].sort().join('\0');
  }, undefined, 'catalog');
  return React.useMemo(() => {
    const directories = new Set(busy.split('\0'));
    return (path) => directories.has(keyOf(path));
  }, [busy]);
};
