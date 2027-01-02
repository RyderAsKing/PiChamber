import { getPiSessionStore } from '@/apps/pi-session-store';
import { PiRequestError, piClient } from '@/lib/pi/client';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { dismissDraftDialog } from '@/plugins/draftRuntime';
import { draftDialogDirectory } from '@/plugins/draftRuntimeState';

/** What a client sends for a blocking extension dialog. */
export type DialogAnswer = {
  cancelled?: boolean;
  confirmed?: boolean;
  value?: string;
  /** With a `choose` answer, when the dialog allows a note. */
  note?: string;
  values?: Record<string, string>;
};

/** The longest note a `choose` answer may carry; the server enforces the same cap. */
export const MAX_CHOICE_NOTE_CHARS = 2_000;

/** A `choose` answer: the choice id, and the note when it has text. */
export const choiceAnswer = (choiceId: string, note = ''): DialogAnswer => {
  const trimmed = note.trim().slice(0, MAX_CHOICE_NOTE_CHARS);
  return { value: choiceId, ...(trimmed ? { note: trimmed } : {}) };
};

/** The folder the session lives in, when this client knows it. */
const sessionDirectory = (sessionId: string): string | undefined => {
  const state = getPiSessionStore().getState();
  const directory = state.catalog.byId.get(sessionId)?.directory
    ?? state.reducer.bySession.get(sessionId)?.directory
    ?? draftDialogDirectory(sessionId);
  return directory && directory !== 'global' ? directory : undefined;
};

const dismissDialog = (sessionId: string, requestId: string) => {
  getPiSessionStore().dismissExtensionDialog(sessionId, requestId);
  dismissDraftDialog(sessionId, requestId);
};

/**
 * Answer a pending extension dialog and take it off the session's queue. A
 * dialog another device already answered counts as done; any other failure
 * throws and leaves the dialog in place.
 *
 * The session id and folder go with the answer: the server sends it to the
 * daemon running that session, which for a sandboxed project is not the
 * main one. Without them the answer reached the main daemon, which held no
 * such dialog, and the tool that asked waited forever.
 */
export const respondToExtensionDialog = async (
  sessionId: string,
  requestId: string,
  answer: DialogAnswer,
): Promise<void> => {
  const directory = sessionDirectory(sessionId);
  try {
    await piClient.respondToExtensionDialog(
      { requestId, sessionId, ...(directory ? { directory } : {}), ...answer },
      { runtimeKey: getRuntimeKey() },
    );
    dismissDialog(sessionId, requestId);
  } catch (error) {
    if (error instanceof PiRequestError && error.code === 'EXTENSION_DIALOG_NOT_PENDING') {
      dismissDialog(sessionId, requestId);
      return;
    }
    throw error;
  }
};
