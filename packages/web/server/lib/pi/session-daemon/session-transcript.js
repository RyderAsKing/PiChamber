// A session's messages as clients read them: the current branch of its entries,
// with the running turn on top, a page at a time.
import { collapseCardEntries } from '../extension-card.js';
import { isPiThinkingLevel } from '../thinking-levels.js';
import { projectUsage } from '../usage.js';
import {
  attachmentNoteNames,
  redactAttachmentPaths,
  redactAttachmentValues,
  textFromContent,
  withoutAttachmentNotes,
} from './attachments.js';
import { isDisplayedExtensionEntryType, isRetiredExtensionEntry } from './extension-bridge.js';
import {
  invalidArgument,
  SESSION_DAEMON_DEFAULT_MESSAGE_PAGE_LIMIT,
  SESSION_DAEMON_MAX_MESSAGE_PAGE_LIMIT,
  SESSION_DAEMON_MESSAGE_PAGE_TARGET_BYTES,
} from './ipc-protocol.js';
import { projectToolResult } from './tool-presentation.js';
import { projectBashExecutionEntry } from './user-bash.js';

/** A Pi model (`{ provider, id }`) as clients name one. */
export const modelRefOf = (model) => (model?.provider && model.id ? { providerId: model.provider, modelId: model.id } : null);

export const thinkingFromContent = (content) => redactAttachmentPaths(content
  .filter((part) => part?.type === 'thinking')
  .map((part) => part.thinking)
  .join(''));

export const assistantError = (message) => ({ code: 'ASSISTANT_ERROR', message: redactAttachmentPaths(message) });

/** Why a reply is not whole: it failed, or somebody stopped it. */
export const replyError = ({ stopReason, errorMessage }) => {
  if (stopReason === 'aborted') return { error: { code: 'TURN_STOPPED' } };
  return errorMessage ? { error: assistantError(errorMessage) } : {};
};

/**
 * What an extension entry shows: a card (`pichamber.*`) or a displayed custom
 * message. Everything else an extension saves is its own state, which Pi never
 * displays either.
 */
const projectExtensionEntry = (entry) => {
  if (entry.type === 'custom') {
    if (!isDisplayedExtensionEntryType(entry.customType) || isRetiredExtensionEntry(entry)) return undefined;
    return { customType: entry.customType, ...(entry.data !== undefined ? { data: redactAttachmentValues(entry.data) } : {}) };
  }
  if (!entry.customType || entry.display === false) return undefined;
  return {
    customType: entry.customType,
    text: redactAttachmentPaths(textFromContent(entry.content)),
    ...(entry.details !== undefined ? { details: redactAttachmentValues(entry.details) } : {}),
  };
};

/** A user message's text and its files: inline images, and those the model got as a note. */
const projectUserMessage = ({ id, message: { content } }) => {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content ?? [];
  const text = blocks.filter(({ type }) => type === 'text').map((part) => part.text).filter(Boolean).join('\n\n');
  const parts = blocks.flatMap((part, index) => {
    if (part.type !== 'image' || typeof part.data !== 'string') return [];
    const mime = part.mimeType || 'image/png';
    return [{ type: 'file', id: `${id}:image:${index}`, index, mime, url: `data:${mime};base64,${part.data}`, filename: 'image.png' }];
  });
  for (const filename of attachmentNoteNames(text)) {
    parts.push({ type: 'file', id: `${id}:attachment:${parts.length}`, index: parts.length, filename });
  }
  return { text: withoutAttachmentNotes(text), parts };
};

const isLiveRole = (role) => role === 'user' || role === 'assistant' || role === 'toolResult';

