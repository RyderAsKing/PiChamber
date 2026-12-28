// The Pi session daemon: it hosts Pi in its own process and answers the
// PiChamber server over a private socket. This file puts the modules that do
// the work together and lists the commands they answer.
import { join } from 'node:path';
import { createAgentSessionServices, getAgentDir, SessionManager } from '@earendil-works/pi-coding-agent';

import { resolvePiChamberDataDir } from '../../pichamber-data-dir.js';
import { createPiModelConfigStore } from '../model-config-store.js';
import { createTrustAskReader } from '../sandbox/trust-ask.js';
import { createSmallModelGenerator } from '../small-model-generation.js';
import { createSessionTitleGenerator } from '../title-generation.js';
import { prepareAttachments, redactAttachmentPaths, redactAttachmentValues } from './attachments.js';
import { getPiRuntimeExtensionFactories } from './builtin-extensions.js';
import { createDaemonOwnership } from './daemon-ownership.js';
import { createDaemonSocket } from './daemon-socket.js';
import { createEventStream } from './event-stream.js';
import { createExtensionBridge } from './extension-bridge.js';
import { createExtensionCustomHost } from './extension-custom-host.js';
import { createExtensionMessageRenderer } from './extension-message-render.js';
import { createExtensionRequests } from './extension-requests.js';
import { createExtensionSettings } from './extension-settings.js';
import { createExtensionTheme } from './extension-theme.js';
import { createExtensionToolRenderer, installExtensionGlobalTheme } from './extension-tool-render.js';
import { resolveExtensionMode as readExtensionMode } from './extension-ui-mode.js';
import { invalidArgument, isId, isLocalSessionDaemonEndpoint, SessionDaemonProtocolError } from './ipc-protocol.js';
import { createMessageEntryAliases } from './message-entry-aliases.js';
import { createOpenRequests } from './open-request.js';
import { createPendingInputIndex } from './pending-input.js';
import { createPiConfigWrites } from './pi-config-writes.js';
import { createPiLogin } from './pi-login.js';
import { createPiProviders } from './pi-providers.js';
import { createPiResources } from './pi-resources.js';
import { createPiSessionEvents } from './pi-session-events.js';
import { createPiSessionRuntime } from './pi-session-runtime.js';
import { createPiSettings } from './pi-settings.js';
import { createPluginHost } from './plugin-host.js';
import { withReadOnlyAuth } from './read-only-auth.js';
import { createRuntimeRefresh } from './runtime-refresh.js';
import { createSessionActivity } from './session-activity.js';
import { createSessionCatalog } from './session-catalog.js';
import { createSessionDetail } from './session-detail.js';
import { createSessionDirectories } from './session-directories.js';
import { createSessionEngineRouter } from './session-engine-router.js';
import { createSessionEngineRegistry, logSessionEngineError } from './session-engines.js';
import { createSessionInput } from './session-input.js';
import {
  createPiSessionJsonlListCache,
  getPiSessionDirectory,
  listPiSessionJsonlDirectory,
  validatePiSessionJsonlDirectory,
} from './session-jsonl.js';
import { createResidentLeases } from './session-lease.js';
import { createSessionLifecycle } from './session-lifecycle.js';
import { createSessionModel } from './session-model.js';
import { createSessionResidency } from './session-residency.js';
import { createSessionTitles } from './session-titles.js';
import { createSessionTranscript } from './session-transcript.js';
import { createSessionTree } from './session-tree.js';
import { createToolPresentation } from './tool-presentation.js';
import { createUserBash } from './user-bash.js';

const SEND_COMMANDS = new Set(['sessions.prompt', 'sessions.steer', 'sessions.followUp']);
/** Commands that keep their session in memory while they run. */
const HOLDING_COMMANDS = new Set([
  ...SEND_COMMANDS,
  'extensions.draft', 'extensions.control', 'extensions.command',
  'sessions.open', 'sessions.messages', 'sessions.tree', 'sessions.navigate', 'sessions.fork', 'sessions.clone',
  'sessions.abort', 'sessions.setModel', 'sessions.setThinking', 'sessions.compact', 'sessions.bash',
  'sessions.abortBash', 'sessions.delete', 'sessions.rename', 'sessions.generateTitle',
]);

