import type { GitWorktree } from '@/lib/api/types';
import type { Session } from '@/lib/chat/types';

/** The section for sessions started at home, outside every folder. */
export const HOME_PROJECT_ID = '__home__';

export interface SidebarProject {
  id: string;
  normalizedPath: string;
  /** The folder's saved label, or its name. */
  label: string;
}

export interface SessionNode {
  session: Session;
  /** The linked worktree the session runs in; none in the folder's own checkout. */
  worktree?: GitWorktree | null;
  /** Session id used to assign a stable color; null when unrelated to a fork. */
  forkColorId?: string | null;
}

export interface ProjectSection {
  project: SidebarProject;
  sessions: SessionNode[];
}

/** A session in a list that mixes folders. */
export interface SessionListItem {
  node: SessionNode;
  project: SidebarProject;
  isPinned: boolean;
  timestamp: number;
}
