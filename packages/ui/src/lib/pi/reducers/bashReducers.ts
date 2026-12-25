import {
  PI_BASH_OUTPUT_MAX_CHARS,
  type PiBashExecution,
  type PiEventPayloads,
} from '../protocol';
import type { PiReducerSessionState } from './reducerTypes';
import { addExtensionRow } from './reducerHelpers';

/**
 * User shell commands (`!cmd`). A command lives in `session.bashExecutions`
 * from start until Pi records it, then becomes an ordinary `pichamber.bash`
 * extension message keyed by its session entry id. The list is small (one
 * running command per session plus recordings Pi defers until the agent turn
 * ends), so linear scans are fine; output deltas arrive at most every 100 ms.
 */

const withTail = (execution: PiBashExecution): PiBashExecution => (
  execution.output && execution.output.length > PI_BASH_OUTPUT_MAX_CHARS
    ? { ...execution, output: execution.output.slice(-PI_BASH_OUTPUT_MAX_CHARS) }
    : execution
);

const setExecutions = (session: PiReducerSessionState, executions: PiBashExecution[]): void => {
  session.bashExecutions = executions.length > 0 ? executions : undefined;
};

/** Take the server's list; an older server sends none, which keeps the current one. */
export const applyBashSnapshot = (session: PiReducerSessionState, executions?: PiBashExecution[]): void => {
  if (executions) setExecutions(session, executions.map(withTail));
};

/** `session.bash`: the full current view. Output already received live is
 *  kept when the phase update carries none (running updates). */
export const reduceBash = (session: PiReducerSessionState, bash: PiBashExecution): void => {
  const list = [...session.bashExecutions ?? []];
  const index = list.findIndex((execution) => execution.id === bash.id);
  const next = withTail({ ...bash, output: bash.output ?? list[index]?.output });
  if (index >= 0) list[index] = next;
  else list.push(next);
  session.bashExecutions = list;
};

/** `session.bash.output`: append a coalesced delta or replace on reset. */
export const reduceBashOutput = (
  session: PiReducerSessionState,
  payload: PiEventPayloads['session.bash.output'],
): void => {
  if (!session.bashExecutions?.some((execution) => execution.id === payload.id)) return;
  session.bashExecutions = session.bashExecutions.map((execution) => (
    execution.id !== payload.id ? execution : withTail({
      ...execution,
      output: payload.reset ? payload.output : `${execution.output ?? ''}${payload.delta}`,
    })
  ));
};

/** `session.bash.recorded`: the live execution becomes its transcript row. */
export const reduceBashRecorded = (
  session: PiReducerSessionState,
  { id, message }: PiEventPayloads['session.bash.recorded'],
): void => {
  if (session.bashExecutions) setExecutions(session, session.bashExecutions.filter((execution) => execution.id !== id));
  addExtensionRow(session, message);
};
