/**
 * Lets clients keep using the id a message had while it streamed, after Pi
 * has stored that message under an entry id of its own.
 *
 * Deleted sessions are cleared at once. Abandoned ones are bounded here: now
 * and then, sessions without a new message for a day go, and the oldest ones
 * above a limit.
 */
const SESSION_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 512;
const PRUNE_EVERY_N_MESSAGES = 64;

const keyOf = ({ cwd, sessionId }) => JSON.stringify([cwd, sessionId]);

export function createMessageEntryAliases() {
  // key -> { aliases: Map<live id, { message } | { entryId }>, touchedAt }, least recently touched first.
  const sessions = new Map();
  let untilPrune = PRUNE_EVERY_N_MESSAGES;

  const prune = () => {
    for (const [key, { touchedAt }] of sessions) {
      if (sessions.size <= MAX_SESSIONS && Date.now() - touchedAt <= SESSION_IDLE_TTL_MS) return;
      sessions.delete(key);
    }
  };

  /** The entry Pi stored a message as. Once known, the message itself is let go. */
  const entryIdOf = (alias, sessionManager) => {
    if (alias.message) {
      const entry = sessionManager?.getEntries().find(({ type, message }) => type === 'message' && message === alias.message);
      if (entry) {
        alias.entryId = entry.id;
        alias.message = undefined;
      }
    }
    return alias.entryId;
  };

  return {
    retain({ cwd, sessionId, syntheticMessageId, message }) {
      const key = keyOf({ cwd, sessionId });
      const aliases = sessions.get(key)?.aliases ?? new Map();
      aliases.set(syntheticMessageId, { message });
      sessions.delete(key);
      sessions.set(key, { aliases, touchedAt: Date.now() });
      untilPrune -= 1;
      if (untilPrune > 0) return;
      untilPrune = PRUNE_EVERY_N_MESSAGES;
      prune();
    },

    /** Pi may store another object than the one it streamed. It does so right after this event. */
    observeMessageEnd({ cwd, sessionId, syntheticMessageId, message, sessionManager }) {
      const alias = sessions.get(keyOf({ cwd, sessionId }))?.aliases.get(syntheticMessageId);
      if (!alias) return;
      alias.message = message;
      queueMicrotask(() => entryIdOf(alias, sessionManager));
    },

    /** `requestedId` can name a part of a message (`<message id>:<part>`). */
    resolve({ cwd, sessionId, requestedId, sessionManager }) {
      if (typeof requestedId !== 'string') return requestedId;
      const [messageId] = requestedId.split(':', 1);
      if (sessionManager?.getEntry(messageId)) return messageId;
      const alias = sessions.get(keyOf({ cwd, sessionId }))?.aliases.get(messageId);
      return (alias && entryIdOf(alias, sessionManager)) ?? messageId;
    },

    clearSession: (session) => { sessions.delete(keyOf(session)); },
    clear: () => sessions.clear(),
  };
}
