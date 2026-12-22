import { projectCustomDismiss, projectCustomFrame, projectCustomSurface } from './extension-protocol.js';
import { normalizeOpenRequestUrl } from './session-daemon/open-request.js';
import { normalizeExtensionPanelEvent } from './session-daemon/extension-panels.js';
import {
  asIs,
  boolean,
  clipped,
  entryId,
  entryType,
  flag,
  integer,
  isOptional,
  nonEmptyString,
  number,
  oneOf,
  pick,
  string,
  stringUpTo,
  wholeNumber,
} from './public-fields.js';
import {
  bashId,
  bashOutput,
  extensionKey,
  nonEmptyBashOutput,
  oneLine,
  projectActivity,
  projectBashExecution,
  projectBashRecord,
  projectCompactionInfo,
  projectComposerControl,
  projectError,
  projectExtensionDialog,
  projectFilePart,
  projectMessageRender,
  projectModelRef,
  projectPendingInputSummary,
  projectRetryInfo,
  projectRunningCommand,
  streamEpochField,
  TOOL_RESULT_FIELDS,
  usage,
  workingText,
} from './public-projections.js';

// What the browser sees of a daemon's event frames.

const projectTool = (payload) => ({
  ...pick(payload, { toolCallId: asIs, partId: asIs, messageId: asIs, name: asIs, state: asIs, serverNow: number, ...TOOL_RESULT_FIELDS }),
});
const projectDelta = (payload) => pick(payload, { messageId: asIs, contentIndex: asIs, delta: asIs, partId: string });

/**
 * The public payload of each event, or null for an event that is malformed
 * and must not be sent. An event without an entry is never sent.
 */
