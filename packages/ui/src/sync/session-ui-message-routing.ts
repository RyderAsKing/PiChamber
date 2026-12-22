import { getPiSessionStore } from '@/apps/pi-session-store';
import { isPiThinkingLevel } from '@/lib/pi/thinking';
import { sanitizeFilename } from '@/lib/pi/attachments';
import { getRuntimeKey } from '@/lib/runtime-switch';
import type { SendMessageOptions, SendModel } from './session-ui-types';

const committedSelection = (sessionId: string) => {
  const state = getPiSessionStore().getState();
  const live = state.reducer.bySession.get(sessionId);
  const listed = state.sessions.find((item) => item.session.id === sessionId)?.session;
  return {
    model: live?.model ?? listed?.model,
    thinking: live?.thinking ?? listed?.thinking,
  };
};

/** Puts the chosen model and thinking level in place, uploads files that need it, then prompts. */
export async function routeMessage({ sessionId, directory, text, model, knownEmptyTranscript, options }: {
  sessionId: string;
  directory: string | null;
  text: string;
  model: SendModel;
  knownEmptyTranscript?: boolean;
  options: SendMessageOptions;
}): Promise<void> {
  const runtimeKey = options.target?.runtimeKey ?? getRuntimeKey();
  const assertRuntime = () => {
    if (runtimeKey !== getRuntimeKey()) throw new Error('Runtime changed before sending message.');
  };
  assertRuntime();
  const sessionStore = getPiSessionStore();
  // Pi resets thinking to the model default during setModel. The reducer may
  // still report the old level when the model request resolves, so a model
  // change always invalidates the cached thinking value for this send.
  let modelChanged = false;
  if (sessionId && model.providerID && model.modelID) {
    const current = committedSelection(sessionId).model;
    if (current?.providerId !== model.providerID || current.modelId !== model.modelID) {
      await sessionStore.setModel(sessionId, model.providerID, model.modelID);
      assertRuntime();
      modelChanged = true;
    }
  }
  if (sessionId && isPiThinkingLevel(model.variant)
    && (modelChanged || committedSelection(sessionId).thinking !== model.variant)) {
    await sessionStore.setThinking(sessionId, model.variant);
    assertRuntime();
  }

  const refreshedIds: string[] = [];
  try {
    const attachments = await Promise.all(
      // A file on the server is only a mention in the text.
      (options.attachments ?? [])
        .filter((file) => file.uploadState !== undefined || file.dataUrl.startsWith('data:'))
        .map(async (file) => {
          const state = file.uploadState;
          if (state?.status === 'preparing' || state?.status === 'uploading') {
            throw new Error('Attachments are still uploading.');
          }
          if (state?.status === 'failed') throw new Error('Retry or remove failed attachments.');
          if (state?.status === 'ready' && state.expiresAt > Date.now()) return { id: state.attachmentId };
          if (!file.dataUrl.startsWith('data:')) {
            throw new Error('Attachment data is unavailable. Remove the attachment and add it again.');
          }
          const blob = await (await fetch(file.dataUrl)).blob();
          assertRuntime();
          const { id } = await sessionStore.uploadFile(blob, {
            filename: sanitizeFilename(file.filename),
            mime: file.mimeType,
          });
          refreshedIds.push(id);
          return { id };
        })
    );
    assertRuntime();
    await sessionStore.prompt(
      sessionId,
      text,
      options.delivery ?? 'prompt',
      attachments.length > 0 ? attachments : undefined,
      {
        ...(knownEmptyTranscript ? { knownEmptyTranscript: true } : {}),
        ...(options.operationId ? { operationId: options.operationId } : {}),
        ...(options.streamEpoch ? { streamEpoch: options.streamEpoch } : {}),
        ...(directory ? { directory } : {}),
        runtimeKey,
      },
    );
  } catch (error) {
    // An unconfirmed send may have been accepted before the transport was
    // lost; the SDK may still own the refreshed uploads. Preserve them so
    // Check-status recovery can reconcile through the original receipt.
    // Matched by name (not instanceof) so partial `pi/client` mocks that
    // omit the error class cannot break this module's import graph.
    // Never delete an old runtime's uploads on a newly selected host.
    const unconfirmed = (error as { name?: unknown } | null)?.name === 'PiSendUnconfirmedError';
    if (!unconfirmed && runtimeKey === getRuntimeKey()) {
      await Promise.all(refreshedIds.map((id) => sessionStore.deleteUpload(id).catch(() => undefined)));
    }
    throw error;
  }
}
