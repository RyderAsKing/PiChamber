// Turns what Pi reports about a running session into the events clients get,
// and into the daemon's own record of it (session-activity.js).
import { cardEntryAnchor, cardEntryId } from '../extension-card.js';
import { projectUsage } from '../usage.js';
import { redactAttachmentPaths, redactAttachmentValues, textFromContent, withoutAttachmentNotes } from './attachments.js';
import { isDisplayedExtensionEntryType, isRetiredExtensionEntry } from './extension-bridge.js';
import { assistantError, modelRefOf, replyError, thinkingFromContent } from './session-transcript.js';
import { projectToolResult } from './tool-presentation.js';

const MIN_REPLY_MS = 100;
const DELTAS = {
  text_delta: { block: 'text', name: 'assistant.message.delta' },
  thinking_delta: { block: 'thinking', name: 'assistant.thinking.delta' },
};

/** Handles `(sessionId, event, directory)` for every event of every session. */
export const createPiSessionEvents = ({ stream, activity, residency, refresh, extensions, tools, toolRenderer, aliases, titles }) => {
  const { publish } = stream;

  const startMessage = ({ sessionId, directory, state }, { message }) => {
    if (message.role !== 'user' && message.role !== 'assistant') return;
    const messageId = `${message.role}-${sessionId}-${stream.sequence + 1}`;
    const startedAt = message.timestamp ?? Date.now();
    aliases.retain({ cwd: directory, sessionId, syntheticMessageId: messageId, message });
    if (message.role === 'user') {
      const files = activity.takeUserStart(sessionId)?.files ?? [];
      state.userMessageId = messageId;
      publish('assistant.message.start', {
        messageId,
        role: 'user',
        text: withoutAttachmentNotes(textFromContent(message.content)),
        ...(files.length > 0 ? {
          files: files.map((file, index) => ({ type: 'file', id: `${messageId}:file:${index}`, index, ...file })),
        } : {}),
        startedAt,
      }, sessionId, directory);
      return;
    }
    state.streamed.clear();
    state.reply = { id: messageId, startedAt };
    state.assistantMessageId = messageId;
    const model = modelRefOf({ provider: message.provider, id: message.model });
    publish('assistant.message.start', {
      messageId,
      role: 'assistant',
      parentId: state.userMessageId,
      startedAt,
      ...(model ? { model } : {}),
    }, sessionId, directory);
  };

  /** The reply an event belongs to: tools run after theirs has ended. */
  const replyIdOf = ({ sessionId, state }) => state.reply?.id ?? state.assistantMessageId ?? `assistant-${sessionId}`;

  const updateMessage = (target, { assistantMessageEvent: update, message }) => {
    const kind = DELTAS[update.type];
    const delta = kind && target.state.streamed.next(kind.block, update, message);
    if (!delta) return;
    const messageId = replyIdOf(target);
    const { contentIndex } = update;
    publish(kind.name, { messageId, partId: `${messageId}:${kind.block}:${contentIndex}`, contentIndex, delta }, target.sessionId, target.directory);
  };

  const endMessage = (target, { message }) => {
    const { sessionId, directory, state, runtime } = target;
    if (message.role === 'custom') {
      extensions.publishExtensionCustomMessage(sessionId, message, directory);
      return;
    }
    if (message.role !== 'user' && message.role !== 'assistant') return;
    aliases.observeMessageEnd({
      cwd: directory,
      sessionId,
      syntheticMessageId: message.role === 'user' ? state.userMessageId : replyIdOf(target),
      message,
      sessionManager: runtime?.session.sessionManager,
    });
    if (message.role === 'user') return;
    const { content } = message;
    const usage = projectUsage(message.usage);
    publish('assistant.message.end', {
      messageId: replyIdOf(target),
      text: redactAttachmentPaths(textFromContent(content)),
      thinking: thinkingFromContent(content),
      durationMs: Math.max(MIN_REPLY_MS, Date.now() - (state.reply?.startedAt ?? Date.now())),
      ...(content.some(({ type }) => type === 'toolCall') ? { continuing: true } : {}),
      ...replyError(message),
      ...(usage ? { usage } : {}),
    }, sessionId, directory);
    state.reply = undefined;
    state.streamed.clear();
  };

  /** A card, new or saved again, in which case it replaces the one shown first. */
  const appendEntry = ({ sessionId, directory, runtime }, { entry }) => {
    if (entry.type !== 'custom' || !isDisplayedExtensionEntryType(entry.customType) || isRetiredExtensionEntry(entry)) return;
    // Only a card with an id can have an earlier entry worth reading the branch for.
    const shown = cardEntryId(entry) !== undefined && runtime ? cardEntryAnchor(runtime.session.sessionManager.getBranch(), entry) : entry;
    publish('extension.entry', {
      id: shown.id,
      customType: entry.customType,
      ...(entry.data !== undefined ? { data: redactAttachmentValues(entry.data) } : {}),
      createdAt: Date.parse(shown.timestamp) || Date.now(),
    }, sessionId, directory);
  };

  // Every event of a tool call says all there is to know about it, so a client
  // that missed its start still shows it.
  const publishTool = (target, event) => {
    const { toolCallId, toolName, parentToolCallId, isError = false } = event;
    // A nested call shows inside its parent.
    if (parentToolCallId) return;
    const { sessionId, directory, state, runtime } = target;
    const phase = event.type.slice('tool_execution_'.length);
    const now = Date.now();
    if (phase === 'start') activity.trackToolCall(sessionId, toolCallId, { name: toolName, startedAt: now, args: event.args });
    const call = state.toolCalls.get(toolCallId);
    const args = event.args ?? call?.args;
    const result = phase === 'start' ? {} : projectToolResult(phase === 'end' ? event.result : event.partialResult, isError);
    if (phase === 'update' && (result.output || result.metadata)) activity.trackToolCall(sessionId, toolCallId, { partial: result });
    if (phase === 'end') activity.endToolCall(sessionId, toolCallId, now);

    const messageId = replyIdOf(target);
    const identity = {
      toolCallId,
      partId: `${messageId}:tool:${toolCallId}`,
      messageId,
      name: toolName,
      toolName,
      state: phase !== 'end' ? 'running' : isError ? 'error' : 'completed',
      startedAt: call?.startedAt,
    };
    const definition = toolRenderer.resolve(runtime?.session, toolName);
    const input = { sessionId, toolCallId, definition, args, cwd: directory };
    const render = definition && {
      start: () => toolRenderer.onStart(input),
      update: () => toolRenderer.onUpdate({
        ...input,
        partialResult: event.partialResult,
        publish: (late) => publish('session.tool.update', { ...identity, serverNow: Date.now(), render: late }, sessionId, directory),
      }),
      end: () => toolRenderer.onEnd({ ...input, result: event.result, isError }),
    }[phase]();
    publish(`session.tool.${phase}`, {
      ...identity,
      ...(phase === 'end' ? { isError, endedAt: now } : { input: redactAttachmentValues(event.args) }),
      ...result,
      metadata: runtime ? tools.metadataOf(runtime, result.metadata, toolName, args) : result.metadata,
      render,
      serverNow: now,
    }, sessionId, directory);
  };

  const startTurn = ({ sessionId, directory, state }) => {
    residency.idle.cancel(sessionId);
    state.retry = undefined;
    // A turn in a draft, from a control's command, makes it a session like any
    // other. The drafting client hears this once more marked as the draft's,
    // and every client from then on.
    if (residency.drafts.has(sessionId)) {
      activity.publishRunning(sessionId, directory);
      residency.drafts.delete(sessionId);
    }
    activity.publishRunning(sessionId, directory);
  };

  const endTurn = ({ sessionId, directory }, { messages, willRetry }) => {
    const last = messages?.at(-1);
    if (last?.role !== 'assistant') return;
    if (last.stopReason === 'aborted') {
      publish('session.interrupted', { reason: 'user-abort', streaming: false }, sessionId, directory);
    } else if (last.errorMessage && !willRetry) {
      publish('session.error', assistantError(last.errorMessage), sessionId, directory);
    }
  };

  /** Work ended, so what waited for the session to be idle can happen. */
  const applyWhenIdle = ({ sessionId, state, runtime }) => {
    // A session on its way out does not read its resources again.
    if (!residency.completeShutdown(sessionId)) {
      void refresh.applyReload(runtime).then(() => {
        if (!state.shutdownRequested) residency.idle.schedule(sessionId);
      });
    }
    void refresh.applyPending();
  };

  const settle = (target) => {
    const { sessionId, directory, state, runtime } = target;
    state.retry = undefined;
    state.runStartedAt = undefined;
    // A settle during compaction, or after a manual compaction request before
    // `compaction_start`, leaves the user turn to receive its continuation.
    if (!activity.isCompacting(sessionId) && !activity.isCompactionRequested(sessionId)) state.userMessageId = undefined;
    state.assistantMessageId = undefined;
    toolRenderer.clearSession(sessionId);
    // One whose end was missed must not name later surfaces.
    state.toolCalls.clear();
    // The command that started this turn goes on, and its end is what makes
    // the session idle (session-input.js).
    const command = activity.commandOnlyRun(sessionId, runtime?.session);
    if (command) {
      activity.publishRunning(sessionId, directory, { command });
      return;
    }
    activity.publishIdle(sessionId, directory);
    applyWhenIdle(target);
  };

  /** Change the compaction under way, if there is one. */
  const updateCompaction = ({ sessionId, directory, state }, change) => {
    if (activity.isCompacting(sessionId)) activity.publishCompaction(sessionId, directory, { ...state.compaction, ...change });
  };
  const retryOf = ({ attempt, delayMs, errorMessage }) => ({
    attempt,
    next: Date.now() + delayMs,
    message: redactAttachmentPaths(errorMessage),
  });
  const endCompaction = (target, { reason, aborted, result, willRetry = false, errorMessage }) => {
    const { sessionId, directory, state } = target;
    activity.publishCompaction(sessionId, directory, {
      phase: aborted ? 'aborted' : result ? 'completed' : 'failed',
      reason,
      startedAt: state.compaction?.startedAt,
      completedAt: Date.now(),
      tokensBefore: result?.tokensBefore,
      estimatedTokensAfter: result?.estimatedTokensAfter,
      willRetry,
      ...(errorMessage ? { message: redactAttachmentPaths(errorMessage) } : {}),
    });
    if (!willRetry) applyWhenIdle(target);
  };

  const handlers = {
    message_start: startMessage,
    message_update: updateMessage,
    message_end: endMessage,
    entry_appended: appendEntry,
    tool_execution_start: publishTool,
    tool_execution_update: publishTool,
    tool_execution_end: publishTool,
    queue_update({ sessionId, directory }, { steering, followUp }) {
      const queue = { steering: steering.length, followUp: followUp.length };
      activity.noteQueue(sessionId, queue);
      publish('session.queue', queue, sessionId, directory);
    },
    agent_start: startTurn,
    agent_end: endTurn,
    auto_retry_start({ sessionId, directory, state }, event) {
      state.retry = retryOf(event);
      activity.publishRunning(sessionId, directory, { state: 'retry', ...state.retry });
    },
    auto_retry_end({ state }) { state.retry = undefined; },
    agent_settled: settle,
    session_info_changed({ sessionId, directory }, event) {
      // Empty means the name was cleared; clients show the derived title again.
      const name = event.name?.trim() ?? '';
      titles.noteName(sessionId, name);
      titles.publishTitle(sessionId, name.slice(0, 256), directory);
    },
    model_select({ sessionId, directory, state }, { model, source }) {
      publish('session.model', { model: modelRefOf(model), ...(source === 'extension' ? { source } : {}) }, sessionId, directory);
      if (source === 'extension') state.extensionModelSequence = stream.sequence;
    },
    thinking_level_changed({ sessionId, directory }, { level }) {
      publish('session.thinking', { thinking: level }, sessionId, directory);
    },
    compaction_start({ sessionId, directory }, { reason }) {
      residency.idle.cancel(sessionId);
      activity.publishCompaction(sessionId, directory, { phase: 'running', reason, startedAt: Date.now() });
    },
    summarization_retry_scheduled(target, event) {
      updateCompaction(target, { phase: 'retrying', maxAttempts: event.maxAttempts, ...retryOf(event) });
    },
    summarization_retry_attempt_start(target, { source }) {
      if (source === 'compaction') updateCompaction(target, { phase: 'running' });
    },
    compaction_end: endCompaction,
  };

  return (sessionId, event, directory) => {
    handlers[event.type]?.({ sessionId, directory, state: activity.of(sessionId), runtime: residency.find(sessionId) }, event);
  };
};
