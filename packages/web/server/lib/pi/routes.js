/**
 * Browser-visible Pi routes deliberately translate the authenticated server
 * boundary to private daemon requests. They never expose local daemon details.
 */

import { projectUsage } from './usage.js';
import { createPiArchiveStore } from './archive-store.js';
import { createPiAttachmentStore } from './attachment-store.js';
import {
  checkForUpdates,
  getCurrentVersion,
  getUpdateCapability,
  launchUpdateCommand,
  normalizeServerUpdateChannel,
} from '../package-manager.js';
import { listPiCustomThemes } from './custom-themes.js';
import { readUpdateJob } from '../update-job-store.js';
import { createPiSettingsStore } from './settings-store.js';
import { isPiThinkingLevel } from './thinking-levels.js';
import { createPiSessionFoldersStore } from './session-folders-store.js';
import { createPiSessionShelfStore } from './session-shelf-store.js';
import {
  isValidCustomInputItems,
  isValidNpmPackageName,
  projectCustomDismiss,
  projectCustomFrame,
  projectCustomSurface,
  projectCustomSurfaces,
  MAX_EXTENSION_CHOICE_ID_CHARS,
  MAX_EXTENSION_CHOICE_NOTE_CHARS,
  projectExtensionChooseFields,
  sanitizeExtensionFormFields,
} from './extension-protocol.js';
import { createPiUiSettingsStore } from './ui-settings-store.js';
import { createPiSnippetsStore } from './snippets-store.js';
import { isValidSendOperationId, isValidStreamEpoch } from './session-daemon/send-operation-registry.js';
import { ENGINE_HANDLER_COMMANDS, ENGINE_UNSUPPORTED_OPERATION, isValidEngineId } from './session-daemon/session-engines.js';
import { normalizeOpenRequestUrl } from './session-daemon/open-request.js';
import { createPiDaemonPool, MAIN_DAEMON_KEY, publicDaemonStreamId } from './session-daemon/daemon-pool.js';
import { decodePiEventCursor, subscribeMergedPiEvents } from './merged-event-stream.js';
import { registerPiSandboxRoutes } from './sandbox/sandbox-routes.js';
import { MAX_CONTROLS_PER_SESSION, parseComposerControl } from './session-daemon/extension-controls.js';
import { MAX_PANELS_PER_SESSION, normalizeExtensionPanel, normalizeExtensionPanelEvent } from './session-daemon/extension-panels.js';
import { EXTENSION_COMMAND_NAME_PATTERN, parseExtensionCommandName } from './extension-commands.js';
import {
  DEFAULT_EVENT_STREAM_MAX_BUFFERED_BYTES,
  createPiEventStreamRegistry,
  openPiEventStream,
} from './event-stream.js';

// The status each daemon error code answers with; any other code is 400.
const ERROR_CODES_BY_STATUS = {
  404: ['INVALID_SESSION', 'EXTENSION_DIALOG_NOT_PENDING', 'EXTENSION_SURFACE_NOT_OPEN'],
  409: [
    'SESSION_IN_USE', 'OPERATION_PAYLOAD_MISMATCH', 'STALE_STREAM_EPOCH', ENGINE_UNSUPPORTED_OPERATION,
    'CONTROL_UNAVAILABLE', 'COMMAND_UNAVAILABLE', 'PACKAGE_ALREADY_INSTALLED', 'PACKAGE_PINNED', 'SMALL_MODEL_UNCONFIGURED',
  ],
  410: ['OPERATION_EXPIRED', 'ATTACHMENT_MISSING'],
  413: ['ATTACHMENT_TOO_LARGE'],
  429: ['ATTACHMENT_LIMIT_REACHED'],
  502: [
    'MALFORMED_DAEMON_RESPONSE',
    'DAEMON_RESPONSE_TOO_LARGE',
    // npm or git failed for a package install or update, or is not on the server.
    'PACKAGE_INSTALL_FAILED',
    'PACKAGE_UPDATE_FAILED',
    'PACKAGE_COMMAND_MISSING',
  ],
  503: [
    'DAEMON_UNAVAILABLE',
    'SANDBOX_UNAVAILABLE',
    'DAEMON_AUTH_FAILED',
    'DAEMON_REQUEST_FAILED',
    'DAEMON_TIMEOUT',
    'DAEMON_START_TIMEOUT',
    'DAEMON_SPAWN_FAILED',
    'DAEMON_IDENTITY_MISMATCH',
    'DAEMON_STOP_FAILED',
    'DAEMON_PROTOCOL_MISMATCH',
    'DAEMON_ENDPOINT_UNVERIFIED',
    'DAEMON_ENDPOINT_UNREADABLE',
    // The configured small model could not be reached in time or at all.
    'SMALL_MODEL_TIMEOUT',
    'SMALL_MODEL_UNAVAILABLE',
    'DAEMON_CREDENTIAL_UNAVAILABLE',
    'DAEMON_LOCK_UNAVAILABLE',
    'DAEMON_LOCK_TIMEOUT',
    'DAEMON_OWNERSHIP_MISMATCH',
    'DAEMON_PROFILE_IN_USE',
    'SESSION_LEASE_UNAVAILABLE',
    'INVALID_DAEMON_ENDPOINT',
    'PROVIDER_UNAVAILABLE',
    'MALFORMED_SESSION_JSONL',
    'SESSION_JSONL_UNREADABLE',
    'ARCHIVE_METADATA_INVALID',
    'SESSION_SHELF_INVALID',
  ],
};
const STATUS_BY_ERROR_CODE = new Map(Object.entries(ERROR_CODES_BY_STATUS)
  .flatMap(([status, codes]) => codes.map((code) => [code, Number(status)])));
const REASON_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;

const writeDaemonError = (res, error) => {
  const code = string(error?.code) ?? 'DAEMON_REQUEST_FAILED';
  // A sandbox failure carries the launcher's stable reason code (for
  // example NO_LANDLOCK); never a path or raw launcher output.
  // A session refused while it finishes a turn before changing daemons says
  // so (`SESSION_SWITCHING`), since `SESSION_IN_USE` otherwise means another
  // PiChamber instance holds it.
  const reason = code === 'SANDBOX_UNAVAILABLE' || code === 'SESSION_IN_USE' ? matching(REASON_CODE_PATTERN)(error.reason) : undefined;
  res.status(STATUS_BY_ERROR_CODE.get(code) ?? 400).json({ error: { code, reason } });
};

const codedError = (code, extra) => Object.assign(new Error(code), { code, ...extra });
const protocolMismatch = () => codedError('DAEMON_PROTOCOL_MISMATCH');

/** Refuse a daemon answer that does not have the expected shape. */
const requireShape = (valid) => {
  if (!valid) throw protocolMismatch();
};

/** Refuse a request whose input is not valid. */
const requireInput = (valid) => {
  if (!valid) throw codedError('INVALID_ARGUMENT');
};

const requireDaemon = (runtime) => {
  if (!runtime) throw codedError('DAEMON_UNAVAILABLE');
  return runtime;
};

const isOptional = (type, value) => value === undefined || typeof value === type;
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// Field readers. Each returns the value that may cross the public boundary,
// or undefined, which JSON leaves out: a bad optional field is dropped
// instead of failing its message, row or event.
const asIs = (value) => value;
const string = (value) => (typeof value === 'string' ? value : undefined);
const nonEmptyString = (value) => (typeof value === 'string' && value.length > 0 ? value : undefined);
const stringUpTo = (max) => (value) => (nonEmptyString(value)?.length <= max ? value : undefined);
const clipped = (max) => (value) => string(value)?.slice(0, max);
const nonEmptyClipped = (max) => (value) => nonEmptyString(value)?.slice(0, max);
const matching = (pattern) => (value) => (typeof value === 'string' && pattern.test(value) ? value : undefined);
const number = (value) => (Number.isFinite(value) ? value : undefined);
const wholeNumber = (value) => (Number.isFinite(value) ? Math.floor(value) : undefined);
const amount = (value) => (Number.isFinite(value) && value >= 0 ? value : undefined);
const wholeAmount = (value) => wholeNumber(amount(value));
const integer = (value) => (Number.isSafeInteger(value) ? value : undefined);
const index = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : undefined);
const positiveInteger = (value) => (Number.isSafeInteger(value) && value > 0 ? value : undefined);
const boolean = (value) => (typeof value === 'boolean' ? value : undefined);
const flag = (value) => (value === true ? true : undefined);
const oneOf = (...values) => (value) => (values.includes(value) ? value : undefined);
const listOf = (project, max = Infinity) => (value) => (Array.isArray(value)
  ? value.map(project).filter((item) => item !== undefined && item !== null).slice(0, max)
  : undefined);

/** The named fields of `source`, each through its reader, without the undefined ones. */
const pick = (source, readers) => {
  const picked = {};
  for (const [field, read] of Object.entries(readers)) {
    const value = read(source?.[field]);
    if (value !== undefined) picked[field] = value;
  }
  return picked;
};

/** `pick`, refusing the daemon's answer when one of its fields is not usable. */
const pickAll = (source, readers) => {
  const picked = pick(source, readers);
  requireShape(Object.keys(picked).length === Object.keys(readers).length);
  return picked;
};

const projectModelRef = (value) => (typeof value?.providerId === 'string' && typeof value.modelId === 'string'
  ? { providerId: value.providerId, modelId: value.modelId }
  : undefined);
const projectError = (value) => (typeof value?.code === 'string' ? pick(value, { code: string, message: string }) : undefined);
const usage = (value) => projectUsage(value) ?? undefined;
const streamEpochField = stringUpTo(128);

const projectSession = (value) => ({
  ...pickAll(value, { id: nonEmptyString, directory: nonEmptyString, createdAt: number, updatedAt: number }),
  ...pick(value, {
    engine: (engine) => (isValidEngineId(engine) ? engine : undefined),
    title: string,
    parentId: (parentId) => (parentId === null ? null : string(parentId)),
    messageCount: index,
    model: projectModelRef,
    thinking: string,
    extensionModelSequence: integer,
    archived: flag,
    timeArchived: number,
  }),
});

// The extension command a busy session is running without an agent turn
// (`/name`). Clients queue new messages instead of steering while it runs.
const projectRunningCommand = (lifecycle, value) => (lifecycle === 'busy' ? matching(/^\/\S{1,127}$/)(value) : undefined);

const projectRetryInfo = (value) => (value && typeof value === 'object'
  ? pick(value, { attempt: positiveInteger, next: amount, message: string })
  : undefined);

const COMPACTION_PHASES = ['running', 'retrying', 'completed', 'failed', 'aborted'];
const projectCompactionInfo = (value) => (COMPACTION_PHASES.includes(value?.phase)
  ? pick(value, {
    phase: string,
    reason: oneOf('manual', 'threshold', 'overflow'),
    startedAt: wholeAmount,
    completedAt: wholeAmount,
    attempt: positiveInteger,
    maxAttempts: positiveInteger,
    next: wholeAmount,
    tokensBefore: wholeAmount,
    estimatedTokensAfter: wholeAmount,
    willRetry: boolean,
    message: string,
  })
  : undefined);

