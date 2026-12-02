import type { PiReducerSessionState } from '@/lib/pi/reducers/reducerTypes';
import { isOwnSubagentCall } from './details';

/** The tool the Sub-agents plugin registers. Other extensions may register one by the same name. */
export const SUBAGENT_TOOL = 'subagent';

// The reducer replaces `toolsByCallId` whenever a tool call is added or the
// session is hydrated, and leaves it alone for text and tool updates. Keying
// on it means the parts are scanned once per new tool call, not per token;
// a call's details still change, so whose it is is read on every ask.
const subagentParts = new WeakMap<PiReducerSessionState['toolsByCallId'], string[]>();

/**
 * Whether the session's loaded messages hold a sub-agent call the plugin
 * made (stamped details, or its older shape). A call with no details yet
 * counts once its first update arrives.
 */
export const sessionHasSubagentCall = (session: PiReducerSessionState | undefined): boolean => {
  if (!session) return false;
  let ids = subagentParts.get(session.toolsByCallId);
  if (!ids) {
    ids = [];
    for (const [id, part] of session.parts) {
      if (part.type === 'tool' && part.tool?.name === SUBAGENT_TOOL) ids.push(id);
    }
    subagentParts.set(session.toolsByCallId, ids);
  }
  return ids.some((id) => isOwnSubagentCall(session.parts.get(id)?.tool?.metadata));
};
