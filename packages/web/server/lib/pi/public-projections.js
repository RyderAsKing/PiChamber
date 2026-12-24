import { projectUsage } from './usage.js';
import { isPiThinkingLevel } from './thinking-levels.js';
import { isValidNpmPackageName, projectCustomSurfaces, projectExtensionChooseFields, sanitizeExtensionFormFields } from './extension-protocol.js';
import { ENGINE_HANDLER_COMMANDS, isValidEngineId } from './session-daemon/session-engines.js';
import { MAX_CONTROLS_PER_SESSION, parseComposerControl } from './session-daemon/extension-controls.js';
import { MAX_PANELS_PER_SESSION, normalizeExtensionPanel } from './session-daemon/extension-panels.js';
import { EXTENSION_COMMAND_NAME_PATTERN } from './extension-commands.js';
import {
  amount,
  asIs,
  boolean,
  clipped,
  codedError,
  flag,
  index,
  integer,
  isOptional,
  isRecord,
  listOf,
  matching,
  nonEmptyClipped,
  nonEmptyString,
  number,
  oneOf,
  pick,
  pickAll,
  positiveInteger,
  reasonCode,
  requireShape,
  string,
  stringUpTo,
  wholeAmount,
  wholeNumber,
} from './public-fields.js';

// What the browser sees of a daemon's answers. Every field is named here and
// read through public-fields.js; nothing else a daemon says leaves the server.

export const projectModelRef = (value) => (typeof value?.providerId === 'string' && typeof value.modelId === 'string'
  ? { providerId: value.providerId, modelId: value.modelId }
  : undefined);
export const projectError = (value) => (typeof value?.code === 'string' ? pick(value, { code: string, message: string }) : undefined);
export const usage = (value) => projectUsage(value) ?? undefined;
export const streamEpochField = stringUpTo(128);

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
export const projectRunningCommand = (lifecycle, value) => (lifecycle === 'busy' ? matching(/^\/\S{1,127}$/)(value) : undefined);

export const projectRetryInfo = (value) => (value && typeof value === 'object'
  ? pick(value, { attempt: positiveInteger, next: amount, message: string })
  : undefined);

const COMPACTION_PHASES = ['running', 'retrying', 'completed', 'failed', 'aborted'];
export const projectCompactionInfo = (value) => (COMPACTION_PHASES.includes(value?.phase)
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
export const projectActivity = (value, fallbackLifecycle) => {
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
export const mergeOtherDaemonsLiveState = (items, others) => {
  const byId = new Map();
  for (const { stream, streamEpoch, items: otherItems } of others) {
    for (const { session, live, inputState } of otherItems) {
      if ((live || inputState) && !byId.get(session.id)?.live) byId.set(session.id, { live, inputState, stream, streamEpoch });
    }
  }
  return items.map((item) => (item.live || item.inputState ? item : { ...item, ...byId.get(item.session.id) }));
};

export const projectSessionList = (sessions) => {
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
export const projectPendingInputSummary = (value) => {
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

export const projectPendingInputList = (value) => {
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

export const projectNavigation = (value) => {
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
export const projectFilePart = (part) => ({
  type: 'file',
  id: part.id,
  index: part.index,
  ...pick(part, {
    mime: stringUpTo(200),
    filename: stringUpTo(2048),
    url: (url) => (stringUpTo(8_000_000)(url)?.startsWith('data:') ? url : undefined),
  }),
});

export const TOOL_RESULT_FIELDS = {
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

export const projectSessionDetail = (value) => {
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
    readOnlyReason: value.readOnly === true ? reasonCode(value.readOnlyReason) : undefined,
    streamEpoch: streamEpochField(value.streamEpoch),
  };
};

export const projectProviders = (value) => {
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

export const projectEngines = (value) => {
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

export const projectProviderConfig = (value) => {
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

export const projectProviderStatus = (value) => pickAll(value, { providerId: string, authenticated: boolean });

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

export const projectProviderLogin = (value) => ({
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
export const projectPiSettings = (value) => {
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

export const projectResources = (value) => {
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

export const projectSessionTree = (value) => {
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

export const hexColor = matching(/^#[0-9a-f]{6}$/i);
const PALETTE_TOKEN_PATTERN = /^[A-Za-z]{1,40}$/;

/** Pi's theme name, appearance, optional page background and token colours. */
export const projectExtensionPalette = (result) => {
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
export const extensionConfigId = matching(/^[A-Za-z0-9_-]{43}$/);
const npmPackageName = (value) => (isValidNpmPackageName(value) ? value : undefined);
const packageVersion = matching(/^[0-9A-Za-z.+-]{1,64}$/);
const extensionConfigScope = oneOf('user', 'project');
export const extensionConfigOverride = oneOf('inherit', 'load', 'unload');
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

export const projectExtensionConfig = (result) => {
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
export const BASH_COMMAND_MAX_CHARS = 100_000;
export const bashOutput = (value) => string(value)?.slice(-64 * 1024);
export const nonEmptyBashOutput = (value) => bashOutput(nonEmptyString(value));
export const bashId = stringUpTo(128);

export const projectBashExecution = (value) => {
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

export const projectBashRecord = (message) => {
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

export const extensionKey = stringUpTo(128);

/** Extension text on one line, without control characters. */
export const oneLine = (value, max) => string(value)?.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
// The working text keeps ESC, so its terminal colours survive.
export const workingText = (value) => string(value)?.replace(/[\u0000-\u001a\u001c-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, 200);

const DIALOG_TEXT_CHARS = 10_000;

/** A question an extension asks, or null when it could not be shown or answered. */
export const projectExtensionDialog = (value) => {
  const dialog = pick(value, {
    requestId: stringUpTo(512),
    method: oneOf('select', 'confirm', 'input', 'editor', 'form', 'choose'),
  });
  if (Object.keys(dialog).length < 2) return null;
  const chooseFields = dialog.method === 'choose' ? projectExtensionChooseFields(value) : undefined;
  if (chooseFields?.choices.length === 0) return null;
  return {
    ...dialog,
    // Extensions put a whole request in the title (#234), or none at all. The
    // turn waits for the answer, so a dialog is never dropped over its title.
    title: clipped(DIALOG_TEXT_CHARS)(value.title) ?? '',
    ...chooseFields,
    ...pick(value, {
      message: clipped(DIALOG_TEXT_CHARS),
      // Bounded so a question stays far below the event stream's buffer limit.
      options: listOf(clipped(2_000), 500),
      placeholder: clipped(512),
      prefill: clipped(DIALOG_TEXT_CHARS),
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
export const projectComposerControl = (value) => {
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
