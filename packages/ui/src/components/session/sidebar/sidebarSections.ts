import type { GitWorktree } from '@/lib/api/types';
import { resolveGlobalSessionDirectory } from '@/lib/chat/sessionDirectory';
import { getSessionDisplayTitle } from '@/lib/chat/sessionTitle';
import type { Session } from '@/lib/chat/types';
import { normalizePath } from '@/lib/pathNormalization';
import { isSessionPinned } from '@/stores/useSessionPinnedStore';
import { getGlobalSessionDirectories } from '@/sync/global-session-directory';
import { getForkColorIdForSession } from './forkColor';
import { HOME_PROJECT_ID, type ProjectSection, type SessionListItem, type SessionNode, type SidebarProject } from './types';

export type WorktreesByProject = ReadonlyMap<string, readonly GitWorktree[]>;

const HOME_PROJECT: SidebarProject = { id: HOME_PROJECT_ID, normalizedPath: '~', label: 'No folder' };

/** A worktree without a branch goes by its name, which tells several of them apart. */
export const worktreeLabel = (worktree: GitWorktree): string => worktree.branch || worktree.name;

const contains = (root: string, directory: string) => directory === root || directory.startsWith(root === '/' ? '/' : `${root}/`);

const parentOf = (directory: string): string | null => {
  const separator = directory.lastIndexOf('/');
  if (separator > 0) return directory.slice(0, separator);
  return separator === 0 && directory !== '/' ? '/' : null;
};

/**
 * Which folder a session belongs to: the nearest one at or above its
 * directory, a folder before another folder's worktree. An open session must
 * run in a listed folder or worktree itself; one in some other place below it
 * was not started from here. Home sessions belong to a folder opened at home,
 * or to none: a folder above home never claims them.
 */
export const createSessionOwner = (
  projects: readonly SidebarProject[],
  worktreesByProject: WorktreesByProject,
  homeDirectory: string | null,
): ((session: Session) => string | null) => {
  const homes = new Set(getGlobalSessionDirectories(homeDirectory));
  const owners = new Map<string, string>();
  const known = new Set<string>();
  const claim = (path: string, projectId: string) => {
    const directory = normalizePath(path);
    if (!directory) return;
    known.add(directory.toLowerCase());
    if (!owners.has(directory)) owners.set(directory, projectId);
  };
  const deepestFirst = [...projects].sort((left, right) => (
    right.normalizedPath.length - left.normalizedPath.length || left.id.localeCompare(right.id)
  ));
  for (const project of deepestFirst) claim(project.normalizedPath, project.id);
  for (const project of deepestFirst) {
    for (const worktree of worktreesByProject.get(project.normalizedPath) ?? []) claim(worktree.path, project.id);
  }
  const homeOwner = deepestFirst.find((project) => homes.has(project.normalizedPath))?.id ?? HOME_PROJECT_ID;

  return (session) => {
    const directory = resolveGlobalSessionDirectory(session);
    if (!directory) return null;
    if (homes.has(directory)) return homeOwner;
    if (!session.time?.archived && !known.has(directory.toLowerCase())) return null;
    for (let current: string | null = directory; current; current = parentOf(current)) {
      const owner = owners.get(current);
      if (owner) return owner;
    }
    return null;
  };
};

/** A folder's sessions in order, each with its worktree and its fork colour. */
const buildSection = (project: SidebarProject, sessions: Session[], worktrees: readonly GitWorktree[]): ProjectSection => {
  const linked = worktrees
    .flatMap((worktree) => {
      const directory = normalizePath(worktree.path);
      return directory && !worktree.isPrimary ? [{ worktree, directory }] : [];
    })
    .sort((left, right) => right.directory.length - left.directory.length);

  const byId = new Map(sessions.map((session) => [session.id, session]));
  const parentById = new Map<string, string | null>();
  const forkCountById = new Map<string, number>();
  for (const session of sessions) {
    const parent = byId.get(session.parentID ?? '');
    if (!parent || Boolean(parent.time?.archived) !== Boolean(session.time?.archived)) continue;
    parentById.set(session.id, parent.id);
    forkCountById.set(parent.id, (forkCountById.get(parent.id) ?? 0) + 1);
  }

  return {
    project,
    sessions: sessions.map((session) => {
      const directory = normalizePath(session.directory);
      return {
        session,
        worktree: (directory && linked.find((entry) => contains(entry.directory, directory))?.worktree) || null,
        forkColorId: getForkColorIdForSession(session.id, parentById, forkCountById),
      };
    }),
  };
};

