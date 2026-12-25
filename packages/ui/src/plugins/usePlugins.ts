import React from 'react';

import { onWindowReturn } from '@/lib/onWindowReturn';
import type { PiPluginView } from '@/lib/pi/protocol';
import { selectPlugins, usePluginsStore, type PluginsEntry } from './store';

/**
 * Reads the plugins of `directory` on mount and again when the window comes
 * back into view, so a change made on another device shows up; the store skips
 * reads fresher than 5 s.
 */
export function useLoadPlugins(directory?: string | null): void {
  const load = usePluginsStore((state) => state.load);
  React.useEffect(() => {
    void load(directory);
    return onWindowReturn(() => void load(directory));
  }, [directory, load]);
}

/** Plugins resolved for `directory` (global values when it is empty), kept fresh. */
export function usePlugins(directory?: string | null): {
  plugins: PiPluginView[];
  entry: PluginsEntry | undefined;
} {
  useLoadPlugins(directory);
  const plugins = usePluginsStore(selectPlugins(directory));
  const entry = usePluginsStore((state) => state.entries[directory?.trim() ?? '']);
  return { plugins, entry };
}
