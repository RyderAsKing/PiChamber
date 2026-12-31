import React from 'react';

import { MiniChatLayout } from '@/components/mini-chat/MiniChatLayout';
import type { RuntimeAPIs } from '@/lib/api/types';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSessions } from '@/sync/sync-context';
import { showSession } from '@/sync/session-actions';
import { ConversationApp, type ConversationTarget } from './ConversationApp';
import { usePublishMiniChatPresence } from './miniChatPresence';

const UNAVAILABLE_AFTER_MS = 5_000;

/** What this window was opened for, from its address. */
const readTarget = (): ConversationTarget => {
  const params = new URLSearchParams(window.location.search);
  const read = (name: string) => params.get(name)?.trim() || null;
  return {
    mode: params.get('mode') === 'session' ? 'session' : 'draft',
    sessionId: read('sessionId'),
    directory: read('directory'),
    projectId: read('projectId'),
  };
};

/** Opens the target's session once it is listed. Says when it could not be found. */
const useOpenSession = ({ mode, sessionId, directory }: ConversationTarget): boolean => {
  const sessions = useSessions();
  const currentSessionId = useSessionUIStore((state) => state.currentSessionId);
  const isOpened = React.useRef(false);
  const [isUnavailable, setIsUnavailable] = React.useState(false);
  const listed = sessions.find((entry) => entry.id === sessionId);

  React.useEffect(() => {
    if (mode === 'session' && directory) useDirectoryStore.getState().setDirectory(directory);
  }, [directory, mode]);

  React.useEffect(() => {
    if (isOpened.current || mode !== 'session' || !sessionId) return;
    if (!currentSessionId && !listed) {
      void showSession(sessionId);
      return;
    }
    isOpened.current = true;
    if (!currentSessionId) useSessionUIStore.getState().setCurrentSession(sessionId, listed?.directory ?? directory);
  }, [currentSessionId, directory, listed, mode, sessionId]);

  const isMissing = mode === 'session' && !currentSessionId && !listed;
  React.useEffect(() => {
    if (!isMissing) return;
    const timer = setTimeout(() => setIsUnavailable(true), UNAVAILABLE_AFTER_MS);
    return () => {
      clearTimeout(timer);
      setIsUnavailable(false);
    };
  }, [isMissing]);
  return isUnavailable;
};

const MiniChatWindow: React.FC<{ target: ConversationTarget }> = ({ target }) => {
  const isUnavailable = useOpenSession(target);
  usePublishMiniChatPresence();
  return <MiniChatLayout mode={target.mode} unavailable={isUnavailable} />;
};

export function ElectronMiniChatApp({ apis }: { apis: RuntimeAPIs }) {
  const [target] = React.useState(readTarget);
  return <ConversationApp apis={apis} target={target}><MiniChatWindow target={target} /></ConversationApp>;
}
