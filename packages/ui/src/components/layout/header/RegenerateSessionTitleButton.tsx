import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { toast } from '@/components/ui';
import { WorkingMark } from '@/components/ui/WorkingMark';

import { useRegenerateSessionTitle, type TitleGenerationFailure } from './useRegenerateSessionTitle';

const TITLE_REGENERATE_FAILURE_MESSAGES: Record<TitleGenerationFailure, string> = {
  unconfigured: 'Choose a model to generate titles',
  failed: 'Could not generate a title',
};

export interface RegenerateSessionTitleButtonProps {
  sessionId: string;
  /** The session's own folder, so the server reads its transcript. */
  directory?: string;
}

/**
 * Rewrites the open session's title from its first request and recent
 * conversation (the daemon decides how much). It sits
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
      className="flex shrink-0 items-center justify-center text-subtle-foreground hover:text-foreground disabled:pointer-events-none"
    >
      {/* Busy is the agent's working mark, never a spinner. */}
      {isRegenerating ? <WorkingMark size="sm" className="size-3.5" /> : <Icon name="refresh" className="size-3.5" />}
    </button>
  );
};