const createListStored = () => {
  const cache = createPiSessionJsonlListCache();
  return (options) => listPiSessionJsonlDirectory({ ...options, cache });
};

const validateOptions = ({ endpoint, platform, credential, cwd, idleTimeoutMs, sendOperationTtlMs, engines }) => {
  const checks = [
    [isLocalSessionDaemonEndpoint(endpoint, platform), 'INVALID_ENDPOINT', 'The session daemon endpoint must be local.'],
    [isId(credential) && credential.length >= 16, 'INVALID_CREDENTIAL', 'The session daemon credential is invalid.'],
    [isId(cwd), 'INVALID_CWD', 'The session daemon working directory is invalid.'],
    [Number.isFinite(idleTimeoutMs) && idleTimeoutMs >= 0, 'INVALID_IDLE_TIMEOUT', 'The session daemon idle timeout is invalid.'],
    [Number.isFinite(sendOperationTtlMs) && sendOperationTtlMs > 0, 'INVALID_SEND_OPERATION_TTL', 'The session daemon send operation ttl is invalid.'],
    [Array.isArray(engines) && engines.every((factory) => typeof factory === 'function'), 'INVALID_ENGINES', 'The session engine list is invalid.'],
  ];
  for (const [isValid, code, message] of checks) if (!isValid) throw new SessionDaemonProtocolError(code, message);
};

/**
 * Only daemon-process.js runs one outside tests. A sandbox daemon works on a
 * shadow agent folder, so it gets the real one as `leaseAgentDir`, its own
 * `leaseScope`, and `readOnlyAuth`, since it may not write auth.json. The main
 * daemon gets `isSandboxedDirectory`, the folders sandbox daemons own.
 */
