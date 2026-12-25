import type { PiThinkingLevel } from '@/lib/pi/types';

export type ComposerSelection = {
  providerId?: string;
  modelId?: string;
  thinking?: PiThinkingLevel;
};

const sameModel = (a: ComposerSelection, b: ComposerSelection) => a.providerId === b.providerId && a.modelId === b.modelId;

/** Whether what the open chat uses now takes the place of what the composer shows. */
export const replacesComposerSelection = ({ session, seen, composer, byExtension }: {
  session: ComposerSelection;
  /** What the chat used when the composer last looked. */
  seen: ComposerSelection | null;
  composer: ComposerSelection;
  /** An extension's command chose it since then, so it is newer than any unsent pick. */
  byExtension: boolean;
}): boolean => {
  const shown = sameModel(composer, session) && (session.thinking === undefined || composer.thinking === session.thinking);
  if (shown) return false;
  if (byExtension || !seen || !sameModel(seen, session)) return true;
  // The same model with another thinking level: news for the model in the
  // composer, but no reason to bring it back over a newer pick.
  return seen.thinking !== session.thinking && sameModel(composer, session);
};
