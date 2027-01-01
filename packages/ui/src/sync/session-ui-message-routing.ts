import { getPiSessionStore } from '@/apps/pi-session-store';
import { PiSendUnconfirmedError } from '@/lib/pi/client';
import { isPiThinkingLevel } from '@/lib/pi/thinking';
import { sanitizeFilename } from '@/lib/pi/attachments';
import { getRuntimeKey } from '@/lib/runtime-switch';
import type { SendMessageOptions, SendModel } from './session-ui-types';

const residentSession = (sessionId: string) => getPiSessionStore().getState().reducer.bySession.get(sessionId);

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
  const hasSelectedModel = Boolean(model.providerID && model.modelID);
  let modelChanged = false;
  if (sessionId && hasSelectedModel) {
    const current = residentSession(sessionId)?.model;
    if (current?.providerId !== model.providerID || current.modelId !== model.modelID) {
      await sessionStore.setModel(sessionId, model.providerID, model.modelID);
      assertRuntime();
      modelChanged = true;
    }
  }
  if (sessionId && hasSelectedModel && isPiThinkingLevel(model.variant)
    && (modelChanged || residentSession(sessionId)?.thinking !== model.variant)) {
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
        knownEmptyTranscript,
        operationId: options.operationId,
        streamEpoch: options.streamEpoch,
        directory: directory ?? undefined,
        runtimeKey,
      },
    );
  } catch (error) {
    // An unconfirmed send may have arrived, and then the server needs the
    // uploads. They also stay after a server switch: this host has others.
    if (!(error instanceof PiSendUnconfirmedError) && runtimeKey === getRuntimeKey()) {
      await Promise.all(refreshedIds.map((id) => sessionStore.deleteUpload(id).catch(() => undefined)));
    }
    throw error;
  }
}
