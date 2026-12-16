import React from 'react';

import { PiRequestError, piClient } from '@/lib/pi/client';
import { useSessionTitleGenerating } from '@/sync/sync-context';

/**
 * Why a title regeneration failed, so the caller can name the cause instead
 * of reporting one generic failure. `unconfigured` is the user's own missing
 * setting; `failed` is everything else the server reported.
 */
export type TitleGenerationFailure = 'unconfigured' | 'failed';

/**
 * A generation only fails as a whole. An unconfigured small model is the one
 * cause the user can fix here, so it is told apart; anything else is a
 * generation failure.
 */
const titleGenerationFailureCause = (error: unknown): TitleGenerationFailure => (
  error instanceof PiRequestError && error.code === 'SMALL_MODEL_UNCONFIGURED' ? 'unconfigured' : 'failed'
);

/**
 * Regenerate the current session's title from its newest user prompt, and
 * report whether a title is being written for this session right now.
 *
 * A generation is busy from two directions, and the button must throb for
 * both: this client's own request, which is known the instant it is sent, and
 * the daemon's own automatic generation on a new chat's first prompt, which
 * only the daemon knows about until it publishes `session.title`. The daemon
 * flag is what covers the automatic case, and it also covers a generation
 * started on another device.
 *
 * One generation per session at a time: the button is disabled while one runs,
 * and switching sessions drops this button's own in-flight request rather than
 * blocking the next session's. The title itself arrives through
 * `session.updated`, so this only reports whether a manual call failed.
 */
export const useRegenerateSessionTitle = (
  sessionId: string | null,
  directory?: string,
): { isRegenerating: boolean; regenerate: () => Promise<TitleGenerationFailure | null> } => {
  const daemonGenerating = useSessionTitleGenerating(sessionId ?? '');
  const [regeneratingSessionId, setRegeneratingSessionId] = React.useState<string | null>(null);
  const inFlightSessionId = React.useRef<string | null>(null);

  const regenerate = React.useCallback(async (): Promise<TitleGenerationFailure | null> => {
    if (!sessionId || inFlightSessionId.current === sessionId || daemonGenerating) return null;
    inFlightSessionId.current = sessionId;
    setRegeneratingSessionId(sessionId);
    try {
      await piClient.generateSessionTitle({ sessionId, ...(directory ? { directory } : {}) });
      return null;
    } catch (error) {
      return titleGenerationFailureCause(error);
    } finally {
      // Only this session's own completion may end its own in-flight state.
      if (inFlightSessionId.current === sessionId) inFlightSessionId.current = null;
      setRegeneratingSessionId((current) => (current === sessionId ? null : current));
    }
  }, [daemonGenerating, directory, sessionId]);

  const isRegenerating = sessionId !== null
    && (daemonGenerating || regeneratingSessionId === sessionId);
  return { isRegenerating, regenerate };
};