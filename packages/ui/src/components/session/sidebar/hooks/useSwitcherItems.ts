import React from 'react';
import type { Session } from '@/lib/chat/types';
import { resolveGlobalSessionDirectory } from '@/lib/chat/sessionDirectory';
import { isFilePathWithinDirectory } from '@/lib/path-utils';
import { getProjectDisplayLabel } from '@/lib/projectDisplayLabel';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useGitAllBranches } from '@/stores/useGitStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useSessionPinnedStore } from '@/stores/useSessionPinnedStore';
import { findHomeProject, isGlobalSessionDirectory } from '@/sync/global-session-directory';
import { createSessionLifecycleComparator, useSessionOrderingStore } from '@/sync/session-ordering';
import { useCatalogUiSessions } from '@/sync/sync-context';

/** A session with its forks, as the session switchers list them. */
export interface SwitcherItem {
  session: Session;
  forks: SwitcherItem[];
  projectId: string | null;
  projectLabel: string | null;
  branchLabel: string | null;
}

export const useSwitcherItems = (enabled: boolean, limit = 50): SwitcherItem[] => {
  const sessions = useCatalogUiSessions({ archived: false });
  const projects = useProjectsStore((state) => state.projects);
  const homeDirectory = useDirectoryStore((state) => state.homeDirectory);
  const pinnedIds = useSessionPinnedStore((state) => state.ids);
  const ranks = useSessionOrderingStore((state) => state.rankById);
  const branches = useGitAllBranches();

  return React.useMemo(() => {
    if (!enabled) return [];
    const deepestFirst = [...projects].sort((left, right) => right.path.length - left.path.length);
    const projectOf = (directory: string) => (
      // A home session belongs only to a project registered at home.
      isGlobalSessionDirectory(directory, homeDirectory)
        ? findHomeProject(projects, homeDirectory)
        : deepestFirst.find((project) => isFilePathWithinDirectory(directory, project.path))
    );
    const sorted = [...sessions].sort(createSessionLifecycleComparator(pinnedIds, ranks));
    const build = (session: Session): SwitcherItem => {
      const directory = resolveGlobalSessionDirectory(session);
      const project = directory ? projectOf(directory) : null;
      const projectLabel = project ? getProjectDisplayLabel(project) : null;
      const branch = directory ? branches.get(directory) : undefined;
      return {
        session,
        forks: sorted.filter((fork) => fork.parentID === session.id).map(build),
        projectId: project?.id ?? null,
        projectLabel,
        branchLabel: branch && branch !== projectLabel && branch !== 'HEAD' ? branch : null,
      };
    };
    return sorted.filter((session) => !session.parentID).slice(0, limit).map(build);
  }, [branches, enabled, homeDirectory, limit, pinnedIds, projects, ranks, sessions]);
};
