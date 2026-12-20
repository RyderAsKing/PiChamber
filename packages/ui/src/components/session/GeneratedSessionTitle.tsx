import React from 'react';

import { cn } from '@/lib/utils';
import { useSessionTitleGenerating } from '@/sync/sync-context';
import { titleSwapClassName, useGeneratedTitleSwap } from './useGeneratedTitleSwap';

/**
 * A session title as plain text that fades when a generated title replaces
 * the prompt title (see `useGeneratedTitleSwap`). For surfaces that draw the
 * title in their own element; the header and sidebar rows use the hook
 * directly because they also highlight or wrap the text.
 */
export const GeneratedSessionTitle: React.FC<{
  sessionId: string;
  title: string;
  className?: string;
}> = ({ sessionId, title, className }) => {
  const generating = useSessionTitleGenerating(sessionId);
  const shown = useGeneratedTitleSwap(sessionId, title, generating);
  return <span className={cn(className, titleSwapClassName(shown.hidden))}>{shown.text}</span>;
};