const SESSION_LIFECYCLES = ['idle', 'busy', 'retry', 'error', 'interrupted'];
/** What a session is doing now, shared by its details and its snapshots. */
const projectActivity = (value, fallbackLifecycle) => {
  const lifecycle = oneOf(...SESSION_LIFECYCLES)(value.lifecycle) ?? fallbackLifecycle;
  return {
    isStreaming: value.isStreaming === true,
    lifecycle,
    command: projectRunningCommand(lifecycle, value.command),
    retry: lifecycle === 'retry' ? projectRetryInfo(value.retry) : undefined,
    ...pick(value, {
      compaction: projectCompactionInfo,
      runStartedAt: wholeNumber,
      serverNow: wholeNumber,
      inputState: projectInputState,
      bashExecutions: projectBashExecutions,
    }),
    ...projectExtensionSnapshotState(value),
  };
};

// Resident-runtime lifecycle sampled by the daemon list. Optional: a
// malformed value is dropped (unknown) rather than failing the row or the
// directory.
const projectListLiveStatus = (value) => {
  if (!['idle', 'busy', 'retry'].includes(value?.lifecycle) || index(value.sequence) === undefined) return undefined;
  const { lifecycle, sequence } = value;
  return {
    lifecycle,
    sequence,
    retry: lifecycle === 'retry' ? projectRetryInfo(value.retry) : undefined,
    command: projectRunningCommand(lifecycle, value.command),
    runStartedAt: lifecycle === 'idle' ? undefined : amount(value.runStartedAt),
    serverNow: amount(value.serverNow),
  };
};

// Live state (`live`, `inputState`) another daemon samples for rows the
// list's own daemon lacks, merged by session id. Its sequences belong to
// that daemon's stream, so a merged row says which: `stream` (`main` for
// the main daemon) and that daemon's `streamEpoch`. Membership and every
// other field stay the owner's. `others` is a list of
// `{ stream, streamEpoch, items }`.
const mergeOtherDaemonsLiveState = (items, others) => {
  const byId = new Map();
  for (const { stream, streamEpoch, items: otherItems } of others) {
    for (const { session, live, inputState } of otherItems) {
      if ((live || inputState) && !byId.get(session.id)?.live) byId.set(session.id, { live, inputState, stream, streamEpoch });
    }
  }
  return items.map((item) => (item.live || item.inputState ? item : { ...item, ...byId.get(item.session.id) }));
};

const projectSessionList = (sessions) => {
  requireShape(Array.isArray(sessions));
  return sessions.map((item) => ({
    ...pickAll(item, { updatedAt: number }),
    session: projectSession(item.session),
    preview: string(item.preview),
    live: projectListLiveStatus(item.live),
    // List rows carry `{ pending, sequence }`; snapshots and details only `{ pending }`.
    inputState: index(item.inputState?.sequence) === undefined || !projectInputState(item.inputState)
      ? undefined
      : { ...projectInputState(item.inputState), sequence: item.inputState.sequence },
  }));
};

// Daemon-level pending input: whether a session is blocked waiting for the
// user. `null` means authoritatively nothing pending; `undefined` means
// unknown (older daemon) or malformed. Unknown kind strings normalize to
// 'input'; a zero count normalizes to null.
const projectPendingInputSummary = (value) => {
  if (value === null || value?.count === 0) return null;
  if (!positiveInteger(value?.count) || !Number.isFinite(value.since) || value.since <= 0) return undefined;
  return {
    count: Math.min(value.count, 99),
    kind: value.kind === 'approval' ? 'approval' : 'input',
    since: value.since,
  };
};

const projectInputState = (value) => {
  const pending = projectPendingInputSummary(value?.pending);
  return pending === undefined ? undefined : { pending };
};

const projectPendingInputList = (value) => {
  requireShape(Array.isArray(value?.sessions));
  return {
    ...pickAll(value, { sequence: index }),
    sessions: value.sessions.flatMap((item) => {
      const pending = projectPendingInputSummary(item?.pending);
      const row = pick(item, { sessionId: nonEmptyString, directory: nonEmptyString });
      return pending && row.sessionId && row.directory ? [{ ...row, pending }] : [];
    }),
    streamEpoch: nonEmptyString(value.streamEpoch),
  };
};

const projectNavigation = (value) => {
  const targetEntryId = nonEmptyString(value?.targetEntryId);
  const editorText = string(value?.editorText);
  // Limit editorText defensively; Pi prompts are bounded and we never persist this.
  if (!targetEntryId || editorText?.length > 200_000) return undefined;
  return {
    targetEntryId,
    previousLeafId: string(value.previousLeafId) ?? null,
    newLeafId: string(value.newLeafId) ?? null,
    editorText,
  };
};

const renderLines = (value) => {
  const lines = listOf(clipped(2000), 200)(value);
  return lines?.length > 0 ? lines : undefined;
};

export const projectToolRender = (render) => {
  const projected = pick(render, { call: renderLines, result: renderLines, resultExpanded: renderLines });
  return Object.keys(projected).length > 0 ? projected : undefined;
};

// Extension message renders share the tool-render line bounds. An expanded
// slot without a collapsed slot is dropped; malformed shapes degrade to
// undefined instead of failing the frame or message.
export const projectMessageRender = (render) => {
  const projected = pick(render, { message: renderLines, messageExpanded: renderLines });
  return projected.message ? projected : undefined;
};

// Optional fields degrade instead of failing the whole message. The daemon
// only emits inline data URLs; never pass a filesystem or remote URL on.
const projectFilePart = (part) => ({
  type: 'file',
  id: part.id,
  index: part.index,
  ...pick(part, {
    mime: stringUpTo(200),
    filename: stringUpTo(2048),
    url: (url) => (stringUpTo(8_000_000)(url)?.startsWith('data:') ? url : undefined),
  }),
});

const TOOL_RESULT_FIELDS = {
  input: asIs,
  output: asIs,
  error: string,
  metadata: asIs,
  render: projectToolRender,
  isError: flag,
  startedAt: number,
  endedAt: number,
};

const projectPart = (part) => {
  const common = pickAll(part, { type: string, id: string, index: integer });
  if (part.type === 'file') return projectFilePart(part);
  if (part.type === 'text' || part.type === 'thinking') return { ...common, ...pickAll(part, { text: string }) };
  requireShape(part.type === 'tool');
  return {
    ...common,
    ...pickAll(part, { toolCallId: string, name: string }),
    ...pick(part, TOOL_RESULT_FIELDS),
    state: oneOf('pending', 'running', 'completed', 'error', 'cancelled')(part.state) ?? 'completed',
  };
};

// The fields only messages of one role carry.
const MESSAGE_ROLE_FIELDS = {
  user: {},
  assistant: { thinking: string, usage },
  extension: { customType: string, data: asIs, details: asIs, render: projectMessageRender },
};

const projectMessage = (item) => {
  requireShape(Array.isArray(item?.parts));
  const { message, parts } = item;
  return {
    message: {
      ...pickAll(message, {
        id: string,
        sessionId: string,
        directory: string,
        role: oneOf('user', 'assistant', 'extension'),
        createdAt: number,
      }),
      ...pick(message, { parentId: string, text: string, model: projectModelRef, error: projectError, ...MESSAGE_ROLE_FIELDS[message.role] }),
    },
    parts: parts.map(projectPart),
  };
};

const projectSessionDetail = (value) => {
  requireShape(Array.isArray(value?.messages) && (value.hasMoreBefore !== true || nonEmptyString(value.beforeCursor)));
  return {
    ...pickAll(value, { lastSequence: integer }),
    session: projectSession(value.session),
    messages: value.messages.map(projectMessage),
    hasMoreBefore: boolean(value.hasMoreBefore),
    beforeCursor: value.hasMoreBefore === true ? value.beforeCursor : undefined,
    ...projectActivity(value, value.isStreaming === true ? 'busy' : 'idle'),
    // Read from the transcript on disk while the session's sandbox cannot
    // run: history only, no live state (see the project sandbox manager).
    // `readOnlyReason` is why the sandbox cannot run (a stable code).
    readOnly: flag(value.readOnly),
    readOnlyReason: value.readOnly === true ? matching(REASON_CODE_PATTERN)(value.readOnlyReason) : undefined,
    streamEpoch: streamEpochField(value.streamEpoch),
  };
};

const projectProviders = (value) => {
  requireShape(Array.isArray(value?.providers));
  return {
    providers: value.providers.map((provider) => {
      requireShape(Array.isArray(provider?.models));
      return {
        ...pickAll(provider, { id: string, label: string, authenticated: boolean }),
        models: provider.models.map((model) => ({
          ...pickAll(model, { id: string, providerId: string }),
          ...pick(model, {
            label: string,
            contextWindow: integer,
            supportsThinking: flag,
            thinkingLevels: (levels) => (Array.isArray(levels) ? levels.filter(isPiThinkingLevel) : undefined),
          }),
        })),
      };
    }),
  };
};

const projectEngines = (value) => {
  requireShape(Array.isArray(value?.engines));
  return {
    engines: value.engines.map((engine) => {
      requireShape(isValidEngineId(engine?.id) && Array.isArray(engine.commands));
      return {
        id: engine.id,
        ...pickAll(engine, { label: string }),
        commands: engine.commands.filter((command) => ENGINE_HANDLER_COMMANDS.has(command)),
      };
    }),
  };
};

const projectProviderConfig = (value) => {
  const config = value?.config;
  const deferred = flag(value?.deferred);
  if (config === null) return { config: null, deferred };
  requireShape(Array.isArray(config?.models));
  return {
    config: {
      ...pickAll(config, { providerId: string, label: string, baseUrl: string, api: string }),
      models: config.models.map((model) => ({
        ...pickAll(model, { id: string, providerId: string }),
        ...pick(model, {
          label: string,
          supportsThinking: flag,
          thinkingLevelMap: (levels) => (isRecord(levels) ? levels : undefined),
          input: (input) => (Array.isArray(input) ? input : undefined),
          contextWindow: integer,
          maxTokens: integer,
        }),
      })),
    },
    deferred,
  };
};

const projectProviderStatus = (value) => pickAll(value, { providerId: string, authenticated: boolean });

const projectLoginPrompt = (prompt) => (['text', 'secret', 'select', 'manual_code'].includes(prompt?.type)
  ? pick(prompt, {
    type: string,
    message: string,
    placeholder: string,
    options: listOf((option) => (typeof option?.id === 'string' && typeof option.label === 'string'
      ? pick(option, { id: string, label: string, description: string })
      : undefined)),
  })
  : undefined);

const projectProviderLogin = (value) => ({
  login: {
    ...pickAll(value?.login, { id: string, providerId: string, state: oneOf('pending', 'complete', 'failed') }),
    ...pick(value.login, {
      prompt: projectLoginPrompt,
      authUrl: (authUrl) => (string(authUrl?.url)?.length <= 8_192 ? pick(authUrl, { url: string, instructions: string }) : undefined),
      deviceCode: (device) => (typeof device?.userCode === 'string' && typeof device.verificationUri === 'string'
        ? pick(device, { userCode: string, verificationUri: string, intervalSeconds: number, expiresInSeconds: number })
        : undefined),
      error: (error) => (typeof error?.code === 'string'
        ? pick(error, { code: string, message: (message) => (string(message)?.length <= 1_000 ? message : undefined) })
        : undefined),
    }),
  },
});