export const createSessionTranscript = ({ activity, tools, toolRenderer, messageRenderer }) => {
  /** The entries with the messages of the running turn that Pi has not saved yet. */
  const withLiveMessages = (session, entries) => {
    if (!session.isStreaming) return entries;
    const messages = [...session.messages ?? []];
    const streaming = session.state?.streamingMessage;
    if (streaming && messages.at(-1) !== streaming) messages.push(streaming);
    if (messages.length === 0) return entries;

    const keyOf = (role, timestamp) => `${role}:${timestamp}`;
    const saved = new Set(entries.filter(({ type, message }) => type === 'message' && message)
      .map(({ message, timestamp }) => keyOf(message.role, message.timestamp ?? Date.parse(timestamp))));
    const { reply, streamed } = activity.of(session.sessionId);
    const running = reply && messages.findLast(({ role }) => role === 'assistant');
    const live = messages.filter(({ role, timestamp }) => {
      if (!isLiveRole(role)) return false;
      const key = keyOf(role, timestamp);
      if (timestamp !== undefined && saved.has(key)) return false;
      saved.add(key);
      return true;
    });
    return [...entries, ...live.map((message, index) => ({
      type: 'message',
      id: reply && message.role === 'assistant' ? reply.id : `live-${session.sessionId}-${index}`,
      timestamp: new Date(message.timestamp || Date.now()).toISOString(),
      // The rest of the running reply still comes as deltas.
      message: message === running ? streamed.sentPart(message) : message,
    }))];
  };

  // The current branch, which is what the model sees, and not every entry: a
  // rewound session would look as if nothing had happened.
  const entriesOf = (session) => withLiveMessages(session, session.sessionManager.getBranch());

  /** A tool call as its part, and how to render it when its extension does. */
  const projectToolCall = (runtime, entry, part, index, result, isStreaming) => {
    const { session, cwd } = runtime;
    const isRunning = isStreaming && !result;
    const isInterrupted = !isStreaming && !result;
    const call = activity.of(session.sessionId).toolCalls.get(part.id);
    const timing = activity.completedToolTiming(session.sessionId, part.id);
    const partial = isRunning ? call?.partial : undefined;
    const isError = result?.isError === true || isInterrupted;
    const metadata = tools.metadataOf(runtime, result?.metadata ?? partial?.metadata, part.name, part.arguments);
    const output = result?.output ?? partial?.output;
    const error = result?.error ?? (isInterrupted ? 'Tool was interrupted before completion.' : undefined);
    const startedAt = call?.startedAt ?? timing?.startedAt;
    const endedAt = result?.endedAt ?? timing?.endedAt ?? (isInterrupted ? Date.parse(entry.timestamp) : undefined);
    const projected = {
      type: 'tool',
      id: `${entry.id}:tool:${part.id}`,
      index,
      toolCallId: part.id,
      name: part.name,
      input: redactAttachmentValues(part.arguments),
      state: isError ? 'error' : isRunning ? 'running' : 'completed',
      ...(output ? { output } : {}),
      ...(error ? { error } : {}),
      ...(isError ? { isError } : {}),
      ...(metadata ? { metadata } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(endedAt !== undefined ? { endedAt } : {}),
    };
    const render = () => {
      if (isRunning) return toolRenderer.getLiveRender(session.sessionId, part.id);
      const definition = result && toolRenderer.resolve(session, part.name);
      return definition && toolRenderer.renderSettled(definition, {
        toolCallId: part.id, args: part.arguments, cwd, result: result.message, isError: result.isError,
      });
    };
    return { projected, render };
  };

  // Extension renderers run extension code, so they run only for the messages
  // a page holds, and once for each.
  const renders = new WeakMap();
  const withRenders = (row) => {
    for (const { target, render } of renders.get(row) ?? []) {
      try {
        const rendered = render();
        if (rendered) target.render = rendered;
      } catch {}
    }
    renders.delete(row);
    return row;
  };

  const projectEntries = (runtime) => {
    const { session, cwd: directory } = runtime;
    const { sessionId, isStreaming } = session;
    const entries = entriesOf(session);
    const results = new Map(entries.filter(({ type, message }) => type === 'message' && message?.role === 'toolResult')
      .map(({ message, timestamp }) => [message.toolCallId, {
        ...projectToolResult(message, message.isError),
        isError: message.isError === true,
        endedAt: Date.parse(timestamp),
        message,
      }]));
    let parentId;
    // A card saved again under its id shows once, where it first appeared.
    return collapseCardEntries(entries).flatMap((entry) => {
      const { id, type, message } = entry;
      const identity = { id, sessionId, directory, createdAt: Date.parse(entry.timestamp) || 0 };
      if (type === 'custom' || type === 'custom_message') {
        const content = projectExtensionEntry(entry);
        if (!content) return [];
        const row = { message: { ...identity, role: 'extension', ...content }, parts: [] };
        if (type === 'custom_message') renders.set(row, [{ target: row.message, render: () => messageRenderer.renderEntry(session, entry) }]);
        return [row];
      }
      if (type !== 'message' || !message) return [];
      const bash = projectBashExecutionEntry(entry, { sessionId, directory, redact: redactAttachmentPaths });
      if (bash) return [bash];
      if (message.role === 'user') {
        parentId = id;
        const { text, parts } = projectUserMessage(entry);
        return [{ message: { ...identity, role: 'user', text }, parts }];
      }
      if (message.role !== 'assistant' || !Array.isArray(message.content)) return [];

      const pendingRenders = [];
      const parts = message.content.flatMap((part, index) => {
        if (part.type === 'text' || part.type === 'thinking') {
          return [{ type: part.type, id: `${id}:${part.type}:${index}`, index, text: redactAttachmentPaths(part[part.type]) }];
        }
        if (part.type !== 'toolCall') return [];
        const { projected, render } = projectToolCall(runtime, entry, part, index, results.get(part.id), isStreaming);
        pendingRenders.push({ target: projected, render });
        return [projected];
      });
      const usage = projectUsage(message.usage);
      const row = {
        message: {
          ...identity,
          role: 'assistant',
          text: redactAttachmentPaths(textFromContent(message.content)),
          thinking: thinkingFromContent(message.content),
          ...(parentId ? { parentId } : {}),
          model: { providerId: message.provider, modelId: message.model },
          ...(isPiThinkingLevel(message.thinkingLevel) ? { thinkingLevel: message.thinkingLevel } : {}),
          ...replyError(message),
          ...(usage ? { usage } : {}),
        },
        parts,
      };
      renders.set(row, pendingRenders);
      return [row];
    });
  };

  /** The rows before the cursor, or the last ones, as many as the limits allow. */
  const selectPage = (rows, { limit = SESSION_DAEMON_DEFAULT_MESSAGE_PAGE_LIMIT, before }) => {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > SESSION_DAEMON_MAX_MESSAGE_PAGE_LIMIT) {
      throw invalidArgument(`The message page limit must be between 1 and ${SESSION_DAEMON_MAX_MESSAGE_PAGE_LIMIT}.`);
    }
    const end = before === undefined ? rows.length : rows.findIndex(({ message }) => message.id === before);
    if (end < 0) throw invalidArgument('The message page cursor is stale.');
    let start = end;
    let bytes = 0;
    while (start > 0 && end - start < limit) {
      bytes += Buffer.byteLength(JSON.stringify(withRenders(rows[start - 1]))) + 1;
      if (start < end && bytes > SESSION_DAEMON_MESSAGE_PAGE_TARGET_BYTES) break;
      start -= 1;
    }
    const messages = rows.slice(start, end);
    // A page that starts inside a turn also carries the prompt of that turn.
    const { role, parentId } = messages[0]?.message ?? {};
    const promptIndex = role === 'assistant' && parentId ? rows.findIndex(({ message }) => message.id === parentId) : -1;
    if (promptIndex >= 0) messages.unshift(withRenders(rows[promptIndex]));
    const cursor = promptIndex >= 0 && promptIndex === start - 1 ? promptIndex : start;
    return { messages, ...(cursor > 0 ? { hasMoreBefore: true, beforeCursor: rows[cursor].message.id } : {}) };
  };

  return {
    /** A page of the session's messages, and what the whole transcript says about it. */
    read(runtime, page = {}) {
      const rows = projectEntries(runtime);
      return {
        page: selectPage(rows, page),
        messageCount: rows.length,
        lastAssistant: rows.findLast(({ message }) => message.role === 'assistant')?.message,
      };
    },
    /** The text and thinking of the last reply. */
    lastReply(session) {
      const content = entriesOf(session).findLast(({ message }) => message?.role === 'assistant')?.message.content;
      return content && { text: redactAttachmentPaths(textFromContent(content)), thinking: thinkingFromContent(content) };
    },
  };
};
