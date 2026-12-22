import React from 'react';

import { markSessionViewed } from '@/sync/notification-store';
import { useSessionUIStore } from '@/sync/session-ui-store';

const CHANNEL = 'pichamber:mini-chat-presence';
const REPEAT_MS = 5_000;

/** In a Mini Chat window: tells the app's other windows that its session is on screen. */
export const usePublishMiniChatPresence = (): void => {
  const sessionId = useSessionUIStore((state) => state.currentSessionId);
  React.useEffect(() => {
    if (!sessionId || typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel(CHANNEL);
    const publish = () => channel.postMessage({ sessionId });
    publish();
    const timer = setInterval(publish, REPEAT_MS);
    return () => {
      clearInterval(timer);
      channel.close();
    };
  }, [sessionId]);
};

/** In the main window: a session shown in a Mini Chat has been seen. */
export const useMiniChatPresence = (): void => {
  React.useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = (event: MessageEvent<{ sessionId: string }>) => markSessionViewed(event.data.sessionId);
    return () => channel.close();
  }, []);
};
