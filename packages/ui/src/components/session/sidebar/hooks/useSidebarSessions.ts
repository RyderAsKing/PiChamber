import React from 'react';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { runBackgroundNetworkTask } from '@/lib/background-network';
import type { Session } from '@/lib/chat/types';
import { normalizePath } from '@/lib/pathNormalization';
import { getProjectDisplayLabel } from '@/lib/projectDisplayLabel';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useGitStore } from '@/stores/useGitStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useSessionPinnedStore } from '@/stores/useSessionPinnedStore';
import { buildAvailableWorktreesByProject, useWorktreeProjects } from '@/stores/useWorktreeStore';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import { createSessionLifecycleComparator, EMPTY_SESSION_ORDER_RANKS, useSessionOrderingStore } from '@/sync/session-ordering';
import { useCatalogUiSessions } from '@/sync/sync-context';
import { buildSections, createSessionOwner, type WorktreesByProject } from '../sidebarSections';
import type { ProjectSection, SidebarProject } from '../types';
import { useMissedDeletions } from './useMissedDeletions';

const NO_SECTIONS: ProjectSection[] = [];

/** Rows name their branch, so the git state of every open folder is read once. */
const useFolderGitStatus = (enabled: boolean, projects: readonly SidebarProject[]) => {
  const { git } = useRuntimeAPIs();
  const ensureStatus = useGitStore((state) => state.ensureStatus);
  const runtimeKey = getRuntimeKey();
  const paths = projects.map((project) => project.normalizedPath).sort().join('\0');
  React.useEffect(() => {
    if (!enabled || !git || !paths) return;
    for (const path of paths.split('\0')) void runBackgroundNetworkTask(() => ensureStatus(path, git));
  }, [enabled, ensureStatus, git, paths, runtimeKey]);
};

export interface SidebarSessions {
  worktreesByProject: WorktreesByProject;
  /** Every folder with its sessions, led by the home section when it has any. */
  sections: ProjectSection[];
  /** The archived ones, unless `sections` has them. */
  archivedSections: ProjectSection[];
  /** The open sessions the server listed. */
  openSessions: readonly Session[];
}

export const useSidebarSessions = (isVisible: boolean, withArchived: boolean): SidebarSessions => {
  const storedProjects = useProjectsStore((state) => state.projects);
  const homeDirectory = useDirectoryStore((state) => state.homeDirectory);
  const worktreeProjects = useWorktreeProjects();
  const pinnedIds = useSessionPinnedStore((state) => state.ids);
  const ranks = useSessionOrderingStore((state) => (isVisible ? state.rankById : EMPTY_SESSION_ORDER_RANKS));
  const openSessions = useCatalogUiSessions({ archived: false });
  const archivedSessions = useCatalogUiSessions({ archived: true });

  const projects = React.useMemo<SidebarProject[]>(() => storedProjects.flatMap((project) => {
    const normalizedPath = normalizePath(project.path);
    if (!normalizedPath) return [];
    return [{ id: project.id, normalizedPath, label: getProjectDisplayLabel({ label: project.label, path: normalizedPath }, homeDirectory) }];
  }), [homeDirectory, storedProjects]);
  const worktreesByProject = React.useMemo(
    () => buildAvailableWorktreesByProject(storedProjects, { projects: worktreeProjects }),
    [storedProjects, worktreeProjects],
  );
  useFolderGitStatus(isVisible, projects);

  const listed = usePiSessionSnapshot((state) => [...state.catalog.listStatusByDirectory.values()].includes('ready'), undefined, 'catalog');
  const everySession = React.useMemo(() => [...openSessions, ...archivedSessions], [archivedSessions, openSessions]);
  useMissedDeletions(isVisible && listed, everySession);

  const context = React.useMemo(() => ({
    worktreesByProject,
    ownerOf: createSessionOwner(projects, worktreesByProject, homeDirectory),
    compare: createSessionLifecycleComparator(pinnedIds, ranks),
  }), [homeDirectory, pinnedIds, projects, ranks, worktreesByProject]);
  const sections = React.useMemo(
    () => buildSections(withArchived ? everySession : openSessions, projects, context),
    [context, everySession, openSessions, projects, withArchived],
  );
  const archivedSections = React.useMemo(
    () => (withArchived ? NO_SECTIONS : buildSections(archivedSessions, projects, context)),
    [archivedSessions, context, projects, withArchived],
  );
  return { worktreesByProject, sections, archivedSections, openSessions };
};
