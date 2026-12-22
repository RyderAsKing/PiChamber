import React from 'react';
import type { Message } from '@/lib/chat/types';
import { useConfigStore } from '@/stores/useConfigStore';
import { useSelectionStore } from '@/sync/selection-store';
import { getProviderModelDisplayName } from '@/lib/modelDisplay';
import type { TurnGroupingContext } from '../lib/turns/types';
import { getMessageInfoProp, getMessageModelRef, readNonEmptyString } from './chatMessageMetadata';

/** Keeps the last value while a message being streamed has none yet. */
function useStickyValue<T>(value: T | undefined): T | undefined {
  const last = React.useRef(value);
  React.useEffect(() => {
    if (value !== undefined) last.current = value;
  }, [value]);
  return value ?? last.current;
}

/** The model and thinking level a reply's footer names. Empty for the user's own messages. */
export function useChatMessageModelMetadata({
  message,
  previousMessage,
  isUser,
  sessionId,
  turnGroupingContext,
}: {
  message: { info: Message };
  previousMessage?: { info: Message };
  isUser: boolean;
  sessionId: string | undefined;
  turnGroupingContext?: TurnGroupingContext;
}) {
  const own = getMessageModelRef(message.info);
  const asked = !isUser && previousMessage?.info.role === 'user' ? previousMessage.info : null;
  const askedModel = getMessageModelRef(asked);
  const fallback = askedModel.providerId && askedModel.modelId
    ? askedModel
    : sessionId ? useSelectionStore.getState().getSessionModelSelection(sessionId) : null;
  const providerId = isUser ? undefined : own.providerId ?? fallback?.providerId;
  const modelId = isUser ? undefined : own.modelId ?? fallback?.modelId;
  const modelName = useConfigStore((state) => (modelId
    ? getProviderModelDisplayName(state.providers.find((provider) => provider.id === providerId), modelId) || undefined
    : undefined));

  return {
    providerId: useStickyValue(providerId),
    modelName: useStickyValue(modelName),
    variant: isUser ? undefined : readNonEmptyString(getMessageInfoProp(message.info, 'variant'))
      ?? turnGroupingContext?.userMessageVariant
      ?? readNonEmptyString(getMessageInfoProp(asked, 'variant')),
  };
}
