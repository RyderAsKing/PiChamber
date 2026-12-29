// What each session is doing now: its run, retry, compaction, tool calls,
// extension command, and accepted prompts. All of it comes from live events
// and requests, never from the session file.
import { createStreamedText } from './attachments.js';

// Tool timings are kept after a call ends, so a second client or a reload can
// still show how long it took. Bounded for the whole daemon.
const MAX_COMPLETED_TOOL_TIMINGS = 2048;

// Sessions whose `compact()` is already marked, so rebinding never wraps twice.
const trackedCompactions = new WeakSet();

/**
 * Mark a session's `compact()` as a manual compaction request while its promise
 * runs. Pi 1.9.0 awaits `abort()` before emitting `compaction_start`, so the
 * interrupted run can settle first; `settle` retains user-turn ownership while
 * that request is pending, and the marker clears on success, rejection, or
 * cancellation.
 */
export const trackSessionCompaction = (session, sessionId, activity) => {
  const compact = session?.compact;
  if (!session || typeof compact !== 'function' || trackedCompactions.has(session)) return;
  trackedCompactions.add(session);
  session.compact = function (...args) {
    const request = activity.beginCompactionRequest(sessionId);
    let result;
    try {
      result = compact.apply(this, args);
    } catch (error) {
      activity.endCompactionRequest(sessionId, request);
      throw error;
    }
    if (typeof result?.then !== 'function') {
      activity.endCompactionRequest(sessionId, request);
      return result;
    }
    return result.then(
      (value) => {
        activity.endCompactionRequest(sessionId, request);
        return value;
      },
      (error) => {
        activity.endCompactionRequest(sessionId, request);
        throw error;
      },
    );
  };
};

const newState = () => ({
  retry: undefined,
  compaction: undefined,
  /** Manual compaction requests in flight before `compaction_start`, each a token. */
  compactionRequests: new Set(),
  runStartedAt: undefined,
  /** The extension command running for a sent input, as `{ name }`. */
  command: undefined,
  /** The browser tab that sent the latest input: surfaces it opens use that tab's size. */
  inputClientId: undefined,
  /** Running tool calls by id: `{ name, startedAt, args, partial }`. */
  toolCalls: new Map(),
  /** The running reply, `{ id, startedAt }`, and how much of it was sent. */
  reply: undefined,
  streamed: createStreamedText(),
  userMessageId: undefined,
  assistantMessageId: undefined,
  sendGeneration: 0,
  settledSendGeneration: undefined,
  /** Sends whose user message has not started: `{ generation, files, delivery }`, oldest first. */
  userStarts: [],
  queue: undefined,
  shrunkQueue: undefined,
  /** Model and thinking changes clients asked for, so they are not credited to an extension. */
  clientModelChanges: 0,
  /** The sequence of the last model an extension chose, for a composer that missed it live. */
  extensionModelSequence: undefined,
  /** An extension called `ctx.shutdown()`: dispose at the next idle edge. */
  shutdownRequested: false,
  /** The folder moves to another daemon: dispose at the next idle edge. */
  releaseRequested: false,
});

