import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { toast } from '@/components/ui';
import { cn } from '@/lib/utils';

import { useRegenerateSessionTitle, type TitleGenerationFailure } from './useRegenerateSessionTitle';

const TITLE_REGENERATE_FAILURE_MESSAGES: Record<TitleGenerationFailure, string> = {
  unconfigured: 'Choose a small model to generate titles',
  failed: 'Could not generate a title',
};

export interface RegenerateSessionTitleButtonProps {
  sessionId: string;
  /** The session's own folder, so the server reads its transcript. */
  directory?: string;
}

/**
 * Rewrites the open session's title from its newest user prompt. It sits
 * beside the title next to rename: the title is the user's to name, and this
 * is one more way to do it. It overwrites the current title, because asking
 * for it is the decision.
 *
 * It throbs for any title being written for the session, not only for a click
 * here: a new chat's first prompt generates one on its own when the setting is
 * on, and that run is announced by the daemon rather than by this button.
 */
export const RegenerateSessionTitleButton: React.FC<RegenerateSessionTitleButtonProps> = ({
  sessionId,
  directory,
}) => {
  const { isRegenerating, regenerate } = useRegenerateSessionTitle(sessionId, directory);

  const label = isRegenerating ? 'Regenerating title' : 'Regenerate title';

  return (
    <button
      type="button"
      onClick={() => {
        void regenerate().then((failure) => {
          if (failure) toast.error(TITLE_REGENERATE_FAILURE_MESSAGES[failure]);
        });
      }}
      disabled={isRegenerating}
      aria-label={label}
      title={label}
      className="shrink-0 text-muted-foreground hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
    >
      <Icon
        name={isRegenerating ? 'loader-4' : 'refresh'}
        className={cn('size-4', isRegenerating && 'animate-spin')}
      />
    </button>
  );
};