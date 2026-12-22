import React from 'react';

import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { mapWithConcurrency } from '@/lib/concurrency';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useWorktreeStore } from '@/stores/useWorktreeStore';

const DISCOVERY_INTERVAL_MS = 60_000;
const DISCOVERY_CONCURRENCY = 2;

export const WorktreeDiscovery: React.FC = () => {
  const projects = useProjectsStore((state) => state.projects);
  const refreshProject = useWorktreeStore((state) => state.refreshProject);
  const { git } = useRuntimeAPIs();

  const projectPaths = React.useMemo(() => projects.map((project) => project.path), [projects]);
  const projectPathsKey = [...projectPaths].sort().join('\0');
  const runtimeKey = getRuntimeKey();

  // Background discovery never forces: `refreshProject`'s freshness window
  // (30 s) absorbs rapid focus/visibility toggles, and the HTTP caches absorb
  // the rest. Explicit mutation refreshes pass `{ force: true }` themselves.
  const refreshAll = React.useCallback(async () => {
    if (!git) return;
    await mapWithConcurrency(projectPaths, DISCOVERY_CONCURRENCY, (path) => refreshProject(path, git));
  }, [git, projectPaths, refreshProject]);

  // `projects` and `git` can be new objects with the same content, which is no
  // reason to look again; only other projects or another server are.
  const lastDiscoveryKeyRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    const key = `${runtimeKey}\0${projectPathsKey}`;
    if (lastDiscoveryKeyRef.current === key) return;
    lastDiscoveryKeyRef.current = key;
    void refreshAll();
  }, [runtimeKey, projectPathsKey, refreshAll]);

  React.useEffect(() => {
    const handleFocus = () => { void refreshAll(); };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') void refreshAll();
    };
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshAll();
    }, DISCOVERY_INTERVAL_MS);
    return () => {
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.clearInterval(interval);
    };
  }, [refreshAll]);

  return null;
};
