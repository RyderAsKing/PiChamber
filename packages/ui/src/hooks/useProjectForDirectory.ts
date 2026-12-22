import React from 'react';
import type { ProjectEntry } from '@/lib/api/types';
import { resolveProjectForSessionDirectory } from '@/lib/projectResolution';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { buildAvailableWorktreesByProject, useWorktreeProjects } from '@/stores/useWorktreeStore';

/** The project a folder belongs to, by its own path or one of its worktrees. */
export const useProjectForDirectory = (directory: string | null | undefined): ProjectEntry | null => {
  const projects = useProjectsStore((state) => state.projects);
  const homeDirectory = useDirectoryStore((state) => state.homeDirectory);
  const worktreeProjects = useWorktreeProjects();
  return React.useMemo(() => resolveProjectForSessionDirectory(
    projects,
    buildAvailableWorktreesByProject(projects, { projects: worktreeProjects }),
    directory,
    homeDirectory,
  ), [directory, homeDirectory, projects, worktreeProjects]);
};

/**
 * That project, or the one last chosen where the folder belongs to none. The
 * chosen one alone can be behind: a session opened by its link is in a folder
 * nobody chose.
 */
export const useProjectInView = (directory: string | null | undefined): ProjectEntry | null => {
  const chosen = useProjectsStore((state) => state.projects.find(({ id }) => id === state.activeProjectId) ?? null);
  return useProjectForDirectory(directory) ?? chosen;
};
