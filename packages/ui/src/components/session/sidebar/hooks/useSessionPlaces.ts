import React from 'react';

import { resolveGlobalSessionDirectory } from '@/lib/chat/sessionDirectory';
import type { Session } from '@/lib/chat/types';
import { normalizePath } from '@/lib/pathNormalization';
import { getProjectDisplayLabel } from '@/lib/projectDisplayLabel';
import { resolveProjectForSessionDirectory } from '@/lib/projectResolution';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useGitAllBranches } from '@/stores/useGitStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { buildAvailableWorktreesByProject, useWorktreeProjects } from '@/stores/useWorktreeStore';
import { isGlobalSessionDirectory } from '@/sync/global-session-directory';

export interface SessionPlace {
  projectId: string | null;
  projectLabel: string | null;
  /** Named, as on a sidebar card, only when the session runs outside its folder on another branch than the folder's. */
  branchLabel: string | null;
}

/** Where a session runs, in the sidebar's words. Tells apart sessions with one title. */
export const useSessionPlaces = (): ((session: Session) => SessionPlace) => {
  const projects = useProjectsStore((state) => state.projects);
  const homeDirectory = useDirectoryStore((state) => state.homeDirectory);
  const worktreeProjects = useWorktreeProjects();
  const branches = useGitAllBranches();

  return React.useMemo(() => {
    const worktrees = buildAvailableWorktreesByProject(projects, { projects: worktreeProjects });
    const worktreeBranches = new Map([...worktrees.values()].flat().map((worktree) => [normalizePath(worktree.path), worktree.branch]));
    return (session) => {
      const directory = resolveGlobalSessionDirectory(session);
      if (!directory) return { projectId: null, projectLabel: null, branchLabel: null };
      const project = resolveProjectForSessionDirectory(projects, worktrees, directory, homeDirectory);
      const root = normalizePath(project?.path ?? null);
      const branch = branches.get(directory)?.trim() || worktreeBranches.get(directory) || null;
      const isFoldersOwn = root !== null && (directory === root || branch === branches.get(root)?.trim());
      return {
        projectId: project?.id ?? null,
        projectLabel: project ? getProjectDisplayLabel(project) : isGlobalSessionDirectory(directory, homeDirectory) ? 'No folder' : null,
        branchLabel: branch === 'HEAD' || isFoldersOwn ? null : branch,
      };
    };
  }, [branches, homeDirectory, projects, worktreeProjects]);
};
