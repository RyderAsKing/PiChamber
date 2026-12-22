import { invokeDesktop } from '@/lib/desktop';
import { getRuntimeBearerTokenSync } from '@/lib/runtime-auth';
import { getRuntimeApiBaseUrl } from '@/lib/runtime-switch';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';

const openWindow = (command: string, options: Record<string, unknown>) => {
  invokeDesktop(command, {
    ...options,
    apiBaseUrl: getRuntimeApiBaseUrl(),
    clientToken: getRuntimeBearerTokenSync(),
  }).catch((error) => console.warn(`[mini-chat] ${command} failed`, error));
};

/** Opens a session in a small desktop window of its own. */
export const openSessionMiniChat = (sessionId: string, directory: string) =>
  openWindow('desktop_open_session_mini_chat_window', { sessionId, directory });

/** Opens a new session in a small desktop window, in the current folder. */
export const openDraftMiniChat = () => {
  const project = useProjectsStore.getState().getActiveProject();
  openWindow('desktop_open_draft_mini_chat_window', {
    directory: useDirectoryStore.getState().currentDirectory || project?.path || '',
    projectId: project?.id ?? null,
  });
};