const PI_SETTING_FIELDS = { defaultProvider: string, defaultModel: string, defaultThinking: string, defaultProjectTrust: string };
const projectPiSettings = (value) => {
  requireShape(value?.global && value.project);
  return {
    pi: {
      global: pick(value.global, PI_SETTING_FIELDS),
      project: {
        ...pickAll(value.project, { trusted: boolean }),
        ...pick(value.project, { denied: flag, requiresTrust: flag, ...PI_SETTING_FIELDS }),
      },
    },
    deferred: flag(value.deferred),
  };
};

const projectResources = (value) => {
  const project = (resources, kind) => {
    requireShape(Array.isArray(resources));
    return resources.map((resource) => ({
      ...pickAll(resource, { id: nonEmptyString, kind: oneOf(kind), name: string, location: oneOf('global', 'project', 'package', 'path') }),
      ...pick(resource, { description: string, content: string, editable: flag }),
    }));
  };
  return {
    skills: project(value?.skills, 'skill'),
    prompts: project(value.prompts, 'prompt'),
    agents: project(value.agents, 'agents'),
    deferred: flag(value.deferred),
  };
};

const projectSessionTree = (value) => {
  requireShape(Array.isArray(value?.nodes));
  const projectNode = (node) => {
    requireShape(Array.isArray(node?.children) && isOptional('string', node.parentId ?? undefined));
    return {
      ...pickAll(node, { entryId: string, updatedAt: number }),
      ...pick(node, { parentId: string, title: clipped(256), label: nonEmptyClipped(256), labelTimestamp: clipped(64) }),
      children: node.children.map(projectNode),
    };
  };
  return { ...pickAll(value, { rootId: string }), nodes: value.nodes.map(projectNode) };
};

