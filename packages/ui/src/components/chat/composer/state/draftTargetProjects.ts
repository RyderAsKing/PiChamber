import type { ProjectEntry } from '@/lib/api/types';
import { getProjectDisplayLabel } from '@/lib/projectDisplayLabel';
import { findHomeProject } from '@/sync/global-session-directory';
import { normalizePath } from '../attachments/filePaths';

export const GLOBAL_PROJECT_ID = '__home__';
const GLOBAL_PROJECT_LABEL = "Don't work in a folder";

export interface DraftTargetProject {
  id: string;
  ownerProjectId: string;
  kind: 'project' | 'worktree';
  path: string;
  branch?: string | null;
  label?: string;
  icon?: string | null;
  color?: string | null;
  iconImage?: { mime: string; updatedAt: number; source: 'custom' | 'auto' } | null;
  iconBackground?: string | null;
}

const getGlobalProjectPath = (): string => '~';

export const shouldSyncDraftTargetToActiveProject = (input: {
  enabled: boolean;
  isDraftOpen: boolean;
  activeProjectId: string | null;
  selectedProjectId: string | null | undefined;
}): boolean => {
  return input.enabled
    && input.isDraftOpen
    && Boolean(input.activeProjectId)
    && input.selectedProjectId !== GLOBAL_PROJECT_ID
    && input.selectedProjectId !== input.activeProjectId;
};

export const resolveDraftWelcomeProjectLabel = (input: {
  selectedProjectId: string | null | undefined;
  activeProjectId: string | null;
  projects: readonly ProjectEntry[];
}): string | null => {
  if (input.selectedProjectId === GLOBAL_PROJECT_ID) return null;

  const projectId = input.selectedProjectId ?? input.activeProjectId;
  const project = (projectId
    ? input.projects.find((candidate) => candidate.id === projectId)
    : null) ?? input.projects[0] ?? null;
  if (!project) return null;
  return getProjectDisplayLabel(project);
};

export function buildDraftTargetProjects(
  registeredProjects: ProjectEntry[],
  availableWorktreesByProject: ReadonlyMap<string, readonly { path: string; branch?: string | null; detached?: boolean; name?: string }[]>,
  homeDirectory?: string | null,
): DraftTargetProject[] {
  const base = registeredProjects.flatMap((project) => {
    const root: DraftTargetProject = {
      ...project,
      id: project.id,
      ownerProjectId: project.id,
      kind: 'project',
    };
    const worktrees = availableWorktreesByProject.get(normalizePath(project.path) ?? project.path) ?? [];
    return [
      root,
      ...worktrees.map((worktree): DraftTargetProject => ({
        id: `worktree:${project.id}:${worktree.path}`,
        ownerProjectId: project.id,
        kind: 'worktree',
        path: worktree.path,
        branch: worktree.branch,
        label: worktree.branch || (worktree.detached ? 'Detached HEAD' : worktree.name),
      })),
    ];
  });
  // A project registered at home owns the sessions started there, so
  // "Don't work in a folder" would only start sessions in that project.
  if (findHomeProject(registeredProjects, homeDirectory)) return base;
  const globalPath = getGlobalProjectPath();
  const globalEntry: DraftTargetProject = {
    id: GLOBAL_PROJECT_ID,
    ownerProjectId: GLOBAL_PROJECT_ID,
    kind: 'project',
    path: globalPath,
    label: GLOBAL_PROJECT_LABEL,
  };
  return [globalEntry, ...base];
}
