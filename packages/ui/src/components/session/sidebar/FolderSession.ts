import React from 'react';
import { normalizePath } from '@/lib/pathNormalization';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import type { Sidebar } from './sidebarContext';
import { firstOpenSession, scopeSections } from './sidebarSections';
import { readStored, writeStored } from './sidebarStorage';
import type { ProjectSection } from './types';

const STORAGE_KEY = 'oc.sessions.activeSessionByProject';

const readRemembered = (): Record<string, unknown> => {
  const stored = readStored(STORAGE_KEY);
  return stored && typeof stored === 'object' && !Array.isArray(stored) ? { ...stored } : {};
};

interface FolderSessionProps {
  sections: readonly ProjectSection[];
  select: Sidebar['select'];
  openDraft: (projectId: string, directory: string) => void;
}

/**
 * Makes the open session follow the active folder: its last open session, else
 * its first, else a new draft. An open draft, or a session no folder lists yet,
 * stays. A component of its own, so opening a session does not render the sidebar.
 */
export const FolderSession: React.FC<FolderSessionProps> = ({ sections, select, openDraft }) => {
  const projectId = useProjectsStore((state) => state.activeProjectId);
  const currentId = useSessionUIStore((state) => state.currentSessionId);
  const draftOpen = useSessionUIStore((state) => Boolean(state.newSessionDraft?.open));
  const handledRef = React.useRef<string | null>(null);
  const section = sections.find((candidate) => candidate.project.id === projectId);
  const isOpenHere = Boolean(currentId && section?.sessions.some((node) => node.session.id === currentId));

  React.useLayoutEffect(() => {
    if (!section || handledRef.current === section.project.id) return;
    handledRef.current = section.project.id;
    if (draftOpen || isOpenHere) return;
    const { project, sessions } = section;
    if (currentId && !sections.some((other) => other.sessions.some((node) => node.session.id === currentId))) return;
    const remembered = readRemembered()[project.id];
    const target = sessions.find((node) => node.session.id === remembered)
      ?? firstOpenSession(scopeSections([section], project.id, null))
      ?? firstOpenSession([section]);
    if (!target) openDraft(project.id, project.normalizedPath);
    else select(target.session.id, normalizePath(target.session.directory) ?? project.normalizedPath, { keepPanelOpen: true });
  }, [currentId, draftOpen, isOpenHere, openDraft, section, sections, select]);

  React.useEffect(() => {
    if (!projectId || !currentId || !isOpenHere) return;
    const remembered = readRemembered();
    if (remembered[projectId] !== currentId) writeStored(STORAGE_KEY, { ...remembered, [projectId]: currentId });
  }, [currentId, isOpenHere, projectId]);
  return null;
};
