// A session's tree of entries: reading it, and moving to another branch.
import { isId, invalidArgument, SessionDaemonProtocolError } from './ipc-protocol.js';

const MAX_LABEL_CHARS = 256;

const projectNode = ({ entry, label, labelTimestamp, children }) => ({
  entryId: entry.id,
  parentId: entry.parentId,
  ...(entry.type === 'session_info' && entry.name !== undefined ? { title: entry.name } : {}),
  ...(label ? { label: label.slice(0, MAX_LABEL_CHARS) } : {}),
  ...(labelTimestamp ? { labelTimestamp } : {}),
  updatedAt: Date.parse(entry.timestamp) || 0,
  children: children.map(projectNode),
});

export const createSessionTree = ({ residency, detail, aliases }) => ({
  async read(sessionId, directory) {
    const { session } = await residency.open(sessionId, directory);
    return { rootId: sessionId, nodes: session.sessionManager.getTree().map(projectNode) };
  },
  async navigate({ sessionId, messageId }, directory) {
    const runtime = await residency.open(sessionId, directory);
    const { session, cwd } = runtime;
    const { sessionManager } = session;
    if (!isId(messageId)) throw invalidArgument('The requested tree entry is invalid.');
    const targetEntryId = aliases.resolve({ cwd, sessionId, requestedId: messageId, sessionManager });
    const previousLeafId = sessionManager.getLeafId();
    const { cancelled, editorText } = await session.navigateTree(targetEntryId);
    if (cancelled) throw new SessionDaemonProtocolError('SESSION_TREE_NOT_FOUND', 'Pi cancelled tree navigation.');
    return {
      ...detail.describe(runtime),
      navigation: { targetEntryId, previousLeafId, newLeafId: sessionManager.getLeafId(), ...(editorText ? { editorText } : {}) },
    };
  },
});