export function createSessionDaemon({
  endpoint,
  credential,
  cwd,
  agentDir = getAgentDir(),
  leaseAgentDir = agentDir,
  leaseScope,
  readOnlyAuth = false,
  isSandboxedDirectory = () => false,
  profileKey,
  serverInstanceId,
  serverPid,
  daemonId,
  daemonRuntime,
  buildId,
  healthMetadata = {},
  onOwnershipClaim,
  onShutdown,
  engines = [],
  idleTimeoutMs = 5 * 60 * 1_000,
  sendOperationTtlMs = 10 * 60 * 1_000,
  platform = process.platform,
  // What tests replace: Pi, its files, and the user's settings.
  createRuntime: startRuntime = createPiSessionRuntime,
  createServices: startServices = createAgentSessionServices,
  createTrustStore,
  listSessions = createListStored(),
  renamePersistedSession = ({ sessionFile, title, cwd: directory }) => {
    SessionManager.open(sessionFile, getPiSessionDirectory({ cwd: directory, agentDir }), directory).appendSessionInfo(title);
  },
  modelConfigStore = createPiModelConfigStore({ file: join(agentDir, 'models.json') }),
  isTrustAskDirectory = createTrustAskReader({ dataDir: resolvePiChamberDataDir() }),
  resolveExtensionMode = () => readExtensionMode({ dataDir: resolvePiChamberDataDir() }),
  resolveExtensionPalette,
  readTitleSettings,
  titleGenerator,
} = {}) {
  validateOptions({ endpoint, platform, credential, cwd, idleTimeoutMs, sendOperationTtlMs, engines });
  let started = false;
  let stopping = false;

  // The process and its place in the world.
  const ownership = createDaemonOwnership({ profileKey, daemonId, serverInstanceId, serverPid, onClaim: onOwnershipClaim, onShutdown });
  const leases = createResidentLeases({ agentDir: leaseAgentDir, scope: leaseScope, getOwner: () => ownership.leaseOwner });
  const directories = createSessionDirectories({
    cwd,
    agentDir,
    isSandboxed: isSandboxedDirectory,
    isTrustAsk: isTrustAskDirectory,
    ...(createTrustStore ? { createTrustStore } : {}),
  });
  const stream = createEventStream({
    isDraft: (sessionId) => residency.drafts.has(sessionId),
    defaultSessionId: () => residency.active?.session.sessionId,
    defaultDirectory: directories.defaultDirectory,
    attachFrames: (socket, sessionId, { replayed, resync }) => {
      if (!replayed) sendSnapshot(socket, sessionId, { resync });
      // Frames are not replayed, so a client starts from each surface's full one.
      for (const { sessionId: owner, payload } of customHost.keyframes(sessionId)) {
        stream.nextSequence();
        stream.sendTo(socket, 'extension.custom.frame', { sessionId: owner, directory: residency.directoryOf(owner), ...payload });
      }
    },
  });
  const { publish } = stream;
  const publishError = (source, event, error, sessionId) => publish('extension.error', {
    source,
    event,
    message: String(error?.message ?? error ?? 'Extension component error.'),
  }, sessionId, residency.directoryOf(sessionId));

  // What sessions do, and what they ask the user.
  const activity = createSessionActivity({ publish });
  const touch = (sessionId) => residency.idle.touch(sessionId);
  const pendingInput = createPendingInputIndex({ publish, onHostedSessionSettled: touch });
  const userBash = createUserBash({
    publish,
    redact: redactAttachmentPaths,
    onSettled: (sessionId) => {
      touch(sessionId);
      void refresh.applyPending();
    },
  });
  const aliases = createMessageEntryAliases();
  const tools = createToolPresentation({ platform });

  // Extensions.
  const pluginHost = createPluginHost();
  const theme = createExtensionTheme();
  installExtensionGlobalTheme(theme);
  const toolRenderer = createExtensionToolRenderer({ theme });
  const messageRenderer = createExtensionMessageRenderer({ theme, redactAttachmentPaths });
  const customHost = createExtensionCustomHost({
    publish,
    publishTransient: stream.publishTransient,
    pendingInput,
    agentDir,
    theme,
    directoryForSession: (sessionId) => residency.directoryOf(sessionId),
    redactLine: redactAttachmentPaths,
    describeOrigin: activity.surfaceOrigin,
    openerClientFor: (sessionId) => activity.of(sessionId).inputClientId,
    onSettled: touch,
    onError: (sessionId, stage, error) => publishError('extension.custom', stage, error, sessionId),
  });
  const extensions = createExtensionBridge({
    publish,
    resolveDirectory: directories.resolveDirectory,
    redactAttachmentPaths,
    redactAttachmentValues,
    findRuntimeBySessionId: (sessionId) => residency.find(sessionId),
    findStartingSession: (sessionId) => residency.startingSession(sessionId),
    getDefaultDirectory: directories.defaultDirectory,
    getSequence: () => stream.sequence,
    // As `pi.appendEntry` does, for `pichamber.card()`, which has the session
    // but not the extension's `pi`. It works in `session_start` too, before
    // the runtime is registered.
    appendSessionEntry: ({ sessionId, sessionManager }, customType, data) => {
      const entry = sessionManager.getEntry(sessionManager.appendCustomEntry(customType, data));
      if (entry) onSessionEvent(sessionId, { type: 'entry_appended', entry }, sessionManager.getCwd());
    },
    renderExtensionMessage: messageRenderer.renderMessage,
    requestSessionShutdown: (sessionId) => { activity.of(sessionId).shutdownRequested = true; },
    pendingInput,
    customHost,
    resolveExtensionMode,
  });

  // Sessions in memory.
  const createServices = readOnlyAuth ? withReadOnlyAuth(startServices) : startServices;
  const createRuntime = (options, hooks) => startRuntime(options, {
    createServices,
    pluginExtensionFactories: pluginHost.extensionFactories,
    createExtensionBindings: extensions.buildExtensionBindings,
    ...hooks,
  });
  const findStored = (...query) => catalog.find(...query);
  const settleControls = (sessionId) => input.settleControls(sessionId);
  const residency = createSessionResidency({
    agentDir,
    idleTimeoutMs,
    directories,
    leases,
    activity,
    publish,
    createRuntime,
    createExtensionBindings: extensions.buildExtensionBindings,
    findStored,
    onSessionEvent: (...event) => onSessionEvent(...event),
    settleControls,
    forgetDetails: ({ cwd: directory, sessionId }) => {
      aliases.clearSession({ cwd: directory, sessionId });
      titles.forget(sessionId);
      userBash.clearSession(sessionId);
      toolRenderer.clearSession(sessionId);
    },
    pendingInput,
    userBash,
    customHost,
    extensions,
    toolRenderer,
  });
  const refresh = createRuntimeRefresh({
    residency,
    extensions,
    publish,
    onReloaded: tools.forgetSkills,
  });

  // Sessions as clients see and use them.
  const catalog = createSessionCatalog({
    agentDir, directories, residency, activity, pendingInput, getSequence: () => stream.sequence, listStored: listSessions,
  });
  const transcript = createSessionTranscript({ activity, tools, toolRenderer, messageRenderer });
  const detail = createSessionDetail({
    residency, directories, activity, stream, transcript, extensions, pendingInput, userBash, findStored,
  });
  const model = createSessionModel({
    publish,
    isObserved: (runtime) => residency.find(runtime.session.sessionId) === runtime,
  });
  const titles = createSessionTitles({
    directories,
    residency,
    findStored,
    publish,
    generate: titleGenerator ?? createSessionTitleGenerator({
      generate: createSmallModelGenerator({ agentDir, createServices }),
      redact: redactAttachmentPaths,
    }),
    renameStored: renamePersistedSession,
    readUnpushedSettings: readTitleSettings,
    isStopping: () => stopping,
  });
  const input = createSessionInput({
    residency, refresh, activity, stream, extensions, model, titles, userBash, sendOperationTtlMs,
  });
  const lifecycle = createSessionLifecycle({
    agentDir, directories, leases, residency, refresh, createRuntime, findStored, model, titles, detail, aliases, extensions, pendingInput, settleControls,
  });
  const tree = createSessionTree({ residency, detail, aliases });
  const onSessionEvent = createPiSessionEvents({ stream, activity, residency, refresh, extensions, tools, toolRenderer, aliases, titles });

  // Pi's configuration.
  const configWrites = createPiConfigWrites({ agentDir });
  const providers = createPiProviders({ agentDir, directories, residency, refresh, modelConfig: modelConfigStore });
  const login = createPiLogin({ residency });
  const settings = createPiSettings({ agentDir, directories, configWrites, refresh, resolvePalette: resolveExtensionPalette });
  const resources = createPiResources({
    agentDir,
    directories,
    residency,
    refresh,
    configWrites,
    createServices: async ({ cwd: directory }) => createServices({
      cwd: directory,
      agentDir,
      resourceLoaderOptions: { extensionFactories: [...await getPiRuntimeExtensionFactories(), ...pluginHost.extensionFactories()] },
    }),
  });
  const extensionSettings = createExtensionSettings({ agentDir, directories, configWrites, residency, refresh, pluginHost });
  const extensionRequests = createExtensionRequests({ directories, residency, extensions, customHost });
  const openRequests = createOpenRequests({ residency, stream });

  // Sessions of other engines.
  let engineRegistry;
  const engineRouter = createSessionEngineRouter({
    getRegistry: () => engineRegistry,
    resolveDirectory: directories.resolveDirectory,
    resolveSessionStoreDirectory: directories.resolveStoreDirectory,
    sessionInput: input.send,
    redact: redactAttachmentValues,
    createError: (code, message) => new SessionDaemonProtocolError(code, message),
    publish,
    getStreamEpoch: () => stream.epoch,
    allocateSequence: stream.nextSequence,
    pendingInput,
    getSequence: () => stream.sequence,
  });
  const sendSnapshot = (socket, sessionId, { resync }) => {
    const snapshot = engineRouter.snapshotEvent(sessionId, { resync });
    if (snapshot) stream.sendTo(socket, 'session.snapshot', snapshot.payload);
    else detail.sendSnapshot(socket, sessionId, { resync });
  };

  const describeHealth = (payload) => ({
    state: 'ready',
    sessionId: residency.currentSessionId,
    lastSequence: stream.sequence,
    streamEpoch: stream.epoch,
    // A server stops an idle project daemon only when this is zero.
    residentSessions: residency.size,
    // Computed only when a server is deciding whether to replace a leftover
    // daemon whose PI_OFFLINE mode changed, so routine health probes do not
    // poll extension liveness providers (session-liveness.js).
    ...(payload?.includeBusySessions ? { busySessions: residency.countBusy() } : {}),
    capabilities: ['events.streamEpoch', ...Object.keys(commands).filter((command) => command !== 'runtime.health')],
    ...healthMetadata,
    ...(profileKey ? { profileKey } : {}),
    ...(daemonId ? { daemonId } : {}),
    ...ownership.owner,
    ...(daemonRuntime ? { runtime: daemonRuntime } : {}),
    ...(buildId ? { buildId } : {}),
  });

  /** Tell every device that the server changed a session's archive mark, which it keeps itself. */
  const publishArchive = ({ sessionId, archived, directory }) => {
    if (!isId(sessionId, 256) || typeof archived !== 'boolean') throw invalidArgument('A session id and an archived flag are required.');
    publish('session.archive', { archived }, sessionId, isId(directory, 4096) ? directory : residency.find(sessionId)?.cwd);
    return { published: true };
  };

  /** Change what a session runs with. A client's choice is not credited to an extension command it overlaps. */
  const choose = (apply) => async (payload, directory) => {
    const runtime = await residency.open(payload.sessionId, directory);
    activity.of(payload.sessionId).clientModelChanges += 1;
    await apply(runtime, payload);
  };

  // An answer names the stream it was read from, so a client can drop one from
  // a daemon that is gone.
  const inThisEpoch = (answer) => async (...request) => ({ ...await answer(...request), streamEpoch: stream.epoch });
  const send = (delivery) => (payload) => input.send({ ...payload, sessionId: payload.sessionId || residency.currentSessionId }, delivery);

  // `(payload, directory) => result`, where `directory` is the folder the
  // payload names, if any. `runtime.health` announces them all.
  const commands = {
    'runtime.health': describeHealth,
    'runtime.claim': ownership.claim,
    'runtime.shutdown': ownership.shutDown,
    'projects.list': () => ({
      projects: directories.known.map((directory) => ({ directory, selected: directory === directories.active })),
    }),
    'projects.select': async (payload) => {
      const directory = await directories.resolveDirectory(payload.directory);
      directories.activate(directory);
      return { directory };
    },
    'engines.list': () => engineRouter.describe(),
    'providers.list': async (payload) => engineRouter.mergeProviders(await providers.list(payload.directory)),
    'providers.refresh': (payload) => providers.refresh(payload.directory),
    'providers.config.get': providers.readConfig,
    'providers.models.set': providers.setModels,
    'providers.models.add': providers.addModel,
    'providers.oauth.refresh': providers.refreshTokens,
    'providers.hosts': providers.listHosts,
    'providers.status': login.status,
    'providers.login': login.start,
    'providers.login.respond': login.respond,
    'providers.login.status': login.readAttempt,
    'providers.logout': login.logout,
    'settings.get': (payload) => settings.read(payload.directory),
    'settings.set': settings.update,
    // For the server only. Plugins hear about a changed state themselves.
    'plugins.configure': async (payload) => {
      const { enabledChanged, plugins } = await pluginHost.configure(payload);
      return { plugins, enabledChanged, deferred: enabledChanged && await refresh.recreateAll() };
    },
    'titles.configure': titles.configure,
    'resources.list': resources.list,
    'resources.update': resources.update,
    'resources.prompts.create': resources.createPrompt,
    'resources.prompts.update': resources.updatePrompt,
    'resources.prompts.delete': resources.deletePrompt,
    'extensions.config.list': extensionSettings.list,
    'extensions.config.set': extensionSettings.set,
    'extensions.packages.remove': extensionSettings.remove,
    'extensions.packages.install': extensionSettings.install,
    'extensions.packages.update': extensionSettings.update,
    'extensions.list': (_payload, directory) => extensionRequests.list(directory),
    'extensions.respond': extensions.resolveExtensionDialog,
    'extensions.control': input.runControl,
    'extensions.command': input.runCommand,
    ...extensionRequests.commands,
    'extensions.draft': extensionRequests.updateDraft,
    'extensions.palette': settings.readPalette,
    'archive.publish': publishArchive,
    'openUrl.publish': openRequests.publish,
    'sessions.release': inThisEpoch((payload) => residency.releaseDirectories(payload.directories)),
    'sessions.pendingInput': inThisEpoch(() => ({
      sessions: pendingInput.list().filter(({ sessionId }) => !residency.drafts.has(sessionId)),
      sequence: stream.sequence,
    })),
    'sessions.list': inThisEpoch(async (_payload, directory) => {
      const sessions = await catalog.list(directory);
      return engineRouter.hasEngines()
        ? engineRouter.mergeSessionList(sessions, await directories.resolveStoreDirectory(directory))
        : { sessions };
    }),
    'sessions.create': inThisEpoch(async (payload) => await engineRouter.create(payload) ?? lifecycle.create(payload)),
    'sessions.open': inThisEpoch(({ sessionId, limit }, directory) => detail.open(sessionId, directory, { limit })),
    'sessions.messages': inThisEpoch(async ({ sessionId, before, limit }, directory) => ({
      hasMoreBefore: false,
      ...await detail.open(sessionId, directory, { before, limit }),
    })),
    'sessions.readPersisted': ({ sessionId, directory, before, limit }) => detail.readStored(sessionId, directory, { before, limit }),
    'sessions.rename': titles.rename,
    'sessions.generateTitle': titles.regenerate,
    'sessions.discardDraft': ({ sessionId }) => {
      if (!isId(sessionId)) throw invalidArgument('The draft session is invalid.');
      return lifecycle.discardDraft(sessionId);
    },
    'sessions.delete': (payload, directory) => lifecycle.remove(payload.sessionId, directory),
    'sessions.tree': (payload, directory) => tree.read(payload.sessionId, directory),
    'sessions.navigate': inThisEpoch(tree.navigate),
    'sessions.fork': inThisEpoch((payload, directory) => lifecycle.fork(payload, directory)),
    'sessions.clone': inThisEpoch((payload, directory) => lifecycle.fork(payload, directory, { atLeaf: true })),
    'sessions.prompt': send(),
    'sessions.steer': send('steer'),
    'sessions.followUp': send('followUp'),
    'sessions.sendReceipt': input.findReceipt,
    'sessions.abort': input.abort,
    'sessions.setModel': choose((runtime, payload) => model.setModel(runtime, payload.model)),
    'sessions.setThinking': choose((runtime, payload) => model.setThinking(runtime, payload.thinking)),
    'sessions.compact': input.compact,
    'sessions.bash': input.runBash,
    'sessions.abortBash': async (payload, directory) => {
      userBash.abort((await residency.open(payload.sessionId, directory)).session);
    },
  };

  const answer = async ({ command, payload }) => {
    const engineResult = await engineRouter.dispatch({ command, payload });
    if (engineResult !== undefined) return engineResult;
    if (!Object.hasOwn(commands, command)) throw new SessionDaemonProtocolError('UNKNOWN_COMMAND', 'The daemon command is not supported.');
    const sessionId = payload.sessionId ?? (SEND_COMMANDS.has(command) ? residency.currentSessionId : undefined);
    const release = HOLDING_COMMANDS.has(command) && isId(sessionId) ? residency.idle.hold(sessionId) : () => {};
    try {
      return await commands[command](payload, payload.directory || payload.cwd);
    } finally {
      release();
    }
  };

  const socket = createDaemonSocket({ endpoint, credential, platform, onClient: stream.attach, answer });
  const disposeSessions = async () => {
    aliases.clear();
    await refresh.stop();
    await residency.retryFailedCreates();
    await engineRegistry?.disposeAll().catch(() => {});
    engineRegistry = undefined;
  };

  return {
    endpoint,
    get isStarted() { return started; },
    async start() {
      if (started) return;
      stopping = false;
      await validatePiSessionJsonlDirectory({ cwd, agentDir });
      engineRegistry = await createSessionEngineRegistry({
        factories: engines,
        host: {
          publish: engineRouter.publish,
          prepareAttachments,
          streamEpoch: stream.epoch,
          agentDir,
          dataDir: resolvePiChamberDataDir(),
          logger: (engineId, event, error) => logSessionEngineError(engineId, event, error),
          createError: (code, message) => new SessionDaemonProtocolError(code, message),
        },
        redact: redactAttachmentValues,
      });
      residency.idle.start();
      try {
        await socket.listen();
      } catch (error) {
        residency.idle.stop();
        await disposeSessions();
        throw error;
      }
      started = true;
    },
    async stop() {
      if (!started) return;
      // Requests still running may let go of their sessions meanwhile, which
      // must not start new timers.
      stopping = true;
      residency.idle.stop();
      login.cancelAll();
      activity.clear();
      stream.disconnectAll();
      await socket.close();
      await disposeSessions();
      started = false;
      await socket.remove();
    },
  };
}
