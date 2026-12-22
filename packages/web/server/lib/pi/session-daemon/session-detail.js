// What a client is told about one session: the detail it opens, the snapshot
// its event stream starts with, and a transcript read without a runtime.
import { readFile } from 'node:fs/promises';
import { parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';

import { SessionDaemonProtocolError } from './ipc-protocol.js';
import { modelRefOf } from './session-transcript.js';

/** The last compaction in the session's file, for a session that ran none in this daemon. */
const savedCompactionOf = (session) => {
  const entry = session.sessionManager.getBranch().findLast(({ type }) => type === 'compaction');
  if (!entry) return undefined;
  const { tokensBefore } = entry;
  return { phase: 'completed', completedAt: Date.parse(entry.timestamp), ...(tokensBefore >= 0 ? { tokensBefore } : {}) };
};

export const createSessionDetail = ({
  residency,
  directories,
  activity,
  stream,
  transcript,
  extensions,
  pendingInput,
  userBash,
  findStored,
}) => {
  /**
   * The state a detail and a snapshot share. It has to be all of it: a client
   * that comes back after the replay window has only this to rebuild its
   * panels and open questions from. An empty list says there are none.
   */
  const liveStateOf = (sessionId, session) => {
    const extension = extensions.getSnapshotState(sessionId);
    return {
      isStreaming: session?.isStreaming === true,
      ...activity.describe(sessionId, session),
      compaction: session && (activity.of(sessionId).compaction ?? savedCompactionOf(session)),
      extensionStatuses: extension.statuses,
      extensionControls: extension.controls ?? [],
      extensionPanels: extension.panels ?? [],
      extensionWidgets: extension.widgets,
      extensionDialogs: extension.dialogs,
      extensionTitle: extension.title,
      extensionWorking: extension.working,
      extensionDraftTracked: extension.draftTracked,
      extensionSurfaces: extension.surfaces,
      inputState: { pending: pendingInput.summaryFor(sessionId) },
      bashExecutions: userBash.snapshot(sessionId) ?? [],
    };
  };

  const describe = (runtime, page) => {
    const { session, cwd: directory } = runtime;
    const createdAt = Date.parse(session.sessionManager.getHeader()?.timestamp);
    if (!Number.isFinite(createdAt)) throw new SessionDaemonProtocolError('INVALID_SESSION', 'Pi returned an invalid active session.');
    const { page: messages, messageCount, lastAssistant } = transcript.read(runtime, page);
    // What the next prompt runs on. The last reply can name a model the
    // session has left since, so it only fills a gap.
    const model = modelRefOf(session.model) ?? lastAssistant?.model;
    const thinking = session.thinkingLevel || lastAssistant?.thinkingLevel;
    return {
      session: {
        id: session.sessionId,
        directory,
        createdAt,
        updatedAt: createdAt,
        ...(session.sessionName ? { title: session.sessionName } : {}),
        ...(model ? { model } : {}),
        ...(thinking ? { thinking } : {}),
        extensionModelSequence: activity.of(session.sessionId).extensionModelSequence,
        messageCount,
      },
      ...messages,
      lastSequence: stream.sequence,
      ...liveStateOf(session.sessionId, session),
    };
  };

  return {
    describe,

    /**
     * Open a session and describe it. Pi starts one by running its extensions'
     * `session_start`, which may ask the user something, and the question
     * reaches a client only with this answer. So when the session asks first,
     * this describes it as it is and lets the start go on (#332).
     */
    async open(sessionId, directory, page) {
      const opened = residency.open(sessionId, directory);
      const question = pendingInput.nextHostedRequest(sessionId);
      try {
        await Promise.race([opened, question.asked]);
      } finally {
        question.cancel();
      }
      const starting = residency.startingSession(sessionId);
      if (!starting) return describe(await opened, page);
      // This request no longer keeps the session once it is answered. If the
      // start fails, whoever opens the session next is told.
      opened.then(() => residency.idle.touch(sessionId), () => {});
      return describe(starting, page);
    },

    /**
     * Read a transcript from its file alone, for a session whose sandbox does
     * not work (#242): no runtime, no extension code, no lease, nothing
     * written, and nothing said about live state.
     */
    async readStored(sessionId, requestedDirectory, page) {
      const { path, directory } = await findStored(sessionId, requestedDirectory, { readOnly: true });
      const entries = parseSessionEntries(await readFile(path, 'utf8'));
      const sessionManager = SessionManager.inMemory(directory, undefined, entries);
      const createdAt = Date.parse(entries[0]?.timestamp);
      if (entries[0]?.type !== 'session' || entries[0].id !== sessionId || !Number.isFinite(createdAt)) {
        throw new SessionDaemonProtocolError('INVALID_SESSION', 'The Pi session does not exist.');
      }
      const title = sessionManager.getSessionName();
      const { page: messages, messageCount, lastAssistant } = transcript.read(
        { cwd: directory, session: { sessionId, sessionManager, isStreaming: false } },
        page,
      );
      return {
        session: {
          id: sessionId,
          directory,
          createdAt,
          updatedAt: createdAt,
          ...(title ? { title } : {}),
          ...(lastAssistant ? { model: lastAssistant.model } : {}),
          ...(lastAssistant?.thinkingLevel ? { thinking: lastAssistant.thinkingLevel } : {}),
          messageCount,
        },
        hasMoreBefore: false,
        ...messages,
        lastSequence: -1,
        isStreaming: false,
        lifecycle: 'idle',
        readOnly: true,
        serverNow: Date.now(),
      };
    },

    /**
     * Send a client the state it starts from. `resync` says it replaces what
     * the client has, since the events it missed cannot be replayed.
     */
    sendSnapshot(socket, requestedSessionId, { resync }) {
      const runtime = requestedSessionId ? residency.find(requestedSessionId) : residency.active;
      const session = runtime?.session;
      const sessionId = session?.sessionId ?? residency.currentSessionId;
      if (requestedSessionId && requestedSessionId !== sessionId) return;
      const model = modelRefOf(session?.model);
      const reply = session && transcript.lastReply(session);
      const lastSequence = stream.nextSequence();
      stream.sendTo(socket, 'session.snapshot', {
        sessionId,
        directory: runtime?.cwd ?? directories.defaultDirectory(),
        ...(resync ? { resync } : {}),
        ...liveStateOf(sessionId, session),
        queue: {
          steering: session?.getSteeringMessages().length ?? 0,
          followUp: session?.getFollowUpMessages().length ?? 0,
        },
        ...(model ? { model } : {}),
        ...(session?.thinkingLevel ? { thinking: session.thinkingLevel } : {}),
        extensionModelSequence: activity.of(sessionId).extensionModelSequence,
        lastText: reply?.text,
        lastThinking: reply?.thinking,
        lastSequence,
      });
    },
  };
};
