import { randomUUID } from 'node:crypto';

import { invalidArgument, SessionDaemonProtocolError } from './ipc-protocol.js';

/**
 * User shell commands (`!cmd` and `!!cmd`), run the way Pi's interactive and
 * RPC modes do: extensions may take over in `user_bash`, else Pi's
 * `executeBash` runs the command. Pi records a `bashExecution` message, once
 * the turn ends when the agent is working.
 *
 * Pi emits no event for that record, so this module watches
 * `sessionManager.appendMessage` for it. Live output is gathered, because
 * every event takes room in the bounded replay log.
 */

const USER_BASH_CUSTOM_TYPE = 'pichamber.bash';
const MAX_COMMAND_CHARS = 100_000;
/** Minimum spacing between live output events for one command. */
const OUTPUT_FLUSH_MS = 100;
/** Largest single output event; a larger backlog is replaced by its tail. */
const MAX_OUTPUT_EVENT_CHARS = 16 * 1024;
/** Output kept for snapshots, and carried by a transcript item (Pi keeps 50 KB). */
const MAX_OUTPUT_CHARS = 64 * 1024;

const APPEND_OBSERVER = Symbol('pichamber.userBashAppendObserver');

export const validateUserBashRequest = ({ command, excludeFromContext = false } = {}) => {
  const text = typeof command === 'string' ? command.trim() : '';
  if (!text || text.length > MAX_COMMAND_CHARS || typeof excludeFromContext !== 'boolean') throw invalidArgument('The shell command is invalid.');
  return { command: text, excludeFromContext };
};

/** How a command ended, as Pi reports and records it. */
const describeEnd = ({ exitCode, truncated, fullOutputPath }) => ({
  ...(Number.isSafeInteger(exitCode) ? { exitCode } : {}),
  ...(truncated ? { truncated: true } : {}),
  ...(fullOutputPath ? { fullOutputPath } : {}),
});

/** A stored `bashExecution` entry as a transcript item. Undefined for any other entry. */
export const projectBashExecutionEntry = (entry, { sessionId, directory, redact }) => {
  if (entry.type !== 'message' || entry.message.role !== 'bashExecution') return undefined;
  const { command, output, cancelled, excludeFromContext, ...end } = entry.message;
  return {
    message: {
      id: entry.id,
      sessionId,
      directory,
      role: 'extension',
      customType: USER_BASH_CUSTOM_TYPE,
      createdAt: Date.parse(entry.timestamp) || 0,
      details: {
        command: redact(command),
        output: redact((output ?? '').slice(-MAX_OUTPUT_CHARS)),
        ...describeEnd(end),
        ...(cancelled ? { cancelled: true } : {}),
        ...(excludeFromContext ? { excludeFromContext: true } : {}),
      },
    },
    parts: [],
  };
};