export const createSessionActivity = ({ publish }) => {
  const states = new Map();
  const completedToolTimings = new Map();
  const toolKey = (sessionId, toolCallId) => `${sessionId}\u0000${toolCallId}`;

  /** The session's state, made on first use. */
  const of = (sessionId) => {
    let state = states.get(sessionId);
    if (!state) states.set(sessionId, state = newState());
    return state;
  };

  /**
   * The running extension command while nothing else runs. The session is busy
   * then, as in Pi's interactive mode, but steering has no turn to go to, so
   * clients queue instead.
   */
  const commandOnlyRun = (sessionId, session) => {
    const name = session?.isStreaming ? undefined : of(sessionId).command?.name;
    return name && `/${name}`;
  };

  const publishLifecycle = (sessionId, directory, fields) => {
    publish('session.lifecycle', { ...fields, serverNow: Date.now() }, sessionId, directory);
  };

  return {
    of,
    commandOnlyRun,

    /** What clients are told a session is doing. */
    describe(sessionId, session) {
      const { retry, runStartedAt } = of(sessionId);
      const command = retry ? undefined : commandOnlyRun(sessionId, session);
      return {
        lifecycle: retry ? 'retry' : session?.isStreaming || command ? 'busy' : 'idle',
        retry,
        command,
        runStartedAt,
        serverNow: Date.now(),
      };
    },

    /** What opened a `custom()` surface: the running tool, else the command. Pi does not say. */
    surfaceOrigin(sessionId) {
      const { toolCalls, command } = of(sessionId);
      return [...toolCalls.values()].findLast(({ name }) => name)?.name ?? (command && `/${command.name}`);
    },

    publishIdle(sessionId, directory) {
      const state = of(sessionId);
      state.settledSendGeneration = state.sendGeneration;
      state.runStartedAt = undefined;
      publishLifecycle(sessionId, directory, { state: 'idle' });
    },
    /** A run keeps its start from the first sign of work, for the clients' elapsed time. */
    publishRunning(sessionId, directory, fields) {
      const state = of(sessionId);
      state.runStartedAt ??= Date.now();
      publishLifecycle(sessionId, directory, { state: 'busy', ...fields, runStartedAt: state.runStartedAt });
    },
    isCompacting: (sessionId) => ['running', 'retrying'].includes(of(sessionId).compaction?.phase),
    /** Mark a manual compaction request before Pi emits `compaction_start`. */
    beginCompactionRequest(sessionId) {
      const request = Symbol('compaction-request');
      of(sessionId).compactionRequests.add(request);
      return request;
    },
    endCompactionRequest(sessionId, request) {
      states.get(sessionId)?.compactionRequests.delete(request);
    },
    isCompactionRequested: (sessionId) => of(sessionId).compactionRequests.size > 0,
    publishCompaction(sessionId, directory, compaction) {
      of(sessionId).compaction = compaction;
      publish('session.compaction', compaction, sessionId, directory);
    },

    trackToolCall(sessionId, toolCallId, change) {
      const { toolCalls } = of(sessionId);
      toolCalls.set(toolCallId, { ...toolCalls.get(toolCallId), ...change });
    },
    endToolCall(sessionId, toolCallId, endedAt) {
      const { toolCalls } = of(sessionId);
      const startedAt = toolCalls.get(toolCallId)?.startedAt;
      toolCalls.delete(toolCallId);
      if (startedAt === undefined) return;
      completedToolTimings.set(toolKey(sessionId, toolCallId), { startedAt, endedAt });
      if (completedToolTimings.size > MAX_COMPLETED_TOOL_TIMINGS) {
        completedToolTimings.delete(completedToolTimings.keys().next().value);
      }
    },
    completedToolTiming: (sessionId, toolCallId) => completedToolTimings.get(toolKey(sessionId, toolCallId)),

    /**
     * The send a starting user message belongs to, for its files. Pi drains
     * steering before follow-ups whatever order they were sent in, so the
     * queue that just shrank names the send; a prompt that was not queued
     * shrinks none and is the oldest.
     */
    takeUserStart(sessionId) {
      const state = of(sessionId);
      const next = state.userStarts.find(({ delivery }) => delivery === state.shrunkQueue) ?? state.userStarts[0];
      if (next) state.shrunkQueue = undefined;
      state.userStarts = state.userStarts.filter((start) => start !== next);
      return next;
    },
    removeUserStart(sessionId, generation) {
      const state = of(sessionId);
      state.userStarts = state.userStarts.filter((start) => start.generation !== generation);
    },
    noteQueue(sessionId, queue) {
      const state = of(sessionId);
      const steeringShrank = queue.steering < state.queue?.steering;
      const followUpShrank = queue.followUp < state.queue?.followUp;
      if (steeringShrank || followUpShrank) {
        state.shrunkQueue = steeringShrank && followUpShrank ? undefined : steeringShrank ? 'steer' : 'followUp';
      }
      state.queue = queue;
    },

    /** The runtime is gone but the session is not: it can be opened again. */
    unload(sessionId) {
      of(sessionId).compactionRequests.clear();
      Object.assign(of(sessionId), {
        compaction: undefined,
        clientModelChanges: 0,
        extensionModelSequence: undefined,
        shutdownRequested: false,
        releaseRequested: false,
      });
    },
    /** The session itself is gone. */
    forget(sessionId) {
      states.delete(sessionId);
      for (const key of completedToolTimings.keys()) if (key.startsWith(toolKey(sessionId, ''))) completedToolTimings.delete(key);
    },
    clear() {
      states.clear();
      completedToolTimings.clear();
    },
  };
};
