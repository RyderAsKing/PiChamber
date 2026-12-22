import type { ChatMessageEntry } from '../lib/turns/types';
import type { TurnWindowModel } from '../lib/turns/windowTurns';
import { isMobileSurfaceRuntime } from '@/lib/runtimeSurface';

export type TimelineIdentityToken = { key: string | null };

export type PendingScrollRequest = {
  identity: TimelineIdentityToken;
  kind: 'turn' | 'message';
  id: string;
  behavior: ScrollBehavior;
  turnId: string | null;
  resolve: (value: boolean) => void;
};

const TURN_MODEL_CACHE_MAX = 30;

const MOBILE_TURN_MODEL_CACHE_MAX = 4;
const MOBILE_TURN_MODEL_CACHE_MAX_MESSAGES = 30;
export const SCROLL_PIN_TIMEOUT_MS = 2500;

export const turnModelCache = new Map<string, { messages: ChatMessageEntry[]; model: TurnWindowModel }>();

const getTurnModelCacheMax = () => {
  if (isMobileSurfaceRuntime()) return MOBILE_TURN_MODEL_CACHE_MAX;
  return TURN_MODEL_CACHE_MAX;
};

const shouldCacheTurnModelMessages = (messages: ChatMessageEntry[]): boolean => {
  if (isMobileSurfaceRuntime()) return messages.length <= MOBILE_TURN_MODEL_CACHE_MAX_MESSAGES;
  return true;
};

export const rememberTurnModel = (key: string, value: { messages: ChatMessageEntry[]; model: TurnWindowModel }) => {
  turnModelCache.delete(key);
  if (!shouldCacheTurnModelMessages(value.messages)) {
    return;
  }
  const max = getTurnModelCacheMax();
  while (turnModelCache.size >= max) {
    const oldest = turnModelCache.keys().next().value;
    if (typeof oldest !== 'string') break;
    turnModelCache.delete(oldest);
  }
  turnModelCache.set(key, value);
};
