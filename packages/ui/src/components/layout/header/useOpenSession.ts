import React from 'react';
import { useLastRequest } from '@/components/session/sidebar/hooks/useLastRequest';
import type { Session } from '@/lib/chat/types';
import { normalizePath } from '@/lib/pathNormalization';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSession } from '@/sync/sync-context';

const KEEP_MISSING_SESSION_MS = 2000;

/**
 * The open session's record. It can leave the list for a moment while lists
 * reload, so its last one is kept briefly instead of flashing the title.
 */
const useSteadySession = (sessionId: string | null): Session | null => {
  const session = useSession(sessionId) ?? null;
  const lastRef = React.useRef<Session | null>(null);
  const [, expire] = React.useReducer((count: number) => count + 1, 0);
  React.useEffect(() => {
    if (session) {
      lastRef.current = session;
      return;
    }
    if (!lastRef.current) return;
    const timer = window.setTimeout(() => {
      lastRef.current = null;
      expire();
    }, KEEP_MISSING_SESSION_MS);
    return () => window.clearTimeout(timer);
  }, [session, sessionId]);
  if (session) return session;
  return lastRef.current?.id === sessionId ? lastRef.current : null;
};

/** What the header is about: the open session or draft, its folder and its project. */
export const useOpenSession = () => {
  const isDraft = useSessionUIStore((state) => Boolean(state.newSessionDraft?.open));
  const draftDirectory = useSessionUIStore((state) => state.newSessionDraft?.directoryOverride);
  const sessionId = useSessionUIStore((state) => state.currentSessionId);
  const session = useSteadySession(sessionId);
  const project = useProjectsStore((state) => state.projects.find(({ id }) => id === state.activeProjectId) ?? null);

  const directory = normalizePath(isDraft ? draftDirectory : session?.directory) ?? '';
  const workingDirectory = directory || normalizePath(project?.path) || '';
  const projectId = project?.id;
  const projectPath = project?.path;
  const projectActions = React.useMemo(() => (
    projectId && projectPath && workingDirectory
      ? { projectRef: { id: projectId, path: projectPath }, directory: workingDirectory }
      : null
  ), [projectId, projectPath, workingDirectory]);

  return {
    isDraft,
    sessionId,
    session,
    project,
    /** The folder of the session or draft itself; empty until it has one. */
    directory,
    /** That folder, or the active project's. */
    workingDirectory,
    // Kept while the next session's folder is not known yet, so the project actions do not blink.
    projectActions: useLastRequest(projectActions),
  };
};