/** A section per folder, empty ones too, led by one for home sessions when there are any. */
export const buildSections = (
  sessions: readonly Session[],
  projects: readonly SidebarProject[],
  { worktreesByProject, ownerOf, compare }: {
    worktreesByProject: WorktreesByProject;
    ownerOf: (session: Session) => string | null;
    compare: (left: Session, right: Session) => number;
  },
): ProjectSection[] => {
  const byOwner = new Map<string, Session[]>([[HOME_PROJECT_ID, []], ...projects.map((project) => [project.id, []] as [string, Session[]])]);
  for (const session of new Map(sessions.map((session) => [session.id, session])).values()) {
    byOwner.get(ownerOf(session) ?? '')?.push(session);
  }
  return [HOME_PROJECT, ...projects].flatMap((project) => {
    const owned = byOwner.get(project.id)!.sort(compare);
    if (project === HOME_PROJECT && owned.length === 0) return [];
    return [buildSection(project, owned, worktreesByProject.get(project.normalizedPath) ?? [])];
  });
};

/** Sessions whose title, folder, branch or path holds the text; folders without one drop out. */
export const searchSections = (sections: readonly ProjectSection[], query: string): ProjectSection[] => (
  sections.flatMap(({ project, sessions }) => {
    const folder = project.id === HOME_PROJECT_ID ? '' : project.label;
    const matches = sessions.filter(({ session, worktree }) => (
      [getSessionDisplayTitle(session), folder, worktree ? worktreeLabel(worktree) : '', normalizePath(session.directory) ?? '']
        .some((text) => text.toLowerCase().includes(query))
    ));
    return matches.length > 0 ? [{ project, sessions: matches }] : [];
  })
);

/**
 * One folder, several folders, or every section for `null`. A worktree path keeps
 * the sessions running there, `null` those in the folder's own checkout.
 */
export const scopeSections = (
  sections: readonly ProjectSection[],
  projectId: string | readonly string[] | null,
  worktreePath?: string | null,
): readonly ProjectSection[] => {
  if (projectId === null) return sections;
  const projectIds = typeof projectId === 'string' ? [projectId] : projectId;
  const chosen = sections.filter((section) => projectIds.includes(section.project.id));
  if (worktreePath === undefined) return chosen;
  return chosen
    .map(({ project, sessions }) => ({ project, sessions: sessions.filter((node) => normalizePath(node.worktree?.path) === normalizePath(worktreePath)) }))
    .filter((section) => section.sessions.length > 0);
};

/** The directories whose sessions `scopeSections` keeps, or `null` for all of them. */
export const scopeDirectories = (
  projects: readonly SidebarProject[],
  worktreesByProject: WorktreesByProject,
  homeDirectory: string | null,
  projectId: string | readonly string[] | null,
  worktreePath?: string | null,
): string[] | null => {
  if (projectId === null) return null;
  if (worktreePath) return [worktreePath];
  const projectIds = typeof projectId === 'string' ? [projectId] : projectId;
  const chosen = projects.filter((project) => projectIds.includes(project.id));
  return [
    ...(projectIds.includes(HOME_PROJECT_ID) ? getGlobalSessionDirectories(homeDirectory) : []),
    ...chosen.map((project) => project.normalizedPath),
    ...(worktreePath === undefined ? chosen.flatMap((project) => worktreesByProject.get(project.normalizedPath) ?? []).map((worktree) => worktree.path) : []),
  ];
};

/** The session a folder opens with: its first one that is not archived. */
export const firstOpenSession = (sections: readonly ProjectSection[]): SessionNode | undefined =>
  sections.flatMap((section) => section.sessions).find((node) => !node.session.time?.archived);

export const countSessions = (sections: readonly ProjectSection[]): number =>
  sections.reduce((total, section) => total + section.sessions.length, 0);

/** Every session of every folder in one list, pinned first, then the latest. */
export const listSessions = (sections: readonly ProjectSection[], pinnedIds: ReadonlySet<string>): SessionListItem[] => (
  sections
    .flatMap(({ project, sessions }) => sessions.map((node) => ({
      node,
      project,
      isPinned: isSessionPinned(pinnedIds, node.session.directory ?? project.normalizedPath, node.session.id),
      timestamp: node.session.time?.updated || node.session.time?.created || 0,
    })))
    .sort((left, right) => Number(right.isPinned) - Number(left.isPinned) || right.timestamp - left.timestamp)
);

/** Archived sessions in one list, the last one put away first. */
export const listArchived = (sections: readonly ProjectSection[]): SessionListItem[] => (
  sections
    .flatMap(({ project, sessions }) => sessions.map((node) => {
      const time = node.session.time;
      return { node, project, isPinned: false, timestamp: time?.archived || time?.updated || time?.created || 0 };
    }))
    .sort((left, right) => right.timestamp - left.timestamp)
);