const EVENT_PAYLOADS = new Map(Object.entries({
  'session.input': (payload) => {
    const pending = projectPendingInputSummary(payload.pending);
    return pending === undefined ? null : { pending, serverNow: number(payload.serverNow) };
  },
  'session.snapshot': (snapshot, frame) => ({
    snapshot: {
      sessionId: snapshot.sessionId,
      directory: snapshot.directory,
      ...projectActivity(snapshot, 'idle'),
      queue: { steering: integer(snapshot.queue?.steering) ?? 0, followUp: integer(snapshot.queue?.followUp) ?? 0 },
      ...pick(snapshot, {
        model: projectModelRef,
        thinking: string,
        extensionModelSequence: integer,
        lastText: string,
        lastThinking: string,
        resync: flag,
      }),
      lastSequence: integer(snapshot.lastSequence) ?? frame.sequence,
    },
  }),
  'session.lifecycle': (payload) => ({
    state: payload.state,
    ...(payload.state === 'retry' ? projectRetryInfo(payload) : {}),
    command: projectRunningCommand(payload.state, payload.command),
    ...pick(payload, { runStartedAt: wholeNumber, serverNow: wholeNumber }),
  }),
  'session.deleted': () => ({}),
  'session.updated': (payload) => {
    const title = stringUpTo(256)(string(payload.title)?.trim());
    return title ? { title } : null;
  },
  // Whether a title is being written from this session's prompt right now.
  'session.title': ({ generating }) => (typeof generating === 'boolean' ? { generating } : null),
  'session.tree.updated': () => ({}),
  'session.bash': (payload) => {
    const bash = projectBashExecution(payload.bash);
    return bash ? { bash } : null;
  },
  'session.bash.output': (payload) => {
    const id = bashId(payload.id);
    if (!id) return null;
    if (payload.reset === true) return typeof payload.output === 'string' ? { id, output: bashOutput(payload.output), reset: true } : null;
    const delta = nonEmptyBashOutput(payload.delta);
    return delta ? { id, delta } : null;
  },
  'session.bash.recorded': (payload) => {
    const message = projectBashRecord(payload.message);
    return message ? { id: bashId(payload.id), message } : null;
  },
  'assistant.message.start': (payload) => {
    const files = payload.role === 'user' && Array.isArray(payload.files)
      ? payload.files
        .filter((part) => part?.type === 'file' && typeof part.id === 'string' && Number.isSafeInteger(part.index))
        .slice(0, 32)
        .map(projectFilePart)
      : [];
    return {
      ...pick(payload, { messageId: asIs, role: asIs, startedAt: asIs, parentId: string, text: string, model: (model) => model || undefined }),
      files: files.length > 0 ? files : undefined,
    };
  },
  'assistant.message.delta': projectDelta,
  'assistant.thinking.delta': projectDelta,
  'assistant.message.end': (payload) => pick(payload, {
    messageId: asIs, text: string, thinking: string, durationMs: number, continuing: flag, error: projectError, usage,
  }),
  'session.queue': (payload) => pick(payload, { steering: asIs, followUp: asIs }),
  'session.model': (payload) => pick(payload, { model: asIs, source: oneOf('extension') }),
  'session.thinking': (payload) => pick(payload, { thinking: asIs }),
  'session.compaction': projectCompactionInfo,
  'session.error': (payload) => pick(payload, { code: asIs, message: string }),
  'session.interrupted': (payload) => ({ reason: payload.reason, streaming: payload.streaming === true }),
  'session.tool.start': projectTool,
  'session.tool.update': projectTool,
  'session.tool.end': projectTool,
  // An archive mark changed on the server; devices re-list the folder.
  'session.archive': ({ archived }) => (typeof archived === 'boolean' ? { archived } : null),
  // An Open request (lib/open-url). `serverNow` is stamped at delivery so
  // a device can tell a live request from a replayed one using only the
  // server's clock.
  'session.openUrl': ({ id, url, attributed, createdAt }) => {
    const normalizedUrl = normalizeOpenRequestUrl(url);
    if (!stringUpTo(128)(id) || !normalizedUrl || typeof attributed !== 'boolean' || !Number.isFinite(createdAt)) return null;
    return { id, url: normalizedUrl, attributed, createdAt, serverNow: Date.now() };
  },
  'extension.entry': (payload) => (entryId(payload.id) && entryType(payload.customType) && Number.isFinite(payload.createdAt)
    ? pick(payload, { id: string, customType: string, data: asIs, createdAt: number })
    : null),
  'extension.message': (payload) => (entryId(payload.id) && entryType(payload.customType) && typeof payload.text === 'string' && Number.isFinite(payload.createdAt)
    ? pick(payload, { id: string, customType: string, text: clipped(50_000), details: asIs, render: projectMessageRender, createdAt: number })
    : null),
  'extension.notify': (payload) => (nonEmptyString(payload.message)
    ? { message: payload.message.slice(0, 2000), level: oneOf('warning', 'error')(payload.level) ?? 'info' }
    : null),
  'extension.catalog': (payload) => {
    const changed = pick(payload, { providers: flag, resources: flag, commands: flag });
    return Object.keys(changed).length > 0 ? changed : null;
  },
  'extension.editor': (payload) => (string(payload.text)?.length <= 100_000
    ? { text: payload.text, mode: payload.mode === 'paste' ? 'paste' : 'set' }
    : null),
  'extension.editor.track': ({ enabled }) => (typeof enabled === 'boolean' ? { enabled } : null),
  'extension.title': (payload) => (isOptional('string', payload.title) ? { title: oneLine(payload.title, 256) || undefined } : null),
  'extension.status': (payload) => (extensionKey(payload.key) && isOptional('string', payload.text)
    ? { key: payload.key, text: clipped(1000)(payload.text) }
    : null),
  'extension.control': (payload) => {
    if (payload.removed === true) return stringUpTo(64)(payload.id) ? { id: payload.id, removed: true } : null;
    const control = projectComposerControl(payload.control);
    return control ? { control } : null;
  },
  'extension.panel': normalizeExtensionPanelEvent,
  'extension.widget': ({ key, lines, placement }) => {
    const validLines = lines === undefined || (Array.isArray(lines) && lines.length <= 100
      && lines.every((line) => typeof line === 'string' && line.length <= 2000));
    if (!extensionKey(key) || !validLines || ![undefined, 'aboveEditor', 'belowEditor'].includes(placement)) return null;
    return { key, lines, placement };
  },
  'extension.dialog': projectExtensionDialog,
  'extension.dialog.dismiss': ({ requestId, reason }) => (stringUpTo(512)(requestId)
    && ['answered', 'cancelled', 'timeout', 'aborted', 'session-closed', 'daemon-stopped'].includes(reason)
    ? { requestId, reason }
    : null),
  'extension.working': (payload) => (isOptional('string', payload.message) && isOptional('boolean', payload.visible)
    ? pick(payload, { message: workingText, visible: boolean })
    : null),
  'extension.custom': projectCustomSurface,
  'extension.custom.frame': projectCustomFrame,
  'extension.custom.dismiss': projectCustomDismiss,
  'extension.error': (payload) => (stringUpTo(512)(payload.source) && nonEmptyString(payload.message)
    ? pick(payload, { source: string, event: clipped(128), message: clipped(5000) })
    : null),
}));

export const projectEventFrame = (frame) => {
  if (frame?.kind !== 'event' || !Number.isSafeInteger(frame.sequence)
    || typeof frame.payload?.sessionId !== 'string' || typeof frame.payload.directory !== 'string') return null;
  // Older daemons published deletion as `lifecycle idle + deleted:true`.
  const name = frame.event === 'session.lifecycle' && frame.payload.deleted === true ? 'session.deleted' : frame.event;
  const payload = EVENT_PAYLOADS.get(name)?.(frame.payload, frame);
  if (!payload) return null;
  return {
    protocolVersion: 1,
    kind: 'event',
    name,
    sequence: frame.sequence,
    sessionId: frame.payload.sessionId,
    directory: frame.payload.directory,
    // The daemon's opaque stream-lifetime id. Passed through verbatim so clients
    // can detect a daemon restart (sequence space reset) and reject stale-epoch
    // events.
    streamEpoch: streamEpochField(frame.streamEpoch),
    // `draft` marks a draft session's events (a runtime warmed for a
    // new-session draft): clients keep them out of the session list.
    draft: flag(frame.draft),
    payload,
  };
};
