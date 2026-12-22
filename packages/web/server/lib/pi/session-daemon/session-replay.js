/**
 * The events a reconnecting client can catch up on.
 *
 * Every event is sent live in full; this log keeps only the most recent ones,
 * in order and without a hole. When it is over a limit, whole events go,
 * oldest first. A client whose cursor is older than what is kept takes a
 * `session.snapshot` instead, and `sessions.open` for older messages.
 *
 * Snapshots use up sequence numbers without being kept, so gaps between the
 * numbers here are normal.
 */

export const MAX_REPLAY_EVENTS = 1_024;
// Bytes on the wire. That is thousands of small events, or about a hundred
// 64 KiB tool outputs, and stays below the 16 MiB limit of one IPC frame.
export const MAX_REPLAY_BYTES = 8 * 1024 * 1024;

export function createSessionReplayLog({ maxEvents = MAX_REPLAY_EVENTS, maxBytes = MAX_REPLAY_BYTES } = {}) {
  const entries = [];
  let retainedBytes = 0;

  return {
    get size() { return entries.length; },
    get retainedBytes() { return retainedBytes; },
    get oldestSequence() { return entries[0]?.sequence; },
    get newestSequence() { return entries.at(-1)?.sequence; },

    append(sequence, sessionId, line) {
      const bytes = Buffer.byteLength(line);
      if (bytes > maxBytes) {
        // Keeping the events before one that is too large would hide the hole
        // it leaves, so a client that missed it must not be able to replay.
        entries.length = 0;
        retainedBytes = 0;
        return { retained: false, oversized: true };
      }
      entries.push({ sequence, sessionId, line, bytes });
      retainedBytes += bytes;
      while (entries.length > maxEvents || retainedBytes > maxBytes) retainedBytes -= entries.shift().bytes;
      return { retained: true };
    },

    /** Whether nothing after the cursor is missing. A cursor ahead of the stream belongs to another one. */
    canReplay: (cursor, latestSequence) => Number.isSafeInteger(cursor) && cursor >= 0 && cursor <= latestSequence
      && entries.length > 0 && cursor >= entries[0].sequence - 1,

    * linesAfter(cursor, sessionId) {
      for (const entry of entries) {
        if (entry.sequence > cursor && (!sessionId || entry.sessionId === sessionId)) yield entry.line;
      }
    },
  };
}