export function createUserBash({ publish, redact, onSettled }) {
  /** sessionId -> commands in start order: running, waiting to be recorded, or the last failure. */
  const executions = new Map();
  const listFor = (sessionId) => executions.get(sessionId) ?? [];

  const keep = (sessionId, wanted) => {
    const kept = listFor(sessionId).filter(wanted);
    if (kept.length > 0) executions.set(sessionId, kept);
    else executions.delete(sessionId);
  };

  const view = ({ id, command, phase, startedAt, completedAt, excludeFromContext, end, output, error }) => ({
    id,
    command: redact(command),
    phase,
    startedAt,
    ...(excludeFromContext ? { excludeFromContext: true } : {}),
    ...(completedAt === undefined ? {} : { completedAt }),
    ...end,
    ...(output ? { output: redact(output) } : {}),
    ...(error ? { error } : {}),
  });
  const publishState = (execution) => publish('session.bash', { bash: view(execution) }, execution.sessionId, execution.directory);

  const flushOutput = (execution) => {
    clearTimeout(execution.flushTimer);
    execution.flushTimer = undefined;
    const { id, unsent, output } = execution;
    if (!unsent) return;
    execution.unsent = '';
    const payload = unsent.length > MAX_OUTPUT_EVENT_CHARS
      ? { id, output: redact(output.slice(-MAX_OUTPUT_EVENT_CHARS)), reset: true }
      : { id, delta: redact(unsent) };
    publish('session.bash.output', payload, execution.sessionId, execution.directory);
  };

  const appendOutput = (execution, chunk) => {
    if (!chunk || execution.phase !== 'running') return;
    execution.output = (execution.output + chunk).slice(-MAX_OUTPUT_CHARS);
    // One character over the limit is enough to know that the tail goes out instead.
    execution.unsent = (execution.unsent + chunk).slice(0, MAX_OUTPUT_EVENT_CHARS + 1);
    execution.flushTimer ??= setTimeout(() => flushOutput(execution), OUTPUT_FLUSH_MS);
  };

  const end = (execution, outcome) => {
    flushOutput(execution);
    if (execution.recorded) return;
    Object.assign(execution, outcome, { completedAt: Date.now() });
    publishState(execution);
  };
  // Pi may record it later, when a turn ends.
  const finish = (execution, result) => end(execution, {
    phase: result.cancelled ? 'cancelled' : 'completed',
    output: (result.output ?? execution.output).slice(-MAX_OUTPUT_CHARS),
    end: describeEnd(result),
  });
  const fail = (execution, error) => end(execution, { phase: 'failed', error });

  const onRecorded = (sessionId, directory, entry) => {
    // Commands run one at a time, so records arrive in the order they started.
    const execution = listFor(sessionId).find(({ phase, command }) => phase !== 'failed' && command === entry.message.command);
    if (execution) {
      flushOutput(execution);
      execution.recorded = true;
      keep(sessionId, (candidate) => candidate !== execution);
    }
    const { message: { id, createdAt, customType, details } } = projectBashExecutionEntry(entry, { sessionId, directory, redact });
    publish('session.bash.recorded', { ...(execution ? { id: execution.id } : {}), message: { id, createdAt, customType, details } }, sessionId, directory);
  };

  const watchRecords = (sessionId, directory, manager) => {
    if (manager[APPEND_OBSERVER]) {
      Object.assign(manager[APPEND_OBSERVER], { sessionId, directory });
      return;
    }
    const target = { sessionId, directory };
    Object.defineProperty(manager, APPEND_OBSERVER, { value: target });
    const append = manager.appendMessage.bind(manager);
    manager.appendMessage = (message) => {
      const id = append(message);
      if (message.role === 'bashExecution') {
        try {
          onRecorded(target.sessionId, target.directory, manager.getEntry(id));
        } catch { /* Publishing never breaks Pi's transcript write. */ }
      }
      return id;
    };
  };

  const isActive = (sessionId) => listFor(sessionId).some(({ phase }) => phase === 'running');

  const run = async (execution, session) => {
    const { extensionRunner, sessionManager } = session;
    const { command, excludeFromContext, directory } = execution;
    let takenOver;
    try {
      takenOver = await extensionRunner?.emitUserBash({ type: 'user_bash', command, excludeFromContext, cwd: sessionManager.getCwd?.() ?? directory });
    } catch {
      // Pi's runner has reported it. As in Pi, the command does not run anyway.
      fail(execution, 'An extension failed while handling this command.');
      return;
    }
    if (takenOver?.result) {
      session.recordBashResult(command, takenOver.result, { excludeFromContext });
      finish(execution, takenOver.result);
      return;
    }
    const operations = takenOver?.operations;
    finish(execution, await session.executeBash(
      command,
      (chunk) => appendOutput(execution, chunk),
      { excludeFromContext, ...(operations ? { operations } : {}) },
    ));
  };

  const start = ({ sessionId, directory, session, command, excludeFromContext }) => {
    if (!session.executeBash) throw new SessionDaemonProtocolError('INVALID_SESSION', 'Pi returned an invalid active session.');
    if (isActive(sessionId) || session.isBashRunning) {
      throw new SessionDaemonProtocolError('SESSION_BUSY', 'A shell command is already running in this session.');
    }
    watchRecords(sessionId, directory, session.sessionManager);
    // A new command replaces the previous failure.
    keep(sessionId, ({ phase }) => phase !== 'failed');
    const execution = { id: randomUUID(), sessionId, directory, command, excludeFromContext, phase: 'running', startedAt: Date.now(), output: '', unsent: '' };
    executions.set(sessionId, [...listFor(sessionId), execution]);
    publishState(execution);
    void run(execution, session)
      .catch((error) => fail(execution, redact((error instanceof Error && error.message) || 'The shell command failed.')))
      .finally(() => onSettled(sessionId));
    return { id: execution.id };
  };

  return {
    start,
    abort: (session) => session.abortBash?.(),
    isActive,
    /** Live commands for snapshots and details. Undefined when there are none. */
    snapshot: (sessionId) => executions.get(sessionId)?.map(view),
    /** Forget the commands of a session that is no longer in memory. */
    clearSession: (sessionId) => {
      for (const { flushTimer } of listFor(sessionId)) clearTimeout(flushTimer);
      executions.delete(sessionId);
    },
  };
}