const hexColor = matching(/^#[0-9a-f]{6}$/i);
const PALETTE_TOKEN_PATTERN = /^[A-Za-z]{1,40}$/;

/** `{ background, foreground, palette[16] }` of `#rrggbb` colours. */
const readTerminalColors = (value) => {
  const { background, foreground, palette } = isRecord(value) ? value : {};
  requireInput(hexColor(background) && hexColor(foreground)
    && Array.isArray(palette) && palette.length === 16 && palette.every(hexColor));
  return { background, foreground, palette };
};

/** Pi's theme name, appearance, optional page background and token colours. */
const projectExtensionPalette = (result) => {
  const palette = pick(result, { theme: stringUpTo(128), appearance: oneOf('light', 'dark'), background: hexColor });
  if (!palette.theme || !palette.appearance || !isRecord(result.colors)
    || (result.background !== undefined && !palette.background)) throw codedError('MALFORMED_DAEMON_RESPONSE');
  return {
    ...palette,
    colors: Object.fromEntries(Object.entries(result.colors)
      .filter(([token, color]) => PALETTE_TOKEN_PATTERN.test(token) && hexColor(color))),
  };
};

export const projectExtensionList = (result) => {
  requireShape(Array.isArray(result?.extensions) && Array.isArray(result.commands));
  return {
    ...pickAll(result, { directory: string }),
    extensions: result.extensions.map((extension) => pickAll(extension, {
      id: matching(/^[a-f0-9]{16}$/),
      name: matching(/^[^/\\]{1,256}$/s),
    })),
    commands: result.commands.map((command) => {
      requireShape(command && isOptional('string', command.description) && isOptional('string', command.scope));
      return {
        ...pickAll(command, { name: matching(EXTENSION_COMMAND_NAME_PATTERN) }),
        ...pick(command, { description: clipped(500), scope: clipped(64) }),
        source: 'extension',
      };
    }),
  };
};

// `pi config` / `pi list` for extensions (session-daemon/extension-config.js).
// Ids are opaque sha256 base64url; names and sources are display forms the
// daemon already made path-free, re-checked here so nothing path-like or
// unexpected crosses.
const extensionConfigId = matching(/^[A-Za-z0-9_-]{43}$/);
const npmPackageName = (value) => (isValidNpmPackageName(value) ? value : undefined);
const packageVersion = matching(/^[0-9A-Za-z.+-]{1,64}$/);
const extensionConfigScope = oneOf('user', 'project');
const extensionConfigOverride = oneOf('inherit', 'load', 'unload');
// npm install / update can take minutes.
const PACKAGE_INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
// A title is one short small-model round trip. The daemon's own generation
// timeout fires first, so this only has to stay above it.
const TITLE_GENERATION_TIMEOUT_MS = 45 * 1000;

const displayText = (value) => (nonEmptyString(value)?.length <= 256
  && !value.includes('\\') && !value.startsWith('/') && !value.startsWith('~') && !/^[A-Za-z]:/.test(value) ? value : undefined);

const PLUGIN_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

// `replaced`: plugins and built-ins a live runtime left out because another
// extension took their tool, command, or flag. Present (even empty) only when
// the daemon answered from a live runtime. A bad entry is dropped; a bad
// optional part (`registers`, `by`) is left out of an otherwise good entry.
const projectReplacedExtension = (entry) => {
  const id = {
    plugin: (value) => matching(PLUGIN_ID_PATTERN)(stringUpTo(40)(value)),
    builtin: extensionConfigId,
  }[string(entry?.kind)]?.(entry.id);
  if (!id) return undefined;
  const { registers, by } = entry;
  const validRegisters = ['tool', 'command', 'flag'].includes(registers?.kind) && displayText(registers.name) && !registers.name.startsWith('--');
  return {
    kind: entry.kind,
    id,
    registers: validRegisters ? { kind: registers.kind, name: registers.name } : undefined,
    by: displayText(by?.name) ? pick(by, { id: extensionConfigId, name: string }) : undefined,
  };
};

const projectConfiguredPackage = (pkg) => {
  const projected = pickAll(pkg, { id: extensionConfigId, source: displayText, scope: extensionConfigScope, kind: oneOf('npm', 'git', 'local') });
  requireShape(pkg.kind !== 'local' || !pkg.source.includes('/'));
  return {
    ...projected,
    installed: pkg.installed === true,
    filtered: pkg.filtered === true,
    // Read from the package's own package.json; a bad value is dropped.
    ...pick(pkg, { name: npmPackageName, version: packageVersion, pichamber: flag }),
    pinned: pkg.kind === 'npm' ? flag(pkg.pinned) : undefined,
  };
};

const projectExtensionConfig = (result) => {
  requireShape(isRecord(result?.project) && Array.isArray(result.packages) && Array.isArray(result.extensions)
    && Array.isArray(result.installFailures) && isOptional('string', result.directory));
  const trusted = result.project.trusted === true;
  const packages = result.packages.map(projectConfiguredPackage);
  const packageIds = packages.map((pkg) => pkg.id);
  return {
    directory: nonEmptyString(result.directory),
    project: { available: result.project.available === true, trusted },
    packages,
    extensions: result.extensions.map((extension) => {
      requireShape(extension && isOptional('boolean', extension.global) && (extension.project === undefined || trusted));
      return {
        ...pickAll(extension, {
          id: extensionConfigId,
          name: displayText,
          group: oneOf('package', 'auto', 'settings', 'builtin'),
          scope: extensionConfigScope,
        }),
        packageId: extension.group === 'package' ? oneOf(...packageIds)(extension.packageId) : undefined,
        global: extension.global,
        project: extension.project === undefined
          ? undefined
          : pickAll(extension.project, { state: extensionConfigOverride, inherited: boolean, enabled: boolean }),
      };
    }),
    installFailures: result.installFailures.flatMap((failure) => (
      displayText(failure?.source) && typeof failure.message === 'string'
        ? [{ source: failure.source, message: failure.message.slice(0, 300) }]
        : []
    )),
    replaced: listOf(projectReplacedExtension)(result.replaced),
    deferred: flag(result.deferred),
  };
};

// User shell commands (`!cmd`). Command text is user-authored; output is a
// bounded tail. Field caps mirror the daemon's live/recorded limits.
const BASH_COMMAND_MAX_CHARS = 100_000;
const bashOutput = (value) => string(value)?.slice(-64 * 1024);
const nonEmptyBashOutput = (value) => bashOutput(nonEmptyString(value));
const bashId = stringUpTo(128);

const projectBashExecution = (value) => {
  const execution = pick(value, {
    id: bashId,
    command: clipped(BASH_COMMAND_MAX_CHARS),
    phase: oneOf('running', 'completed', 'cancelled', 'failed'),
    startedAt: wholeNumber,
  });
  if (Object.keys(execution).length < 4) return null;
  return {
    ...execution,
    ...pick(value, {
      excludeFromContext: flag,
      completedAt: wholeNumber,
      exitCode: integer,
      truncated: flag,
      fullOutputPath: nonEmptyClipped(4096),
      output: nonEmptyBashOutput,
      error: nonEmptyClipped(2000),
    }),
  };
};

const projectBashExecutions = listOf(projectBashExecution, 8);

const projectBashRecord = (message) => {
  const { details } = message ?? {};
  if (!stringUpTo(512)(message?.id) || !Number.isFinite(message.createdAt) || message.customType !== 'pichamber.bash'
    || typeof details?.command !== 'string' || typeof details.output !== 'string') return null;
  return {
    id: message.id,
    createdAt: message.createdAt,
    customType: 'pichamber.bash',
    details: pick(details, {
      command: clipped(BASH_COMMAND_MAX_CHARS),
      output: bashOutput,
      exitCode: integer,
      cancelled: flag,
      truncated: flag,
      excludeFromContext: flag,
      fullOutputPath: nonEmptyClipped(4096),
    }),
  };
};

const extensionKey = stringUpTo(128);

/** Extension text on one line, without control characters. */
const oneLine = (value, max) => string(value)?.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
// The working text keeps ESC, so its terminal colours survive.
const workingText = (value) => string(value)?.replace(/[\u0000-\u001a\u001c-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, 200);

/** A question an extension asks, or null when it could not be shown or answered. */
const projectExtensionDialog = (value) => {
  const dialog = pick(value, {
    requestId: stringUpTo(512),
    method: oneOf('select', 'confirm', 'input', 'editor', 'form', 'choose'),
    title: stringUpTo(512),
  });
  if (Object.keys(dialog).length < 3) return null;
  const chooseFields = dialog.method === 'choose' ? projectExtensionChooseFields(value) : undefined;
  if (chooseFields?.choices.length === 0) return null;
  return {
    ...dialog,
    ...chooseFields,
    ...pick(value, {
      message: clipped(2000),
      options: listOf(clipped(256), 20),
      placeholder: clipped(512),
      prefill: clipped(10_000),
      fields: (fields) => (Array.isArray(fields) ? sanitizeExtensionFormFields(fields) : undefined),
      timeoutMs: (timeoutMs) => (timeoutMs <= 600_000 ? wholeAmount(timeoutMs) : undefined),
    }),
  };
};

const projectExtensionStatus = (value) => (extensionKey(value?.key) && string(value.text)?.length <= 1000
  ? { key: value.key, text: value.text }
  : undefined);

const projectExtensionWidget = (value) => (extensionKey(value?.key) && Array.isArray(value.lines) && value.lines.length <= 100
  ? {
    key: value.key,
    lines: listOf(clipped(2000))(value.lines),
    placement: value.placement === 'belowEditor' ? 'belowEditor' : 'aboveEditor',
  }
  : undefined);

// Composer controls and panels are checked again here with the daemon's own
// parsers, so the browser only ever sees the validated shape. An empty list
// stays: it tells the browser the session has none.
const projectComposerControl = (value) => {
  const control = parseComposerControl(value);
  return control?.remove ? undefined : control;
};

const projectExtensionSnapshotState = (snapshot) => {
  const working = pick(snapshot.extensionWorking, { message: workingText, visible: boolean });
  return {
    ...pick(snapshot, {
      extensionStatuses: listOf(projectExtensionStatus, 50),
      extensionControls: listOf(projectComposerControl, MAX_CONTROLS_PER_SESSION),
      extensionPanels: listOf(normalizeExtensionPanel, MAX_PANELS_PER_SESSION),
      extensionWidgets: listOf(projectExtensionWidget, 50),
      extensionDialogs: listOf(projectExtensionDialog, 20),
      extensionTitle: (title) => oneLine(nonEmptyString(title), 256),
      extensionDraftTracked: flag,
      extensionSurfaces: projectCustomSurfaces,
    }),
    extensionWorking: Object.keys(working).length > 0 ? working : undefined,
  };
};

const entryId = stringUpTo(512);
const entryType = stringUpTo(256);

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

const queryDirectory = (req) => nonEmptyString(req.query?.directory);
/** The folder a request names, in its query or its body. */
const directoryFrom = (req) => queryDirectory(req) ?? nonEmptyString(req.body?.directory);
const bodyOf = (req) => (isRecord(req.body) ? req.body : {});
const warn = (message) => (error) => console.warn(message, error?.code ?? error);

const isOptionalUpTo = (max, value) => value === undefined || (typeof value === 'string' && value.length <= max);

// Commands that let a session waiting to switch daemons finish its turn
// (or be read) where it runs now. Anything else would start new work in the
// old daemon, so it is refused until the session has moved.
const DRAINING_SESSION_COMMANDS = new Set([
  'sessions.open', 'sessions.messages', 'sessions.tree', 'sessions.abort', 'sessions.abortBash', 'sessions.steer',
  'sessions.sendReceipt', 'extensions.draft', 'sessions.discardDraft',
  'extensions.custom.input', 'extensions.custom.viewport', 'extensions.custom.close', 'extensions.custom.focus', 'extensions.custom.reveal', 'extensions.custom.refresh',
]);

const SMALL_MODEL_NAME_PROMPT = [
  'Create a short task name for a Git worktree and branch.',
  'Return only lowercase ASCII words separated by hyphens.',
  'Use at most 48 characters. Do not include quotes, punctuation, a prefix, or explanation.',
  '',
].join('\n');

const RESOURCE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const isResourceScope = (value) => value === 'global' || value === 'project';

/** The prompt fields a request sets, checked. */
const readPromptFields = ({ name, description, content, location }) => {
  requireInput((name === undefined || matching(RESOURCE_NAME_PATTERN)(name))
    && isOptional('string', description) && isOptional('string', content)
    && (location === undefined || isResourceScope(location)));
  return { name, description, content, location };
};

/** The snippet fields a request sets, checked. */
const readSnippetFields = ({ name, content, description, aliases, scope, directory }) => {
  const isName = (value) => typeof value === 'string' && RESOURCE_NAME_PATTERN.test(value.trim());
  requireInput((name === undefined || isName(name))
    && (content === undefined || stringUpTo(200_000)(content))
    && isOptionalUpTo(4_000, description)
    && (aliases === undefined || (Array.isArray(aliases) && aliases.length <= 10 && aliases.every(isName)))
    && (scope === undefined || isResourceScope(scope))
    && isOptional('string', directory));
  return pick({ name, content, description, aliases, scope, directory }, {
    name: asIs, content: asIs, description: asIs, aliases: asIs, scope: asIs, directory: asIs,
  });
};

const writeSnippetError = (res, error) => {
  const code = string(error?.code) ?? 'SNIPPETS_INVALID';
  res.status({ SNIPPET_NOT_FOUND: 404, SNIPPETS_INVALID: 500 }[code] ?? 400).json({ error: { code } });
};

/** The folder an extension-config request names, if any. */
const readConfigDirectory = (value) => {
  requireInput(isOptionalUpTo(4096, value));
  return value || undefined;
};

const readExtensionConfigId = (req) => {
  requireInput(extensionConfigId(req.params.id));
  return req.params.id;
};

const readExtensionConfigChange = (req) => {
  const id = readExtensionConfigId(req);
  const { scope, enabled, state } = bodyOf(req);
  const directory = readConfigDirectory(req.body?.directory);
  const hasOnly = (...allowed) => Object.keys(req.body).every((key) => allowed.includes(key));
  requireInput(scope === 'global' || (scope === 'project' && directory));
  // A project change is the override itself, or on/off for the daemon to turn into one.
  if (scope === 'project' && extensionConfigOverride(state) && hasOnly('scope', 'state', 'directory')) return { id, scope, state, directory };
  requireInput(typeof enabled === 'boolean' && hasOnly('scope', 'enabled', 'directory'));
  return { id, scope, enabled, directory };
};

/** The session an extension click belongs to, and the browser that made it. */
const readExtensionClick = ({ sessionId, clientId, directory }) => {
  requireInput(stringUpTo(256)(sessionId) && isOptionalUpTo(128, clientId));
  return { sessionId, clientId: clientId || undefined, directory: readConfigDirectory(directory) };
};

// `ctx.ui.custom()` surfaces: keys, the sender's viewport, Close, picking a
// panel in a tab stack, Show and Hide for an overlay its own `visible()`
// rule keeps off the screen, and a full-frame refresh after a missed patch.
const readCustomSurfaceAction = (action, body) => {
  requireInput(['input', 'viewport', 'close', 'focus', 'reveal', 'refresh'].includes(action) && isRecord(body));
  const { viewport } = body;
  const payload = {
    ...pick(body, { surfaceId: stringUpTo(128), clientId: stringUpTo(128), claim: flag }),
    viewport: Number.isFinite(viewport?.columns) && Number.isFinite(viewport.rows)
      ? pick(viewport, { columns: number, rows: number, screenColumns: number })
      : undefined,
  };
  requireInput(payload.surfaceId || action === 'viewport' || action === 'refresh');
  if (action === 'input') {
    requireInput(isValidCustomInputItems(body.items));
    payload.items = body.items;
  }
  if (action === 'reveal') {
    requireInput(typeof body.revealed === 'boolean');
    payload.revealed = body.revealed;
  }
  return payload;
};

/** Where an event subscription starts, from its query. */
const readEventCursor = ({ sessionId, directory, fromSequence, streamEpoch, capabilities, cursor }) => {
  const sequence = fromSequence === undefined ? undefined : Number(fromSequence);
  const eventCursor = cursor === undefined ? undefined : decodePiEventCursor(cursor);
  requireInput((sequence === undefined || index(sequence) !== undefined)
    && (streamEpoch === undefined || streamEpochField(streamEpoch))
    && eventCursor !== null);
  // Stream-lifetime identity of the replay cursor (capability negotiation).
  // Epoch-aware clients stamp their subscribe with the epoch the cursor was
  // established under; the daemon refuses to replay a cursor from a retired
  // epoch even when its own sequence numerically overtook it. A marker-less
  // legacy client without a cursor gets the snapshot baseline (initial
  // attach with no replay to verify). A legacy client that supplies a
  // cursor cannot be epoch-verified, so its cursor is rejected fail-visible
  // instead of claiming a snapshot fallback is safe. `cursor`, the opaque
  // resume position of every project daemon (merged-event-stream.js), needs
  // the same marker.
  const isEpochAware = [capabilities].flat().some((value) => String(value).split(',').some((name) => name.trim() === 'events.streamEpoch'));
  return {
    isVerifiable: isEpochAware ? sequence === undefined || streamEpoch !== undefined : sequence === undefined && eventCursor === undefined,
    position: {
      sessionId: nonEmptyString(sessionId),
      directory: nonEmptyString(directory),
      fromSequence: sequence,
      streamEpoch,
      cursor: eventCursor,
    },
  };
};

/** An uploaded attachment's name and type, which travel in headers beside its bytes. */
const readAttachmentHeaders = (req) => {
  const encodedFilename = stringUpTo(2_048)(req.get('x-pichamber-filename'));
  const mime = stringUpTo(200)(req.get('x-pichamber-mime'));
  if (!encodedFilename || !mime) throw codedError('ATTACHMENT_FAILED');
  try {
    return { filename: decodeURIComponent(encodedFilename), mime };
  } catch {
    throw codedError('ATTACHMENT_FAILED');
  }
};

/**
 * Browser-visible Pi runtime and session-collection routes. The authenticated
 * /api middleware is registered by the server composition root before these
 * adapters.
 */
export const registerPiRuntimeRoutes = (app, {
  getPiSessionDaemonRuntime,
  // Which daemon serves a request (session-daemon/daemon-pool.js). Without
  // one, the single runtime from `getPiSessionDaemonRuntime` is the main
  // daemon and owns every directory.
  daemonPool = createPiDaemonPool({ getMainRuntime: getPiSessionDaemonRuntime }),
  // Sandboxed projects (sandbox/project-sandbox-manager.js). Without one no
  // project is sandboxed and no sandbox route exists.
  sandboxManager,
  // Folders whose trust must stay "ask" after a sandbox was turned off
  // (sandbox/trust-ask.js); an explicit trust decision clears one.
  trustAsk,
  archiveStore = createPiArchiveStore(),
  attachmentStore = createPiAttachmentStore(),
  settingsStore = createPiSettingsStore(),
  sessionFoldersStore = createPiSessionFoldersStore(),
  sessionShelfStore = createPiSessionShelfStore({ archiveStore }),
  uiSettingsStore = createPiUiSettingsStore(),
  snippetsStore = createPiSnippetsStore(),
  listCustomThemes = listPiCustomThemes,
  updateChecker = checkForUpdates,
  updateLauncher = launchUpdateCommand,
  currentVersionReader = getCurrentVersion,
  updateJobReader = readUpdateJob,
  updateCapabilityResolver = getUpdateCapability,
  smallModelGenerator = async (input) => (await import('./small-model-generation.js')).generateWithSmallModel(input),
  eventHeartbeatMs = 15_000,
  eventStreamMaxBufferedBytes = DEFAULT_EVENT_STREAM_MAX_BUFFERED_BYTES,
  eventStreamRetryBaseMs,
  // Called with the id after a session is deleted, for PiChamber state kept
  // per session elsewhere (plugin switches). Must not throw.
  onSessionDeleted = () => {},
  // Called after the PiChamber session defaults change, so the server pushes
  // the title settings to every daemon. Must not throw.
  onPiChamberSettingsChanged = () => {},
}) => {
  const eventStreamRegistry = createPiEventStreamRegistry();

  /**
   * Answer a request with what `run` returns: a body as JSON, nothing as 204.
   * `run` sets another success status on `res`, and `writeError` answers for
   * whatever it throws.
   */
  const route = (method, path, run, writeError = writeDaemonError) => {
    app[method](`/api/pi${path}`, async (req, res) => {
      try {
        const body = await run(req, res);
        if (body === undefined) res.status(204).end();
        else res.json(body);
      } catch (error) {
        writeError(res, error);
      }
    });
  };
  /** For a store's own routes: one message for any failure. */
  const failWith = (status, error) => (res) => res.status(status).json({ error });

  // Directory-less commands (providers, settings, projects, engines,
  // provider login, the extension palette) and resource writes always run on
  // the main daemon: they write Pi's own config and credentials, which a
  // project daemon may only read. Everything scoped to a directory runs on
  // the daemon that owns it.
  const mainDaemon = () => requireDaemon(daemonPool.main());
  // Sessions run by a sandbox daemon say so, and a session waiting to
  // switch modes after its turn says where to; other rows are unchanged.
  const withSandbox = (item) => {
    if (!sandboxManager) return item;
    const state = sandboxManager.sessionState(item.session.id, item.session.directory);
    return {
      ...item,
      session: { ...item.session, sandboxed: flag(Boolean(state.sandboxed)), pendingSwitch: state.pendingSwitch || undefined },
    };
  };
  const withArchived = (item, archived) => {
    const timeArchived = archived[item.session.id];
    return timeArchived ? { ...item, session: { ...item.session, archived: true, timeArchived } } : item;
  };
  // PiChamber changed Pi's config files: running sandbox daemons are
  // replaced at their next idle edge. Never fails the write.
  const piConfigChanged = () => {
    sandboxManager?.configChanged().catch(warn('[pi-sandbox] config change handling failed'));
  };
  // The pool owns sandboxed projects only after a reconcile has read the
  // settings. While the last one failed (unreadable settings at start, or a
  // failed apply after a save), try again before anything can route; if it
  // still fails, every Pi route is refused rather than run on the main
  // daemon. Settings and sandbox routes stay open so the cause can be fixed,
  // and so does the event stream, which starts nothing.
  if (sandboxManager) {
    const OPEN_WHILE_UNKNOWN = /^\/(?:ui-settings|sandbox(?:\/|$)|events(?:\/|$))/;
    app.use('/api/pi', async (req, res, next) => {
      if (!sandboxManager.needsReconcile()) return next();
      try {
        await sandboxManager.reconcile();
        return next();
      } catch (error) {
        if (OPEN_WHILE_UNKNOWN.test(req.path)) return next();
        console.warn('[pi-sandbox] sandbox settings are unreadable; refusing Pi requests', error?.code ?? '');
        return res.status(503).json({ error: { code: 'SANDBOX_UNAVAILABLE', reason: 'SANDBOX_SETTINGS_UNREADABLE' } });
      }
    });
    registerPiSandboxRoutes(app, { sandboxManager });
  }
  const daemonFor = (directory) => requireDaemon(daemonPool.forDirectory(directory));
  // The daemon for a folder a client named. While a project is sandboxed
  // the folder is first spelled the way the daemon reads it, so a padded or
  // symlinked path to a sandboxed project cannot reach the main daemon.
  const routeDirectoryFor = async (directory) => (sandboxManager ? sandboxManager.routeDirectory(directory) : directory);
  const daemonForClientDirectory = async (directory) => daemonFor(await routeDirectoryFor(directory));

  // The folder that picks the daemon for a session operation. A daemon finds a
  // session by id wherever it lives, so the client's folder (its current one,
  // which a deep link can get wrong) or no folder at all could send a sandboxed
  // project's session to the main daemon and run its agent unsandboxed. While
  // any project is sandboxed, the session's transcript decides (the folder it
  // is stored under, then the folder in its header; see the manager's
  // `directoryForSession`); the client's folder applies only to a session not
  // yet written to disk. The daemon payload keeps the client's folder.
  const sessionDaemonDirectory = async (sessionId, directory) => {
    if (!sandboxManager?.hasSandboxedProjects()) return directory;
    return sandboxManager.routeDirectory(await sandboxManager.directoryForSession(sessionId) || directory);
  };

  // The daemon that runs `command` for a session: the one it is still
  // finishing its turn in, or its folder's owner. Its stream is noted now for
  // `withStream`: the folder may have another owner by the time it answers.
  const sessionDaemon = async (res, sessionId, command, directory) => {
    const draining = sandboxManager?.drainingSession(sessionId);
    if (draining) {
      if (!DRAINING_SESSION_COMMANDS.has(command)) throw codedError('SESSION_IN_USE', { reason: 'SESSION_SWITCHING' });
      res.locals.stream = draining.stream;
      return { runtime: draining.runtime, isDraining: true };
    }
    const routeDirectory = await sessionDaemonDirectory(sessionId, directory);
    res.locals.stream = daemonPool.streamFor(routeDirectory);
    return { runtime: daemonFor(routeDirectory), isDraining: false };
  };
  // A send may still name the epoch of the daemon its session just left.
  const sendEpochFor = async (sessionId, streamEpoch, { runtime, isDraining }) => (streamEpoch !== undefined && !isDraining && sandboxManager
    ? sandboxManager.sendEpochFor(sessionId, streamEpoch, runtime)
    : streamEpoch);

  const requestSession = async (req, res, command, payload = {}) => {
    const { sessionId } = req.params;
    const directory = directoryFrom(req) ?? nonEmptyString(req.body?.cwd);
    const daemon = await sessionDaemon(res, sessionId, command, directory);
    return daemon.runtime.request(command, {
      ...payload,
      streamEpoch: await sendEpochFor(sessionId, payload.streamEpoch, daemon),
      sessionId,
      directory,
    });
  };

  // A stamped response (`streamEpoch`, sequences) from a project daemon says
  // which daemon stream its sequences belong to; main responses are
  // unchanged.
  const withStream = (res, body) => ({ ...body, stream: res.locals.stream || undefined });

  // Tell every device an archive mark changed (a `session.archive` event on
  // the session's stream) so other clients re-list that folder. The change is
  // already saved, so this never delays or fails the request: an older
  // daemon without `archive.publish` only logs, and devices catch up on
  // their next list.
  const publishArchiveChange = (sessionId, archived, directory) => {
    void (async () => daemonFor(directory).request('archive.publish', { sessionId, archived, directory: nonEmptyString(directory) }))()
      .catch(warn('[pi] could not tell other devices about an archive change'));
  };
  // A message or command the user sends ends a snooze and unarchives the
  // session. The send already succeeded, so a failed write only logs.
  const bringBackForActivity = async (sessionId) => {
    try {
      await sessionShelfStore.clearForActivity(sessionId);
    } catch (error) {
      warn('[pi] could not clear the session shelf after a send')(error);
    }
    try {
      if (Object.hasOwn(await archiveStore.read(), sessionId)) {
        await archiveStore.set(sessionId, false);
        publishArchiveChange(sessionId, false);
      }
    } catch (error) {
      warn('[pi] could not unarchive a session after a send')(error);
    }
  };

  route('get', '/ui-settings', () => uiSettingsStore.read(), failWith(500, 'UI settings are unreadable'));

  route('put', '/ui-settings', async (req) => {
    const saved = await uiSettingsStore.write(req.body);
    // A removed sandboxed project releases its daemon.
    await sandboxManager?.reconcile().catch(warn('[pi-sandbox] reconcile failed'));
    return saved;
  }, failWith(400, 'Invalid UI settings'));

  route('get', '/session-folders', () => sessionFoldersStore.read(), failWith(500, 'Session folders are unreadable'));

  route('put', '/session-folders', (req) => sessionFoldersStore.write(req.body), (res, error) => {
    if (error?.code === 'SESSION_FOLDERS_STALE') failWith(409, 'Session folders changed on another instance; reload and retry')(res);
    else failWith(400, 'Invalid session folders')(res);
  });

  route('get', '/themes', async () => ({ themes: await listCustomThemes() }), failWith(500, 'Custom themes are unavailable'));

  const readServerUpdateChannel = async () => normalizeServerUpdateChannel((await uiSettingsStore.read()).serverUpdateChannel);

  route('get', '/update-check', async (req) => {
    const device = pick(req.query, {
      currentVersion: string, appType: string, deviceClass: string, arch: string, platform: string, instanceMode: string,
    });
    // Web checks follow the server's channel. The mobile app keeps its own
    // channel on the device and sends it; older apps send none and get stable.
    let channel = 'stable';
    if (device.appType === undefined || device.appType === 'web') channel = await readServerUpdateChannel();
    else if (device.appType === 'mobile-capacitor') channel = normalizeServerUpdateChannel(req.query.channel);
    return updateChecker({ ...device, channel });
  }, failWith(503, 'Update check unavailable'));

  route('post', '/update-install', async (_req, res) => {
    const refuse = (status, answer) => {
      res.status(status);
      return { success: false, ...answer };
    };
    const capability = updateCapabilityResolver({ serverProcess: true });
    if (!capability.supported) {
      return refuse(409, { code: capability.code, error: capability.error, commands: capability.commands || [] });
    }
    const previousVersion = currentVersionReader();
    const channel = await readServerUpdateChannel();
    const update = await updateChecker({ currentVersion: previousVersion, appType: 'web', instanceMode: 'server', channel });
    if (update.error) return refuse(503, { error: update.error });
    if (!update.available || typeof update.version !== 'string') {
      return refuse(409, { code: 'UP_TO_DATE', error: 'This PiChamber server is already up to date.', commands: [] });
    }
    const result = await updateLauncher({
      packageManager: capability.packageManager,
      previousVersion,
      targetVersion: update.version,
      channel,
    });
    if (!result.success) return refuse(409, { jobId: result.jobId, error: result.error });
    res.status(result.existing ? 200 : 202);
    return {
      success: true,
      autoRestart: true,
      jobId: result.jobId,
      state: result.state,
      channel: result.channel || channel,
      targetVersion: result.targetVersion || update.version,
    };
  }, (res) => res.status(500).json({ success: false, error: 'Could not start the updater. Run: pichamber update' }));

  route('get', '/update-install/:jobId', async (req, res) => {
    const job = await updateJobReader(req.params.jobId);
    if (!job) res.status(404);
    return job || { error: 'Update job was not found' };
  }, failWith(503, 'Update status is unavailable'));

  route('get', '/runtime', async (_req, res) => {
    const unavailable = (health) => {
      res.status(503);
      return {
        protocolVersion: health?.protocolVersion ?? 1,
        state: 'unavailable',
        error: { code: health?.error?.code ?? 'DAEMON_UNAVAILABLE' },
      };
    };
    // Answer at once while the daemon's first start is in flight
    // (DAEMON_STARTING) instead of holding the request until it is ready.
    const health = await mainDaemon().health({ waitForStart: false }).catch(() => null);
    if (health?.state !== 'ready') return unavailable(health);
    return {
      protocolVersion: health.protocolVersion,
      state: 'ready',
      capabilities: Array.isArray(health.capabilities) ? health.capabilities : [],
      streamEpoch: nonEmptyString(health.streamEpoch),
    };
  }, (res) => res.status(503).json({ protocolVersion: 1, state: 'unavailable', error: { code: 'DAEMON_UNAVAILABLE' } }));

  route('get', '/projects', async () => {
    const result = await mainDaemon().request('projects.list');
    requireShape(Array.isArray(result?.projects));
    return { projects: result.projects.map((project) => pickAll(project, { directory: string, selected: boolean })) };
  });

  route('post', '/projects/select', async (req) => {
    const directory = nonEmptyString(req.body?.directory);
    requireInput(directory);
    return pickAll(await mainDaemon().request('projects.select', { directory }), { directory: string });
  });

  route('get', '/providers', async () => projectProviders(await mainDaemon().request('providers.list')));
  route('get', '/engines', async () => projectEngines(await mainDaemon().request('engines.list')));
  route('post', '/providers/refresh', async (req) => (
    projectProviders(await mainDaemon().request('providers.refresh', { directory: nonEmptyString(req.body?.directory) }))
  ));

  /** A provider command that may write Pi's config, answered through `project`. */
  const changeProvider = async (command, payload, project) => {
    const result = project(await mainDaemon().request(command, payload));
    if (result.login === undefined || result.login.state === 'complete') piConfigChanged();
    return result;
  };

  route('get', '/providers/:providerId/config', async (req) => (
    projectProviderConfig(await mainDaemon().request('providers.config.get', { providerId: req.params.providerId }))
  ));

  route('put', '/providers/:providerId/models', async (req) => {
    requireInput(isRecord(req.body));
    return changeProvider('providers.models.set', { ...req.body, providerId: req.params.providerId }, projectProviderConfig);
  });

  route('post', '/providers/:providerId/models', async (req, res) => {
    requireInput(isRecord(req.body));
    const { id, name, reasoning, thinkingLevelMap, input, contextWindow, maxTokens } = req.body;
    requireInput(typeof id === 'string' && isOptional('string', name) && isOptional('boolean', reasoning)
      && (thinkingLevelMap === undefined || isRecord(thinkingLevelMap))
      && (input === undefined || Array.isArray(input))
      && [contextWindow, maxTokens].every((limit) => limit === undefined || Number.isSafeInteger(limit)));
    const added = await changeProvider('providers.models.add', {
      providerId: req.params.providerId,
      model: { id, name, reasoning, thinkingLevelMap, input, contextWindow, maxTokens },
    }, projectProviderConfig);
    res.status(201);
    return added;
  });

  route('get', '/providers/:providerId/status', async (req) => (
    projectProviderStatus(await mainDaemon().request('providers.status', { providerId: req.params.providerId }))
  ));

  route('post', '/providers/:providerId/login', async (req, res) => {
    const { type, apiKey } = bodyOf(req);
    requireInput(['api_key', 'oauth'].includes(type) && isOptional('string', apiKey));
    const login = await changeProvider('providers.login', { providerId: req.params.providerId, type, apiKey }, projectProviderLogin);
    res.status(202);
    return login;
  });

  route('get', '/providers/:providerId/login/:loginId', (req) => {
    const { providerId, loginId } = req.params;
    return changeProvider('providers.login.status', { providerId, loginId }, projectProviderLogin);
  });

  route('post', '/providers/:providerId/login/:loginId/respond', (req) => {
    const { providerId, loginId } = req.params;
    const value = req.body?.value;
    requireInput(typeof value === 'string');
    return changeProvider('providers.login.respond', { providerId, loginId, value }, projectProviderLogin);
  });

  route('post', '/providers/:providerId/logout', (req) => (
    changeProvider('providers.logout', { providerId: req.params.providerId }, projectProviderStatus)
  ));

  route('post', '/small-model/generate', async (req) => {
    const prompt = string(req.body?.prompt)?.trim();
    const directory = string(req.body?.directory)?.trim();
    if (!prompt || prompt.length > 20_000 || !directory) throw codedError('INVALID_ARGUMENT');
    const settings = await settingsStore.read();
    const result = await smallModelGenerator({
      directory,
      model: settings.smallModel ?? settings.defaultModel,
      prompt: `${SMALL_MODEL_NAME_PROMPT}\n${prompt}`,
    });
    const text = string(result?.text)?.trim();
    requireShape(text);
    return { text };
  }, (res, error) => {
    const code = string(error?.code) ?? 'SMALL_MODEL_FAILED';
    res.status({ INVALID_ARGUMENT: 400, SMALL_MODEL_UNCONFIGURED: 409 }[code] ?? 503).json({ error: { code } });
  });

  route('get', '/settings', async () => ({
    ...projectPiSettings(await mainDaemon().request('settings.get')),
    pichamber: await settingsStore.read(),
  }));

  route('put', '/settings/pi', async (req) => {
    const result = await mainDaemon().request('settings.set', req.body);
    if (typeof req.body?.trust === 'boolean' && typeof req.body.directory === 'string') {
      await trustAsk?.remove(req.body.directory).catch(warn('[pi-sandbox] could not clear a trust reset'));
    }
    piConfigChanged();
    return projectPiSettings(result);
  });

  route('put', '/settings/defaults', async (req) => {
    const pichamber = await settingsStore.update(req.body ?? {});
    onPiChamberSettingsChanged();
    return { pichamber };
  });

  route('get', '/resources', async (req) => {
    const directory = queryDirectory(req);
    return projectResources(await (await daemonForClientDirectory(directory)).request('resources.list', { directory }));
  });

  route('get', '/commands', async (req) => {
    const directory = queryDirectory(req);
    const runtime = await daemonForClientDirectory(directory);
    const [resourceList, extensionList] = await Promise.all([
      runtime.request('resources.list', { directory }),
      runtime.request('extensions.list', { directory }),
    ]);
    const resources = projectResources(resourceList);
    const extensions = projectExtensionList(extensionList);
    // Pi's `getCommands()` exposes skills as `skill:name`, prompts
    // as `name`, and extensions under their registered invocation name
    // (including Pi-generated `:suffix` disambiguation). Mirror that
    // executable identity here so `/` autocomplete inserts what Pi executes.
    // Precedence at execution time is extension > skill/prompt expansion,
    // with PiChamber-local system commands intercepting before Pi.
    const command = (source, name, { description, location }) => ({ name, description, source, scope: location });
    return {
      directory: extensions.directory,
      commands: [
        ...extensions.commands,
        ...resources.prompts.map((prompt) => command('prompt', prompt.name, prompt)),
        ...resources.skills.map((skill) => command('skill', `skill:${skill.name}`, skill)),
      ],
    };
  });

  const projectSnippets = (snippets) => {
    requireShape(Array.isArray(snippets));
    return {
      snippets: snippets.map((snippet) => {
        requireShape(Array.isArray(snippet?.aliases) && isOptional('string', snippet.description));
        return {
          ...pickAll(snippet, { id: nonEmptyString, name: nonEmptyString, content: string, scope: oneOf('global', 'project') }),
          ...pick(snippet, { description: nonEmptyString, aliases: listOf(string), createdAt: integer, updatedAt: integer }),
          directory: snippet.scope === 'project' ? string(snippet.directory) : undefined,
        };
      }),
      // Where the server keeps every snippet, so a user can point an agent at it.
      file: nonEmptyString(snippetsStore.file),
    };
  };

  route('get', '/snippets', async (req) => projectSnippets(await snippetsStore.list(directoryFrom(req))), (res) => writeSnippetError(res));

  route('post', '/snippets', async (req, res) => {
    const fields = readSnippetFields(bodyOf(req));
    requireInput(fields.name !== undefined && fields.content !== undefined);
    const snippets = projectSnippets(await snippetsStore.create({ scope: 'global', ...fields }));
    res.status(201);
    return snippets;
  }, writeSnippetError);

  route('put', '/snippets/:snippetId', async (req) => (
    projectSnippets(await snippetsStore.update(req.params.snippetId, readSnippetFields(bodyOf(req)), directoryFrom(req)))
  ), writeSnippetError);

  route('delete', '/snippets/:snippetId', async (req) => (
    projectSnippets(await snippetsStore.remove(req.params.snippetId, directoryFrom(req)))
  ), writeSnippetError);

  // A project's own prompts and instruction files are changed by the daemon
  // that runs the project: for a sandboxed project that is its sandbox
  // daemon, since the main daemon never loads that project. Resources in
  // Pi's agent folder stay with the main daemon; a sandbox cannot write them.
  const changeResource = async (req, command, payload) => {
    const directory = directoryFrom(req);
    const daemon = directory && !(command === 'resources.prompts.create' && payload.location === 'global')
      ? await daemonForClientDirectory(directory)
      : mainDaemon();
    return projectResources(await daemon.request(command, { ...payload, directory }));
  };

  route('put', '/resources/:resourceId', (req) => {
    const content = req.body?.content;
    requireInput(typeof content === 'string');
    return changeResource(req, 'resources.update', { resourceId: req.params.resourceId, content });
  });

  route('post', '/resources/prompts', async (req, res) => {
    const fields = readPromptFields(bodyOf(req));
    requireInput(Object.values(fields).every((value) => value !== undefined));
    const resources = await changeResource(req, 'resources.prompts.create', fields);
    res.status(201);
    return resources;
  });

  route('put', '/resources/prompts/:resourceId', (req) => {
    const fields = readPromptFields(bodyOf(req));
    requireInput(Object.values(fields).some((value) => value !== undefined));
    return changeResource(req, 'resources.prompts.update', { resourceId: req.params.resourceId, ...fields });
  });

  route('delete', '/resources/prompts/:resourceId', (req) => (
    changeResource(req, 'resources.prompts.delete', { resourceId: req.params.resourceId })
  ));

  app.get('/api/pi/events', (req, res) => {
    const respondWithError = (error) => {
      if (!res.headersSent) writeDaemonError(res, error);
      else if (!res.writableEnded && !res.destroyed) res.end();
    };
    try {
      const { isVerifiable, position } = readEventCursor(req.query);
      if (!isVerifiable) {
        res.status(400).json({ error: { code: 'DAEMON_PROTOCOL_MISMATCH' } });
        return;
      }
      mainDaemon();
      res.status(200).set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.flushHeaders();
      // event-stream.js owns the connection lifecycle: cleanup installed before
      // subscribe opens, idempotent close on disconnect/error/shutdown, bounded
      // socket buffering with a recoverable disconnect, and heartbeat
      // suppression on dead responses.
      openPiEventStream({
        req,
        res,
        // Every live daemon's stream, merged. Frames arrive projected.
        subscribe: (handlers) => subscribeMergedPiEvents({
          pool: daemonPool,
          projectFrame: projectEventFrame,
          ...position,
          retryBaseMs: eventStreamRetryBaseMs,
          // A sandbox daemon only reports on its own project's sessions.
          ownsSession: sandboxManager?.sessionOnDaemon,
          ...handlers,
        }),
        projectFrame: asIs,
        heartbeatMs: eventHeartbeatMs,
        maxBufferedBytes: eventStreamMaxBufferedBytes,
        registry: eventStreamRegistry,
        respondWithError,
      });
    } catch (error) {
      respondWithError(error);
    }
  });

  route('get', '/sessions', async (req, res) => {
    const { directory } = req.query;
    requireInput(directory === undefined || nonEmptyString(directory));
    // The owner's rows are the list (JSONL is the authority). Other
    // daemons only fill in `live`/`inputState` the owner lacks: daemons
    // still draining this folder after a switch, or, for the all-sessions
    // list, every project daemon (the main daemon lists every folder but
    // only knows its own residents). A failed other daemon leaves those
    // rows unknown.
    // Stamped with the stream of the daemon asked, under the folder's
    // routed spelling, taken before the request.
    const listDirectory = await routeDirectoryFor(directory);
    const others = directory
      ? daemonPool.drainingFor(listDirectory)
      : daemonPool.live().filter((item) => item.key !== MAIN_DAEMON_KEY);
    const owner = daemonFor(listDirectory);
    res.locals.stream = daemonPool.streamFor(listDirectory);
    const [result, ...otherLists] = await Promise.all([
      owner.request('sessions.list', { directory }),
      ...others.map(async ({ key, runtime }) => {
        const list = await runtime.request('sessions.list', { directory }).catch(() => null);
        try {
          return { stream: publicDaemonStreamId(key), streamEpoch: streamEpochField(list?.streamEpoch), items: projectSessionList(list?.sessions) };
        } catch {
          return { items: [] };
        }
      }),
    ]);
    const archived = await archiveStore.read();
    const incompleteEngines = listOf((engine) => (isValidEngineId(engine) ? engine : undefined))(result?.incompleteEngines);
    return withStream(res, {
      streamEpoch: nonEmptyString(result?.streamEpoch),
      incompleteEngines: incompleteEngines?.length > 0 ? incompleteEngines : undefined,
      sessions: mergeOtherDaemonsLiveState(projectSessionList(result?.sessions), otherLists)
        .map((item) => withArchived(withSandbox(item), archived)),
    });
  });

  // Registered before any `/api/pi/sessions/:id` route so `pending-input`
  // is not captured as a session id.
  route('get', '/sessions/pending-input', async () => {
    // Fan out to every live daemon. One failed (or malformed) daemon
    // must not empty the others' lists; the response then says
    // `incomplete` so clients do not treat its absent rows as cleared.
    // Each daemon numbers its own stream: the top-level cursor is the
    // main daemon's (absent when it failed), and a project daemon's
    // entries carry `stream`, with its cursor under `streams[stream]`.
    const daemons = daemonPool.live();
    if (daemons.length === 0) requireDaemon(null);
    const settled = await Promise.allSettled(daemons.map(async ({ runtime }) => (
      projectPendingInputList(await runtime.request('sessions.pendingInput'))
    )));
    const answered = settled.flatMap((item, position) => (item.status === 'fulfilled' ? [{ key: daemons[position].key, ...item.value }] : []));
    if (answered.length === 0) throw settled[0].reason;
    const main = answered.find(({ key }) => key === MAIN_DAEMON_KEY);
    const streams = answered.flatMap(({ key, sequence, streamEpoch }) => (
      key === MAIN_DAEMON_KEY ? [] : [[publicDaemonStreamId(key), { sequence, streamEpoch }]]
    ));
    return {
      sessions: answered.flatMap(({ key, sessions }) => (
        key === MAIN_DAEMON_KEY ? sessions : sessions.map((entry) => ({ ...entry, stream: publicDaemonStreamId(key) }))
      )),
      sequence: main?.sequence,
      streamEpoch: main?.streamEpoch,
      streams: streams.length > 0 ? Object.fromEntries(streams) : undefined,
      incomplete: flag(answered.length < daemons.length),
    };
  });

  /** Titles are written by the folder's owner even while the session's turn finishes elsewhere. */
  const requestTitle = async (req, command, payload, options) => {
    const { sessionId } = req.params;
    const directory = directoryFrom(req);
    return daemonFor(await sessionDaemonDirectory(sessionId, directory)).request(command, { sessionId, directory, ...payload }, options);
  };

  route('patch', '/sessions/:sessionId', async (req) => {
    const title = req.body?.title;
    requireInput(typeof title === 'string');
    await requestTitle(req, 'sessions.rename', { title });
  });

  // Rewrite a session's title from its conversation. The daemon reads the
  // conversation, generates, persists, and publishes `session.updated`; this
  // only routes it and reports the result.
  route('post', '/sessions/:sessionId/generate-title', async (req) => (
    pickAll(await requestTitle(req, 'sessions.generateTitle', {}, { timeoutMs: TITLE_GENERATION_TIMEOUT_MS }), { title: nonEmptyString })
  ));

  const sendSessionDetail = async (req, res) => {
    const detail = withSandbox(projectSessionDetail(await requestSession(req, res, 'sessions.open')));
    return withStream(res, withArchived(detail, await archiveStore.read()));
  };
  route('get', '/sessions/:sessionId', sendSessionDetail);
  route('get', '/sessions/:sessionId/snapshot', sendSessionDetail);

  route('get', '/sessions/:sessionId/messages', async (req, res) => {
    const { before, limit: rawLimit } = req.query;
    const limit = rawLimit === undefined ? undefined : Number(rawLimit);
    requireInput((before === undefined || nonEmptyString(before))
      && (rawLimit === undefined || (typeof rawLimit === 'string' && positiveInteger(limit) && limit <= 100)));
    return withStream(res, projectSessionDetail(await requestSession(req, res, 'sessions.messages', { before, limit })));
  });

  // Stop a draft session's runtime when its draft closes. Only a draft can be
  // discarded; any other session answers `{ discarded: false }` untouched.
  route('post', '/sessions/:sessionId/discard-draft', async (req, res) => {
    const result = await requestSession(req, res, 'sessions.discardDraft');
    return { discarded: result?.discarded === true };
  });

  route('delete', '/sessions/:sessionId', async (req, res) => {
    await requestSession(req, res, 'sessions.delete');
    try {
      await sessionShelfStore.remove(req.params.sessionId);
    } catch (error) {
      warn('[pi] could not remove a deleted session from the shelf')(error);
    }
    try {
      await onSessionDeleted(req.params.sessionId);
    } catch (error) {
      warn('[pi] could not drop a deleted session\'s plugin switches')(error);
    }
  });

  route('get', '/session-shelf', async () => ({ sessions: await sessionShelfStore.read() }));

  // Archive and shelf state are PiChamber metadata, not a Pi session mutation:
  // confirm the session exists without selecting or replacing the daemon's
  // active runtime. Answers the session's own folder.
  const requireListedSession = async (req) => {
    const directory = directoryFrom(req);
    const result = await (await daemonForClientDirectory(directory)).request('sessions.list', { directory });
    const item = projectSessionList(result?.sessions).find(({ session }) => session.id === req.params.sessionId);
    if (!item) throw codedError('INVALID_SESSION');
    return item.session.directory;
  };
  const setArchived = async (sessionId, archived, directory) => {
    await archiveStore.set(sessionId, archived);
    publishArchiveChange(sessionId, archived, directory);
  };

  route('post', '/sessions/:sessionId/shelf', async (req) => {
    const { sessionId } = req.params;
    // Older clients (the Settle release candidate) may still send `settled`:
    // 'settled' archives the session; 'active' and null do nothing. Remove
    // this mapping one release after Archive replaced Settle.
    const { settled, snoozedUntil } = bodyOf(req);
    requireInput((settled !== undefined || snoozedUntil !== undefined)
      && [undefined, null, 'settled', 'active'].includes(settled)
      && (snoozedUntil === undefined || snoozedUntil === null || positiveInteger(snoozedUntil)));
    const directory = await requireListedSession(req);
    if (settled === 'settled') await setArchived(sessionId, true, directory);
    const entry = snoozedUntil === undefined
      ? (await sessionShelfStore.read())[sessionId] ?? null
      : await sessionShelfStore.update(sessionId, { snoozedUntil });
    return { entry };
  });

  route('post', '/sessions/:sessionId/archive', async (req) => {
    const { archived } = bodyOf(req);
    requireInput(typeof archived === 'boolean');
    await setArchived(req.params.sessionId, archived, await requireListedSession(req));
  });

  route('post', '/sessions/:sessionId/editor-draft', async (req, res) => {
    const { text, revision, directory } = bodyOf(req);
    requireInput(string(text)?.length <= 100_000 && index(revision) !== undefined && isOptional('string', directory));
    await requestSession(req, res, 'extensions.draft', { text, revision });
  });

  route('get', '/extensions', async (req) => {
    requireInput(isOptional('string', req.query.directory));
    const directory = queryDirectory(req);
    return projectExtensionList(await (await daemonForClientDirectory(directory)).request('extensions.list', { directory }));
  });

  // Extension config (`pi config`, `pi list`, `pi remove`). Toggles and
  // removal change what code runs on this server; the daemon re-resolves
  // every id and enforces trust (session-daemon/extension-config.js).
  // Like resources, a project's own view and choices go to the daemon that
  // runs the project, so a sandboxed project is read by its sandbox daemon
  // and the main daemon never resolves it. Global choices and package removal
  // write Pi's agent folder, which a sandbox cannot write, so they stay with
  // the main daemon.
  route('get', '/extensions/config', async (req) => {
    const directory = readConfigDirectory(req.query.directory);
    const daemon = directory ? await daemonForClientDirectory(directory) : mainDaemon();
    return projectExtensionConfig(await daemon.request('extensions.config.list', { directory }));
  });

  route('put', '/extensions/config/:id', async (req) => {
    const change = readExtensionConfigChange(req);
    const daemon = change.scope === 'project' ? await daemonForClientDirectory(change.directory) : mainDaemon();
    return projectExtensionConfig(await daemon.request('extensions.config.set', change));
  });

  // `pi install npm:<name>`: a bare npm name only, in user or project scope.
  route('post', '/extensions/packages', async (req) => {
    const { name, scope, ...rest } = bodyOf(req);
    const directory = readConfigDirectory(rest.directory);
    requireInput(isValidNpmPackageName(name) && (scope === 'user' || (scope === 'project' && directory))
      && Object.keys(rest).every((key) => key === 'directory'));
    const result = await mainDaemon()
      .request('extensions.packages.install', { name, scope, directory }, { timeoutMs: PACKAGE_INSTALL_TIMEOUT_MS });
    return { ...projectExtensionConfig(result), installedId: extensionConfigId(result.installedId) };
  });

  const changePackage = async (req, command, options) => {
    const payload = { id: readExtensionConfigId(req), directory: readConfigDirectory(req.query.directory) };
    return projectExtensionConfig(await mainDaemon().request(command, payload, options));
  };
  // `pi update <source>` for one configured npm or git package.
  route('post', '/extensions/packages/:id/update', (req) => (
    changePackage(req, 'extensions.packages.update', { timeoutMs: PACKAGE_INSTALL_TIMEOUT_MS })
  ));
  route('delete', '/extensions/packages/:id', (req) => changePackage(req, 'extensions.packages.remove'));

  // Pi's colours for extension surfaces drawn with the given terminal
  // colours (session-daemon/extension-palette.js).
  route('post', '/extensions/palette', async (req) => {
    const terminal = readTerminalColors(req.body?.terminal);
    return projectExtensionPalette(await mainDaemon().request('extensions.palette', { terminal }));
  });

  route('post', '/extensions/respond', async (req) => {
    const { requestId, sessionId, directory, cancelled, confirmed, value, note, values } = bodyOf(req);
    requireInput(nonEmptyString(requestId) && isOptional('string', directory) && isOptionalUpTo(256, sessionId)
      // A `choose` answer: the choice id travels as `value`, with an optional note.
      && (note === undefined || (string(note)?.length <= MAX_EXTENSION_CHOICE_NOTE_CHARS && string(value)?.length <= MAX_EXTENSION_CHOICE_ID_CHARS))
      && (values === undefined || (isRecord(values) && Object.entries(values)
        .every(([key, entry]) => key.length > 0 && key.length <= 128 && string(entry)?.length <= 8_000))));
    const answer = {
      requestId,
      // The daemon finds the dialog by its request id, and it checks any
      // folder it is given before it settles one: a session's folder that
      // is gone, or outside the sandbox that holds the dialog, would fail
      // every retry. With a session id the folder only routes the answer.
      directory: sessionId ? undefined : nonEmptyString(directory),
      cancelled: flag(cancelled),
      confirmed: flag(confirmed),
      value: string(value),
      note,
      values,
    };
    // The dialog lives in the daemon that runs its session. With the
    // session's id the answer is routed like any session operation, by the
    // transcript's folder while a project is sandboxed. Without it, a
    // client that names no folder would always reach the main daemon, and
    // a question from a sandboxed session would never be answered.
    const answerIn = async () => {
      // A session still finishing its turn in a daemon it is leaving runs
      // only there, so only there can its dialog be. It is asked alone and
      // before any folder is worked out: a failing transcript lookup cannot
      // strand the answer, and a sandbox that cannot start is never asked.
      const draining = sessionId ? sandboxManager?.drainingSession(sessionId) : undefined;
      if (draining) return draining.runtime.request('extensions.respond', answer);
      const route = sessionId
        ? await sessionDaemonDirectory(sessionId, nonEmptyString(directory))
        : await routeDirectoryFor(directory);
      // Daemons that drain this folder are asked first: its new owner may be
      // a sandbox that is not running (or cannot start). Request ids are
      // unique, so asking each in turn cannot answer the wrong dialog.
      for (const { runtime } of route ? daemonPool.drainingFor(route) : []) {
        const result = await runtime.request('extensions.respond', answer).catch(() => null);
        if (result?.resolved === true) return result;
      }
      return daemonFor(route).request('extensions.respond', answer);
    };
    if ((await answerIn())?.resolved !== true) throw codedError('EXTENSION_DIALOG_NOT_PENDING');
  });

  // A click on a composer control an extension declared. The daemon picks the
  // command from its own copy of the control; the browser only names the
  // control and the value it wants. Routed like any session operation: by the
  // transcript's folder, or for a draft (nothing on disk yet) by the folder
  // the client names. A control runs a command, so a session waiting to switch
  // daemons refuses it until it has moved.
  route('post', '/extensions/control', async (req, res) => {
    const { id, value } = bodyOf(req);
    const { sessionId, clientId, directory } = readExtensionClick(bodyOf(req));
    requireInput(stringUpTo(64)(id) && (typeof value === 'boolean' || isOptionalUpTo(64, value)));
    const { runtime } = await sessionDaemon(res, sessionId, 'extensions.control', directory);
    const result = await runtime.request('extensions.control', { sessionId, id, value, clientId });
    return { ran: result?.ran === true };
  });

  // A click on a card action: the extension's own command,
  // which the daemon runs only when the session's extensions register it
  // (`COMMAND_UNAVAILABLE`, 409, otherwise). Same name rule as composer
  // controls (extension-commands.js).
  route('post', '/extensions/command', async (req, res) => {
    const { command, args } = bodyOf(req);
    const click = readExtensionClick(bodyOf(req));
    requireInput(parseExtensionCommandName(command) && isOptionalUpTo(4096, args));
    const { runtime } = await sessionDaemon(res, click.sessionId, 'extensions.command', click.directory);
    const result = await runtime.request('extensions.command', { ...click, command, args });
    return { ran: result?.ran === true };
  });

  route('post', '/sessions/:sessionId/extensions/custom/:action', async (req, res) => {
    const { action } = req.params;
    const result = await requestSession(req, res, `extensions.custom.${action}`, readCustomSurfaceAction(action, req.body));
    // The browser drops a surface that already closed without retrying.
    const isOpen = ['accepted', 'closed', 'focused', 'refreshed'].some((outcome) => result?.[outcome] === true);
    if (!isOpen) throw codedError('EXTENSION_SURFACE_NOT_OPEN');
  });

  route('get', '/sessions/:sessionId/tree', async (req, res) => projectSessionTree(await requestSession(req, res, 'sessions.tree')));

  route('post', '/sessions/:sessionId/navigate', async (req, res) => {
    const result = await requestSession(req, res, 'sessions.navigate', { messageId: req.body?.messageId });
    return withStream(res, { ...projectSessionDetail(result), navigation: projectNavigation(result.navigation) });
  });

  for (const [suffix, command] of [['fork', 'sessions.fork'], ['clone', 'sessions.clone']]) {
    route('post', `/sessions/:sessionId/${suffix}`, async (req, res) => {
      const detail = withSandbox(projectSessionDetail(await requestSession(req, res, command, bodyOf(req))));
      res.status(201);
      return withStream(res, detail);
    });
  }

  for (const [suffix, command] of [['prompt', 'sessions.prompt'], ['steer', 'sessions.steer'], ['follow-up', 'sessions.followUp']]) {
    route('post', `/sessions/:sessionId/${suffix}`, async (req, res) => {
      const payload = bodyOf(req);
      requireInput(isValidStreamEpoch(payload.streamEpoch)
        && (payload.operationId === undefined || isValidSendOperationId(payload.operationId))
        && (payload.messageId === undefined || entryId(payload.messageId)));
      const attachmentIds = listOf((attachment) => pickAll(attachment, { id: string }).id)(payload.attachments);
      requireShape(attachmentIds || payload.attachments === undefined);
      const result = await requestSession(req, res, command, {
        ...payload,
        // Resolve happens before the daemon call; consume below is
        // idempotent (retired entries resolve), so a deduplicated replay
        // of an already-consumed attachment still returns the receipt.
        attachments: attachmentIds && await attachmentStore.resolve(attachmentIds),
      });
      requireShape(result?.accepted === true && typeof result.messageId === 'string');
      await attachmentStore.consume?.(attachmentIds ?? []);
      await bringBackForActivity(req.params.sessionId);
      res.status(202);
      return { accepted: true, messageId: result.messageId, deduplicated: flag(result.deduplicated) };
    });
  }

  // Exact read-only receipt lookup for an uncertain send. The client passes
  // the full `kind + sessionId + operationId + streamEpoch` identity; the daemon never
  // invokes Pi and never mutates the registry except bounded expiry
  // eviction. Missing epoch deliberately returns unknown: it cannot identify
  // a daemon lifetime and therefore cannot prove acceptance.
  route('post', '/sessions/:sessionId/send-receipt', async (req, res) => {
    const { sessionId } = req.params;
    const { kind, operationId, streamEpoch } = bodyOf(req);
    requireInput(['prompt', 'steer', 'followUp'].includes(kind) && isValidSendOperationId(operationId)
      && (streamEpoch === undefined || isValidStreamEpoch(streamEpoch)));
    // A session still finishing its turn in a draining daemon has its
    // receipts there.
    const daemon = await sessionDaemon(res, sessionId, 'sessions.sendReceipt', directoryFrom(req));
    const result = await daemon.runtime.request('sessions.sendReceipt', {
      kind,
      sessionId,
      operationId,
      streamEpoch: await sendEpochFor(sessionId, streamEpoch, daemon),
    });
    const { status } = pickAll(result, { status: oneOf('accepted', 'pending', 'expired', 'unknown') });
    return { status, receipt: status === 'accepted' && isRecord(result.receipt) ? result.receipt : undefined };
  });

  for (const [suffix, command] of [['abort', 'sessions.abort'], ['model', 'sessions.setModel'], ['thinking', 'sessions.setThinking']]) {
    route('post', `/sessions/:sessionId/${suffix}`, async (req, res) => {
      await requestSession(req, res, command, bodyOf(req));
    });
  }

  // User shell commands (`!cmd` / `!!cmd`). Acceptance is not completion:
  // output and the recorded result arrive as `session.bash*` events.
  route('post', '/sessions/:sessionId/bash', async (req, res) => {
    const { command, excludeFromContext, clientId } = bodyOf(req);
    requireInput(stringUpTo(BASH_COMMAND_MAX_CHARS)(command)?.trim() && isOptional('boolean', excludeFromContext));
    const result = await requestSession(req, res, 'sessions.bash', {
      command,
      excludeFromContext: flag(excludeFromContext),
      clientId: stringUpTo(128)(clientId),
    });
    requireShape(result?.accepted === true && typeof result.id === 'string');
    await bringBackForActivity(req.params.sessionId);
    res.status(202);
    return { accepted: true, id: result.id };
  });

  route('post', '/sessions/:sessionId/bash/abort', async (req, res) => {
    await requestSession(req, res, 'sessions.abortBash');
  });

  route('post', '/sessions/:sessionId/compact', async (req, res) => {
    const result = await requestSession(req, res, 'sessions.compact', bodyOf(req));
    requireShape(result?.accepted === true);
    res.status(202);
    return { accepted: true };
  });

  route('post', '/attachments', async (req, res) => {
    const attachment = pickAll(req.is('application/octet-stream')
      ? await attachmentStore.createFromStream({ ...readAttachmentHeaders(req), stream: req })
      : await attachmentStore.create(req.body ?? {}), { id: string, name: string, mime: string, size: integer, expiresAt: number });
    res.status(201);
    return { attachment };
  });

  route('delete', '/attachments/:attachmentId', async (req) => {
    await attachmentStore.remove(req.params.attachmentId);
  });

  route('post', '/sessions', async (req, res) => {
    const input = bodyOf(req);
    const cwd = nonEmptyString(input.cwd) ?? nonEmptyString(input.directory);
    requireInput(cwd);
    const routeCwd = await routeDirectoryFor(cwd);
    res.locals.stream = daemonPool.streamFor(routeCwd);
    // A fresh session is not necessarily empty: extensions may append
    // entries or messages from `session_start`. Project it exactly like a
    // session read so those items, the stream epoch, and extension UI state
    // reach the client instead of failing creation.
    const detail = projectSessionDetail(await daemonFor(routeCwd).request('sessions.create', { ...input, cwd }));
    res.status(201);
    return withStream(res, withSandbox(detail));
  });

  return {
    dispose: () => attachmentStore.dispose?.(),
    /** End every live event stream (active or still opening) during shutdown. */
    closeEventStreams: () => eventStreamRegistry.closeAll(),
    // Whether any device holds a live `/api/pi/events` stream (Open request delivery).
    hasLiveEventStreams: () => eventStreamRegistry.size > 0,
  };
};
