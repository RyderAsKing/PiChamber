import { getRelativeFilePath } from '@/lib/path-utils';
import { isFileEditTool, normalizeToolName } from '@/lib/chat/tools';
import { isRecord } from '@/lib/isRecord';
import type { PiReducerState } from '@/lib/pi/event-reducer';
import type { PiSessionEvent } from '@/lib/pi/protocol';
import { sessionEvents } from '@/lib/sessionEvents';

const READ_ONLY_TOOLS = new Set(['read', 'grep', 'find', 'ls']);

/** Asks for fresh Git state after a command or tool that may have changed files, on screen or not. */
export const announceFileChange = (event: PiSessionEvent, { bySession }: PiReducerState): void => {
  const { directory } = event;
  if (event.name === 'session.bash' && event.payload.bash.phase !== 'running') sessionEvents.requestGitRefresh({ directory });
  if (event.name !== 'session.tool.end') return;
  // The end of a call does not repeat what it was called with.
  const input = event.payload.input ?? bySession.get(event.sessionId)?.parts.get(event.payload.partId)?.tool?.input;
  const name = normalizeToolName(event.payload.name);
  if (READ_ONLY_TOOLS.has(name)) return;
  const path = isFileEditTool(name) && isRecord(input) && typeof input.path === 'string' ? getRelativeFilePath(input.path, directory) : '';
  sessionEvents.requestGitRefresh({ directory, ...(path ? { paths: [path] } : {}) });
};
