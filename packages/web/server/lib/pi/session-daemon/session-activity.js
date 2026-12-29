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
 * that request is pending, and the marker clears on success, rejection,
 * cancellation, a synchronous throw, or a non-promise result. Once settled,
 * `endCompactionRequest` releases the retained ownership if compaction ended
 * without a continuation run.
 */
export const trackSessionCompaction = (session, sessionId, activity) => {
  const compact = session?.compact;
  if (!session || typeof compact !== 'function' || trackedCompactions.has(session)) return;
  trackedCompactions.add(session);
  session.compact = function (...args) {
    const request = activity.beginCompactionRequest(sessionId);
    const end = () => activity.endCompactionRequest(sessionId, request, session);
    let result;
    try {
      result = compact.apply(this, args);
    } catch (error) {
      end();
      throw error;
    }
    if (typeof result?.then !== 'function') {
      end();
      return result;
    }
    return result.then(
      (value) => {
        end();
        return value;
      },
      (error) => {
        end();
        throw error;
      },
    );
  };
};

const newState = () => ({
  retry: undefined,
  compaction: undefined,
  /**
   * Manual compaction requests in flight before `compaction_start`, each
   * `{ owner }` with the user-message id it started under.
   */
  compactionRequests: new Set(),
  /** Bumped on unload so release tasks scheduled before it do nothing. */
  compactionReleaseEpoch: 0,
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

const activeCompactionPhase = (phase) => ['running', 'retrying'].includes(phase);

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
    isCompacting: (sessionId) => activeCompactionPhase(of(sessionId).compaction?.phase),
    /** Mark a manual compaction request before Pi emits `compaction_start`. */
    beginCompactionRequest(sessionId) {
      const state = of(sessionId);
      const request = { owner: state.userMessageId };
      state.compactionRequests.add(request);
      return request;
    },
    /**
     * Clear a manual compaction request and, once the caller's settlement
     * reaction had a chance to start a genuine continuation, release any user
     * ownership retained for it. Two microtask hops let a continuation started
     * synchronously from `await session.compact()` or its `.then()`/`.catch()`
     * set `session.isStreaming` before ownership is released; nothing here waits
     * on a timer, so a later independent run cannot inherit the owner.
     */
    endCompactionRequest(sessionId, request, session) {
      const state = states.get(sessionId);
      if (!state || !state.compactionRequests.delete(request)) return;
      const epoch = state.compactionReleaseEpoch;
      const current = () => states.get(sessionId) === state && state.compactionReleaseEpoch === epoch;
      queueMicrotask(() => {
        if (!current()) return;
        queueMicrotask(() => {
          if (!current() || request.owner === undefined || state.userMessageId !== request.owner) return;
          if (state.compactionRequests.size > 0 || activeCompactionPhase(state.compaction?.phase)) return;
          if (session?.isStreaming || session?.isCompacting) return;
          state.userMessageId = undefined;
        });
      });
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
      const state = of(sessionId);
      state.compactionRequests.clear();
      state.compactionReleaseEpoch += 1;
      Object.assign(state, {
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
