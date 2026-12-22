import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { chmod, link, mkdir, lstat, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { hasTrustRequiringProjectResources } from '@earendil-works/pi-coding-agent';
import { StringDecoder } from 'node:string_decoder';
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  parseSessionEntries,
  ProjectTrustStore,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';

import {
  isValidCustomInputItems,
  sanitizeExtensionFormFields,
  validateExtensionFormValues,
} from '../extension-protocol.js';
import { createPiModelConfigStore } from '../model-config-store.js';
import {
  createSessionTitleGenerator,
  parseTitleSettingsPayload,
  titleConversation,
  resolveTitleModel,
} from '../title-generation.js';
import { createSmallModelGenerator } from '../small-model-generation.js';
import { clampThinkingLevel, getSupportedThinkingLevels, isPiThinkingLevel } from '../thinking-levels.js';
import {
  createExtensionBridge,
  isDisplayedExtensionEntryType,
  isRetiredExtensionEntry,
} from './extension-bridge.js';
import { commandName, normalizeExtensionCommandArgs, parseExtensionCommandName } from '../extension-commands.js';
import { cardEntryAnchor, cardEntryId, collapseCardEntries } from '../extension-card.js';
import { resolveExtensionName } from './extension-name.js';
import { createExtensionTheme } from './extension-theme.js';
import {
  createExtensionToolRenderer,
  installExtensionGlobalTheme,
} from './extension-tool-render.js';
import { createExtensionMessageRenderer } from './extension-message-render.js';
import { normalizeOpenRequestUrl, resolveOpenRequestSession } from './open-request.js';
import { getPiRuntimeExtensionFactories } from './builtin-extensions.js';
import { createExtensionConfig } from './extension-config.js';
import { describeRuntimeReplacements } from './extension-replacements.js';
import { createPluginHost } from './plugin-host.js';
import {
  SESSION_DAEMON_DEFAULT_MESSAGE_PAGE_LIMIT,
  SESSION_DAEMON_MAX_FRAME_BYTES as MAX_FRAME_BYTES,
  SESSION_DAEMON_MAX_MESSAGE_PAGE_LIMIT,
  SESSION_DAEMON_MESSAGE_PAGE_TARGET_BYTES,
  SESSION_DAEMON_PROTOCOL_VERSION as PROTOCOL_VERSION,
  isLocalSessionDaemonEndpoint,
} from './ipc-protocol.js';
import { createMessageEntryAliases } from './message-entry-aliases.js';
import { createUserBash, projectBashExecutionEntry, UserBashError, validateUserBashRequest } from './user-bash.js';
import { createSessionReplayLog } from './session-replay.js';
import {
  createSendOperationRegistry,
  isValidSendOperationId,
  isValidStreamEpoch,
  stableFingerprint,
} from './send-operation-registry.js';
import { resolveEffectiveRetryLimit } from './session-retry-limits.js';
import { createSkillReadClassifier } from './skill-read-classifier.js';
import { createSessionRuntimeRegistry } from './runtime-registry.js';
import { acquireSessionLease, releaseSessionLease } from './session-lease.js';
import { withCrossProcessLock } from '../../server/cross-process-lock.js';
import {
  findPiSessionJsonlById,
  getPiSessionDirectory,
  createPiSessionJsonlListCache,
  listPiSessionJsonlDirectory,
  readPiSessionJsonlHeader,
  validatePiSessionJsonlDirectory,
  validatePiSessionJsonlFile,
} from './session-jsonl.js';
import { resolvePiChamberDataDir } from '../../pichamber-data-dir.js';
import { createTrustAskReader } from '../sandbox/trust-ask.js';
import {
  createSessionEngineRegistry,
  logSessionEngineError,
} from './session-engines.js';
import { createSessionEngineRouter } from './session-engine-router.js';
import { createPendingInputIndex } from './pending-input.js';
import { createExtensionCustomHost } from './extension-custom-host.js';
import { resolveExtensionMode } from './extension-ui-mode.js';
import { createPichamberApi } from './pichamber-api.js';
import { getSessionLivenessRegistry } from './session-liveness.js';
import { createExtensionPaletteResolver, isTerminalColors } from './extension-palette.js';
import { withReadOnlyAuth } from './read-only-auth.js';

const textFromContent = (content) => (
  Array.isArray(content)
    ? content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('')
    : ''
);

// Marker so pi extensions can detect PiChamber without an extra dependency.
// Extensions should use optional detection, e.g.:
//   const marker = (globalThis as any).__PICHAMBER__;
// or `process.env.PICHAMBER === "1"`. The object is frozen and versioned.
// `globalThis.pichamber` is the extension API (pichamber-api.js), kept off
// Pi's `ctx.ui` so a method Pi adds later cannot be shadowed. Its presence is
// the documented way to detect PiChamber; `__PICHAMBER__` is the marker
// extensions written for 1.0.6 and 1.0.7 check.
if (!globalThis.__PICHAMBER__) {
  try {
    globalThis.__PICHAMBER__ = Object.freeze({
      version: 1,
      protocol: 'pichamber-extension-ui',
      // The `ctx.mode` new sessions get (extension-ui-mode.js). A session
      // keeps the mode it started with; its `ctx.mode` is authoritative.
      get mode() {
        return resolveExtensionMode({ dataDir: resolvePiChamberDataDir() });
      },
    });
  } catch {}
}
if (!globalThis.pichamber) {
  try {
    globalThis.pichamber = createPichamberApi();
  } catch {}
}
if (!process.env.PICHAMBER) {
  try { process.env.PICHAMBER = '1'; } catch {}
}
// The registry an extension uses to keep its session loaded for background
// work (session-liveness.js), in place before any extension loads.
let sessionLiveness;
try { sessionLiveness = getSessionLivenessRegistry(); } catch {}

// Extensions that spawn the pi CLI as a child process (subagent runners,
// task delegators) locate it through `process.argv[1]`. Inside this detached
// daemon that path is daemon-process.js — a bare invocation exits 64 with no
// output, which the extension then reports as "failed (no output)". Re-point
// argv at the installed pi CLI entry before any extension loads so child
// spawns run the real CLI. Scoped to the detached entrypoint so tests and
// in-process hosts keep their own argv.
try {
  if (process.argv[1]?.endsWith('daemon-process.js')) {
    // The SDK is ESM-only, so resolve through import.meta rather than require.
    const mainEntry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
    const packageRoot = dirname(dirname(mainEntry));
    const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
    const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.pi;
    if (bin) {
      const cliEntry = join(packageRoot, bin);
      if (existsSync(cliEntry)) process.argv[1] = cliEntry;
    }
  }
} catch {}

class SessionDaemonProtocolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Hooks let the daemon thread extension bindings into every Pi runtime
// creation (initial, new/resume/fork replacement) without coupling this
// factory to daemon socket state.
export async function createPiSessionRuntime({ cwd, agentDir = getAgentDir(), sessionFile }, hooks) {
  const createRuntime = async ({ cwd: runtimeCwd, agentDir: runtimeAgentDir, sessionManager, sessionStartEvent }) => {
    // Lets the daemon know a session's id before Pi starts it, so what its
    // extensions publish at `session_start` can already be attributed.
    hooks?.beforeSession?.(sessionManager);
    const services = await (hooks?.createServices ?? createAgentSessionServices)({
      cwd: runtimeCwd,
      agentDir: runtimeAgentDir,
      resourceLoaderOptions: {
        // PiChamber plugins load after Pi's built-ins (plugin-host.js).
        extensionFactories: [
          ...(await getPiRuntimeExtensionFactories()),
          ...(hooks?.pluginExtensionFactories?.() ?? []),
        ],
      },
    });

    const result = {
      ...(await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
      })),
      services,
      diagnostics: services.diagnostics,
    };

    if (hooks?.createExtensionBindings && typeof result.session?.bindExtensions === 'function') {
      await result.session.bindExtensions(hooks.createExtensionBindings(result.session));
    }

    return result;
  };

  return createAgentSessionRuntime(createRuntime, {
    cwd,
    agentDir,
    sessionManager: sessionFile
      ? SessionManager.open(sessionFile, getPiSessionDirectory({ cwd, agentDir }), cwd)
      : SessionManager.create(cwd, getPiSessionDirectory({ cwd, agentDir })),
  });
}

export function createSessionDaemon({
  endpoint,
  credential,
  cwd,
  agentDir = getAgentDir(),
  // Session leases key on the real Pi agent folder. A sandbox daemon runs on
  // a shadow agent folder, so it passes the real one here; leases then match
  // the main daemon's for the same session.
  leaseAgentDir = agentDir,
  // A sandbox daemon's own lease folder (session-lease.js); unset otherwise.
  leaseScope,
  // A sandbox daemon reads auth.json without locking or writing it
  // (read-only-auth.js).
  readOnlyAuth = false,
  createRuntime: injectCreateRuntime,
  createServices: baseCreateServices = createAgentSessionServices,
  healthMetadata = {},
  profileKey,
  serverInstanceId,
  serverPid,
  daemonId,
  daemonRuntime,
  buildId,
  onOwnershipClaim,
  onShutdown,
  idleTimeoutMs = 5 * 60 * 1_000,
  sendOperationTtlMs = 10 * 60 * 1_000,
  // The `ctx.mode` each new binding reports; the "Extension interface" setting.
  resolveExtensionMode: resolveBindingExtensionMode = () => resolveExtensionMode({ dataDir: resolvePiChamberDataDir() }),
  // Pi's colours for extension surfaces in a given terminal palette (extension-palette.js).
  resolveExtensionPalette = createExtensionPaletteResolver(),
  sessionListCache = createPiSessionJsonlListCache(),
  listSessions = ({ cwd: sessionCwd, agentDir: sessionAgentDir = agentDir }) => listPiSessionJsonlDirectory({
    cwd: sessionCwd,
    agentDir: sessionAgentDir,
    cache: sessionListCache,
  }),
  createSettingsManager = ({ cwd: settingsCwd, agentDir: settingsAgentDir = agentDir, projectTrusted }) => SettingsManager.create(
    settingsCwd,
    settingsAgentDir,
    { projectTrusted },
  ),
  createTrustStore = (settingsAgentDir = agentDir) => new ProjectTrustStore(settingsAgentDir),
  // Folders whose trust a server reset to "ask" when their sandbox was
  // turned off (../sandbox/trust-ask.js): never trusted automatically.
  isTrustAskDirectory = createTrustAskReader({ dataDir: resolvePiChamberDataDir() }),
  // Folders a sandbox daemon owns (../sandbox/sandboxed-folders.js). Only
  // the main daemon is given the check: it never starts a runtime in one.
  isSandboxedDirectory = () => false,
  modelConfigStore = createPiModelConfigStore({ file: join(agentDir, 'models.json') }),
  renamePersistedSession = ({ sessionFile, title, cwd: sessionCwd = cwd, agentDir: sessionAgentDir = agentDir }) => {
    const manager = SessionManager.open(sessionFile, getPiSessionDirectory({ cwd: sessionCwd, agentDir: sessionAgentDir }), sessionCwd);
    manager.appendSessionInfo(title);
  },
  platform = process.platform,
  isServerProcessAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error?.code === 'EPERM';
    }
  },
  extensionToolRenderer: injectExtensionToolRenderer,
  engines = [],
  extensionMessageRenderer: injectExtensionMessageRenderer,
  // Configured only by the server through `plugins.configure`.
  pluginHost = createPluginHost(),
  // What title generation needs from the PiChamber sidecar: the automatic
  // titles toggle and the model (../title-generation.js). Only the server's
  // `titles.configure` push sets them (a sandbox daemon cannot read the data
  // folder); until it lands, automatic titles are off. Tests inject this.
  readTitleSettings: readUnpushedTitleSettings = async () => null,
  titleGenerator: injectTitleGenerator,
} = {}) {
  if (!isLocalSessionDaemonEndpoint(endpoint, platform)) {
    throw new SessionDaemonProtocolError('INVALID_ENDPOINT', 'The session daemon endpoint must be local.');
  }
  if (typeof credential !== 'string' || credential.length < 16) {
    throw new SessionDaemonProtocolError('INVALID_CREDENTIAL', 'The session daemon credential is invalid.');
  }
  if (typeof cwd !== 'string' || cwd.length === 0) {
    throw new SessionDaemonProtocolError('INVALID_CWD', 'The session daemon working directory is invalid.');
  }
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 0) {
    throw new SessionDaemonProtocolError('INVALID_IDLE_TIMEOUT', 'The session daemon idle timeout is invalid.');
  }
  if (!Number.isFinite(sendOperationTtlMs) || sendOperationTtlMs <= 0) {
    throw new SessionDaemonProtocolError('INVALID_SEND_OPERATION_TTL', 'The session daemon send operation ttl is invalid.');
  }
  if (!Array.isArray(engines) || engines.some((factory) => typeof factory !== 'function')) {
    throw new SessionDaemonProtocolError('INVALID_ENGINES', 'The session engine list is invalid.');
  }

  let server;
  let runtime;
  const extensionTheme = createExtensionTheme();
  installExtensionGlobalTheme(extensionTheme);
  const extensionToolRenderer = injectExtensionToolRenderer ?? createExtensionToolRenderer({ theme: extensionTheme });
  const extensionMessageRenderer = injectExtensionMessageRenderer
    ?? createExtensionMessageRenderer({ theme: extensionTheme, redactAttachmentPaths: (value) => redactAttachmentPaths(value) });
  let ownerServerInstanceId = typeof serverInstanceId === 'string' && serverInstanceId.length > 0 ? serverInstanceId : null;
  let ownerServerPid = Number.isInteger(serverPid) && serverPid > 0 ? serverPid : null;
  const leaseOwner = () => {
    if (typeof profileKey !== 'string' || profileKey.length === 0) return null;
    if (typeof daemonId !== 'string' || daemonId.length === 0) return null;
    if (typeof ownerServerInstanceId !== 'string' || ownerServerInstanceId.length === 0) return null;
    return {
      profileKey,
      serverInstanceId: ownerServerInstanceId,
      daemonId,
      daemonPid: process.pid,
    };
  };
  // Exclusive cross-daemon ownership of one resident session. The session
  // stays visible in listings; contention reports SESSION_IN_USE instead of
  // pretending the session is absent or idle.
  // Lease changes for one session run one at a time, so the retry of a
  // failed release (`sessions.release`) cannot remove a lease that an
  // activation of the same session took in the meantime.
  const leaseChains = new Map();
  const withSessionLease = (sessionId, work) => {
    const run = (leaseChains.get(sessionId) ?? Promise.resolve()).then(work);
    const tail = run.catch(() => {});
    leaseChains.set(sessionId, tail);
    void tail.then(() => {
      if (leaseChains.get(sessionId) === tail) leaseChains.delete(sessionId);
    });
    return run;
  };
  const acquireResidentLease = ({ cwd: leaseCwd, sessionId }) => {
    const owner = leaseOwner();
    if (!owner || typeof sessionId !== 'string' || sessionId.length === 0) return Promise.resolve();
    return withSessionLease(sessionId, () => acquireLeaseNow({ owner, leaseCwd, sessionId }));
  };
  const acquireLeaseNow = async ({ owner, leaseCwd, sessionId }) => {
    let result;
    try {
      result = await acquireSessionLease({ agentDir: leaseAgentDir, cwd: leaseCwd, sessionId, owner, scope: leaseScope });
    } catch (error) {
      throw new SessionDaemonProtocolError('SESSION_LEASE_UNAVAILABLE', 'The session ownership check is temporarily unavailable.');
    }
    if (!result.acquired) {
      throw new SessionDaemonProtocolError('SESSION_IN_USE', 'Another PiChamber instance is currently using this session.');
    }
    unreleasedLeases.delete(sessionId);
  };
  // Leases this daemon still holds for sessions it no longer runs, because
  // releasing them failed. While this daemon lives, such a lease keeps every
  // other daemon out of the session, so `sessions.release` retries it and
  // reports the session as pending until it is gone.
  const unreleasedLeases = new Map();
  // `onlyUnreleased` is the retry: it does nothing (`skipped`) when the
  // lease is no longer one left over from a failed release.
  const releaseResidentLease = ({ cwd: leaseCwd, sessionId }, { onlyUnreleased = false } = {}) => {
    const owner = leaseOwner();
    if (!owner || typeof sessionId !== 'string' || sessionId.length === 0) return Promise.resolve({ released: false });
    return withSessionLease(sessionId, () => {
      if (onlyUnreleased && !unreleasedLeases.has(sessionId)) return { released: false, skipped: true };
      return releaseLeaseNow({ owner, leaseCwd, sessionId });
    });
  };
  const releaseLeaseNow = async ({ owner, leaseCwd, sessionId }) => {
    try {
      const result = await releaseSessionLease({ agentDir: leaseAgentDir, cwd: leaseCwd, sessionId, owner, scope: leaseScope });
      unreleasedLeases.delete(sessionId);
      return result;
    } catch {
      // Lease release is best-effort; a stale lease is reclaimable by the
      // next owner once this daemon pid is dead.
      unreleasedLeases.set(sessionId, { cwd: leaseCwd, sessionId });
      return { released: false };
    }
  };
  let runtimeRegistry;
  // Session engine registry. Created in `start()` (empty when no factories
  // are registered); every routing branch guards on `size > 0` so the
  // zero-engine path runs exactly the Pi-only code.
  let engineRegistry;
  const runtimeStartPromises = new Map();
  // Fresh Pi sessions started implicitly by `startRuntime` (see there).
  const implicitSessions = new WeakSet();
  let idleDisposeTimer;
  let dormantSession;
  let sequence = 0;
  // Opaque, random, public stream-lifetime identifier. It regenerates on every
  // daemon process start (restart, crash, or replacement), so clients can
  // distinguish "same daemon, contiguous sequence" from "new daemon, sequence
  // restarted from zero". It is deliberately NOT derived from the daemon id,
  // profile key, pid, or any other private identity: it exists only to be
  // compared for equality on the public wire.
  const streamEpoch = randomUUID().replace(/-/g, '');
  let started = false;
  let stopping = false;
  const knownDirectories = new Set([cwd]);
  let activeDirectory = cwd;
  // The folder a request without one is answered for. While the active
  // folder (or the startup folder) belongs to a sandbox daemon, this daemon
  // answers from a folder outside every sandbox instead: starting a runtime
  // in the project would load its extensions outside its sandbox.
  const neutralDirectory = () => [cwd, agentDir].find((directory) => typeof directory === 'string'
    && directory.length > 0 && !isSandboxedDirectory(directory)) ?? agentDir;
  const outsideSandbox = (directory) => (isSandboxedDirectory(directory) ? neutralDirectory() : directory);
  const defaultDirectory = () => outsideSandbox(activeDirectory || cwd);
  const refuseSandboxedRuntime = (directory) => {
    if (isSandboxedDirectory(directory)) {
      throw new SessionDaemonProtocolError('DIRECTORY_SANDBOXED', 'The folder belongs to a sandboxed project.');
    }
  };
  const clients = new Set();
  // A reconnect replays only a contiguous retained suffix; otherwise it receives
  // a new authoritative snapshot before later events can arrive. The suffix is
  // bounded by both event count and serialized wire bytes (see
  // session-replay.js); each event is serialized once and the cached line is
  // reused for live broadcast and replay.
  const replayLog = createSessionReplayLog();
  const streamingMessageIds = new Map();
  const latestAssistantMessageIds = new Map();
  const messageStartedAt = new Map();
  const toolStartedAt = new Map();
  // Keep recent starts long enough for a second client or a browser reload to
  // hydrate a just-finished tool, but do not let a long-lived daemon grow with
  // every tool call.
  const completedToolTimings = new Map();
  const MAX_COMPLETED_TOOL_TIMINGS = 2048;
  const toolTimingKey = (sessionId, toolCallId) => `${sessionId}\u0000${toolCallId}`;
  const clearToolTimingsForSession = (sessionId, { keepCompleted = false } = {}) => {
    const prefix = `${sessionId}\u0000`;
    for (const key of toolStartedAt.keys()) {
      if (key.startsWith(prefix)) toolStartedAt.delete(key);
    }
    if (!keepCompleted) {
      for (const key of completedToolTimings.keys()) {
        if (key.startsWith(prefix)) completedToolTimings.delete(key);
      }
    }
  };
  const rememberCompletedToolTiming = (sessionId, toolCallId, startedAt, endedAt) => {
    if (!Number.isFinite(startedAt)) return;
    completedToolTimings.set(toolTimingKey(sessionId, toolCallId), {
      startedAt,
      ...(Number.isFinite(endedAt) ? { endedAt } : {}),
    });
    while (completedToolTimings.size > MAX_COMPLETED_TOOL_TIMINGS) {
      const oldest = completedToolTimings.keys().next();
      if (oldest.done) break;
      completedToolTimings.delete(oldest.value);
    }
  };
  const toolInputBySession = new Map();
  const latestUserMessageIds = new Map();
  const retryStateBySession = new Map();
  const compactionStateBySession = new Map();
  const activeRunStartedAt = new Map();
  // Model and thinking changes clients asked for (sessions.setModel /
  // setThinking), counted per session, so a command's before/after
  // comparison never credits another client's change to the extension.
  const clientModelChangesBySession = new Map();
  // Sequence of the last `session.model` an extension command chose; sent
  // with session details and snapshots so a reconnecting composer still
  // sees a choice it missed live.
  const extensionModelSequenceBySession = new Map();
  const noteClientModelChange = (sessionId) => {
    clientModelChangesBySession.set(sessionId, (clientModelChangesBySession.get(sessionId) ?? 0) + 1);
  };
  const sendGenerationBySession = new Map();
  const settledSendGenerationBySession = new Map();
  // Pi's reload() is identity-preserving but is not safe during a turn,
  // compaction, or an extension command. Prompt writes mark affected busy
  // runtimes dirty and reload them at the next safe lifecycle edge. Other
  // Pi configuration writes queue resident-runtime recreation at that edge.
  const activeSessionInputs = new Map();
  // Send-intent deduplication (finding #3): one stable operation id per send
  // intent; the registry is the authoritative execution boundary before Pi.
  // Identity is `kind + sessionId + operationId + streamEpoch`. The epoch is
  // checked before activation, so an intent captured before a daemon restart
  // cannot execute in the replacement process. Retention remains bounded and
  // in-memory; every claim settles so pending duplicates never hang.
  const sendOperations = createSendOperationRegistry({ streamEpoch, ttlMs: sendOperationTtlMs });
  const pendingResourceReloads = new Set();
  const resourceReloadsByRuntime = new Map();
  let resourceReloadQueue = Promise.resolve();
  // File-backed Pi configuration can be committed while a session is busy,
  // but replacing all resident runtimes must wait until every active runtime
  // is idle. The revision lets a second write that arrives during a rebuild
  // trigger one more rebuild instead of being lost behind the first one.
  let pendingRuntimeRecreation = false;
  let runtimeRecreationRevision = 0;
  let pendingProviderCatalogRevision = 0;
  let runtimeRecreationTask = null;
  // Pi emits each user message start before its persisted entry is readable.
  // Keep prompt file metadata keyed by delivery kind so a queued followUp
  // that a later steer overtakes cannot swap attachment footers. Steering
  // drains before followUp in the SDK loop regardless of send order, so a
  // single FIFO would attach the wrong files. SDK `queue_update` is the
  // authoritative ownership signal: the queue that shrank owns the next
  // user start. Direct (non-queued) starts emit no shrink and fall back to
  // oldest-by-generation across kinds. No text/content heuristics are used.
  const pendingUserStartsBySession = new Map();
  const queueSizesBySession = new Map();
  const queueShrinkBySession = new Map();
  const pendingBucketsFor = (sessionId) => {
    let buckets = pendingUserStartsBySession.get(sessionId);
    if (!buckets) {
      buckets = { prompt: [], steer: [], followUp: [] };
      pendingUserStartsBySession.set(sessionId, buckets);
    }
    return buckets;
  };
  const hasPendingUserStarts = (buckets) => (
    buckets.prompt.length > 0 || buckets.steer.length > 0 || buckets.followUp.length > 0
  );
  const enqueueUserStart = (sessionId, generation, files, deliveryKind) => {
    const buckets = pendingBucketsFor(sessionId);
    const bucket = deliveryKind === 'steer' || deliveryKind === 'followUp' ? deliveryKind : 'prompt';
    buckets[bucket].push({ generation, files, deliveryKind: bucket });
  };
  const takeOldestUserStart = (buckets) => {
    let oldestBucket;
    let oldestGeneration = Infinity;
    for (const bucket of ['prompt', 'steer', 'followUp']) {
      const first = buckets[bucket][0];
      if (first && first.generation < oldestGeneration) {
        oldestGeneration = first.generation;
        oldestBucket = bucket;
      }
    }
    if (!oldestBucket) return undefined;
    const next = buckets[oldestBucket].shift();
    return next;
  };
  const takeUserStart = (sessionId) => {
    const buckets = pendingUserStartsBySession.get(sessionId);
    if (!buckets) return undefined;
    const shrink = queueShrinkBySession.get(sessionId);
    queueShrinkBySession.delete(sessionId);
    let next;
    if ((shrink === 'steer' || shrink === 'followUp') && buckets[shrink].length > 0) {
      next = buckets[shrink].shift();
    } else {
      next = takeOldestUserStart(buckets);
    }
    if (!hasPendingUserStarts(buckets)) {
      pendingUserStartsBySession.delete(sessionId);
    }
    return next;
  };
  const removeUserStart = (sessionId, generation) => {
    const buckets = pendingUserStartsBySession.get(sessionId);
    if (!buckets) return;
    for (const bucket of ['prompt', 'steer', 'followUp']) {
      const filtered = buckets[bucket].filter((entry) => entry.generation !== generation);
      buckets[bucket] = filtered;
    }
    if (!hasPendingUserStarts(buckets)) pendingUserStartsBySession.delete(sessionId);
  };
  const shutdownRequestedBySession = new Set();
  // Sessions in folders the server asked this daemon to release (#247):
  // the session moves to another daemon, so it is disposed at its next idle
  // edge instead of after the idle timeout.
  const releaseRequestedBySession = new Set();
  const disposingSessionIds = new Set();
  const streamingRedactionBuffers = new Map();
  // How much of each text and thinking block of the running reply clients
  // have been sent, counting what the redaction buffer still holds back.
  const streamedLengths = new Map();
  const loginAttempts = new Map();
  // Server-side normalized extension live state: statuses, widgets, panels,
  // apps, and pending dialogs are kept per session so a reconnect can
  // reconstruct the current UI without requiring the extension to re-emit.
  const messageEntryAliases = createMessageEntryAliases();
  const skillReadClassifierByRuntime = new WeakMap();

  const skillReadClassifierFor = (activeRuntime, directory) => {
    if (!activeRuntime || typeof activeRuntime !== 'object') return undefined;
    const classifierCwd = activeRuntime.cwd || directory || defaultDirectory();
    const cached = skillReadClassifierByRuntime.get(activeRuntime);
    if (cached?.cwd === classifierCwd) return cached.classifier;
    const loader = activeRuntime.services?.resourceLoader;
    const discovered = loader?.getSkills?.();
    const classifier = createSkillReadClassifier({
      cwd: classifierCwd,
      skills: discovered?.skills,
      platform,
    });
    skillReadClassifierByRuntime.set(activeRuntime, { cwd: classifierCwd, classifier });
    return classifier;
  };

  const rememberToolInput = (sessionId, toolCallId, args) => {
    const inputs = toolInputBySession.get(sessionId) ?? new Map();
    inputs.set(toolCallId, args);
    toolInputBySession.set(sessionId, inputs);
  };

  const getToolInput = (sessionId, toolCallId) => toolInputBySession.get(sessionId)?.get(toolCallId);

  const forgetToolInput = (sessionId, toolCallId) => {
    forgetToolPartial(sessionId, toolCallId);
    const inputs = toolInputBySession.get(sessionId);
    if (!inputs) return;
    inputs.delete(toolCallId);
    if (inputs.size === 0) toolInputBySession.delete(sessionId);
  };

  // The latest partial result of each running tool. A client that opens the
  // session mid-call gets it on the running part, as live clients did from
  // `session.tool.update`: a tool that reports once and then waits (a Visuals
  // question showing its options) would otherwise stay blank there. Dropped
  // when the tool ends, the run settles, or the session closes.
  const toolPartialBySession = new Map();

  const rememberToolPartial = (sessionId, toolCallId, projected) => {
    if (projected.output === undefined && projected.metadata === undefined) return;
    const partials = toolPartialBySession.get(sessionId) ?? new Map();
    partials.set(toolCallId, projected);
    toolPartialBySession.set(sessionId, partials);
  };

  const getToolPartial = (sessionId, toolCallId) => toolPartialBySession.get(sessionId)?.get(toolCallId);

  const forgetToolPartial = (sessionId, toolCallId) => {
    const partials = toolPartialBySession.get(sessionId);
    if (!partials) return;
    partials.delete(toolCallId);
    if (partials.size === 0) toolPartialBySession.delete(sessionId);
  };

  const mergeToolPresentationMetadata = (metadata, activeRuntime, directory, toolName, args) => {
    const skill = skillReadClassifierFor(activeRuntime, directory)?.(toolName, args);
    if (!skill) return metadata;
    const currentPiChamberMetadata = metadata?.pichamber && typeof metadata.pichamber === 'object'
      ? metadata.pichamber
      : {};
    return {
      ...(metadata ?? {}),
      pichamber: {
        ...currentPiChamberMetadata,
        skill,
      },
    };
  };

  const validateDirectoryPath = async (dir) => {
    if (typeof dir !== 'string' || dir.trim().length === 0) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The directory path is required.');
    }
    const requested = dir.trim();
    const normalized = requested === '~' ? homedir() : requested;
    if (!isAbsolute(normalized)) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The directory path must be absolute.');
    }
    try {
      const stats = await stat(normalized);
      if (!stats.isDirectory()) {
        throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The specified path is not a directory.');
      }
    } catch (error) {
      if (error instanceof SessionDaemonProtocolError) throw error;
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The directory path does not exist or is inaccessible.');
    }
    return normalized;
  };

  const resolveDirectory = async (requested) => {
    if (typeof requested === 'string' && requested.trim().length > 0) {
      const validated = await validateDirectoryPath(requested);
      knownDirectories.add(validated);
      // PiChamber projects are trusted by default — auto-trust on explicit add/select
      // so skills (and other resources) never trigger the trust popup for known dirs.
      try {
        const trustStore = createTrustStore(agentDir);
        if (trustStore.get(validated) === null && !isTrustAskDirectory(validated) && hasTrustRequiringProjectResources(validated)) {
          trustStore.set(validated, true);
        }
      } catch {}
      return validated;
    }
    return defaultDirectory();
  };

  // Listing or deleting a folder's sessions reads Pi's session store, not the
  // folder, so a folder that has since been removed still resolves: its
  // sessions stay listable, archivable, and deletable. A path that exists must
  // still be a directory, and opening or creating a session keeps the strict
  // check in `resolveDirectory`.
  const resolveSessionStoreDirectory = async (requested) => {
    if (typeof requested !== 'string' || requested.trim().length === 0) return defaultDirectory();
    const trimmed = requested.trim();
    const normalized = trimmed === '~' ? homedir() : trimmed;
    if (!isAbsolute(normalized)) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The directory path must be absolute.');
    }
    try {
      await stat(normalized);
    } catch (error) {
      if (error?.code === 'ENOENT') return normalized;
    }
    return resolveDirectory(normalized);
  };

  const deriveSessionTitle = (text, maxLength = 50) => {
    if (!text || typeof text !== 'string') return '';
    const cleaned = text
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`[^`]+`/g, ' ')
      .replace(/\[(?:attachment|file|image|audio|video):[^\]]*\]/gi, ' ')
      .replace(/@\S+/g, ' ')
      .replace(/^[#>\s*\-+]+/gm, '');
    const lines = cleaned.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
    if (lines.length === 0) return '';
    let title = lines[0].replace(/\s+/g, ' ').trim();
    if (title.length > maxLength) {
      title = `${title.slice(0, maxLength).trim()}…`;
    }
    return title;
  };

  // Prompt-mutation responses need a fresh standalone loader so the committed
  // file is reflected even while a busy runtime keeps its current loader.
  // Services are transient per mutation and never retained: the SDK exposes no
  // dispose on AgentSessionServices/ModelRuntime/ResourceLoader/SettingsManager
  // (verified against pi 0.84.1: file reads plus a cleared create-time timeout,
  // no watchers, intervals, or listeners), so dropping the reference lets GC
  // reclaim it. Retaining them only grew the daemon and fanned provider
  // refreshes out to orphan ModelRuntimes whose catalogs are never read.
  const injectCreateServices = readOnlyAuth ? withReadOnlyAuth(baseCreateServices) : baseCreateServices;
  const createFreshPromptServices = async (targetCwd = defaultDirectory()) => injectCreateServices({
    cwd: outsideSandbox(targetCwd),
    agentDir,
    resourceLoaderOptions: {
      extensionFactories: [...(await getPiRuntimeExtensionFactories()), ...pluginHost.extensionFactories()],
    },
  });

  // The session that most recently produced an event: the carrier for an
  // Open request nobody can attribute (see open-request.js).
  let lastPublishedSession = null;
  // Sessions started for a new-session draft before its first send (see
  // `createSession` with `draft: true`). Listings and the pending-input list
  // leave them out, and their events carry `draft: true`, so no client adds
  // a sidebar row or transcript for them; only the drafting client uses
  // them, for the draft's composer controls and model. Sending adopts the
  // session (`draftSessionId`), which clears the mark.
  const draftSessionIds = new Set();
  // Titles a client sent with `sessions.create` and the daemon stored as the
  // session's name. A new-session draft derives its title from the first
  // prompt before the session exists, so that placeholder is already the name
  // by the time the prompt arrives, and a bare "is it named?" check would read
  // it as a title the user chose. Remembering which name the daemon stored at
  // creation is what tells the two apart: it stays a placeholder until the
  // session is named something else, at which point the entry goes with it.
  const clientTitleBySession = new Map();
  // Title generations running per session. `session.title` announces the
  // first start and the last end, so overlapping runs (two devices pressing
  // regenerate) never end the throbber while one is still writing.
  const titleRunsBySession = new Map();
  // Sessions whose automatic title already ran in this daemon. A failure is
  // not retried on the next prompt: the derived first-prompt title stays, and
  // the regenerate button is the way to try again.
  const automaticTitleTried = new Set();
  // Title settings the server pushed with `titles.configure`; null until then.
  let configuredTitleSettings = null;
  const readTitleSettings = async () => (
    configuredTitleSettings
    ?? (await readUnpushedTitleSettings())
    ?? { autoGenerateTitles: false, model: null }
  );

  const rememberClientTitle = (sessionId, title) => {
    const trimmed = typeof title === 'string' ? title.trim() : '';
    if (typeof sessionId !== 'string' || sessionId.length === 0 || !trimmed) return;
    clientTitleBySession.set(sessionId, trimmed);
  };
  const publish = (event, payload, sessionId = runtime?.session?.sessionId, directory) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    const targetDirectory = directory || defaultDirectory();
    const draft = draftSessionIds.has(sessionId);
    const message = {
      protocolVersion: PROTOCOL_VERSION,
      kind: 'event',
      event,
      streamEpoch,
      sequence: ++sequence,
      ...(draft ? { draft: true } : {}),
      payload: {
        sessionId,
        directory: targetDirectory,
        ...payload,
      },
    };
    const line = `${JSON.stringify(message)}\n`;
    // A draft is no target for open requests: no client shows it.
    if (!draft) lastPublishedSession = { sessionId, directory: targetDirectory };
    // Live delivery stays full-fidelity even when the event is too large to
    // retain: retention evicts whole oldest events and never truncates content.
    replayLog.append(message.sequence, sessionId, line);
    for (const client of clients) writeLine(client, line);
  };

  // Live-only events (`custom()` frames) skip the replay log: a 30 fps
  // component would otherwise evict every useful event from it within
  // seconds. Their sequence gaps are harmless, like snapshots'. A client
  // that attaches by replay gets the current full frames instead
  // (`writeCustomKeyframes`).
  const publishTransient = (event, payload, sessionId, directory) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    const message = {
      protocolVersion: PROTOCOL_VERSION,
      kind: 'event',
      event,
      streamEpoch,
      sequence: ++sequence,
      ...(draftSessionIds.has(sessionId) ? { draft: true } : {}),
      payload: { sessionId, directory: directory || defaultDirectory(), ...payload },
    };
    const line = `${JSON.stringify(message)}\n`;
    for (const client of clients) writeLine(client, line);
  };

  // Daemon-level pending-input state: whether a session is blocked waiting
  // for the user. Daemon-hosted blocking requests (extension dialogs) and
  // engine-reported summaries both feed it; every device learns it without
  // opening the session. Declared before the bridge so dialogs register.
  // Opens waiting on a session's start, told when it asks the user something
  // (`openSessionDetail`).
  const hostedRequestWaitersBySession = new Map();
  const pendingInput = createPendingInputIndex({
    publish,
    onHostedRequestOpened: (sessionId) => {
      for (const wake of [...(hostedRequestWaitersBySession.get(sessionId) ?? [])]) wake();
    },
    onHostedSessionSettled: (sessionId) => safeTouchIdleDisposal(sessionId),
  });
  // User shell commands (`!cmd` / `!!cmd`). A settled command re-arms the
  // idle timer only when nothing else keeps the runtime busy.
  const userBash = createUserBash({
    publish,
    redact: (value) => redactAttachmentPaths(value),
    onSettled: (sessionId) => {
      safeTouchIdleDisposal(sessionId);
      // A settings change that waited for this command can apply now.
      void flushPendingRuntimeRecreation().catch(() => {});
    },
  });
  // What opened a `custom()` surface, for its header: the running top-level
  // tool, else the extension command being run. Pi's ctx.ui is shared per
  // session and does not say which extension called it.
  const runningToolsBySession = new Map();
  const runningCommandBySession = new Map();
  // The browser tab that sent each session's latest input (`clientId`, the
  // same id it uses for custom() surfaces): surfaces that input opens are
  // drawn at that tab's size.
  const promptClientBySession = new Map();
  const recordInputClient = (sessionId, clientId) => {
    if (typeof clientId === 'string' && clientId.length > 0 && clientId.length <= 128) {
      promptClientBySession.set(sessionId, clientId);
    } else {
      promptClientBySession.delete(sessionId);
    }
  };
  /**
   * The running extension command while it is the only thing running (no
   * agent turn): the session is busy, as in Pi's interactive mode, which
   * holds new input until the command returns. Steering applies only while
   * the agent streams, so clients queue instead of steering then.
   */
  const commandOnlyRun = (sessionId, session) => {
    if (session?.isStreaming === true) return undefined;
    const name = runningCommandBySession.get(sessionId)?.name;
    return name ? `/${name}` : undefined;
  };
  const describeCustomOrigin = (sessionId) => {
    const tools = runningToolsBySession.get(sessionId);
    const tool = tools ? [...tools.values()].at(-1) : undefined;
    if (tool) return tool;
    const command = runningCommandBySession.get(sessionId)?.name;
    return command ? `/${command}` : undefined;
  };
  const findRuntimeForSession = (sessionId) => runtimeRegistry?.findBySessionId(sessionId)
    || (runtime?.session?.sessionId === sessionId ? runtime : undefined);
  // Sessions `activateSession` is starting, as `{ session, cwd }`, from when
  // Pi binds their extensions until the activation settles. Pi runs
  // `session_start` in between, before the runtime is registered, and an
  // extension may wait on the user there (#332): what it publishes needs
  // the session's own folder, and an open answers from this session.
  const startingSessionsById = new Map();
  const findStartingSession = (sessionId) => (findRuntimeForSession(sessionId)
    ? undefined
    : startingSessionsById.get(sessionId));
  const sessionDirectory = (sessionId) => findRuntimeForSession(sessionId)?.cwd
    || startingSessionsById.get(sessionId)?.cwd
    || defaultDirectory();
  const customHost = createExtensionCustomHost({
    publish,
    publishTransient,
    pendingInput,
    agentDir,
    theme: extensionTheme,
    directoryForSession: sessionDirectory,
    redactLine: (line) => redactAttachmentPaths(line),
    describeOrigin: describeCustomOrigin,
    openerClientFor: (sessionId) => promptClientBySession.get(sessionId),
    onSettled: (sessionId) => safeTouchIdleDisposal(sessionId),
    onError: (sessionId, stage, error) => {
      publish('extension.error', {
        source: 'extension.custom',
        event: stage,
        message: String(error?.message ?? error ?? 'Extension component error.'),
      }, sessionId, sessionDirectory(sessionId));
    },
  });
  const extensionBridge = createExtensionBridge({
    publish,
    resolveDirectory,
    redactAttachmentPaths: (value) => redactAttachmentPaths(value),
    redactAttachmentValues: (value) => redactAttachmentValues(value),
    findRuntimeBySessionId: (sessionId) => runtimeRegistry?.findBySessionId(sessionId)
      || (runtime?.session?.sessionId === sessionId ? runtime : undefined),
    findStartingSession,
    getDefaultDirectory: () => defaultDirectory(),
    getSequence: () => sequence,
    // What `pi.appendEntry` does, for `pichamber.card(ctx, ...)`, which has
    // the session but not the extension's `pi`. It writes through the
    // extension's own session, as `pi.appendEntry` does, so a card made in
    // `session_start` (before the runtime is registered) is saved too.
    appendSessionEntry: (session, customType, data) => {
      const manager = session?.sessionManager;
      if (!manager) throw new Error('The session is no longer available.');
      const entry = manager.getEntry(manager.appendCustomEntry(customType, data));
      if (entry) publishSessionEvent(session.sessionId, { type: 'entry_appended', entry }, manager.getCwd?.());
    },
    protocolError: (code, message) => new SessionDaemonProtocolError(code, message),
    renderExtensionMessage: (session, message) => extensionMessageRenderer.renderMessage(session, message),
    requestSessionShutdown: (sessionId) => shutdownRequestedBySession.add(sessionId),
    pendingInput,
    customHost,
    resolveExtensionMode: resolveBindingExtensionMode,
  });

  // `custom()` commands from browsers. Unknown or closed surfaces answer
  // `accepted: false` instead of throwing, like stale dialog responses, so a
  // late key from another device never tears down the daemon socket.
  const handleCustomCommand = (command, payload) => {
    const sessionId = payload?.sessionId;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The extension surface request is invalid.');
    }
    const surfaceId = typeof payload.surfaceId === 'string' && payload.surfaceId.length > 0 && payload.surfaceId.length <= 128
      ? payload.surfaceId
      : undefined;
    const clientId = typeof payload.clientId === 'string' && payload.clientId.length > 0 && payload.clientId.length <= 128
      ? payload.clientId
      : undefined;
    const viewport = payload.viewport && typeof payload.viewport === 'object' ? payload.viewport : undefined;
    switch (command) {
      case 'extensions.custom.input':
        if (!surfaceId || !isValidCustomInputItems(payload.items)) {
          throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The extension surface input is invalid.');
        }
        return customHost.input({ sessionId, surfaceId, clientId, viewport, items: payload.items });
      case 'extensions.custom.viewport':
        return customHost.reportViewport({ sessionId, clientId, viewport, claim: payload.claim === true });
      case 'extensions.custom.close':
        if (!surfaceId) throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The extension surface is invalid.');
        return customHost.close({ sessionId, surfaceId, clientId, viewport });
      case 'extensions.custom.focus':
        if (!surfaceId) throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The extension surface is invalid.');
        return customHost.focus({ sessionId, surfaceId, clientId, viewport });
      case 'extensions.custom.reveal':
        if (!surfaceId || typeof payload.revealed !== 'boolean') {
          throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The extension surface is invalid.');
        }
        return customHost.reveal({ sessionId, surfaceId, clientId, viewport, revealed: payload.revealed });
      default:
        return customHost.refresh({ sessionId, surfaceId });
    }
  };

  // Frames are live-only (`publishTransient`), so a client that attached by
  // replay gets each open surface's current full frame. The sequence numbers
  // are this client's alone; other clients see a gap, as with snapshots.
  const writeCustomKeyframes = (socket, requestedSessionId) => {
    for (const { sessionId, payload } of customHost.keyframes(requestedSessionId)) {
      writeFrame(socket, {
        protocolVersion: PROTOCOL_VERSION,
        kind: 'event',
        event: 'extension.custom.frame',
        streamEpoch,
        sequence: ++sequence,
        payload: { sessionId, directory: sessionDirectory(sessionId), ...payload },
      });
    }
  };

  const {
    buildExtensionBindings,
    clearExtensionState,
    publishExtensionCustomMessage,
    reloadSession,
    resolveExtensionDialog,
    updateExtensionDraft,
    resetExtensionDraft,
    extensionSessionStarted,
    removeStaleExtensionPanels,
    clearExtensionPanels,
  } = extensionBridge;

  // Thread extension hooks through our own default factory. Injected test or
  // host factories keep their single-argument contract and ignore the hooks.
  const baseCreateRuntime = injectCreateRuntime
    ?? ((runtimeOptions, runtimeHooks) => createPiSessionRuntime(runtimeOptions, runtimeHooks));
  const createRuntime = (runtimeOptions, extraHooks) => baseCreateRuntime(runtimeOptions, {
    createExtensionBindings: buildExtensionBindings,
    pluginExtensionFactories: pluginHost.extensionFactories,
    ...(readOnlyAuth ? { createServices: injectCreateServices } : {}),
    ...extraHooks,
  });

  const getSessionState = () => runtime
    ? { sessionId: runtime.session.sessionId, isStreaming: runtime.session.isStreaming }
    : { sessionId: dormantSession?.sessionId, isStreaming: false };

  const persistedCompactionState = (session) => {
    const entries = session?.sessionManager?.getBranch?.() ?? session?.sessionManager?.getEntries?.();
    if (!Array.isArray(entries)) return undefined;
    const entry = [...entries].reverse().find((candidate) => candidate?.type === 'compaction');
    if (!entry) return undefined;
    const completedAt = typeof entry.timestamp === 'number' ? entry.timestamp : Date.parse(entry.timestamp);
    return {
      phase: 'completed',
      ...(Number.isFinite(completedAt) ? { completedAt } : {}),
      ...(Number.isFinite(entry.tokensBefore) && entry.tokensBefore >= 0 ? { tokensBefore: entry.tokensBefore } : {}),
    };
  };

  const compactionStateFor = (session) => {
    if (!session?.sessionId) return undefined;
    return compactionStateBySession.get(session.sessionId) ?? persistedCompactionState(session);
  };

  const rememberRuntimeSession = () => {
    const sessionId = runtime?.session?.sessionId;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    let sessionFile;
    try {
      sessionFile = runtime.session.sessionManager?.getSessionFile?.();
    } catch {
      sessionFile = undefined;
    }
    dormantSession = {
      sessionId,
      sessionFile,
      cwd: runtime.cwd || defaultDirectory(),
    };
  };

  const publishSnapshot = (socket, requestedSessionId, { resync = false } = {}) => {
    const engineSnapshot = engineRouter.snapshotEvent(requestedSessionId, { resync });
    if (engineSnapshot) {
      writeFrame(socket, {
        protocolVersion: PROTOCOL_VERSION,
        kind: 'event',
        event: 'session.snapshot',
        streamEpoch,
        sequence: engineSnapshot.sequence,
        payload: engineSnapshot.payload,
      });
      return;
    }
    const targetRuntime = requestedSessionId ? runtimeRegistry?.findBySessionId(requestedSessionId) : runtime;
    const session = targetRuntime?.session
      ? { sessionId: targetRuntime.session.sessionId, isStreaming: targetRuntime.session.isStreaming }
      : getSessionState();
    if (requestedSessionId && requestedSessionId !== session.sessionId) return;
    const activeSession = targetRuntime?.session || runtime?.session;
    const retry = session.sessionId ? retryStateBySession.get(session.sessionId) : undefined;
    const compaction = compactionStateFor(activeSession);
    const targetDirectory = targetRuntime?.cwd || defaultDirectory();
    const lastAssistant = activeSession ? projectLatestAssistantMessage(targetRuntime || runtime) : undefined;
    const model = activeSession?.model;
    const snapshotSequence = ++sequence;
    // Snapshot must carry enough extension live state for a reconnect that
    // missed the gap: statuses, widgets, panels, apps, and pending blocking dialogs
    // per session. Without it, a phone that reconnects after the 1k replay
    // window would lose its sub-agent panel or approval prompt.
    const extensionSnapshot = extensionBridge.getSnapshotState(session.sessionId);
    writeFrame(socket, {
      protocolVersion: PROTOCOL_VERSION,
      kind: 'event',
      event: 'session.snapshot',
      streamEpoch,
      sequence: snapshotSequence,
      payload: {
        ...(session.sessionId ? { sessionId: session.sessionId } : {}),
        directory: targetDirectory,
        // `resync` tells the client the requested cursor could not be replayed
        // (replay window expired or a daemon restart reset the sequence), so
        // this snapshot is a recovery baseline rather than a routine attach.
        ...(resync ? { resync: true } : {}),
        isStreaming: session.isStreaming ?? false,
        lifecycle: retry ? 'retry' : session.isStreaming || commandOnlyRun(session.sessionId, session) ? 'busy' : 'idle',
        ...(!retry && commandOnlyRun(session.sessionId, session) ? { command: commandOnlyRun(session.sessionId, session) } : {}),
        ...(retry ? { retry } : {}),
        ...(compaction ? { compaction } : {}),
        queue: activeSession ? {
          steering: activeSession.getSteeringMessages?.().length ?? 0,
          followUp: activeSession.getFollowUpMessages?.().length ?? 0,
        } : { steering: 0, followUp: 0 },
        ...(model?.provider && model?.id ? { model: { providerId: model.provider, modelId: model.id } } : {}),
        ...(activeSession?.thinkingLevel ? { thinking: activeSession.thinkingLevel } : {}),
        ...(session.sessionId && extensionModelSequenceBySession.has(session.sessionId) ? { extensionModelSequence: extensionModelSequenceBySession.get(session.sessionId) } : {}),
        ...(typeof lastAssistant?.text === 'string' ? { lastText: lastAssistant.text } : {}),
        ...(typeof lastAssistant?.thinking === 'string' ? { lastThinking: lastAssistant.thinking } : {}),
        ...(session.sessionId && activeRunStartedAt.has(session.sessionId) ? { runStartedAt: activeRunStartedAt.get(session.sessionId) } : {}),
        serverNow: Date.now(),
        lastSequence: snapshotSequence,
        ...(extensionSnapshot.statuses ? { extensionStatuses: extensionSnapshot.statuses } : {}),
        // Always sent: an empty list is authoritative (no controls), unlike a
        // missing field.
        extensionControls: extensionSnapshot.controls ?? [],
        // Live only, never in the session file; empty is authoritative too.
        extensionPanels: extensionSnapshot.panels ?? [],
        ...(extensionSnapshot.widgets ? { extensionWidgets: extensionSnapshot.widgets } : {}),
        ...(extensionSnapshot.dialogs ? { extensionDialogs: extensionSnapshot.dialogs } : {}),
        ...(extensionSnapshot.title ? { extensionTitle: extensionSnapshot.title } : {}),
        ...(extensionSnapshot.working ? { extensionWorking: extensionSnapshot.working } : {}),
        ...(extensionSnapshot.draftTracked ? { extensionDraftTracked: true } : {}),
        ...(extensionSnapshot.surfaces ? { extensionSurfaces: extensionSnapshot.surfaces } : {}),
        ...(session.sessionId
          ? {
            inputState: { pending: pendingInput.summaryFor(session.sessionId) },
            bashExecutions: userBash.snapshot(session.sessionId) ?? [],
          }
          : {}),
      },
    });
  };

  const idleDisposeTimers = new Map();
  const activeSessionRequests = new Map();
  // Failed-create cleanup: when model/thinking setup fails after the
  // resident lease is acquired and the dispose-first cleanup rejects,
  // ownership stays held. One entry per session,
  // `{ runtime, cwd, sessionId }`, retried by delete (per-session) or stop
  // (all sessions). Disposal is attempted first and the lease is released
  // only after successful disposal; a failed retry stays pending without
  // releasing ownership. Entries are removed only when the drained object
  // is still current, so a newer owner's record is never erased. The
  // failed runtime is never registered and never installs dormant state.
  const pendingFailedCreateCleanups = new Map();
  const pendingFailedCreateDraining = new Set();
  const drainPendingFailedCreateCleanup = async (sessionId) => {
    const pending = pendingFailedCreateCleanups.get(sessionId);
    if (!pending) return true;
    if (pendingFailedCreateDraining.has(sessionId)) return false;
    pendingFailedCreateDraining.add(sessionId);
    try {
      try {
        await pending.runtime.dispose?.();
      } catch {
        return false;
      }
      await releaseResidentLease({ cwd: pending.cwd, sessionId: pending.sessionId });
      if (pendingFailedCreateCleanups.get(sessionId) === pending) {
        pendingFailedCreateCleanups.delete(sessionId);
      }
      return true;
    } finally {
      pendingFailedCreateDraining.delete(sessionId);
    }
  };
  const isValidIdleSessionId = (sessionId) => typeof sessionId === 'string' && sessionId.length > 0;

  const clearIdleDisposal = (sessionId) => {
    if (!isValidIdleSessionId(sessionId)) return;
    const timer = idleDisposeTimers.get(sessionId);
    if (timer) clearTimeout(timer);
    idleDisposeTimers.delete(sessionId);
  };

  const clearAllIdleDisposals = () => {
    for (const timer of idleDisposeTimers.values()) clearTimeout(timer);
    idleDisposeTimers.clear();
  };

  // A disposed session whose assigned JSONL is positively absent never
  // reached disk, so nothing can reopen it. Clears the same safe per-session
  // state as explicit deletion and tells clients it is gone. Callers decide
  // absence (ENOENT only) and hold a successful lease release first.
  const forgetEphemeralSession = ({ cwd: sessionCwd, sessionId }) => {
    if (dormantSession?.sessionId === sessionId) dormantSession = undefined;
    messageEntryAliases.clearSession({ cwd: sessionCwd, sessionId });
    retryStateBySession.delete(sessionId);
    compactionStateBySession.delete(sessionId);
    activeRunStartedAt.delete(sessionId);
    shutdownRequestedBySession.delete(sessionId);
    publish('session.deleted', {}, sessionId, sessionCwd);
    pendingInput.forgetSession(sessionId);
  };

  const isSessionFileAbsent = async (sessionFile) => {
    if (typeof sessionFile !== 'string' || sessionFile.length === 0) return false;
    try {
      await stat(sessionFile);
      return false;
    } catch (error) {
      return error?.code === 'ENOENT';
    }
  };

  // `recreate`: every runtime is disposed to be created again (a settings or
  // plugin change). Extension panels then stay, marked stale, until the new
  // runtimes declare them again (extension-panels.js).
  const disposeRuntime = async ({ recreate = false } = {}) => {
    // Record the session the active runtime holds now (navigate, fork, or a
    // first message may have changed it since activation) so the dormant
    // entry names the file a later `ensureRuntime` would reopen.
    rememberRuntimeSession();
    clearAllIdleDisposals();
    extensionToolRenderer.dispose();
    activeSessionInputs.clear();
    pendingResourceReloads.clear();
    await resourceReloadQueue.catch(() => {});
    resourceReloadsByRuntime.clear();
    // Drafts die with their runtimes, so their panels end now, while the
    // removal still goes out marked `draft`.
    if (recreate) for (const sessionId of draftSessionIds) clearExtensionPanels(sessionId);
    clearExtensionState(undefined, recreate ? 'recreate' : undefined);
    pendingInput.clear();
    const leased = [];
    try {
      for (const tracked of runtimeRegistry?.listAll?.() ?? []) {
        if (typeof tracked?.session?.sessionId === 'string') {
          leased.push({ cwd: tracked.cwd || defaultDirectory(), sessionId: tracked.session.sessionId });
        }
      }
    } catch {
      // Registry enumeration must never block teardown.
    }
    if (runtime && typeof runtime.session?.sessionId === 'string') {
      leased.push({ cwd: runtime.cwd || defaultDirectory(), sessionId: runtime.session.sessionId });
    }
    if (runtimeRegistry) {
      const hadTrackedRuntime = runtimeRegistry.size > 0;
      await runtimeRegistry.disposeAll();
      if (!hadTrackedRuntime) await runtime?.dispose?.();
      runtimeRegistry = undefined;
    } else {
      await runtime?.dispose?.();
    }
    runtime = undefined;
    // Drafts die with their runtimes. Announce each while it is still marked,
    // so the event carries `draft: true` and only the drafting client hears
    // it, then drop the mark: no later id may be taken for a live draft.
    for (const lease of leased) {
      if (!draftSessionIds.has(lease.sessionId)) continue;
      publish('session.deleted', {}, lease.sessionId, lease.cwd);
      draftSessionIds.delete(lease.sessionId);
    }
    // Pi defers the JSONL until the first user or assistant message, so the
    // remembered session may never have reached disk (a catalog read on a
    // fresh install, or a new session with nothing sent). Decide that while
    // the leases are still held, as idle disposal does. Reopening an absent
    // file fails as SESSION_JSONL_UNREADABLE on every later `ensureRuntime`,
    // so the dormant entry is dropped and the next start opens a fresh session.
    // Capture once: the dormant binding can change during the await, and the
    // session cleared or announced must be the one whose file was checked.
    const dormantCandidate = dormantSession;
    const ephemeralSession = dormantCandidate && await isSessionFileAbsent(dormantCandidate.sessionFile)
      ? dormantCandidate
      : undefined;
    let ephemeralReleased = false;
    for (const lease of leased) {
      const result = await releaseResidentLease(lease);
      if (ephemeralSession && lease.sessionId === ephemeralSession.sessionId && result?.released === true) ephemeralReleased = true;
    }
    if (!ephemeralSession) return;
    if (dormantSession === ephemeralSession) dormantSession = undefined;
    // Only an owned, released session is announced as gone; an implicit
    // catalog session held no lease and was never listed.
    if (ephemeralReleased) forgetEphemeralSession({ cwd: ephemeralSession.cwd, sessionId: ephemeralSession.sessionId });
  };

  const startRuntime = async ({ cwd: runtimeCwd = defaultDirectory(), sessionFile, activate = true } = {}) => {
    if (sessionFile) await validatePiSessionJsonlFile(sessionFile);
    const canonicalRuntimeCwd = sessionFile && dormantSession?.cwd
      ? dormantSession.cwd
      : runtimeCwd;
    if (sessionFile && dormantSession?.sessionId) {
      await acquireResidentLease({ cwd: canonicalRuntimeCwd, sessionId: dormantSession.sessionId });
    }
    let newRuntime;
    try {
      refuseSandboxedRuntime(canonicalRuntimeCwd);
      newRuntime = await createRuntime({ cwd: canonicalRuntimeCwd, agentDir, ...(sessionFile ? { sessionFile } : {}) });
    } catch (error) {
      if (sessionFile && dormantSession?.sessionId) {
        await releaseResidentLease({ cwd: canonicalRuntimeCwd, sessionId: dormantSession.sessionId });
      }
      throw error;
    }
    if (!newRuntime.cwd) {
      newRuntime.cwd = canonicalRuntimeCwd;
    }
    if (!runtimeRegistry) {
      runtimeRegistry = createSessionRuntimeRegistry({
        onSessionEvent: ({ cwd: eventCwd, sessionId: eventSessionId }, event) => publishSessionEvent(eventSessionId, event, eventCwd),
      });
    }
    runtimeRegistry.register(newRuntime, { cwd: canonicalRuntimeCwd });
    // With no JSONL to reopen, Pi starts a fresh empty session that only
    // answers catalog reads (models, resources, extensions) for this folder.
    // No client asked for it, so listings skip it until it holds a
    // conversation or a name.
    if (!sessionFile && newRuntime.session) implicitSessions.add(newRuntime.session);
    if (activate) {
      runtime = newRuntime;
      activeDirectory = canonicalRuntimeCwd;
      rememberRuntimeSession();
      return newRuntime;
    }
    // A runtime started to answer for another directory stays non-active: it
    // must not take over the daemon's active runtime or active directory, and
    // it must not replace the dormant session belonging to the active project.
    // It is view-only state, so it gets the same idle lifetime as any other
    // browse-only session; reading many projects cannot accumulate runtimes.
    touchIdleDisposal(newRuntime.session?.sessionId);
    return newRuntime;
  };

  const ensureRuntime = (targetCwd = defaultDirectory()) => {
    const requestedCwd = resolve(targetCwd);
    // Runtime state is owned per working directory. A request that names a
    // directory is answered by a runtime resident in that directory, never by
    // the active runtime of a different project, whose loaded extensions,
    // skills, prompts, and models would then be reported for the wrong project.
    const resident = runtimeRegistry?.listByDirectory?.(requestedCwd) ?? [];
    // A draft session never answers as a folder's general runtime: its
    // events are tagged `draft` and only the drafting client reads them.
    const general = resident.filter((entry) => !draftSessionIds.has(entry?.session?.sessionId));
    const candidate = general.includes(runtime) ? runtime : general[0];
    if (candidate) return Promise.resolve(candidate);

    // Concurrent starts are shared per directory, never across directories.
    let pendingStart = runtimeStartPromises.get(requestedCwd);
    if (!pendingStart) {
      // The last opened JSONL is reopened for the directory that owns it, and
      // only there; a different directory starts its own Pi session.
      const sessionFile = dormantSession?.sessionFile
        && resolve(dormantSession.cwd || cwd) === requestedCwd
        ? dormantSession.sessionFile
        : undefined;
      pendingStart = startRuntime({
        cwd: requestedCwd,
        sessionFile,
        // Only a start for the active directory, on a daemon without an active
        // runtime, adopts what it starts. After idle disposal clears `runtime`,
        // `activeDirectory` still names the user's project, so reading another
        // project's catalog leaves that project and its dormant session intact.
        activate: !runtime && requestedCwd === resolve(defaultDirectory()),
      }).finally(() => {
        if (runtimeStartPromises.get(requestedCwd) === pendingStart) {
          runtimeStartPromises.delete(requestedCwd);
        }
      });
      runtimeStartPromises.set(requestedCwd, pendingStart);
    }
    return pendingStart;
  };

  const beginSessionInput = (targetRuntime) => {
    activeSessionInputs.set(targetRuntime, (activeSessionInputs.get(targetRuntime) ?? 0) + 1);
  };

  const endSessionInput = (targetRuntime) => {
    const remaining = (activeSessionInputs.get(targetRuntime) ?? 0) - 1;
    if (remaining > 0) activeSessionInputs.set(targetRuntime, remaining);
    else activeSessionInputs.delete(targetRuntime);
  };

  // Whether an extension's background work holds this runtime
  // (session-liveness.js). The session file is read defensively: a runtime
  // without one still gets its provider asked by session id.
  const hasExtensionWork = (targetRuntime) => {
    const sessionId = targetRuntime?.session?.sessionId;
    if (!sessionId) return false;
    let sessionFile;
    try {
      sessionFile = targetRuntime.session?.sessionManager?.getSessionFile?.();
    } catch {
      sessionFile = undefined;
    }
    return sessionLiveness?.hasActiveProvider({ sessionId, sessionFile }, (name, error) => {
      publish('extension.error', {
        source: 'extension.liveness',
        event: 'isActive',
        message: redactAttachmentPaths(`${name}: ${String(error?.message ?? error ?? 'The session liveness check failed.')}`),
      }, sessionId, targetRuntime.cwd);
    }) === true;
  };

  // A folder release, an extension's `ctx.shutdown()` and a draft do not let
  // background work hold the runtime: those paths go ahead as before.
  const extensionWorkHoldsRuntime = (targetRuntime) => {
    const sessionId = targetRuntime?.session?.sessionId;
    if (releaseRequestedBySession.has(sessionId) || shutdownRequestedBySession.has(sessionId)) return false;
    if (draftSessionIds.has(sessionId)) return false;
    return hasExtensionWork(targetRuntime);
  };

  // Recreating runtimes disposes every one of them, so it waits for work
  // that ends by itself: a turn, a compaction, an input being accepted, a
  // user shell command (`!cmd`, live from acceptance, before Pi reports
  // `isBashRunning`), and an extension's background work that will wake the
  // session with its result. A dialog or custom() surface left open does not
  // hold it back, since nothing says when that ends; recreation cancels it,
  // as a daemon restart does.
  const isRuntimeReloadSafe = (targetRuntime) => {
    const session = targetRuntime?.session;
    return Boolean(
      session?.sessionId
      && session.isStreaming !== true
      && session.isCompacting !== true
      && session.isBashRunning !== true
      && !userBash.isActive(session.sessionId)
      && !activeSessionInputs.has(targetRuntime)
      && !extensionWorkHoldsRuntime(targetRuntime)
    );
  };

  const activeRuntimes = () => {
    const runtimes = new Set(runtimeRegistry?.listAll?.() ?? []);
    if (runtime) runtimes.add(runtime);
    return [...runtimes];
  };

  const hasUnsafeRuntime = () => activeRuntimes().some((targetRuntime) => !isRuntimeReloadSafe(targetRuntime));

  const flushPendingRuntimeRecreation = () => {
    if (!pendingRuntimeRecreation || hasUnsafeRuntime()) return Promise.resolve(false);
    if (runtimeRecreationTask) return runtimeRecreationTask;

    const task = (async () => {
      let recreated = false;
      try {
        while (pendingRuntimeRecreation && !hasUnsafeRuntime()) {
          const revision = runtimeRecreationRevision;
          await disposeRuntime({ recreate: true });
          if (!pendingRuntimeRecreation) break;
          const recreatedRuntime = await ensureRuntime();
          recreated = true;
          if (pendingProviderCatalogRevision > 0 && pendingProviderCatalogRevision <= revision) {
            const publishedRevision = pendingProviderCatalogRevision;
            publish('extension.catalog', { providers: true }, recreatedRuntime?.session?.sessionId, recreatedRuntime?.cwd);
            if (pendingProviderCatalogRevision === publishedRevision) pendingProviderCatalogRevision = 0;
          }
          if (revision === runtimeRecreationRevision) pendingRuntimeRecreation = false;
        }
      } finally {
        // Each runtime created again has run its `session_start`: its stale
        // panels get the grace. A session that did not come back has no
        // runtime to declare them, so they go now.
        removeStaleExtensionPanels((sessionId) => !findRuntimeForSession(sessionId));
        for (const targetRuntime of activeRuntimes()) {
          const sessionId = targetRuntime?.session?.sessionId;
          if (typeof sessionId === 'string') extensionSessionStarted(sessionId);
        }
      }
      return recreated;
    })();
    const tracked = task.finally(() => {
      if (runtimeRecreationTask === tracked) runtimeRecreationTask = null;
    });
    runtimeRecreationTask = tracked;
    return tracked;
  };

  const scheduleRuntimeRecreation = async ({ providersChanged = false } = {}) => {
    const deferred = hasUnsafeRuntime();
    pendingRuntimeRecreation = true;
    runtimeRecreationRevision += 1;
    if (providersChanged) pendingProviderCatalogRevision = runtimeRecreationRevision;
    if (deferred) {
      void flushPendingRuntimeRecreation().catch(() => {});
      return true;
    }
    try {
      await flushPendingRuntimeRecreation();
      while (pendingRuntimeRecreation && !hasUnsafeRuntime()) {
        await flushPendingRuntimeRecreation();
      }
    } catch {
      // The file write has already committed. Keep the recreation pending so a
      // later lifecycle edge can retry, and report delayed activation instead
      // of misreporting the mutation itself as failed.
      return true;
    }
    return pendingRuntimeRecreation;
  };

  const reloadRuntimeResources = (targetRuntime) => {
    const existing = resourceReloadsByRuntime.get(targetRuntime);
    if (existing) return existing;
    clearIdleDisposal(targetRuntime.session?.sessionId);
    const task = resourceReloadQueue.then(async () => {
      if (!pendingResourceReloads.has(targetRuntime) || !isRuntimeReloadSafe(targetRuntime)) return false;
      await reloadSession(targetRuntime.session);
      skillReadClassifierByRuntime.delete(targetRuntime);
      return true;
    });
    resourceReloadQueue = task.catch(() => {});
    const tracked = task.finally(() => {
      resourceReloadsByRuntime.delete(targetRuntime);
    });
    resourceReloadsByRuntime.set(targetRuntime, tracked);
    return tracked;
  };

  const flushPendingResourceReload = async (targetRuntime) => {
    if (!pendingResourceReloads.has(targetRuntime) || !isRuntimeReloadSafe(targetRuntime)) return false;
    try {
      const reloaded = await reloadRuntimeResources(targetRuntime);
      if (!reloaded) return false;
      pendingResourceReloads.delete(targetRuntime);
      return true;
    } catch {
      publish('extension.error', {
        source: '<runtime>',
        event: 'reload',
        message: 'Pi resources could not be reloaded.',
      }, targetRuntime.session?.sessionId, targetRuntime.cwd);
      return false;
    }
  };

  const refreshAffectedPromptRuntimes = async (locations, targetDir) => {
    const affectsGlobal = locations.includes('global');
    const candidates = new Set(
      affectsGlobal
        ? (runtimeRegistry?.listAll?.() ?? [])
        : (runtimeRegistry?.listByDirectory?.(targetDir) ?? [])
    );
    if (runtime && (affectsGlobal || resolve(runtime.cwd || defaultDirectory()) === resolve(targetDir))) {
      candidates.add(runtime);
    }
    await Promise.all([...candidates].map(async (targetRuntime) => {
      pendingResourceReloads.add(targetRuntime);
      await flushPendingResourceReload(targetRuntime);
    }));
    return [...candidates].some((targetRuntime) => pendingResourceReloads.has(targetRuntime));
  };

  // In-flight idle disposals by session id. A read or prompt that arrives
  // while disposal is running waits for it and then reopens from JSONL
  // instead of adopting a runtime that is about to be disposed.
  const disposingSessionPromises = new Map();

  const isIdleDisposalSafe = (sessionId, targetRuntime) => {
    if (!targetRuntime) return false;
    // A draft is always disposable: nobody else can see it, so a dialog,
    // custom() surface, or command left in it would keep it forever.
    // Disposal ends them (`disposeIdleSessionRuntime`).
    if (isValidIdleSessionId(sessionId) && draftSessionIds.has(sessionId)) return true;
    // A session blocked on a hosted input request (e.g. an extension dialog
    // opened while idle) must survive the idle timer so a user who walks
    // away finds it still pending later. Deletion and daemon stop still
    // cancel dialogs as before.
    if (isValidIdleSessionId(sessionId) && pendingInput.hasHostedRequests(sessionId)) return false;
    // An open custom() component is live, capturing or not.
    if (isValidIdleSessionId(sessionId) && customHost.hasOpenSurfaces(sessionId)) return false;
    if (isValidIdleSessionId(sessionId) && (activeSessionRequests.get(sessionId) ?? 0) > 0) return false;
    if (targetRuntime.session?.isStreaming || targetRuntime.session?.isCompacting) return false;
    // A user shell command (`!cmd`) is live work from acceptance (before Pi
    // reports `isBashRunning`) until it settles.
    if (targetRuntime.session?.isBashRunning || userBash.isActive(sessionId)) return false;
    if (activeSessionInputs.has(targetRuntime)) return false;
    // A reload in flight blocks disposal. A queued one does not: disposal
    // drops it, and the session reopens with the new resources. Otherwise a
    // reload that waits on extension background work would keep a released
    // or idle session resident.
    if (resourceReloadsByRuntime.has(targetRuntime)) return false;
    // A scheduled provider retry is still live work: agent_settled remains
    // the authoritative idle boundary after retry success, exhaustion, or
    // cancellation.
    if (retryStateBySession.has(sessionId)) return false;
    const compaction = compactionStateBySession.get(sessionId);
    if (compaction && (compaction.phase === 'running' || compaction.phase === 'retrying')) return false;
    return true;
  };

  const disposeIdleSessionRuntime = (sessionId) => {
    if (disposingSessionIds.has(sessionId)) return disposingSessionPromises.get(sessionId) ?? Promise.resolve();
    const targetRuntime = runtimeRegistry?.findBySessionId(sessionId);
    if (!targetRuntime) {
      shutdownRequestedBySession.delete(sessionId);
      return Promise.resolve();
    }
    if (!isIdleDisposalSafe(sessionId, targetRuntime)) return Promise.resolve();
    disposingSessionIds.add(sessionId);
    clearIdleDisposal(sessionId);
    activeSessionInputs.delete(targetRuntime);
    pendingResourceReloads.delete(targetRuntime);
    resourceReloadsByRuntime.delete(targetRuntime);
    const tracked = (async () => {
      // Capture the assigned JSONL path before disposal. Pi's
      // SessionManager creates the session JSONL file when the first user
      // or assistant message is appended, so `sessions.create` alone (or a
      // session whose first prompt was rejected before the user message was
      // appended) stays ephemeral: the runtime stays resident and retryable
      // until this normal idle disposal, which then reports the session as
      // deleted when its assigned JSONL is positively absent.
      let assignedSessionFile;
      try {
        assignedSessionFile = targetRuntime.session?.sessionManager?.getSessionFile?.();
      } catch {
        assignedSessionFile = undefined;
      }
      const targetCwd = targetRuntime.cwd || defaultDirectory();
      try {
        if (draftSessionIds.has(sessionId)) {
          // Forceful for a draft: answer its dialogs, close its surfaces,
          // stop anything running, and let a control's command settle.
          clearExtensionState(sessionId);
          try { await targetRuntime.session?.abort?.(); } catch { /* disposal follows */ }
          await waitForControlRuns(sessionId);
        }
        if (targetRuntime === runtime) rememberRuntimeSession();
        // Kept for safety: while a hosted input request is pending the idle
        // guard above refuses disposal, so this cancel path is normally
        // unreachable from idle disposal. Deletion and daemon stop still
        // cancel dialogs with an authoritative dismiss event so no extension
        // thread blocks forever on a disposed runtime.
        clearExtensionState(sessionId);
        extensionToolRenderer.clearSession(sessionId);
        runningToolsBySession.delete(sessionId);
        await runtimeRegistry.dispose(targetRuntime);
        releaseRequestedBySession.delete(sessionId);
        // Positively determine ephemerality while the resident lease is
        // still held, before any release. A stat success means persisted;
        // ENOENT means the assigned JSONL never reached disk; any other
        // stat failure, a missing path, or a throwing getSessionFile
        // cannot prove absence and never claims deletion. Determining
        // here (after dispose, before release) keeps the check
        // authoritative: no cross-daemon owner can interleave a recreate
        // while this lease is held.
        const ephemeral = await isSessionFileAbsent(assignedSessionFile);
        const releaseResult = await releaseResidentLease({ cwd: targetCwd, sessionId });
        const released = releaseResult?.released === true;
        shutdownRequestedBySession.delete(sessionId);
        compactionStateBySession.delete(sessionId);
        clientModelChangesBySession.delete(sessionId);
        extensionModelSequenceBySession.delete(sessionId);
        userBash.clearSession(sessionId);
        if (targetRuntime === runtime) runtime = undefined;
        // Publish only after a successful lease release so a
        // cross-daemon recreate cannot slip between release and event.
        // Persisted sessions keep dormant state for reopen; an
        // unreleased or unknown (non-ENOENT/missing) session never claims
        // deletion. A confirmed ephemeral expiration clears the same safe
        // per-session auxiliary state as explicit deletion where
        // applicable (aliases, retry/compaction/run-start/shutdown).
        if (ephemeral && released) forgetEphemeralSession({ cwd: targetCwd, sessionId });
      } catch {
        // A failed disposal retains ownership (registry entry, lease, and
        // global runtime are all still held) and never emits deletion.
        publish('session.error', { code: 'RUNTIME_DISPOSAL_FAILED' }, sessionId, targetRuntime.cwd);
      } finally {
        disposingSessionIds.delete(sessionId);
        // A draft that idled out is gone; its deletion went out marked.
        if (!runtimeRegistry?.findBySessionId(sessionId)) draftSessionIds.delete(sessionId);
      }
    })();
    disposingSessionPromises.set(sessionId, tracked);
    tracked.finally(() => {
      if (disposingSessionPromises.get(sessionId) === tracked) disposingSessionPromises.delete(sessionId);
    });
    return tracked;
  };

  // Let go of every resident session in `directories` (and folders inside
  // them): idle ones are disposed now, busy ones (turn, compaction, shell
  // command, custom surface, pending dialog) at their next idle edge. The
  // server polls until nothing is pending, announcing each move.
  const releaseDirectories = async (payload) => {
    const directories = payload?.directories;
    if (!Array.isArray(directories) || directories.length === 0 || directories.length > 64
      || directories.some((directory) => typeof directory !== 'string' || !isAbsolute(directory))) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The folders to release are invalid.');
    }
    const roots = directories.map((directory) => resolve(directory));
    const owns = (directory) => roots.some((root) => directory === root || directory.startsWith(root.endsWith(sep) ? root : `${root}${sep}`));
    const released = [];
    const pending = [];
    for (const target of runtimeRegistry?.listAll() ?? []) {
      const sessionId = target.session?.sessionId;
      const directory = typeof target.cwd === 'string' && target.cwd.length > 0 ? resolve(target.cwd) : null;
      if (!isValidIdleSessionId(sessionId) || !directory || !owns(directory)) continue;
      releaseRequestedBySession.add(sessionId);
      await disposeIdleSessionRuntime(sessionId);
      if (runtimeRegistry.findBySessionId(sessionId) === target || unreleasedLeases.has(sessionId)) pending.push({ sessionId, directory });
      else released.push({ sessionId, directory });
    }
    // Sessions disposed earlier whose lease could not be released then.
    for (const lease of [...unreleasedLeases.values()]) {
      const directory = typeof lease.cwd === 'string' && lease.cwd.length > 0 ? resolve(lease.cwd) : null;
      if (!directory || !owns(directory) || runtimeRegistry?.findBySessionId(lease.sessionId)) continue;
      if (released.some((item) => item.sessionId === lease.sessionId) || pending.some((item) => item.sessionId === lease.sessionId)) continue;
      // Skipped means the session is being opened here again: still this
      // daemon's, so not released.
      const { skipped } = await releaseResidentLease(lease, { onlyUnreleased: true });
      (skipped || unreleasedLeases.has(lease.sessionId) ? pending : released).push({ sessionId: lease.sessionId, directory });
    }
    return { released, pending, streamEpoch };
  };

  const completeRequestedShutdown = (sessionId) => {
    if (!shutdownRequestedBySession.has(sessionId)) return false;
    void disposeIdleSessionRuntime(sessionId);
    return true;
  };

  // Whether an extension's background work holds this session's runtime past
  // its idle lifetime (session-liveness.js): a subagent run that will wake
  // the session with its result. The idle timer asks only for a runtime it
  // would otherwise dispose; isRuntimeReloadSafe asks before a resource
  // reload or a runtime recreation too. A folder release, an extension's
  // `ctx.shutdown()`, deletion and daemon stop go ahead as before, and a
  // draft stays always disposable.
  const isHeldByExtensionWork = (sessionId) => {
    const targetRuntime = runtimeRegistry?.findBySessionId(sessionId);
    if (!isIdleDisposalSafe(sessionId, targetRuntime)) return false;
    return extensionWorkHoldsRuntime(targetRuntime);
  };

  const scheduleIdleDisposal = (sessionId) => {
    if (!started || stopping || !isValidIdleSessionId(sessionId)) return;
    clearIdleDisposal(sessionId);
    const timer = setTimeout(() => {
      idleDisposeTimers.delete(sessionId);
      // A provider gives no signal when its work ends, so a held session is
      // asked again after another idle lifetime.
      if (isHeldByExtensionWork(sessionId)) {
        scheduleIdleDisposal(sessionId);
        return;
      }
      void disposeIdleSessionRuntime(sessionId);
    }, releaseRequestedBySession.has(sessionId) || shutdownRequestedBySession.has(sessionId) ? 0 : idleTimeoutMs);
    idleDisposeTimers.set(sessionId, timer);
  };

  // Re-arm the idle lifetime after a view-only access. Clears first so the
  // timer cannot fire mid-read, then schedules only when the session is
  // resident and idle-safe; a busy session is left unarmed for its lifecycle
  // edge (agent_settled, terminal compaction, prompt settlement) to arm.
  // Never arms a timer for a non-resident session and never evicts on the
  // acquisition path: capacity pressure alone must not dispose entries that
  // are actively mounting.
  const touchIdleDisposal = (sessionId) => {
    clearIdleDisposal(sessionId);
    if (!isValidIdleSessionId(sessionId)) return;
    if (disposingSessionIds.has(sessionId)) return;
    const targetRuntime = runtimeRegistry?.findBySessionId(sessionId);
    if (!isIdleDisposalSafe(sessionId, targetRuntime)) return;
    scheduleIdleDisposal(sessionId);
  };

  // Idle re-arm must never throw: releaseSessionAccess runs in the request
  // dispatch `finally`, so a cleanup throw would mask the original error.
  const safeTouchIdleDisposal = (sessionId) => {
    try { touchIdleDisposal(sessionId); } catch {}
  };

  // Narrow session-access guard for request dispatch. Each in-flight
  // session-scoped command holds one refcount while it activates and uses
  // the runtime; the idle timer stays cleared until the last holder
  // releases, and the release re-arms only when idle-safe (even after
  // failure) so a failed read cannot leak the runtime. Prompt acceptance
  // extends protection through activeSessionInputs and retry/compaction
  // state, with async completion edges re-arming separately.
  const acquireSessionAccess = (sessionId) => {
    if (!isValidIdleSessionId(sessionId)) return undefined;
    activeSessionRequests.set(sessionId, (activeSessionRequests.get(sessionId) ?? 0) + 1);
    clearIdleDisposal(sessionId);
    return sessionId;
  };

  const releaseSessionAccess = (sessionId) => {
    if (!isValidIdleSessionId(sessionId)) return;
    const remaining = (activeSessionRequests.get(sessionId) ?? 1) - 1;
    if (remaining > 0) {
      activeSessionRequests.set(sessionId, remaining);
      return;
    }
    activeSessionRequests.delete(sessionId);
    safeTouchIdleDisposal(sessionId);
  };

  const sessionIdForIdleGuard = (message) => {
    switch (message?.command) {
      case 'extensions.draft':
      case 'sessions.open':
      case 'sessions.messages':
      case 'sessions.tree':
      case 'sessions.navigate':
      case 'sessions.fork':
      case 'sessions.clone':
      case 'sessions.abort':
      case 'sessions.setModel':
      case 'sessions.setThinking':
      case 'sessions.compact':
      case 'sessions.bash':
      case 'sessions.abortBash':
      case 'sessions.delete':
      case 'sessions.rename':
      case 'sessions.generateTitle':
      case 'extensions.control':
      case 'extensions.command': {
        const candidate = message?.payload?.sessionId;
        return isValidIdleSessionId(candidate) ? candidate : undefined;
      }
      case 'sessions.prompt':
      case 'sessions.steer':
      case 'sessions.followUp': {
        const candidate = message?.payload?.sessionId ?? getSessionState().sessionId;
        return isValidIdleSessionId(candidate) ? candidate : undefined;
      }
      default:
        return undefined;
    }
  };

  const listInflightByDirectory = new Map();
  const firstUserText = (session) => {
    const content = session.messages?.find((message) => message?.role === 'user')?.content;
    return typeof content === 'string' ? content : textFromContent(content);
  };

  const listSessionItemsUnshared = async (targetDir) => {
    const sessions = await listSessions({ cwd: targetDir, agentDir });
    if (!Array.isArray(sessions)) {
      throw new SessionDaemonProtocolError('INVALID_SESSION', 'Pi returned an invalid session collection.');
    }

    const idByPath = new Map(sessions.map((session) => [session?.path, session?.id]));
    const uncorrupted = sessions.filter((session) => !session?.corrupted && typeof session?.id === 'string');
    const knownIds = new Set(uncorrupted.map((s) => s.id));
    const activeEntries = runtimeRegistry
      ? runtimeRegistry.listByDirectory(targetDir)
      : (runtime && typeof runtime.cwd === 'string' && (runtime.cwd === targetDir || resolve(runtime.cwd) === resolve(targetDir)) ? [runtime] : []);
    // Lifecycle of each resident runtime, sampled synchronously with the
    // current event sequence so clients can order it against live events.
    // Uses the same authoritative sources as snapshots and detail reads;
    // a row without a resident runtime on this daemon carries no status.
    const observedSequence = sequence;
    const serverNow = Date.now();
    const liveById = new Map();
    for (const entry of activeEntries) {
      const sessionId = entry?.session?.sessionId;
      if (typeof sessionId !== 'string' || sessionId.length === 0) continue;
      const retry = retryStateBySession.get(sessionId);
      const command = retry ? undefined : commandOnlyRun(sessionId, entry.session);
      const lifecycle = retry ? 'retry' : entry.session.isStreaming === true || command ? 'busy' : 'idle';
      const runStartedAt = lifecycle !== 'idle' ? activeRunStartedAt.get(sessionId) : undefined;
      liveById.set(sessionId, {
        lifecycle,
        sequence: observedSequence,
        ...(retry ? { retry } : {}),
        ...(command ? { command } : {}),
        ...(Number.isFinite(runStartedAt) ? { runStartedAt } : {}),
        serverNow,
      });
    }
    // A resident runtime's SessionManager is authoritative for the name,
    // including renames not yet flushed to disk and explicit clears.
    const liveNameById = new Map();
    for (const entry of activeEntries) {
      const sessionId = entry?.session?.sessionId;
      const getSessionName = entry?.session?.sessionManager?.getSessionName;
      if (typeof sessionId !== 'string' || typeof getSessionName !== 'function') continue;
      const liveName = getSessionName.call(entry.session.sessionManager);
      liveNameById.set(sessionId, typeof liveName === 'string' ? liveName : undefined);
    }
    const extra = [];
    for (const entry of activeEntries) {
      // A draft's session is listed once a send adopts it.
      if (draftSessionIds.has(entry?.session?.sessionId)) continue;
      if (entry?.session?.sessionId && !knownIds.has(entry.session.sessionId)) {
        const name = entry.session.sessionManager?.getSessionName?.() || entry.session.title || undefined;
        const messageCount = entry.session.messages?.length || 0;
        // A session started only to answer this folder's catalogs is not a
        // conversation; listing it shows an "Awaiting first prompt" row on
        // every folder switch. What an extension adds at session_start
        // (custom messages, shown or hidden, and appended entries) lands in
        // every such session, so only a non-custom message or a name lists it.
        if (implicitSessions.has(entry.session) && !name
          && !(entry.session.messages ?? []).some((message) => message?.role !== 'custom')) continue;
        extra.push({
          id: entry.session.sessionId,
          cwd: targetDir,
          name,
          // Pi writes the file with the first answer, so until then only the
          // runtime knows the prompt this row's title is derived from.
          firstMessage: firstUserText(entry.session),
          messageCount,
          created: new Date(),
          modified: new Date(),
        });
      }
    }

    const allSessions = [...extra, ...uncorrupted];
    return allSessions.map((session) => {
      const createdAt = session?.created instanceof Date ? session.created.getTime() : (typeof session?.createdAt === 'number' ? session.createdAt : NaN);
      const updatedAt = session?.modified instanceof Date ? session.modified.getTime() : (typeof session?.updatedAt === 'number' ? session.updatedAt : NaN);
      if (typeof session?.id !== 'string' || session.id.length === 0 || !Number.isFinite(createdAt) || !Number.isFinite(updatedAt)) {
        throw new SessionDaemonProtocolError('INVALID_SESSION', 'Pi returned an invalid session record.');
      }
      const safeFirstMessage = redactAttachmentPaths(session.firstMessage);
      const name = liveNameById.has(session.id) ? liveNameById.get(session.id) : session.name;
      const title = typeof name === 'string' && name.trim().length > 0
        ? redactAttachmentPaths(name.trim())
        : deriveSessionTitle(safeFirstMessage);
      return {
        session: {
          id: session.id,
          directory: targetDir,
          ...(title ? { title } : {}),
          ...(typeof session.parentSessionPath === 'string' && idByPath.get(session.parentSessionPath)
            ? { parentId: idByPath.get(session.parentSessionPath) }
            : {}),
          createdAt,
          updatedAt,
          ...(Number.isSafeInteger(session.messageCount) && session.messageCount >= 0 ? { messageCount: session.messageCount } : {}),
        },
        ...(safeFirstMessage ? { preview: safeFirstMessage } : {}),
        updatedAt,
        ...(liveById.has(session.id) ? { live: liveById.get(session.id) } : {}),
        // Daemon-level pending input: authoritatively null when nothing is
        // pending, always stamped with the same observed sequence as `live`.
        inputState: { pending: pendingInput.summaryFor(session.id), sequence: observedSequence },
      };
    });
  };

  const listSessionItems = async (requestedDirectory) => {
    const targetDir = await resolveSessionStoreDirectory(requestedDirectory);
    const inflight = listInflightByDirectory.get(targetDir);
    if (inflight) return inflight;
    const pending = listSessionItemsUnshared(targetDir).finally(() => {
      if (listInflightByDirectory.get(targetDir) === pending) listInflightByDirectory.delete(targetDir);
    });
    listInflightByDirectory.set(targetDir, pending);
    return pending;
  };

  /**
   * The resident runtime that owns a session in a folder, when this daemon
   * runs one. A title written after its runtime was disposed persists through
   * the JSONL log instead, so generation never loses a name to a disposal.
   */
  const residentRuntimeFor = (sessionId, directory) => runtimeRegistry?.get({ cwd: directory, sessionId })
    || runtimeRegistry?.findBySessionId(sessionId)
    || (runtime?.session?.sessionId === sessionId ? runtime : undefined);

  /**
   * Write a session title exactly the way a rename does, so a generated title
   * is ordinary persisted state that survives a restart and reaches lists,
   * the sidebar, and other devices: a resident runtime through
   * `setSessionName` (Pi appends `session_info` and emits
   * `session_info_changed`, which the subscriber publishes as
   * `session.updated`), a session with no runtime through its log plus an
   * explicit `session.updated`.
   */
  const persistSessionTitle = async ({ sessionId, directory, title }) => {
    const activeRuntime = residentRuntimeFor(sessionId, directory);
    if (activeRuntime?.session) {
      if (typeof activeRuntime.session.setSessionName !== 'function') {
        throw new SessionDaemonProtocolError('INVALID_SESSION', 'Pi returned an invalid active session.');
      }
      activeRuntime.session.setSessionName(title);
      return;
    }

    await validatePiSessionJsonlDirectory({ cwd: directory, agentDir });
    const sessions = await listSessions({ cwd: directory, agentDir });
    const target = Array.isArray(sessions) ? sessions.find((session) => session?.id === sessionId) : undefined;
    if (typeof target?.path !== 'string' || target.path.length === 0) {
      throw new SessionDaemonProtocolError('INVALID_SESSION', 'The Pi session does not exist.');
    }
    await validatePiSessionJsonlFile(target.path);
    renamePersistedSession({ sessionFile: target.path, title, cwd: directory });
    publish('session.updated', { title: redactAttachmentPaths(title) }, sessionId, directory);
  };

  // The small model runs with this daemon's agent folder, and a sandbox
  // daemon's read-only credentials (read-only-auth.js): Pi's default auth
  // store locks auth.json, which the sandbox cannot write.
  const titleGenerator = injectTitleGenerator
    ?? createSessionTitleGenerator({
      generate: createSmallModelGenerator({ agentDir, ...(readOnlyAuth ? { createServices: injectCreateServices } : {}) }),
      redact: (value) => redactAttachmentPaths(value),
    });

  /** A Pi model (`{ provider, id }`) as a `{ providerId, modelId }` ref. */
  const modelRefOf = (model) => (
    typeof model?.provider === 'string' && typeof model?.id === 'string'
      ? { providerId: model.provider, modelId: model.id }
      : null
  );

  /**
   * Title a session from its conversation (see `buildTitlePrompt`). The model
   * answers first and only then is anything written, so a failed generation
   * leaves whatever title the session already shows. Rejects with the
   * generator's `code`.
   */
  const generateSessionTitle = async ({ sessionId, directory, conversation, currentTitle, sessionModel, settings, beforeWrite }) => {
    // The picked small model, else the session's own. Resolved before the
    // announcement, so a run that cannot start never makes a throbber blink.
    const model = resolveTitleModel({ settings: settings ?? await readTitleSettings(), sessionModel });
    if (!model) throw new SessionDaemonProtocolError('SMALL_MODEL_UNCONFIGURED', 'There is no model to write the title with.');
    // Announce the run, not just its result: a client shows its title control
    // busy from the moment generation starts. The end is published whether the
    // title landed or not, so a failure cannot leave a spinner running. Only
    // the first start and the last end are announced.
    const running = titleRunsBySession.get(sessionId) ?? 0;
    titleRunsBySession.set(sessionId, running + 1);
    if (running === 0) publish('session.title', { generating: true }, sessionId, directory);
    try {
      const title = await titleGenerator({ directory, conversation, currentTitle, model });
      // `beforeWrite` returning false drops the title: the automatic run uses
      // it so a name the user set while the model answered is kept.
      if (beforeWrite && !(await beforeWrite())) return null;
      // The session is the next daemon's once this one stops, and a late
      // write would land over a name it was given there.
      if (stopping) throw new SessionDaemonProtocolError('DAEMON_STOPPING', 'The Pi session daemon is stopping.');
      await persistSessionTitle({ sessionId, directory, title });
      return title;
    } finally {
      const left = (titleRunsBySession.get(sessionId) ?? 1) - 1;
      if (left > 0) {
        titleRunsBySession.set(sessionId, left);
      } else {
        titleRunsBySession.delete(sessionId);
        publish('session.title', { generating: false }, sessionId, directory);
      }
    }
  };

  /**
   * Fire-and-forget automatic title for a session's first prompt, when the
   * user turned it on. This never joins the send path: a failure is logged and
   * the derived first-prompt title stays, and a name the user set while this
   * ran is left alone.
   */
  const scheduleAutomaticTitle = ({ sessionId, directory, firstPrompt, sessionModel }) => {
    void (async () => {
      try {
        const settings = await readTitleSettings();
        if (!settings?.autoGenerateTitles) return;
        // Re-checked once the settings have been read: a name the user set
        // while this waited outranks the generated title. The creation
        // placeholder does not, so it never holds one back. Read from the
        // file when the session was unloaded meanwhile.
        const namedByUser = async () => Boolean((await readTitleSource(sessionId, directory)).currentTitle);
        if (await namedByUser()) return;
        if (automaticTitleTried.has(sessionId)) return;
        automaticTitleTried.add(sessionId);
        // Checked again once the model answered: a rename made while it ran
        // wins over the generated title.
        await generateSessionTitle({
          sessionId,
          directory,
          conversation: [{ role: 'user', text: firstPrompt }],
          sessionModel,
          settings,
          beforeWrite: async () => !(await namedByUser()),
        });
      } catch (error) {
        console.warn('[pi] session title generation failed', error?.code ?? 'UNKNOWN');
      }
    })();
  };

  /**
   * Read what a regeneration is written from: the conversation (a resident
   * session's messages, else its transcript's current branch, never an
   * abandoned one), the session's current name (the creation placeholder does
   * not count), and the model it uses. `buildTitlePrompt` bounds what of the
   * conversation reaches the model.
   */
  const readTitleSource = async (sessionId, directory) => {
    const nameOf = (name) => (name && name !== clientTitleBySession.get(sessionId) ? name : '');
    const activeRuntime = residentRuntimeFor(sessionId, directory);
    if (activeRuntime?.session) {
      return {
        conversation: titleConversation({ messages: activeRuntime.session.messages }),
        currentTitle: nameOf(activeRuntime.session.sessionManager?.getSessionName?.()),
        sessionModel: modelRefOf(activeRuntime.session.model),
      };
    }
    const { target, directory: sessionDirectory } = await findPersistedSession(sessionId, directory, { readOnly: true });
    const entries = parseSessionEntries(await readFile(target.path, 'utf8'));
    const manager = SessionManager.inMemory(sessionDirectory, undefined, entries);
    const branch = manager.getBranch();
    // A session at rest uses the model of its last answer on this branch.
    let sessionModel = null;
    for (let index = branch.length - 1; index >= 0 && !sessionModel; index -= 1) {
      const message = branch[index]?.type === 'message' ? branch[index].message : undefined;
      if (message?.role === 'assistant') sessionModel = modelRefOf({ provider: message.provider, id: message.model });
    }
    return {
      conversation: titleConversation({ entries: branch }),
      currentTitle: nameOf(manager.getSessionName()),
      sessionModel,
    };
  };

  const renameSession = async (payload) => {
    if (!payload || typeof payload !== 'object' || typeof payload.sessionId !== 'string' || payload.sessionId.length === 0
      || typeof payload.title !== 'string' || payload.title.trim().length === 0 || payload.title.length > 256) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The requested session title is invalid.');
    }
    const targetDir = payload.directory ? await resolveDirectory(payload.directory) : (defaultDirectory());
    await persistSessionTitle({ sessionId: payload.sessionId, directory: targetDir, title: payload.title.trim() });
  };

  /**
   * Regenerate a session's title from its original request and recent
   * conversation, asking for a different title than its current one (a
   * session never named is titled from its first message). An explicit user
   * action, so it replaces the current title; the automatic path never does.
   */
  const generateTitleForSession = async (payload) => {
    if (!payload || typeof payload !== 'object' || typeof payload.sessionId !== 'string' || payload.sessionId.length === 0) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The requested session is invalid.');
    }
    const sessionId = payload.sessionId;
    const directory = payload.directory ? await resolveDirectory(payload.directory) : (defaultDirectory());
    const { conversation, currentTitle, sessionModel } = await readTitleSource(sessionId, directory);
    if (!conversation.some((row) => row.role === 'user')) {
      throw new SessionDaemonProtocolError('INVALID_SESSION', 'The session has no user prompt to title.');
    }
    return { title: await generateSessionTitle({ sessionId, directory, conversation, currentTitle, sessionModel }) };
  };

  /** The server's `titles.configure` push. Throws INVALID_ARGUMENT. */
  const configureTitleSettings = (payload) => {
    const parsed = parseTitleSettingsPayload(payload);
    if (!parsed) throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The title settings are invalid.');
    configuredTitleSettings = parsed;
    return {};
  };

  // Deletion passes `allowRemovedDirectory`: a session whose folder has since
  // been removed is still found in the store. Opening keeps the strict check.
  const findPersistedSession = async (sessionId, requestedDirectory, { allowRemovedDirectory = false, readOnly = false } = {}) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new SessionDaemonProtocolError('INVALID_SESSION', 'The Pi session does not exist.');
    }
    // A read-only lookup only checks the folder: `resolveDirectory` also
    // records it and may trust it, which a transcript read must not do.
    const resolve = allowRemovedDirectory ? resolveSessionStoreDirectory : (readOnly ? validateDirectoryPath : resolveDirectory);
    const candidateDirs = new Set();
    let requestedTargetDirectory;
    if (requestedDirectory) {
      try {
        requestedTargetDirectory = await resolve(requestedDirectory);
        candidateDirs.add(requestedTargetDirectory);
      } catch {}
    }
    if (activeDirectory) candidateDirs.add(activeDirectory);
    if (cwd) candidateDirs.add(cwd);
    for (const d of knownDirectories) candidateDirs.add(d);

    // A transcript that holds this id but cannot be read is not a missing
    // session. The first such failure is reported in place of
    // `INVALID_SESSION`, which clients take as a deletion. A file that is
    // gone by the time it is read is missing, not unreadable. Each failed
    // path is read once per lookup.
    // Deletion only needs the header to prove the file is this session's,
    // so a transcript with a damaged entry can still be deleted.
    let transcriptError;
    const failedTranscripts = new Set();
    const validateTranscript = async (path) => {
      if (failedTranscripts.has(path)) return false;
      try {
        if (allowRemovedDirectory) {
          if ((await readPiSessionJsonlHeader(path)).id !== sessionId) return false;
        } else {
          await validatePiSessionJsonlFile(path);
        }
        return true;
      } catch (error) {
        failedTranscripts.add(path);
        if (existsSync(path)) transcriptError ??= error;
        return false;
      }
    };

    const findInDirectory = async (directory) => {
      try {
        const sessions = await listSessions({ cwd: directory, agentDir });
        const target = Array.isArray(sessions) ? sessions.find((session) => session?.id === sessionId) : undefined;
        if (target && typeof target.path === 'string' && target.path.length > 0) {
          if (!(await validateTranscript(target.path))) return undefined;
          return { target, directory };
        }
      } catch {
        // Continue through the remaining authoritative lookup paths.
      }
      return undefined;
    };

    // A caller-supplied directory is the narrowest authoritative scope. Check
    // it before walking every directory in the agent store. This keeps an
    // ordinary session open proportional to that project's sessions and avoids
    // choosing a same-id record from another directory.
    if (requestedTargetDirectory) {
      const requestedTarget = await findInDirectory(requestedTargetDirectory);
      if (requestedTarget) return requestedTarget;
    }

    // Filename identity is enough to locate a session from a directory-less
    // deep link without fully reading every transcript. A stale link can still
    // fall through to the bounded header scans below.
    try {
      const named = await findPiSessionJsonlById({ sessionId, agentDir });
      if (named?.path && named.cwd && await validateTranscript(named.path)) {
        // `resolveDirectory` records an existing folder as known; a removed
        // one is never added.
        const directory = await resolve(named.cwd);
        return { target: { id: sessionId, path: named.path }, directory };
      }
    } catch {
      // Fall through to list / header scan for non-standard filenames.
    }

    for (const directory of candidateDirs) {
      if (directory === requestedTargetDirectory) continue;
      const target = await findInDirectory(directory);
      if (target) return target;
    }

    // If not found in candidateDirs, scan all directory stores under agentDir/sessions
    try {
      const sessionsRoot = join(agentDir, 'sessions');
      const dirEntries = await readdir(sessionsRoot, { withFileTypes: true });
      for (const dirEntry of dirEntries) {
        if (!dirEntry.isDirectory()) continue;
        const dirPath = join(sessionsRoot, dirEntry.name);
        const files = await readdir(dirPath, { withFileTypes: true });
        for (const file of files) {
          if (!file.name.endsWith('.jsonl')) continue;
          const fullPath = join(dirPath, file.name);
          if (failedTranscripts.has(fullPath)) continue;
          try {
            const header = await readPiSessionJsonlHeader(fullPath);
            if (header.id === sessionId && header.cwd && await validateTranscript(fullPath)) {
              const validated = await resolve(header.cwd);
              return { target: { id: sessionId, path: fullPath }, directory: validated };
            }
          } catch {}
        }
      }
    } catch {}

    if (transcriptError) {
      throw new SessionDaemonProtocolError(
        transcriptError.code === 'SESSION_JSONL_UNREADABLE' ? 'SESSION_JSONL_UNREADABLE' : 'MALFORMED_SESSION_JSONL',
        'The Pi session transcript could not be read.',
      );
    }
    throw new SessionDaemonProtocolError('INVALID_SESSION', 'The Pi session does not exist.');
  };

  const activateInflightBySessionId = new Map();
  const activateSessionUnshared = async (sessionId, requestedDirectory, startHooks) => {
    // A concurrent idle disposal owns the registry entry until it settles.
    // Wait for it so this caller reopens from JSONL instead of adopting a
    // runtime that disposal is about to tear down.
    const racingDisposal = disposingSessionPromises.get(sessionId);
    if (racingDisposal) await racingDisposal.catch(() => {});
    if (!runtimeRegistry) {
      runtimeRegistry = createSessionRuntimeRegistry({
        onSessionEvent: ({ cwd: eventCwd, sessionId: eventSessionId }, event) => publishSessionEvent(eventSessionId, event, eventCwd),
      });
    }
    if (requestedDirectory) {
      try {
        const targetDir = await resolveDirectory(requestedDirectory);
        const existing = runtimeRegistry.get({ cwd: targetDir, sessionId });
        // A draft answers its own commands but never becomes the active
        // session: a restart must not try to reopen what was never written.
        if (existing && draftSessionIds.has(sessionId)) return existing;
        if (existing) {
          runtime = existing;
          activeDirectory = targetDir;
          return existing;
        }
      } catch {}
    }
    const existingAnywhere = runtimeRegistry.findBySessionId(sessionId);
    if (existingAnywhere && draftSessionIds.has(sessionId)) return existingAnywhere;
    if (existingAnywhere) {
      runtime = existingAnywhere;
      if (existingAnywhere.cwd) activeDirectory = existingAnywhere.cwd;
      return existingAnywhere;
    }
    const { target, directory } = await findPersistedSession(sessionId, requestedDirectory);
    await acquireResidentLease({ cwd: directory, sessionId });
    let newRuntime;
    try {
      refuseSandboxedRuntime(directory);
      newRuntime = await createRuntime({ cwd: directory, agentDir, sessionFile: target.path }, startHooks);
      if (!newRuntime.cwd) newRuntime.cwd = directory;
      if (newRuntime.session?.sessionId !== sessionId && typeof newRuntime.switchSession === 'function') {
        await newRuntime.switchSession(target.path);
      }
    } catch (error) {
      await releaseResidentLease({ cwd: directory, sessionId });
      throw error;
    }
    const raced = runtimeRegistry.findBySessionId(sessionId);
    if (raced) {
      try { await newRuntime.dispose?.(); } catch { /* keep the winner */ }
      runtime = raced;
      if (raced.cwd) activeDirectory = raced.cwd;
      return raced;
    }
    try {
      runtimeRegistry.register(newRuntime, { cwd: directory });
    } catch (error) {
      if (error?.code === 'SESSION_RUNTIME_CONFLICT') {
        try { await newRuntime.dispose?.(); } catch { /* keep the winner */ }
        const winner = runtimeRegistry.findBySessionId(sessionId)
          || runtimeRegistry.get({ cwd: directory, sessionId });
        if (winner) {
          runtime = winner;
          if (winner.cwd) activeDirectory = winner.cwd;
          return winner;
        }
      }
      await releaseResidentLease({ cwd: directory, sessionId });
      throw error;
    }
    runtime = newRuntime;
    activeDirectory = directory;
    rememberRuntimeSession();
    return newRuntime;
  };

  // Resolves once `sessionId` has a hosted request open (a dialog or a
  // `custom()` surface), at once when it already has one.
  const waitForHostedRequest = (sessionId) => {
    let release = () => {};
    const asked = new Promise((resolve) => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return;
      if (pendingInput.hasHostedRequests(sessionId)) {
        resolve();
        return;
      }
      let waiters = hostedRequestWaitersBySession.get(sessionId);
      if (!waiters) {
        waiters = new Set();
        hostedRequestWaitersBySession.set(sessionId, waiters);
      }
      const wake = () => resolve();
      waiters.add(wake);
      release = () => {
        waiters.delete(wake);
        if (waiters.size === 0 && hostedRequestWaitersBySession.get(sessionId) === waiters) {
          hostedRequestWaitersBySession.delete(sessionId);
        }
      };
    });
    return { asked, release: () => release() };
  };

  // `sessions.open` and `sessions.messages`. Opening a session starts it,
  // and Pi starts it by running its extensions' `session_start`, which may
  // wait on the user (an extension asking whether to resume an interrupted
  // run). Waiting for the start would then wait for an answer no client can
  // give: the question reaches a client with this detail. So when the
  // session asks before it has started, this answers from the session Pi is
  // starting, pending question included, and the start goes on; the
  // client's stream picks up from the detail's `lastSequence` (#332).
  const openSessionDetail = async (sessionId, requestedDirectory, pageOptions) => {
    const activation = activateSession(sessionId, requestedDirectory);
    const { asked, release } = waitForHostedRequest(sessionId);
    try {
      const first = await Promise.race([
        activation.then((activeRuntime) => ({ activeRuntime })),
        asked.then(() => undefined),
      ]);
      if (first) return projectActiveSession(first.activeRuntime, first.activeRuntime.cwd, pageOptions);
      const starting = findStartingSession(sessionId);
      // A running session with a question open answers as usual.
      if (!starting) {
        const activeRuntime = await activation;
        return projectActiveSession(activeRuntime, activeRuntime.cwd, pageOptions);
      }
      // This request no longer holds the session once it answers, so arm
      // its idle lifetime when the start finishes. The start may still
      // fail; whoever opens the session next sees it.
      activation.then(() => safeTouchIdleDisposal(sessionId), () => {});
      return projectActiveSession(starting, starting.cwd, pageOptions);
    } finally {
      release();
    }
  };

  const activateSession = async (sessionId, requestedDirectory) => {
    const inflight = activateInflightBySessionId.get(sessionId);
    if (inflight) return inflight;
    // Records the session in `startingSessionsById` when Pi binds its
    // extensions, for this activation only: sessions the runtime replaces
    // it with later (new, fork, switch) are not starting opens.
    let starting = true;
    const startHooks = {
      createExtensionBindings: (session) => {
        if (starting && session?.sessionId === sessionId) {
          let cwd;
          try { cwd = session.sessionManager?.getCwd?.(); } catch { cwd = undefined; }
          if (typeof cwd === 'string' && cwd.length > 0) startingSessionsById.set(sessionId, { session, cwd });
        }
        return buildExtensionBindings(session);
      },
    };
    const pending = activateSessionUnshared(sessionId, requestedDirectory, startHooks).finally(() => {
      starting = false;
      startingSessionsById.delete(sessionId);
      if (activateInflightBySessionId.get(sessionId) === pending) activateInflightBySessionId.delete(sessionId);
    });
    activateInflightBySessionId.set(sessionId, pending);
    return pending;
  };

  const liveProjectionEntries = (session, persisted) => {
    if (!session?.isStreaming) return persisted;
    const liveMessages = [];
    if (Array.isArray(session.messages)) liveMessages.push(...session.messages);
    const streamingMessage = session.state?.streamingMessage;
    if (streamingMessage && liveMessages[liveMessages.length - 1] !== streamingMessage) {
      liveMessages.push(streamingMessage);
    }
    if (liveMessages.length === 0) return persisted;

    const persistedKeys = new Set();
    for (const entry of persisted) {
      if (entry?.type !== 'message' || !entry.message) continue;
      const timestamp = typeof entry.message.timestamp === 'number' ? entry.message.timestamp : Date.parse(entry.timestamp);
      persistedKeys.add(`${entry.message.role}:${Number.isFinite(timestamp) ? timestamp : ''}`);
    }

    const entries = [...persisted];
    let liveIndex = 0;
    const liveAssistantId = streamingMessageIds.get(session.sessionId);
    const running = liveAssistantId ? liveMessages.findLast((message) => message?.role === 'assistant') : undefined;
    for (const message of liveMessages) {
      if (!message || (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'toolResult')) continue;
      const timestamp = typeof message.timestamp === 'number' ? message.timestamp : undefined;
      const key = `${message.role}:${timestamp ?? ''}`;
      if (timestamp !== undefined && persistedKeys.has(key)) continue;
      persistedKeys.add(key);
      const id = message.role === 'assistant' && liveAssistantId
        ? liveAssistantId
        : `live-${session.sessionId}-${liveIndex}`;
      liveIndex += 1;
      entries.push({
        type: 'message',
        id,
        timestamp: new Date(timestamp || Date.now()).toISOString(),
        message: message === running ? withoutUnsentText(session.sessionId, message) : message,
      });
    }
    return entries;
  };

  const projectLatestAssistantMessage = (activeRuntime) => {
    const session = activeRuntime?.session;
    const persisted = session?.sessionManager?.getBranch?.() ?? session?.sessionManager?.getEntries?.();
    const entries = liveProjectionEntries(session, Array.isArray(persisted) ? persisted : []);
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const message = entries[index]?.message;
      if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
      return {
        text: redactAttachmentPaths(textFromContent(message.content)),
        thinking: redactAttachmentPaths(message.content
          .filter((part) => part?.type === 'thinking')
          .map((part) => part.thinking)
          .join('')),
      };
    }
    return undefined;
  };

  const projectMessageEntries = (activeRuntime, targetDir = defaultDirectory()) => {
    const session = activeRuntime?.session;
    // Use the active branch, not the full file. `getEntries()` returns every
    // entry ever written, so a bare `branch()`/`resetLeaf()` would appear to
    // do nothing. `getBranch()` follows the current leaf and is what
    // `navigateTree` and `buildSessionContext` use for the model context.
    const persisted = session?.sessionManager?.getBranch?.() ?? session?.sessionManager?.getEntries?.();
    const entries = liveProjectionEntries(session, Array.isArray(persisted) ? persisted : []);
    if (entries.length === 0) return [];
    const streaming = session?.isStreaming === true;
    const toolResults = new Map();
    for (const entry of entries) {
      if (entry?.type !== 'message' || !entry.message || entry.message.role !== 'toolResult' || typeof entry.message.toolCallId !== 'string') continue;
      toolResults.set(entry.message.toolCallId, {
        ...projectToolResult(entry.message, entry.message.isError === true),
        isError: entry.message.isError === true,
        endedAt: Date.parse(entry.timestamp),
        message: entry.message,
      });
    }
    let latestUserMessageId;
    // A card saved again under its id shows once, where it first appeared.
    return collapseCardEntries(entries).flatMap((entry) => {
      // Extension-authored content: displayed custom messages (`sendMessage`)
      // and PiChamber cards (`pichamber.card`, or `pichamber.ui` from 1.0.6)
      // surface as extension-role transcript items. Other custom entries are
      // private extension state that Pi never displays.
      if (entry?.type === 'custom') {
        if (!isDisplayedExtensionEntryType(entry.customType) || typeof entry.id !== 'string') return [];
        if (isRetiredExtensionEntry(entry)) return [];
        const timestamp = Date.parse(entry.timestamp);
        return [{
          message: {
            id: entry.id, sessionId: session.sessionId, directory: targetDir, role: 'extension',
            customType: entry.customType,
            createdAt: Number.isFinite(timestamp) ? timestamp : 0,
            ...(entry.data !== undefined ? { data: redactAttachmentValues(entry.data) } : {}),
          },
          parts: [],
        }];
      }
      if (entry?.type === 'custom_message') {
        if (typeof entry.customType !== 'string' || entry.customType.length === 0 || typeof entry.id !== 'string') return [];
        if (entry.display === false) return [];
        const timestamp = Date.parse(entry.timestamp);
        const text = typeof entry.content === 'string'
          ? entry.content
          : Array.isArray(entry.content)
            ? textFromContent(entry.content)
            : '';
        const projected = {
          message: {
            id: entry.id, sessionId: session.sessionId, directory: targetDir, role: 'extension',
            customType: entry.customType,
            text: redactAttachmentPaths(text),
            createdAt: Number.isFinite(timestamp) ? timestamp : 0,
            ...(entry.details !== undefined ? { details: redactAttachmentValues(entry.details) } : {}),
          },
          parts: [],
        };
        // Renderer input is rebuilt from the entry so replay sees exactly
        // what the live path received; the render itself resolves lazily.
        pendingMessageRenders.set(projected, () => extensionMessageRenderer.renderEntry(session, entry));
        return [projected];
      }
      if (entry?.type !== 'message' || !entry.message || typeof entry.id !== 'string') return [];
      // User shell commands (`!cmd`) recorded by Pi, including ones run from
      // the Pi CLI, render as reserved `pichamber.bash` extension items.
      const bashItem = projectBashExecutionEntry(entry, {
        sessionId: session.sessionId,
        directory: targetDir,
        redact: redactAttachmentPaths,
      });
      if (bashItem) return [bashItem];
      const timestamp = Date.parse(entry.timestamp);
      const createdAt = Number.isFinite(timestamp) ? timestamp : 0;
      if (entry.message.role === 'user') {
        const userParts = [];
        let rawText = '';
        if (typeof entry.message.content === 'string') {
          rawText = entry.message.content;
        } else if (Array.isArray(entry.message.content)) {
          for (let index = 0; index < entry.message.content.length; index += 1) {
            const part = entry.message.content[index];
            if (part?.type === 'text') {
              rawText += (rawText ? '\n\n' : '') + (part.text || '');
            } else if (part?.type === 'image' && typeof part.data === 'string') {
              const mime = part.mimeType || 'image/png';
              userParts.push({
                type: 'file',
                id: `${entry.id}:image:${index}`,
                index,
                mime,
                url: `data:${mime};base64,${part.data}`,
                filename: 'image.png',
              });
            }
          }
        }

        const attachmentNamedRegex = /\[Attachment\s+(.+?)\s+is available at\s+([^\]]+)\]/gi;
        let match;
        while ((match = attachmentNamedRegex.exec(rawText)) !== null) {
          const filename = match[1].trim();
          userParts.push({
            type: 'file',
            id: `${entry.id}:attachment:${userParts.length}`,
            index: userParts.length,
            filename,
          });
        }

        let text = rawText.replace(/(\r?\n)*\s*\[Attachment\s+.+?\s+is available at\s+[^\]]+\]/gi, '');
        text = redactAttachmentPaths(text).trim();
        latestUserMessageId = entry.id;
        return [{
          message: { id: entry.id, sessionId: session.sessionId, directory: targetDir, role: 'user', text, createdAt },
          parts: userParts,
        }];
      }
      if (entry.message.role !== 'assistant' || !Array.isArray(entry.message.content)) return [];
      const text = redactAttachmentPaths(textFromContent(entry.message.content));
      const thinking = redactAttachmentPaths(entry.message.content.filter((part) => part?.type === 'thinking').map((part) => part.thinking).join(''));
      const usage = projectUsage(entry.message.usage);
      const pendingRenders = [];
      const parts = entry.message.content.flatMap((part, index) => {
        if (part?.type === 'text') return [{ type: 'text', id: `${entry.id}:text:${index}`, index, text: redactAttachmentPaths(part.text) }];
        if (part?.type === 'thinking') return [{ type: 'thinking', id: `${entry.id}:thinking:${index}`, index, text: redactAttachmentPaths(part.thinking) }];
        if (part?.type === 'toolCall') {
          const result = toolResults.get(part.id);
          const timingKey = toolTimingKey(session.sessionId, part.id);
          const activeStartedAt = toolStartedAt.get(timingKey);
          const completedTiming = completedToolTimings.get(timingKey);
          const startedAt = activeStartedAt ?? completedTiming?.startedAt;
          const running = streaming && !result;
          const interrupted = !running && !result;
          const partial = running ? getToolPartial(session.sessionId, part.id) : undefined;
          const metadata = mergeToolPresentationMetadata(result?.metadata ?? partial?.metadata, activeRuntime, targetDir, part.name, part.arguments);
          let resolveRender;
          if (running) {
            const liveRender = extensionToolRenderer.getLiveRender?.(session.sessionId, part.id);
            if (liveRender) resolveRender = () => liveRender;
          } else {
            const definition = extensionToolRenderer.resolve(session, part.name);
            if (definition && result?.message) {
              const toolCwd = activeRuntime?.cwd || targetDir;
              resolveRender = () => extensionToolRenderer.renderSettled(definition, {
                toolCallId: part.id,
                args: part.arguments,
                cwd: toolCwd,
                result: result.message,
                isError: result.isError === true,
              });
            }
          }
          const toolPart = {
            type: 'tool',
            id: `${entry.id}:tool:${part.id}`,
            index,
            toolCallId: part.id,
            name: part.name,
            input: redactAttachmentValues(part.arguments),
            state: result?.isError || interrupted ? 'error' : running ? 'running' : 'completed',
            ...(result?.output ? { output: result.output } : partial?.output ? { output: partial.output } : {}),
            ...(result?.error
              ? { error: result.error }
              : interrupted
                ? { error: 'Tool was interrupted before completion.' }
                : {}),
            ...(result?.isError || interrupted ? { isError: true } : {}),
            ...(metadata ? { metadata } : {}),
            ...(Number.isFinite(startedAt) ? { startedAt } : {}),
            ...(Number.isFinite(result?.endedAt)
              ? { endedAt: result.endedAt }
              : Number.isFinite(completedTiming?.endedAt)
                ? { endedAt: completedTiming.endedAt }
                : interrupted
                  ? { endedAt: createdAt }
                  : {}),
          };
          if (resolveRender) pendingRenders.push({ part: toolPart, resolve: resolveRender });
          return [toolPart];
        }
        return [];
      });
      const projected = {
        message: {
          id: entry.id, sessionId: session.sessionId, directory: targetDir, role: 'assistant', text, thinking, createdAt,
          ...(latestUserMessageId ? { parentId: latestUserMessageId } : {}),
          model: { providerId: entry.message.provider, modelId: entry.message.model },
          ...(isPiThinkingLevel(entry.message.thinkingLevel) ? { thinkingLevel: entry.message.thinkingLevel } : {}),
          ...(entry.message.errorMessage ? { error: { code: 'ASSISTANT_ERROR', message: redactAttachmentPaths(entry.message.errorMessage) } } : {}),
          ...(usage ? { usage } : {}),
        },
        parts,
      };
      if (pendingRenders.length > 0) pendingToolRenders.set(projected, pendingRenders);
      return [projected];
    });
  };

  // Settled extension tool renders run extension code, so they are resolved
  // only for messages a page actually selects, not for the whole branch.
  const pendingToolRenders = new WeakMap();
  const materializeToolRenders = (projected) => {
    const pending = projected && pendingToolRenders.get(projected);
    if (!pending) return projected;
    pendingToolRenders.delete(projected);
    for (const { part, resolve } of pending) {
      const render = resolve();
      if (render) part.render = render;
    }
    return projected;
  };

  // Custom message renders run extension code too, so they resolve lazily
  // for the same reason: only for messages a page actually selects.
  const pendingMessageRenders = new WeakMap();
  const materializeMessageRenders = (projected) => {
    const resolve = projected && pendingMessageRenders.get(projected);
    if (!resolve) return projected;
    pendingMessageRenders.delete(projected);
    try {
      const render = resolve();
      if (render) projected.message.render = render;
    } catch {}
    return projected;
  };

  const materializePendingRenders = (projected) => materializeMessageRenders(materializeToolRenders(projected));

  const projectMessagePage = (messages, options = {}) => {
    const requestedLimit = options.limit ?? SESSION_DAEMON_DEFAULT_MESSAGE_PAGE_LIMIT;
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > SESSION_DAEMON_MAX_MESSAGE_PAGE_LIMIT) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', `The message page limit must be between 1 and ${SESSION_DAEMON_MAX_MESSAGE_PAGE_LIMIT}.`);
    }
    let end = messages.length;
    if (options.before !== undefined) {
      if (typeof options.before !== 'string' || options.before.length === 0) {
        throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The message page cursor is invalid.');
      }
      end = messages.findIndex((entry) => entry?.message?.id === options.before);
      if (end < 0) throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The message page cursor is stale.');
    }

    let start = end;
    let pageBytes = 2;
    while (start > 0 && end - start < requestedLimit) {
      const candidate = materializePendingRenders(messages[start - 1]);
      const candidateBytes = Buffer.byteLength(JSON.stringify(candidate));
      if (start < end && pageBytes + candidateBytes + 1 > SESSION_DAEMON_MESSAGE_PAGE_TARGET_BYTES) break;
      start -= 1;
      pageBytes += candidateBytes + (start + 1 < end ? 1 : 0);
    }
    const selected = messages.slice(start, end);
    let anchorIndex = -1;
    const firstMessage = selected[0]?.message;
    if (firstMessage?.role === 'assistant' && typeof firstMessage.parentId === 'string') {
      anchorIndex = messages.findIndex((entry, index) => index < start && entry?.message?.id === firstMessage.parentId);
      if (anchorIndex >= 0) selected.unshift(materializePendingRenders(messages[anchorIndex]));
    }
    const beginsAtAdjacentAnchor = anchorIndex === start - 1;
    const cursorIndex = beginsAtAdjacentAnchor ? anchorIndex : start;
    const hasMoreBefore = cursorIndex > 0;
    return {
      messages: selected,
      hasMoreBefore,
      ...(hasMoreBefore ? { beforeCursor: messages[cursorIndex]?.message?.id } : {}),
    };
  };

  const writeDetailResponse = (socket, requestId, detail) => {
    const frame = {
      protocolVersion: PROTOCOL_VERSION,
      kind: 'response',
      requestId,
      // Stamp the stream lifetime so a client can reject a detail response
      // that was generated by a previous daemon process (stale sequence
      // space) after observing an epoch change.
      result: { ...detail, streamEpoch },
    };
    if (Buffer.byteLength(JSON.stringify(frame)) > MAX_FRAME_BYTES) {
      throw new SessionDaemonProtocolError(
        'DAEMON_RESPONSE_TOO_LARGE',
        'The daemon response exceeds the IPC frame limit.',
      );
    }
    writeFrame(socket, frame);
  };

  const projectActiveSession = (
    activeRuntime = runtime,
    targetDir = activeRuntime?.cwd || defaultDirectory(),
    pageOptions = {},
  ) => {
    const session = activeRuntime?.session;
    const manager = session?.sessionManager;
    const header = manager?.getHeader?.();
    const createdAt = Date.parse(header?.timestamp);
    if (!session || !Number.isFinite(createdAt)) {
      throw new SessionDaemonProtocolError('INVALID_SESSION', 'Pi returned an invalid active session.');
    }
    const model = session.model;
    const allMessages = projectMessageEntries(activeRuntime, targetDir);
    const page = projectMessagePage(allMessages, pageOptions);
    let lastAssistant;
    for (let index = allMessages.length - 1; index >= 0; index -= 1) {
      const candidate = allMessages[index]?.message;
      if (candidate?.role === 'assistant') {
        lastAssistant = candidate;
        break;
      }
    }
    // The live session is what the next prompt runs on, so it wins. Pi already
    // restores a reopened session's model and thinking from its branch. The
    // last assistant turn only fills a gap: after a revert, a failed turn, or
    // a switch nobody has prompted on yet, it names a model the session is no
    // longer on, and a client that trusted it would skip the switch it needs.
    const sessionModel = (model?.provider && model?.id ? { providerId: model.provider, modelId: model.id } : undefined)
      ?? lastAssistant?.model;
    const sessionThinking = session.thinkingLevel || lastAssistant?.thinkingLevel;
    const isStreaming = session.isStreaming === true;
    const retry = retryStateBySession.get(session.sessionId);
    const compaction = compactionStateFor(session);
    const extensionSnapshot = extensionBridge.getSnapshotState(session.sessionId);
    return {
      session: {
        id: session.sessionId, directory: targetDir, createdAt, updatedAt: createdAt,
        ...(session.sessionName ? { title: session.sessionName } : {}),
        ...(sessionModel ? { model: sessionModel } : {}),
        ...(sessionThinking ? { thinking: sessionThinking } : {}),
        ...(extensionModelSequenceBySession.has(session.sessionId) ? { extensionModelSequence: extensionModelSequenceBySession.get(session.sessionId) } : {}),
        messageCount: allMessages.length,
      },
      messages: page.messages,
      ...(page.hasMoreBefore ? { hasMoreBefore: true, beforeCursor: page.beforeCursor } : {}),
      lastSequence: sequence,
      isStreaming,
      lifecycle: retry ? 'retry' : isStreaming || commandOnlyRun(session.sessionId, session) ? 'busy' : 'idle',
      ...(!retry && commandOnlyRun(session.sessionId, session) ? { command: commandOnlyRun(session.sessionId, session) } : {}),
      ...(retry ? { retry } : {}),
      ...(compaction ? { compaction } : {}),
      ...(activeRunStartedAt.has(session.sessionId) ? { runStartedAt: activeRunStartedAt.get(session.sessionId) } : {}),
      serverNow: Date.now(),
      ...(extensionSnapshot.statuses ? { extensionStatuses: extensionSnapshot.statuses } : {}),
      // Always sent: an empty list is authoritative (no controls), unlike a
      // missing field.
      extensionControls: extensionSnapshot.controls ?? [],
      // Live only, never in the session file; empty is authoritative too.
      extensionPanels: extensionSnapshot.panels ?? [],
      ...(extensionSnapshot.widgets ? { extensionWidgets: extensionSnapshot.widgets } : {}),
      ...(extensionSnapshot.dialogs ? { extensionDialogs: extensionSnapshot.dialogs } : {}),
      ...(extensionSnapshot.title ? { extensionTitle: extensionSnapshot.title } : {}),
      ...(extensionSnapshot.working ? { extensionWorking: extensionSnapshot.working } : {}),
      ...(extensionSnapshot.draftTracked ? { extensionDraftTracked: true } : {}),
      ...(extensionSnapshot.surfaces ? { extensionSurfaces: extensionSnapshot.surfaces } : {}),
      inputState: { pending: pendingInput.summaryFor(session.sessionId) },
      bashExecutions: userBash.snapshot(session.sessionId) ?? [],
    };
  };

  /**
   * A transcript read straight from its JSONL file (#242, fail closed). The
   * server asks for it when a sandboxed project's session cannot open in its
   * sandbox: no Pi runtime, extension, or tool starts, nothing is written
   * (an in-memory session manager over the parsed entries), and no lease is
   * taken. The detail is metadata only: `readOnly`, idle, `lastSequence` -1,
   * and no stream epoch, input state, extension state, or bash executions,
   * because none of that is this daemon's to claim.
   */
  const readPersistedSession = async (payload) => {
    const sessionId = payload?.sessionId;
    const { target, directory } = await findPersistedSession(sessionId, payload?.directory || payload?.cwd, { readOnly: true });
    const entries = parseSessionEntries(await readFile(target.path, 'utf8'));
    const header = entries[0];
    const createdAt = Date.parse(header?.timestamp);
    if (header?.type !== 'session' || header.id !== sessionId || !Number.isFinite(createdAt)) {
      throw new SessionDaemonProtocolError('INVALID_SESSION', 'The Pi session does not exist.');
    }
    const sessionManager = SessionManager.inMemory(directory, undefined, entries);
    const session = { sessionId, sessionManager, sessionName: sessionManager.getSessionName(), isStreaming: false };
    const allMessages = projectMessageEntries({ cwd: directory, session }, directory);
    const page = projectMessagePage(allMessages, { before: payload?.before, limit: payload?.limit });
    let lastAssistant;
    for (let index = allMessages.length - 1; index >= 0 && !lastAssistant; index -= 1) {
      if (allMessages[index]?.message?.role === 'assistant') lastAssistant = allMessages[index].message;
    }
    return {
      session: {
        id: sessionId, directory, createdAt, updatedAt: createdAt,
        ...(session.sessionName ? { title: session.sessionName } : {}),
        ...(lastAssistant?.model ? { model: lastAssistant.model } : {}),
        ...(lastAssistant?.thinkingLevel ? { thinking: lastAssistant.thinkingLevel } : {}),
        messageCount: allMessages.length,
      },
      messages: page.messages,
      hasMoreBefore: page.hasMoreBefore === true,
      ...(page.hasMoreBefore ? { beforeCursor: page.beforeCursor } : {}),
      lastSequence: -1,
      isStreaming: false,
      lifecycle: 'idle',
      readOnly: true,
      serverNow: Date.now(),
    };
  };

  /**
   * Send from a draft: its session becomes the new session, with the title,
   * model, and thinking the send asked for, so what the draft's controls did
   * (a mode picked, a toggle flipped) carries over. Returns null when the
   * draft cannot be used (gone, being disposed, another folder, a fork); the
   * caller then creates a session as usual and a stale draft is dropped.
   */
  const adoptDraftSession = async (payload, targetCwd, parent) => {
    const sessionId = payload.draftSessionId;
    if (!draftSessionIds.has(sessionId)) return null;
    const draftRuntime = runtimeRegistry?.findBySessionId(sessionId);
    if (!draftRuntime || parent || draftRuntime.cwd !== targetCwd || disposingSessionIds.has(sessionId)) {
      void discardDraftSession(sessionId).catch(() => {});
      return null;
    }
    // The idle timer stops first: it must not fire during the awaits below.
    clearIdleDisposal(sessionId);
    // A control's command still running in the draft lands its effects
    // before the session is projected for the reply (bounded, in case it
    // waits on a dialog the user has not answered). The draft keeps its mark
    // meanwhile, so a turn that command starts is still stopped.
    await waitForControlRuns(sessionId);
    // Only one send adopts a draft; another (or a discard during the wait)
    // leaves this send to create as usual.
    if (!draftSessionIds.has(sessionId) || runtimeRegistry?.findBySessionId(sessionId) !== draftRuntime
      || disposingSessionIds.has(sessionId)) {
      return null;
    }
    draftSessionIds.delete(sessionId);
    try {
      const current = draftRuntime.session?.model;
      if (payload.model && !(current?.provider === payload.model.providerId && current?.id === payload.model.modelId)) {
        await setSessionModel(draftRuntime, payload.model);
        publishSessionModel(draftRuntime.session, sessionId, targetCwd);
      }
      if (payload.thinking !== undefined && draftRuntime.session?.thinkingLevel !== payload.thinking) {
        applyThinking(draftRuntime, payload.thinking, sessionId, targetCwd);
      }
    } catch (error) {
      // The draft stays a draft, back on its idle lifetime; the send
      // reports the failure.
      draftSessionIds.add(sessionId);
      safeTouchIdleDisposal(sessionId);
      throw error;
    }
    if (payload.title) {
      draftRuntime.session.sessionManager?.appendSessionInfo?.(payload.title.trim());
      rememberClientTitle(draftRuntime.session?.sessionId ?? sessionId, payload.title);
    }
    // From here it is an ordinary new session.
    safeTouchIdleDisposal(sessionId);
    runtime = draftRuntime;
    activeDirectory = targetCwd;
    rememberRuntimeSession();
    // Published before the reply is built, so the reply's sequence covers it.
    // A client never saw the draft's events (they were marked `draft`); if
    // this event reached it before the reply and the reply were older, it
    // would keep its own empty copy of the session's controls.
    const createdTitle = (typeof payload.title === 'string' ? payload.title.trim() : '')
      || draftRuntime.session?.sessionManager?.getSessionName?.();
    if (createdTitle) {
      publish('session.updated', { title: redactAttachmentPaths(createdTitle) }, sessionId, targetCwd);
    }
    return projectActiveSession(draftRuntime, targetCwd);
  };

  /**
   * Stop a draft's session when the draft closes or moves to another folder.
   * Only a draft can be discarded this way, and always is: its dialogs are
   * cancelled, its surfaces closed, and anything running stopped first.
   */
  const discardDraftSession = async (sessionId) => {
    if (!draftSessionIds.has(sessionId)) return { discarded: false };
    if (!runtimeRegistry?.findBySessionId(sessionId)) {
      draftSessionIds.delete(sessionId);
      return { discarded: true };
    }
    await disposeIdleSessionRuntime(sessionId);
    const gone = !runtimeRegistry?.findBySessionId(sessionId);
    if (gone) draftSessionIds.delete(sessionId);
    return { discarded: gone };
  };

  const createSession = async (payload) => {
    const explicitRetryLimit = payload && typeof payload === 'object' ? (payload.maxRetries ?? payload.retryLimit ?? payload.defaultRetryLimit) : undefined;
    if (explicitRetryLimit !== undefined && (!Number.isInteger(explicitRetryLimit) || explicitRetryLimit < 0 || explicitRetryLimit > 10)) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The retry limit must be an integer between 0 and 10.');
    }
    if (!payload || typeof payload !== 'object'
      || (payload.cwd !== undefined && (typeof payload.cwd !== 'string' || payload.cwd.length === 0))
      || (payload.title !== undefined && (typeof payload.title !== 'string' || payload.title.trim().length === 0 || payload.title.length > 256))
      || (payload.thinking !== undefined && !isPiThinkingLevel(payload.thinking))
      || (payload.model !== undefined && (!payload.model || typeof payload.model.providerId !== 'string' || typeof payload.model.modelId !== 'string'))
      || (payload.draft !== undefined && typeof payload.draft !== 'boolean')
      || (payload.draftSessionId !== undefined && (typeof payload.draftSessionId !== 'string' || payload.draftSessionId.length === 0 || payload.draftSessionId.length > 128))
      // A draft has no title, parent, or draft of its own yet.
      || (payload.draft === true && (payload.title !== undefined || payload.parentId !== undefined || payload.draftSessionId !== undefined))) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The requested session creation options are invalid.');
    }
    const draft = payload.draft === true;
    try {
      await flushPendingRuntimeRecreation();
    } catch {
      // A committed write already queued recreation for a later edge. A
      // failed rebuild must not fail session creation; creation below
      // retries runtime startup directly.
    }
    const targetCwd = await resolveDirectory(payload.cwd);
    await validatePiSessionJsonlDirectory({ cwd: targetCwd, agentDir });
    const parent = payload.parentId === undefined ? undefined : (await findPersistedSession(payload.parentId, targetCwd)).target;
    if (payload.draftSessionId !== undefined) {
      const adopted = await adoptDraftSession(payload, targetCwd, parent);
      if (adopted) return adopted;
    }
    if (!runtimeRegistry) {
      runtimeRegistry = createSessionRuntimeRegistry({
        onSessionEvent: ({ cwd: eventCwd, sessionId: eventSessionId }, event) => publishSessionEvent(eventSessionId, event, eventCwd),
      });
    }
    refuseSandboxedRuntime(targetCwd);
    // A draft's sessions are marked from the moment Pi assigns their ids:
    // the runtime's first session (replaced below) and the draft itself.
    const markedDraftIds = new Set();
    const markDraft = (manager) => {
      const id = manager?.getSessionId?.();
      if (typeof id !== 'string' || id.length === 0) return;
      markedDraftIds.add(id);
      draftSessionIds.add(id);
    };
    let newRuntime;
    try {
      newRuntime = await createRuntime({
        cwd: targetCwd,
        agentDir,
        ...(parent ? { sessionFile: parent.path } : {}),
      }, draft ? { beforeSession: markDraft } : undefined);
    } catch (error) {
      for (const id of markedDraftIds) draftSessionIds.delete(id);
      throw error;
    }
    if (!newRuntime.cwd) newRuntime.cwd = targetCwd;
    // Apply default retry limit for new sessions. Explicit per-run overrides win.
    // With no PiChamber override configured, Pi's own retry settings stay
    // authoritative — the runtime default (3) already matches, so nothing is
    // applied and a user's Pi-native maxRetries value is never stomped.
    try {
      const settingsManager = newRuntime.services?.settingsManager;
      if (settingsManager && typeof settingsManager.getRetrySettings === 'function') {
        const effective = await resolveEffectiveRetryLimit({ payloadRetryLimit: explicitRetryLimit, dataDir: resolvePiChamberDataDir() });
        if (effective !== undefined) {
          const current = settingsManager.getRetrySettings().maxRetries;
          if (current !== effective) {
            if (typeof settingsManager.applyOverrides === 'function') {
              // In-memory only: applyOverrides never queues a write, so this
              // scopes the limit to sessions created on this runtime without
              // touching Pi's own settings files.
              settingsManager.applyOverrides({ retry: { maxRetries: effective } });
            } else if (settingsManager.globalSettings) {
              settingsManager.globalSettings.retry = { ...(settingsManager.globalSettings.retry ?? {}), maxRetries: effective };
            }
          }
        }
      }
    } catch {}
    let result = { cancelled: false };
    if (typeof newRuntime.newSession === 'function') {
      result = await newRuntime.newSession({
        ...(parent ? { parentSession: parent.path } : {}),
        ...(payload.title ? { setup: async (manager) => manager.appendSessionInfo(payload.title.trim()) } : {}),
        // An injected runtime factory may not call `beforeSession`.
        ...(draft ? { setup: async (manager) => markDraft(manager) } : {}),
      });
    } else if (payload.title && newRuntime.session?.sessionManager?.appendSessionInfo) {
      newRuntime.session.sessionManager.appendSessionInfo(payload.title.trim());
    }
    // Recorded from the installed session, after the create settled: the
    // placeholder is only a placeholder for as long as nothing else names the
    // session, and a cancelled create owns nothing.
    if (payload.title && !result?.cancelled) rememberClientTitle(newRuntime.session?.sessionId, payload.title);
    if (result?.cancelled) {
      // Dispose before unmarking, so what disposal publishes stays `draft`.
      try { await newRuntime.dispose?.(); } catch { /* the cancelled create owns nothing */ }
      for (const id of markedDraftIds) draftSessionIds.delete(id);
      throw new SessionDaemonProtocolError('SESSION_CREATE_CANCELLED', 'Pi cancelled session creation.');
    }
    if (draft) {
      const draftId = newRuntime.session?.sessionId;
      // The replaced first session is gone; only the draft keeps its mark.
      for (const id of markedDraftIds) if (id !== draftId) draftSessionIds.delete(id);
      if (draftId) draftSessionIds.add(draftId);
    }
    try {
      await acquireResidentLease({ cwd: targetCwd, sessionId: newRuntime.session.sessionId });
    } catch (error) {
      const failedDraftId = newRuntime.session?.sessionId;
      try { await newRuntime.dispose?.(); } catch { /* the failed create owns nothing */ }
      draftSessionIds.delete(failedDraftId);
      throw error;
    }
    try {
      if (payload.model) {
        await setSessionModel(newRuntime, payload.model);
        publishSessionModel(newRuntime.session, newRuntime.session.sessionId, targetCwd);
      }
      if (payload.thinking !== undefined) {
        applyThinking(newRuntime, payload.thinking, newRuntime.session.sessionId, targetCwd);
      }
    } catch (error) {
      const failedSessionId = newRuntime.session?.sessionId;
      const failedCwd = targetCwd;
      // Unmarked only once disposal is done (or failed), so its events stay
      // `draft`.
      try {
        await newRuntime.dispose?.();
        draftSessionIds.delete(failedSessionId);
      } catch {
        draftSessionIds.delete(failedSessionId);
        // Dispose-first cleanup rejected: retain ownership for a later
        // delete/stop retry. Do not release the lease, install dormant
        // state, or register the runtime. The original model/thinking
        // error stays authoritative, not the disposal error.
        if (typeof failedSessionId === 'string' && failedSessionId.length > 0) {
          pendingFailedCreateCleanups.set(failedSessionId, {
            runtime: newRuntime,
            cwd: failedCwd,
            sessionId: failedSessionId,
          });
        }
        throw error;
      }
      await releaseResidentLease({ cwd: failedCwd, sessionId: failedSessionId });
      throw error;
    }
    runtimeRegistry.register(newRuntime, { cwd: targetCwd });
    // The idle lifetime starts here, so a session nobody opens or sends in
    // goes away too.
    touchIdleDisposal(newRuntime.session.sessionId);
    // A draft is not the daemon's active session and is not remembered for a
    // restart: nothing has been sent in it.
    if (draft) return projectActiveSession(newRuntime, targetCwd);
    runtime = newRuntime;
    activeDirectory = targetCwd;
    rememberRuntimeSession();
    const created = projectActiveSession(newRuntime, targetCwd);
    const createdTitle = created.session.title
      || (typeof payload.title === 'string' ? payload.title.trim() : '')
      || newRuntime.session?.sessionManager?.getSessionName?.();
    if (createdTitle) {
      publish('session.updated', { title: redactAttachmentPaths(createdTitle) }, created.session.id, targetCwd);
    }
    return created;
  };

  const listProviders = async (requestedDirectory) => {
    try {
      await flushPendingRuntimeRecreation();
    } catch {
      // A failed rebuild stays queued for a later edge; the ensure below retries startup.
    }
    const targetDir = requestedDirectory ? await resolveDirectory(requestedDirectory) : (defaultDirectory());
    const activeRuntime = await ensureRuntime(targetDir);
    const modelRuntime = activeRuntime.session?.modelRuntime;
    const models = modelRuntime?.getModels?.();
    if (!Array.isArray(models)) throw new SessionDaemonProtocolError('PROVIDER_UNAVAILABLE', 'Pi did not provide a model catalog.');
    const providers = new Map();
    for (const model of models) {
      if (!model || typeof model.provider !== 'string' || typeof model.id !== 'string') continue;
      const provider = modelRuntime.getProvider?.(model.provider);
      const auth = modelRuntime.getProviderAuthStatus?.(model.provider);
      const entry = providers.get(model.provider) ?? {
        id: model.provider,
        label: typeof provider?.name === 'string' ? provider.name : model.provider,
        authenticated: auth?.configured === true,
        models: [],
      };
      entry.models.push({
        id: model.id,
        providerId: model.provider,
        ...(typeof model.name === 'string' ? { label: model.name } : {}),
        ...(Number.isSafeInteger(model.contextWindow) ? { contextWindow: model.contextWindow } : {}),
        ...(model.reasoning === true ? { supportsThinking: true, thinkingLevels: getSupportedThinkingLevels(model) } : {}),
      });
      providers.set(model.provider, entry);
    }
    return { providers: [...providers.values()] };
  };

  // Host names of signed-in providers' model endpoints: the default network
  // allowlist of a sandboxed project. Loopback hosts are left out; a local
  // model server is allowed per project by port.
  // The runtime that answers a provider question for the server's sandbox
  // manager. `exclude` names the folders of sandboxed projects: this daemon
  // must not start (or reopen a dormant session in) a runtime there, since
  // that would load the project's extensions outside its sandbox. A resident
  // runtime elsewhere is used as it is; otherwise one starts in the active
  // folder, or in the agent folder when the active folder is excluded.
  const providerRuntime = async (exclude) => {
    if (exclude !== undefined && (!Array.isArray(exclude) || exclude.length > 4096
      || exclude.some((directory) => typeof directory !== 'string' || !isAbsolute(directory)))) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The folders to stay out of are invalid.');
    }
    const roots = (exclude ?? []).map((directory) => resolve(directory));
    if (roots.length === 0) return ensureRuntime(defaultDirectory());
    const excluded = (directory) => {
      const target = resolve(directory);
      return roots.some((root) => target === root || target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`));
    };
    const residents = [...(runtime ? [runtime] : []), ...(runtimeRegistry?.listAll?.() ?? [])];
    const resident = residents.find((candidate) => typeof candidate?.cwd === 'string' && candidate.cwd.length > 0 && !excluded(candidate.cwd));
    if (resident) return resident;
    const target = [defaultDirectory(), agentDir].find((directory) => typeof directory === 'string' && directory.length > 0 && !excluded(directory));
    if (!target) throw new SessionDaemonProtocolError('PROVIDER_UNAVAILABLE', 'No folder outside the sandboxed projects can answer for the providers.');
    return ensureRuntime(target);
  };

  const listProviderHosts = async (payload) => {
    const activeRuntime = await providerRuntime(payload?.exclude);
    const modelRuntime = activeRuntime.session?.modelRuntime;
    const models = modelRuntime?.getModels?.();
    if (!Array.isArray(models)) throw new SessionDaemonProtocolError('PROVIDER_UNAVAILABLE', 'Pi did not provide a model catalog.');
    const hosts = new Set();
    for (const model of models) {
      if (!model || typeof model.provider !== 'string' || typeof model.baseUrl !== 'string') continue;
      if (modelRuntime.getProviderAuthStatus?.(model.provider)?.configured !== true) continue;
      let hostname;
      try {
        const url = new URL(model.baseUrl);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
        hostname = url.hostname.toLowerCase();
      } catch {
        continue;
      }
      if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost')
        || /^[\d.]+$/.test(hostname) || hostname.startsWith('[')) continue;
      hosts.add(hostname);
    }
    return { hosts: [...hosts].sort() };
  };

  // In-flight refreshes are shared per resolved directory, never across
  // directories, so a concurrent refresh for another project cannot return
  // this project's catalog. Refreshes for different directories still run one
  // after another: each touches every resident ModelRuntime and installs
  // temporary catalog keys, which must not interleave.
  const refreshProvidersInflight = new Map();
  let refreshProvidersQueue = Promise.resolve();
  const refreshProviders = async (requestedDirectory) => {
    try {
      await flushPendingRuntimeRecreation();
    } catch {
      // A failed rebuild stays queued for a later edge; the catalog refresh below retries startup.
    }
    const targetDir = outsideSandbox(resolve(await resolveDirectory(requestedDirectory)));
    const existing = refreshProvidersInflight.get(targetDir);
    if (existing) return existing;
    const task = refreshProvidersQueue.then(async () => {
      const signal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(15_000) : undefined;
      // Refresh only live runtimes. Transient prompt-mutation services are never
      // retained, so there are no orphan ModelRuntimes to refresh here. The
      // requested directory's runtime is always included (started if it is not
      // resident) because the returned catalog comes from it via listProviders.
      const runtimes = new Set();
      const target = await ensureRuntime(targetDir);
      if (target?.session?.modelRuntime) runtimes.add(target.session.modelRuntime);
      if (target?.services?.modelRuntime) runtimes.add(target.services.modelRuntime);
      if (runtime?.session?.modelRuntime) runtimes.add(runtime.session.modelRuntime);
      if (runtime?.services?.modelRuntime) runtimes.add(runtime.services.modelRuntime);
      if (runtimeRegistry?.listAll) {
        try {
          for (const tracked of runtimeRegistry.listAll()) {
            const mr = tracked?.session?.modelRuntime ?? tracked?.services?.modelRuntime;
            if (mr) runtimes.add(mr);
          }
        } catch {}
      }
      const dummyMap = new Map();
      for (const mr of runtimes) {
        try {
          const providers = typeof mr.getProviders === 'function' ? mr.getProviders() : [];
          for (const provider of providers) {
            const auth = mr.getProviderAuthStatus?.(provider.id);
            if (auth?.configured === true) continue;
            try {
              await mr.setRuntimeApiKey(provider.id, 'pichamber-catalog-refresh');
              let list = dummyMap.get(mr);
              if (!list) { list = []; dummyMap.set(mr, list); }
              list.push(provider.id);
            } catch {}
          }
        } catch {}
      }
      const errors = new Map();
      let aborted = false;
      try {
        await Promise.all([...runtimes].map(async (mr) => {
          try {
            const result = await mr.refresh({ allowNetwork: true, force: true, ...(signal ? { signal } : {}) });
            if (result?.aborted) aborted = true;
            if (result?.errors) {
              for (const [providerId, err] of result.errors) errors.set(providerId, err);
            }
          } catch (error) {
            if (error?.code === 'PI_MODEL_CONFIG_INVALID') throw error;
            errors.set('_global', error);
          }
        }));
      } finally {
        for (const [mr, ids] of dummyMap.entries()) {
          for (const id of ids) {
            try { await mr.removeRuntimeApiKey(id); } catch {}
          }
        }
      }
      if (errors.has('_global') && runtimes.size > 0) {
        const globalError = errors.get('_global');
        if (globalError?.code === 'PI_MODEL_CONFIG_INVALID') {
          throw new SessionDaemonProtocolError('PI_MODEL_CONFIG_INVALID', 'Pi models configuration is invalid.');
        }
      }
      const catalog = await listProviders(targetDir);
      return catalog;
    }).finally(() => {
      if (refreshProvidersInflight.get(targetDir) === task) refreshProvidersInflight.delete(targetDir);
    });
    refreshProvidersInflight.set(targetDir, task);
    refreshProvidersQueue = task.catch(() => {});
    return task;
  };

  const getProviderConfiguration = async (providerId) => {
    if (typeof providerId !== 'string' || providerId.length === 0 || providerId.length > 256) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The requested provider is invalid.');
    }
    try {
      const config = await modelConfigStore.get(providerId);
      return { config: config ?? null };
    } catch (error) {
      if (error?.code === 'PI_MODEL_CONFIG_INVALID') {
        throw new SessionDaemonProtocolError('PI_MODEL_CONFIG_INVALID', 'Pi models configuration is invalid.');
      }
      throw error;
    }
  };

  const setProviderModels = async (payload) => {
    if (!payload || typeof payload !== 'object') {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The provider configuration is invalid.');
    }
    const activeRuntime = await ensureRuntime();
    if (typeof activeRuntime?.session?.modelRuntime?.getError?.() === 'string') {
      throw new SessionDaemonProtocolError('PI_MODEL_CONFIG_INVALID', 'Pi models configuration is invalid.');
    }
    let config;
    try {
      config = await modelConfigStore.update(payload);
    } catch (error) {
      if (error?.code === 'PI_MODEL_CONFIG_INVALID') {
        throw new SessionDaemonProtocolError('PI_MODEL_CONFIG_INVALID', 'Pi models configuration is invalid.');
      }
      throw error;
    }
    // ModelRuntime snapshots models.json at construction. Persist the new
    // catalog now, then recreate resident runtimes only at a safe edge.
    const deferred = await scheduleRuntimeRecreation({ providersChanged: true });
    return { config, ...(deferred ? { deferred: true } : {}) };
  };

  const ADD_MODEL_API_TYPES = new Set(['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai']);

  const addProviderModel = async (payload) => {
    if (!payload || typeof payload !== 'object' || typeof payload.providerId !== 'string') {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The provider model request is invalid.');
    }
    const providerId = payload.providerId;
    const trimmedId = typeof payload.model?.id === 'string' ? payload.model.id.trim() : '';
    if (!trimmedId) throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The provider model request is invalid.');
    const activeRuntime = await ensureRuntime();
    const modelRuntime = activeRuntime?.session?.modelRuntime;
    if (!modelRuntime) {
      throw new SessionDaemonProtocolError('PROVIDER_NOT_FOUND', 'The requested provider is unavailable.');
    }
    if (typeof modelRuntime.getError?.() === 'string') {
      throw new SessionDaemonProtocolError('PI_MODEL_CONFIG_INVALID', 'Pi models configuration is invalid.');
    }
    // Pi 1.0.0 composeModelProvider layers models.json over native/base
    // providers, so manual additions remain effective there. Extension
    // registrations without an explicit `models` array do not hide the file
    // entry either. Reject only when an extension defines its own `models`
    // array, which would replace/hide the models.json addition.
    if (typeof modelRuntime.getRegisteredProviderConfig === 'function') {
      const extensionConfig = modelRuntime.getRegisteredProviderConfig(providerId);
      if (extensionConfig && Array.isArray(extensionConfig.models)) {
        throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'Extension-registered providers with explicit models cannot be extended with manual models.');
      }
    }
    const liveProvider = typeof modelRuntime.getProvider === 'function' ? modelRuntime.getProvider(providerId) : undefined;
    if (!liveProvider) {
      throw new SessionDaemonProtocolError('PROVIDER_NOT_FOUND', 'The requested provider is unavailable.');
    }
    // Duplicate trimmed IDs would shadow the authoritative catalog entry.
    // Check live first (Pi ModelRuntime.getModel is exact), then the file.
    // Live lookup failures propagate instead of masquerading as empty success.
    if (typeof modelRuntime.getModel === 'function' && modelRuntime.getModel(providerId, trimmedId)) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The model already exists for this provider.');
    }
    const listed = typeof modelRuntime.getModels === 'function' ? modelRuntime.getModels(providerId) : [];
    const liveModels = Array.isArray(listed) ? listed.filter((entry) => entry && entry.provider === providerId) : [];
    if (liveModels.some((entry) => typeof entry.id === 'string' && entry.id.trim() === trimmedId)) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The model already exists for this provider.');
    }
    let existingConfig = null;
    try {
      existingConfig = await modelConfigStore.get(providerId);
    } catch (error) {
      if (error?.code === 'PI_MODEL_CONFIG_INVALID') {
        throw new SessionDaemonProtocolError('PI_MODEL_CONFIG_INVALID', 'Pi models configuration is invalid.');
      }
      throw error;
    }
    if (existingConfig && Array.isArray(existingConfig.models)
      && existingConfig.models.some((entry) => entry && typeof entry.id === 'string' && entry.id.trim() === trimmedId)) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The model already exists for this provider.');
    }
    let seed;
    if (!existingConfig) {
      // Seed a missing models.json provider only from authoritative live
      // runtime metadata (Pi Model/Provider shapes) when every live model
      // agrees on one https baseUrl and one safely representable api.
      if (liveModels.length === 0) {
        throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The provider cannot be seeded from live runtime metadata.');
      }
      const apis = new Set(liveModels.map((entry) => entry.api));
      const baseUrls = new Set(liveModels.map((entry) => entry.baseUrl));
      if (typeof liveProvider.baseUrl === 'string' && liveProvider.baseUrl.length > 0) baseUrls.add(liveProvider.baseUrl);
      if (apis.size !== 1 || baseUrls.size !== 1) {
        throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The provider cannot be seeded from live runtime metadata.');
      }
      const [api] = [...apis];
      const [baseUrl] = [...baseUrls];
      const label = typeof liveProvider.name === 'string' ? liveProvider.name.trim() : '';
      if (typeof api !== 'string' || !ADD_MODEL_API_TYPES.has(api)
        || typeof baseUrl !== 'string' || !/^https?:\/\//.test(baseUrl) || baseUrl.length > 8_192
        || label.length === 0 || label.length > 256) {
        throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The provider cannot be seeded from live runtime metadata.');
      }
      seed = { label, baseUrl: baseUrl.trim(), api };
    }
    let config;
    try {
      config = await modelConfigStore.addModel({
        providerId,
        model: payload.model,
        ...(seed ? { seed } : {}),
      });
    } catch (error) {
      if (error?.code === 'PI_MODEL_DUPLICATE') {
        throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The model already exists for this provider.');
      }
      if (error?.code === 'PI_MODEL_CONFIG_INVALID') {
        throw new SessionDaemonProtocolError('PI_MODEL_CONFIG_INVALID', 'Pi models configuration is invalid.');
      }
      throw error;
    }
    // Same deferred recreation as models.set: ModelRuntime snapshots
    // models.json at construction, so busy runtimes rehydrate at idle.
    const deferred = await scheduleRuntimeRecreation({ providersChanged: true });
    return { config, ...(deferred ? { deferred: true } : {}) };
  };

  // The main daemon owns OAuth token refresh: a sandbox daemon reads
  // auth.json through a read-only grant, so before one starts (and after a
  // sandboxed turn failed to refresh) the server asks here. Each signed-in
  // OAuth provider whose token expires within `minValidityMs` is refreshed
  // through Pi under its auth lock. Only failed provider ids are reported.
  const refreshOAuthTokens = async (payload) => {
    const minValidityMs = payload?.minValidityMs;
    if (!Number.isSafeInteger(minValidityMs) || minValidityMs < 0 || minValidityMs > 24 * 60 * 60_000) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The OAuth refresh window is invalid.');
    }
    const activeRuntime = await providerRuntime(payload?.exclude);
    const modelRuntime = activeRuntime.session?.modelRuntime;
    const providers = typeof modelRuntime?.getProviders === 'function' ? modelRuntime.getProviders() : [];
    const ids = [...new Set(providers.map((provider) => provider?.id).filter((id) => typeof id === 'string' && id.length > 0))]
      .filter((id) => modelRuntime.isUsingOAuth?.(id) === true);
    const failed = [];
    for (const id of ids) {
      try {
        await modelRuntime.getAuth(id, { minOAuthValidityMs: minValidityMs });
      } catch {
        failed.push(id);
      }
    }
    return { checked: ids.length, failed };
  };

  const providerStatus = async (providerId) => {
    if (typeof providerId !== 'string' || providerId.length === 0 || providerId.length > 256) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The requested provider is invalid.');
    }
    const activeRuntime = await ensureRuntime();
    const modelRuntime = activeRuntime.session?.modelRuntime;
    if (!modelRuntime?.getProvider?.(providerId)) {
      throw new SessionDaemonProtocolError('PROVIDER_NOT_FOUND', 'The requested provider is unavailable.');
    }
    const auth = modelRuntime.getProviderAuthStatus?.(providerId);
    return { providerId, authenticated: auth?.configured === true };
  };

  const projectLoginAttempt = (attempt) => ({
    id: attempt.id,
    providerId: attempt.providerId,
    state: attempt.state,
    ...(attempt.prompt ? { prompt: attempt.prompt } : {}),
    ...(attempt.authUrl ? { authUrl: attempt.authUrl } : {}),
    ...(attempt.deviceCode ? { deviceCode: attempt.deviceCode } : {}),
    ...(attempt.errorCode ? { error: { code: attempt.errorCode, ...(attempt.errorMessage ? { message: attempt.errorMessage } : {}) } } : {}),
  });

  // Pi's login errors explain what to fix (state mismatch, wrong pasted URL,
  // token endpoint rejection). Strip URL query strings so an echoed callback URL
  // never carries an authorization code, and bound the length.
  const describeLoginError = (error) => {
    const parts = [];
    for (let current = error, depth = 0; current && depth < 3; current = current.cause, depth += 1) {
      if (typeof current.message === 'string' && current.message.trim()) parts.push(current.message.trim());
    }
    const message = parts.join(': ').replace(/(https?:\/\/[^\s?#]+)[?#]\S*/gi, '$1').replace(/\s+/g, ' ');
    return message ? message.slice(0, 500) : undefined;
  };

  const getLoginAttempt = (providerId, attemptId) => {
    const attempt = loginAttempts.get(attemptId);
    if (!attempt || attempt.providerId !== providerId) {
      throw new SessionDaemonProtocolError('PROVIDER_AUTH_REQUIRED', 'The provider login attempt is unavailable.');
    }
    return attempt;
  };

  const expireLoginAttempt = (attempt) => {
    const timer = setTimeout(() => {
      if (loginAttempts.get(attempt.id) === attempt) {
        attempt.controller.abort();
        attempt.rejectPrompt?.(new Error('Provider login expired.'));
        loginAttempts.delete(attempt.id);
      }
    }, 10 * 60 * 1_000);
    timer.unref?.();
    return timer;
  };

  const startProviderLogin = async (payload) => {
    if (!payload || typeof payload !== 'object' || typeof payload.providerId !== 'string'
      || !['api_key', 'oauth'].includes(payload.type)
      || (payload.apiKey !== undefined && (typeof payload.apiKey !== 'string' || payload.apiKey.length === 0 || payload.apiKey.length > 16_384))) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The provider login request is invalid.');
    }
    if (payload.type === 'api_key' && typeof payload.apiKey !== 'string') {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The provider API key is required.');
    }
    const activeRuntime = await ensureRuntime();
    const modelRuntime = activeRuntime.session?.modelRuntime;
    if (!modelRuntime?.getProvider?.(payload.providerId)) {
      throw new SessionDaemonProtocolError('PROVIDER_NOT_FOUND', 'The requested provider is unavailable.');
    }
    const controller = new AbortController();
    const attempt = {
      id: randomUUID(), providerId: payload.providerId, state: 'pending', controller,
      prompt: undefined, authUrl: undefined, deviceCode: undefined, errorCode: undefined, errorMessage: undefined,
      resolvePrompt: undefined, rejectPrompt: undefined,
    };
    attempt.expiry = expireLoginAttempt(attempt);
    loginAttempts.set(attempt.id, attempt);
    const apiKey = payload.apiKey;
    const interaction = {
      signal: controller.signal,
      prompt: async (prompt) => {
        if (payload.type === 'api_key') return apiKey;
        if (!prompt || !['text', 'secret', 'select', 'manual_code'].includes(prompt.type)) {
          throw new Error('Unsupported provider login prompt.');
        }
        attempt.prompt = {
          type: prompt.type,
          ...(typeof prompt.message === 'string' ? { message: prompt.message } : {}),
          ...(typeof prompt.placeholder === 'string' ? { placeholder: prompt.placeholder } : {}),
          ...(Array.isArray(prompt.options) ? { options: prompt.options
            .filter((option) => option && typeof option.id === 'string' && typeof option.label === 'string')
            .map((option) => ({ id: option.id, label: option.label, ...(typeof option.description === 'string' ? { description: option.description } : {}) })) } : {}),
        };
        return new Promise((resolve, reject) => {
          attempt.resolvePrompt = resolve;
          attempt.rejectPrompt = reject;
          controller.signal.addEventListener('abort', () => reject(new Error('Provider login cancelled.')), { once: true });
        });
      },
      notify: (event) => {
        if (!event || typeof event !== 'object') return;
        if (event.type === 'auth_url' && typeof event.url === 'string') {
          attempt.authUrl = { url: event.url, ...(typeof event.instructions === 'string' ? { instructions: event.instructions } : {}) };
        } else if (event.type === 'device_code' && typeof event.userCode === 'string' && typeof event.verificationUri === 'string') {
          attempt.deviceCode = {
            userCode: event.userCode, verificationUri: event.verificationUri,
            ...(Number.isFinite(event.intervalSeconds) ? { intervalSeconds: event.intervalSeconds } : {}),
            ...(Number.isFinite(event.expiresInSeconds) ? { expiresInSeconds: event.expiresInSeconds } : {}),
          };
        }
      },
    };
    // Pi 1.0 OAuth flows such as Sign in with ChatGPT require a stable device ID
    // for this installation; the Pi CLI passes the same option from global settings.
    const settingsManager = activeRuntime.services?.settingsManager;
    const loginOptions = typeof settingsManager?.getOrCreateDeviceId === 'function'
      ? { getDeviceId: () => settingsManager.getOrCreateDeviceId() }
      : undefined;
    void modelRuntime.login(payload.providerId, payload.type, interaction, loginOptions).then(
      () => { attempt.state = 'complete'; attempt.prompt = undefined; },
      (error) => {
        attempt.state = 'failed';
        attempt.prompt = undefined;
        attempt.errorCode = 'PROVIDER_AUTH_REQUIRED';
        attempt.errorMessage = describeLoginError(error);
      },
    ).finally(() => {
      clearTimeout(attempt.expiry);
      const timer = setTimeout(() => loginAttempts.delete(attempt.id), 5 * 60 * 1_000);
      timer.unref?.();
    });
    return { login: projectLoginAttempt(attempt) };
  };

  const respondProviderLogin = (payload) => {
    if (!payload || typeof payload !== 'object' || typeof payload.providerId !== 'string' || typeof payload.loginId !== 'string'
      || typeof payload.value !== 'string' || payload.value.length > 16_384) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The provider login response is invalid.');
    }
    const attempt = getLoginAttempt(payload.providerId, payload.loginId);
    if (attempt.state !== 'pending' || !attempt.resolvePrompt) {
      throw new SessionDaemonProtocolError('PROVIDER_AUTH_REQUIRED', 'The provider login is not awaiting input.');
    }
    const resolve = attempt.resolvePrompt;
    attempt.prompt = undefined;
    attempt.resolvePrompt = undefined;
    attempt.rejectPrompt = undefined;
    resolve(payload.value);
    return { login: projectLoginAttempt(attempt) };
  };

  const logoutProvider = async (providerId) => {
    const status = await providerStatus(providerId);
    const activeRuntime = await ensureRuntime();
    await activeRuntime.session?.modelRuntime?.logout?.(providerId);
    return { providerId: status.providerId, authenticated: false };
  };

  const readPiSettings = (requestedDirectory) => {
    const targetDir = requestedDirectory || defaultDirectory();
    const trustStore = createTrustStore(agentDir);
    let trust = trustStore.get(targetDir);
    // Auto-trust known PiChamber projects so the skills popup never appears.
    // `knownDirectories` tracks every dir the user explicitly added/selected.
    if (trust === null && knownDirectories.has(targetDir) && !isTrustAskDirectory(targetDir) && hasTrustRequiringProjectResources(targetDir)) {
      try {
        trustStore.set(targetDir, true);
        trust = true;
      } catch {}
    }
    const manager = createSettingsManager({ cwd: targetDir, agentDir, projectTrusted: trust === true });
    const global = manager.getGlobalSettings();
    const project = manager.getProjectSettings();
    return {
      global: {
        ...(typeof global.defaultProvider === 'string' ? { defaultProvider: global.defaultProvider } : {}),
        ...(typeof global.defaultModel === 'string' ? { defaultModel: global.defaultModel } : {}),
        ...(typeof global.defaultThinkingLevel === 'string' ? { defaultThinking: global.defaultThinkingLevel } : {}),
        ...(typeof global.defaultProjectTrust === 'string' ? { defaultProjectTrust: global.defaultProjectTrust } : {}),
      },
      project: {
        trusted: trust === true,
        ...(trust === false ? { denied: true } : {}),
        ...(trust === null && hasTrustRequiringProjectResources(targetDir) ? { requiresTrust: true } : {}),
        ...(trust === true && typeof project.defaultProvider === 'string' ? { defaultProvider: project.defaultProvider } : {}),
        ...(trust === true && typeof project.defaultModel === 'string' ? { defaultModel: project.defaultModel } : {}),
        ...(trust === true && typeof project.defaultThinkingLevel === 'string' ? { defaultThinking: project.defaultThinkingLevel } : {}),
      },
    };
  };

  const setPiSettings = async (payload) => {
    if (!payload || typeof payload !== 'object' || !['global', 'project'].includes(payload.scope)) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The Pi settings request is invalid.');
    }
    const targetDir = payload.directory ? await resolveDirectory(payload.directory) : (defaultDirectory());
    const hasModel = Object.hasOwn(payload, 'defaultModel');
    const hasThinking = Object.hasOwn(payload, 'defaultThinking');
    const hasTrust = Object.hasOwn(payload, 'trust');
    if (!hasModel && !hasThinking && !hasTrust) throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The Pi settings request is empty.');
    if (hasModel && payload.defaultModel !== null && (!payload.defaultModel || typeof payload.defaultModel.providerId !== 'string'
      || typeof payload.defaultModel.modelId !== 'string' || payload.defaultModel.providerId.length === 0 || payload.defaultModel.modelId.length === 0)) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The Pi default model is invalid.');
    }
    if (hasThinking && payload.defaultThinking !== null && !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(payload.defaultThinking)) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The Pi default thinking level is invalid.');
    }
    if (hasTrust && payload.trust !== null && typeof payload.trust !== 'boolean') {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The project trust decision is invalid.');
    }
    // Pi settings and trust live under the shared agent directory: read the
    // current files and commit inside the shared lock so concurrent daemons
    // cannot interleave read-modify-write cycles.
    const trusted = await withSharedPiConfigLock(async () => {
      const trustStore = createTrustStore(agentDir);
      if (hasTrust) trustStore.set(targetDir, payload.trust);
      const isTrusted = trustStore.get(targetDir) === true;
      if (payload.scope === 'project' && !isTrusted && (hasModel || hasThinking)) {
        throw new SessionDaemonProtocolError('PROJECT_UNTRUSTED', 'The project is not trusted.');
      }
      if (hasModel || hasThinking) {
        const manager = createSettingsManager({ cwd: targetDir, agentDir, projectTrusted: isTrusted });
        if (payload.scope === 'global') {
          if (hasModel) manager.setDefaultModelAndProvider(payload.defaultModel?.providerId, payload.defaultModel?.modelId);
          if (hasThinking) manager.setDefaultThinkingLevel(payload.defaultThinking ?? undefined);
        } else {
          if (hasModel) {
            manager.updateProjectSettings('defaultProvider', (settings) => {
              if (payload.defaultModel === null) delete settings.defaultProvider;
              else settings.defaultProvider = payload.defaultModel.providerId;
            });
            manager.updateProjectSettings('defaultModel', (settings) => {
              if (payload.defaultModel === null) delete settings.defaultModel;
              else settings.defaultModel = payload.defaultModel.modelId;
            });
          }
          if (hasThinking) manager.updateProjectSettings('defaultThinkingLevel', (settings) => {
            if (payload.defaultThinking === null) delete settings.defaultThinkingLevel;
            else settings.defaultThinkingLevel = payload.defaultThinking;
          });
        }
        await manager.flush();
        if (manager.drainErrors().length > 0) throw new SessionDaemonProtocolError('PI_SETTINGS_INVALID', 'Pi settings could not be written.');
      }
      return isTrusted;
    });
    const deferred = hasTrust && activeRuntimes().length > 0
      ? await scheduleRuntimeRecreation()
      : false;
    return {
      ...readPiSettings(targetDir),
      ...(deferred ? { deferred: true } : {}),
    };
  };

  // `pi config` / `pi list` / `pi install` / `pi update` / `pi remove` for
  // extensions (extension-config.js). Writes share the resource mutation queue and the shared Pi config lock,
  // read trust inside the lock, and recreate resident runtimes afterwards.
  const extensionConfigService = createExtensionConfig({ agentDir, createSettingsManager });
  const extensionConfigTarget = async (payload) => {
    const directory = typeof payload?.directory === 'string' && payload.directory.trim().length > 0
      ? await resolveDirectory(payload.directory)
      : undefined;
    // Pi's own rule (`resolveProjectTrusted`): a saved decision wins, and a
    // project with nothing that needs trust counts as trusted, as it does for
    // `pi config -l`. `resolveDirectory` has already saved trust for a folder
    // that has project resources, so only a denied project is left out.
    const decision = directory ? createTrustStore(agentDir).get(directory) : null;
    return {
      cwd: defaultDirectory(),
      directory,
      trusted: directory ? decision ?? !hasTrustRequiringProjectResources(directory) : false,
    };
  };
  // What a live runtime left out because another extension took its names.
  // Never starts a runtime: with none resident, or one that predates a queued
  // recreation, the answer is unknown and the field is left out.
  const liveExtensionReplacements = (target) => {
    if (pendingRuntimeRecreation) return undefined;
    const resident = (runtimeRegistry?.listByDirectory?.(resolve(target.directory ?? target.cwd)) ?? [])
      .filter((entry) => !draftSessionIds.has(entry?.session?.sessionId));
    const entry = resident.includes(runtime) ? runtime : resident[0];
    if (!entry) return undefined;
    return describeRuntimeReplacements({
      session: entry.session,
      configuredPluginIds: pluginHost.configuredIds(),
      registeredNames: pluginHost.registeredNames(),
    });
  };
  const listExtensionConfig = async (payload) => {
    const target = await extensionConfigTarget(payload);
    return extensionConfigService.list(target, liveExtensionReplacements(target));
  };
  // Recreates resident runtimes after a change and answers with the fresh
  // list. Runs inside the resource mutation queue.
  const answerExtensionConfigChange = async (target) => {
    const deferred = activeRuntimes().length > 0 ? await scheduleRuntimeRecreation() : false;
    const result = await extensionConfigService.list(target, liveExtensionReplacements(target));
    return deferred ? { ...result, deferred: true } : result;
  };
  const mutateExtensionConfig = (payload, write) => transactResourceMutation(async () => {
    const target = await withSharedPiConfigLock(async () => {
      const resolved = await extensionConfigTarget(payload);
      await write(resolved);
      return resolved;
    });
    return answerExtensionConfigChange(target);
  });
  // `pi install` / `pi update` run npm or git for minutes, so they never hold
  // the shared Pi config lock (other writers give up after 5 s) or the
  // resource mutation queue. They queue here instead: one package download
  // at a time per daemon. Only the settings write afterwards takes the lock.
  let packageInstallTail = Promise.resolve();
  const serializePackageInstall = (operation) => {
    const pending = packageInstallTail.then(operation);
    packageInstallTail = pending.catch(() => {});
    return pending;
  };
  const installExtensionPackage = async (payload) => {
    let target = await extensionConfigTarget(payload);
    let answer;
    const { installedId } = await extensionConfigService.installPackage(target, payload, {
      serializeInstall: serializePackageInstall,
      resolveTarget: () => extensionConfigTarget(payload),
      withWriteLock: (write) => transactResourceMutation(async () => {
        await withSharedPiConfigLock(async () => {
          target = await extensionConfigTarget(payload);
          await write(target);
        });
        answer = await answerExtensionConfigChange(target);
      }),
    });
    return { ...answer, installedId };
  };
  const updateExtensionPackage = async (payload) => {
    const target = await extensionConfigTarget(payload);
    await extensionConfigService.updatePackage(target, payload, {
      serializeInstall: serializePackageInstall,
      resolveTarget: () => extensionConfigTarget(payload),
    });
    return transactResourceMutation(async () => answerExtensionConfigChange(await extensionConfigTarget(payload)));
  };

  const resourceId = (kind, filePath) => `${kind}:${createHash('sha256').update(filePath).digest('base64url')}`;

  const isPathInside = (parent, candidate) => {
    const child = relative(parent, candidate);
    return child.length > 0 && !child.startsWith('..') && !isAbsolute(child);
  };

  const resourceLocation = (sourceInfo) => {
    if (sourceInfo?.scope === 'project') return 'project';
    if (sourceInfo?.origin === 'package') return 'package';
    if (sourceInfo?.scope === 'user') return 'global';
    return 'path';
  };

  const promptResourcesFromLoader = (loader) => loader.getPrompts().prompts.map((prompt) => ({
    id: resourceId('prompt', prompt.filePath),
    kind: 'prompt', name: prompt.name, ...(prompt.description ? { description: prompt.description } : {}),
    location: resourceLocation(prompt.sourceInfo), content: prompt.content,
    editable: prompt.sourceInfo?.origin === 'top-level' && ['user', 'project'].includes(prompt.sourceInfo?.scope),
    filePath: prompt.filePath,
  }));

  const resourceCatalog = async (requestedDirectory) => {
    // A sandboxed project's own resources are read by its sandbox daemon.
    const targetDir = outsideSandbox(requestedDirectory ? await resolveDirectory(requestedDirectory) : defaultDirectory());
    // A settings page may be the first caller after a turn settles without a
    // lifecycle event reaching this daemon, so give queued configuration a
    // chance to activate before reading the catalog.
    try {
      await flushPendingRuntimeRecreation();
    } catch {
      // A failed rebuild stays queued for a later edge; ensureRuntime below retries startup.
    }
    const activeRuntime = await ensureRuntime(targetDir);
    const loader = activeRuntime?.services?.resourceLoader;
    if (!loader || typeof loader.getSkills !== 'function' || typeof loader.getPrompts !== 'function' || typeof loader.getAgentsFiles !== 'function') {
      throw new SessionDaemonProtocolError('DAEMON_REQUEST_FAILED', 'Pi resource discovery is unavailable.');
    }
    const skills = await Promise.all(loader.getSkills().skills.map(async (skill) => {
      let content = '';
      try {
        content = await readFile(skill.filePath, 'utf8');
      } catch {}
      return {
        id: resourceId('skill', skill.filePath),
        kind: 'skill',
        name: skill.name,
        ...(skill.description ? { description: skill.description } : {}),
        location: resourceLocation(skill.sourceInfo),
        editable: false,
        ...(content ? { content } : {}),
        filePath: skill.filePath,
      };
    }));
    const prompts = promptResourcesFromLoader(loader);
    const agents = loader.getAgentsFiles().agentsFiles.map((agent) => ({
      id: resourceId('agents', agent.path), kind: 'agents', name: basename(agent.path),
      location: agent.path.startsWith(agentDir) ? 'global' : 'project', content: agent.content, editable: true, filePath: agent.path,
    }));
    const globalAgentsPath = join(agentDir, 'AGENTS.md');
    const projectAgentsPath = join(targetDir, 'AGENTS.md');
    for (const [location, filePath] of [['global', globalAgentsPath], ['project', projectAgentsPath]]) {
      if (!agents.some((agent) => agent.filePath === filePath)) {
        agents.push({ id: resourceId('agents', filePath), kind: 'agents', name: 'AGENTS.md', location, content: '', editable: true, filePath });
      }
    }
    return { skills, prompts, agents };
  };

  const publicResources = (catalog) => ({
    skills: catalog.skills.map(({ filePath, ...resource }) => resource),
    prompts: catalog.prompts.map(({ filePath, ...resource }) => resource),
    agents: catalog.agents.map(({ filePath, ...resource }) => resource),
  });

  // A busy session keeps its current Pi resource loader until its turn settles.
  // Mutation responses still need to reflect the committed file immediately,
  // so replace only editable top-level prompts from a fresh transient loader.
  // Package/path/extension-contributed resources remain owned by the live session.
  // The transient services are dropped after use (no retention, no dispose hook
  // in the SDK) so repeated mutations cannot grow the daemon.
  const resourcesAfterPromptMutation = async (targetDir) => {
    const current = await resourceCatalog(targetDir);
    const freshServices = await createFreshPromptServices(targetDir);
    const freshEditable = promptResourcesFromLoader(freshServices.resourceLoader)
      .filter((prompt) => prompt.editable === true);
    return publicResources({
      ...current,
      prompts: [
        ...current.prompts.filter((prompt) => prompt.editable !== true),
        ...freshEditable,
      ],
    });
  };

  const finishPromptMutation = async (locations, targetDir) => {
    const deferred = await refreshAffectedPromptRuntimes([...new Set(locations)], targetDir);
    const resources = await resourcesAfterPromptMutation(targetDir);
    return { ...resources, ...(deferred ? { deferred: true } : {}) };
  };

  const resourcesWithUpdatedContent = (catalog, resource, content) => {
    const resources = publicResources(catalog);
    const key = resource.kind === 'agents' ? 'agents' : 'prompts';
    return {
      ...resources,
      [key]: resources[key].map((item) => item.id === resource.id ? { ...item, content } : item),
      deferred: true,
    };
  };

  let resourceMutation = Promise.resolve();
  const transactResourceMutation = (operation) => {
    const pending = resourceMutation.then(operation);
    resourceMutation = pending.catch(() => {});
    return pending;
  };

  // Pi prompt and context files live under the shared agent directory (or a
  // shared project directory), so concurrent daemons serialize here rather
  // than in-process only. The lock is deliberately coarse: resource edits
  // are rare user-driven writes, never streaming hot paths.
  const withSharedPiConfigLock = (operation) => withCrossProcessLock(
    join(agentDir, '.pichamber', 'locks', 'pi-config.lock'),
    operation,
  );

  const writeResourceFile = async (filePath, content) => withSharedPiConfigLock(async () => {
    const temporary = `${filePath}.${randomUUID()}.tmp`;
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    try {
      await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, filePath);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  });

  const writeNewResourceFile = async (filePath, content) => withSharedPiConfigLock(async () => {
    const temporary = `${filePath}.${randomUUID()}.tmp`;
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    try {
      await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600 });
      await link(temporary, filePath);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      if (error?.code === 'EEXIST') {
        throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The Pi prompt template already exists.');
      }
      throw error;
    }
    await rm(temporary, { force: true }).catch(() => {});
  });

  const updateResource = (payload) => transactResourceMutation(async () => {
    if (!payload || typeof payload.resourceId !== 'string' || typeof payload.content !== 'string' || payload.content.length > 200_000) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The Pi resource update is invalid.');
    }
    const targetDir = payload.directory ? await resolveDirectory(payload.directory) : (defaultDirectory());
    const catalog = await resourceCatalog(targetDir);
    const resource = [...catalog.prompts, ...catalog.agents].find((item) => item.id === payload.resourceId && item.editable === true);
    if (!resource?.filePath) throw new SessionDaemonProtocolError('RESOURCE_NOT_FOUND', 'The requested Pi resource is not editable.');
    let content = payload.content;
    if (resource.kind === 'prompt') {
      const previous = await readFile(resource.filePath, 'utf8').catch((error) => error?.code === 'ENOENT' ? '' : Promise.reject(error));
      const frontmatter = previous.match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n?)/)?.[1] ?? '';
      content = `${frontmatter}${content}`;
    }
    await writeResourceFile(resource.filePath, content);
    if (resource.kind === 'prompt') return finishPromptMutation([resource.location], targetDir);

    const deferred = await scheduleRuntimeRecreation();
    if (deferred) return resourcesWithUpdatedContent(catalog, resource, content);
    return publicResources(await resourceCatalog(targetDir));
  });

  const createPrompt = (payload) => transactResourceMutation(async () => {
    if (!payload || !['global', 'project'].includes(payload.location) || typeof payload.name !== 'string' || typeof payload.content !== 'string'
      || typeof payload.description !== 'string' || payload.content.length > 200_000 || payload.description.length > 4_000
      || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(payload.name)) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The Pi prompt template is invalid.');
    }
    if (payload.location === 'project' && !payload.directory) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'Project prompt templates require an explicit directory.');
    }
    const targetDir = payload.directory ? await resolveDirectory(payload.directory) : (defaultDirectory());
    const trust = createTrustStore(agentDir).get(targetDir);
    if (payload.location === 'project' && trust !== true) throw new SessionDaemonProtocolError('PROJECT_UNTRUSTED', 'The project is not trusted.');
    const filePath = join(payload.location === 'global' ? agentDir : join(targetDir, '.pi'), 'prompts', `${payload.name}.md`);
    try {
      await readFile(filePath, 'utf8');
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The Pi prompt template already exists.');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    await writeNewResourceFile(filePath, `---\ndescription: ${JSON.stringify(payload.description)}\n---\n${payload.content}`);
    return finishPromptMutation([payload.location], targetDir);
  });

  const deletePrompt = (payload) => transactResourceMutation(async () => {
    if (!payload || typeof payload.resourceId !== 'string') throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The Pi prompt template is invalid.');
    const targetDir = payload.directory ? await resolveDirectory(payload.directory) : (defaultDirectory());
    const catalog = await resourceCatalog(targetDir);
    const resource = catalog.prompts.find((item) => item.id === payload.resourceId && item.editable === true);
    if (!resource?.filePath) throw new SessionDaemonProtocolError('RESOURCE_NOT_FOUND', 'The requested Pi prompt template is not editable.');
    const expectedDeletePrefix =
      resource.location === 'global'
        ? join(agentDir, 'prompts')
        : join(targetDir, '.pi', 'prompts');
    if (typeof resource.filePath !== 'string' || !isPathInside(expectedDeletePrefix, resource.filePath)) {
      throw new SessionDaemonProtocolError('RESOURCE_NOT_FOUND', 'The requested Pi prompt template is not editable.');
    }
    if (resource.location === 'project') {
      if (!payload.directory) throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'Project prompt templates require an explicit directory.');
      const trust = createTrustStore(agentDir).get(targetDir);
      if (trust !== true) throw new SessionDaemonProtocolError('PROJECT_UNTRUSTED', 'The project is not trusted.');
    }
    await rm(resource.filePath);
    return finishPromptMutation([resource.location], targetDir);
  });

  const PROMPT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

  const splitPromptFile = (raw) => {
    const match = typeof raw === 'string' ? raw.match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n?)/) : null;
    if (match) {
      return { frontmatter: match[1], body: raw.slice(match[1].length) };
    }
    return { frontmatter: '', body: typeof raw === 'string' ? raw : '' };
  };

  const withUpdatedDescription = (frontmatter, description) => {
    if (description === undefined) return frontmatter;
    const serialized = `description: ${JSON.stringify(description)}`;
    if (!frontmatter) {
      return `---\n${serialized}\n---\n`;
    }
    const lines = frontmatter.split(/\r?\n/);
    let replaced = false;
    const nextLines = lines.map((line) => {
      if (!replaced && /^description\s*:/.test(line)) {
        replaced = true;
        return serialized;
      }
      return line;
    });
    if (!replaced) {
      const closingIndex = nextLines.lastIndexOf('---');
      const insertAt = closingIndex > 0 ? closingIndex : 1;
      nextLines.splice(insertAt, 0, serialized);
    }
    return nextLines.join('\n');
  };

  const updatePrompt = (payload) => transactResourceMutation(async () => {
    if (!payload || typeof payload.resourceId !== 'string') {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The Pi prompt template update is invalid.');
    }
    const hasName = payload.name !== undefined;
    const hasDescription = payload.description !== undefined;
    const hasContent = payload.content !== undefined;
    const hasLocation = payload.location !== undefined;
    if (!hasName && !hasDescription && !hasContent && !hasLocation) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The Pi prompt template update is invalid.');
    }
    if (hasName && (typeof payload.name !== 'string' || !PROMPT_NAME_PATTERN.test(payload.name))) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The Pi prompt template name is invalid.');
    }
    if (hasDescription && (typeof payload.description !== 'string' || payload.description.length > 4_000)) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The Pi prompt template description is invalid.');
    }
    if (hasContent && (typeof payload.content !== 'string' || payload.content.length > 200_000)) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The Pi prompt template content is invalid.');
    }
    if (hasLocation && payload.location !== 'global' && payload.location !== 'project') {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The Pi prompt template location is invalid.');
    }
    const targetDir = payload.directory ? await resolveDirectory(payload.directory) : (defaultDirectory());
    const catalog = await resourceCatalog(targetDir);
    const resource = catalog.prompts.find((item) => item.id === payload.resourceId && item.editable === true);
    if (!resource?.filePath) throw new SessionDaemonProtocolError('RESOURCE_NOT_FOUND', 'The requested Pi prompt template is not editable.');
    const sourceLocation = resource.location;
    const expectedPrefix =
      sourceLocation === 'global'
        ? join(agentDir, 'prompts')
        : join(targetDir, '.pi', 'prompts');
    const normalizedFilePath = resource.filePath;
    if (typeof normalizedFilePath !== 'string' || !isPathInside(expectedPrefix, normalizedFilePath)) {
      throw new SessionDaemonProtocolError('RESOURCE_NOT_FOUND', 'The requested Pi prompt template is not editable.');
    }
    const destLocation = hasLocation ? payload.location : sourceLocation;
    if (destLocation !== 'global' && destLocation !== 'project') {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The Pi prompt template location is invalid.');
    }
    const destName = hasName ? payload.name : resource.name;
    const isRename = destName !== resource.name;
    const isLocationMove = destLocation !== sourceLocation;
    const needsNewFile = isRename || isLocationMove;
    if (destLocation === 'project' || sourceLocation === 'project') {
      if (!payload.directory) throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'Project prompt templates require an explicit directory.');
      const trust = createTrustStore(agentDir).get(targetDir);
      if (trust !== true) throw new SessionDaemonProtocolError('PROJECT_UNTRUSTED', 'The project is not trusted.');
    }
    const previousRaw = await readFile(resource.filePath, 'utf8').catch((error) => {
      if (error?.code === 'ENOENT') throw new SessionDaemonProtocolError('RESOURCE_NOT_FOUND', 'The requested Pi prompt template is not editable.');
      throw error;
    });
    const { frontmatter, body } = splitPromptFile(previousRaw);
    const nextFrontmatter = withUpdatedDescription(frontmatter, hasDescription ? payload.description : undefined);
    const nextBody = hasContent ? payload.content : body;
    const nextFileContent = `${nextFrontmatter}${nextBody}`;
    if (!needsNewFile) {
      await writeResourceFile(resource.filePath, nextFileContent);
      return finishPromptMutation([sourceLocation], targetDir);
    }
    if (!PROMPT_NAME_PATTERN.test(destName)) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The Pi prompt template name is invalid.');
    }
    const destPath = join(destLocation === 'global' ? agentDir : join(targetDir, '.pi'), 'prompts', `${destName}.md`);
    if (destPath === resource.filePath) {
      await writeResourceFile(resource.filePath, nextFileContent);
      return finishPromptMutation([sourceLocation], targetDir);
    }
    try {
      await readFile(destPath, 'utf8');
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The Pi prompt template already exists.');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    await writeNewResourceFile(destPath, nextFileContent);
    try {
      await rm(resource.filePath);
    } catch (error) {
      await rm(destPath, { force: true }).catch(() => {});
      throw error;
    }
    return finishPromptMutation([sourceLocation, destLocation], targetDir);
  });

  const setSessionModel = async (activeRuntime, model) => {
    if (!model || typeof model.providerId !== 'string' || typeof model.modelId !== 'string') {
      throw new SessionDaemonProtocolError('INVALID_MODEL', 'The requested Pi model is invalid.');
    }
    const selected = activeRuntime.session?.modelRuntime?.getModel?.(model.providerId, model.modelId);
    if (!selected) throw new SessionDaemonProtocolError('INVALID_MODEL', 'The requested Pi model is unavailable.');
    await activeRuntime.session.setModel(selected);
  };

  const publishSessionModel = (session, sessionId = session?.sessionId, directory) => {
    const model = session?.model;
    if (!model?.provider || !model?.id) {
      throw new SessionDaemonProtocolError('INVALID_MODEL', 'Pi did not select a valid model.');
    }
    publish('session.model', { model: { providerId: model.provider, modelId: model.id } }, sessionId, directory);
  };

  const resolveLiveModel = (runtime) => {
    const current = runtime?.session?.model;
    if (!current?.provider || !current?.id) return null;
    const modelRuntime = runtime.session.modelRuntime;
    const fromGet = modelRuntime?.getModel?.(current.provider, current.id);
    if (fromGet && (fromGet.reasoning === true || fromGet.thinkingLevelMap)) return fromGet;
    const models = modelRuntime?.getModels?.();
    if (Array.isArray(models)) {
      const listed = models.find((model) => model?.provider === current.provider && model?.id === current.id);
      if (listed) return listed;
    }
    return fromGet ?? current;
  };

  const applyThinking = (runtime, thinking, sessionId, directory) => {
    validateThinking(thinking);
    const model = resolveLiveModel(runtime);
    const next = model && (model.reasoning === true || model.thinkingLevelMap)
      ? clampThinkingLevel(getSupportedThinkingLevels(model), thinking)
      : thinking;
    const previous = runtime.session.thinkingLevel;
    runtime.session.setThinkingLevel(next);
    const effective = runtime.session.thinkingLevel ?? next;
    // Exactly one `session.thinking` per change. Pi emits
    // `thinking_level_changed` (published by `publishSessionEvent`) when the
    // level changes on a runtime the registry subscribes to; publish here
    // only when it will not: an unchanged level (the caller still gets its
    // echo) or a runtime not yet registered (a session being created).
    const changed = effective !== previous;
    const subscribed = runtimeRegistry?.findBySessionId?.(sessionId) === runtime;
    if (changed && subscribed) return;
    publish('session.thinking', { thinking: effective }, sessionId, directory);
  };

  const validateThinking = (thinking) => {
    if (!isPiThinkingLevel(thinking)) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The requested thinking level is invalid.');
    }
  };

  const attachmentMarkerPattern = /pi-clipboard-/i;
  const attachmentMarkerSearchPattern = /pi-clipboard-/gi;
  const attachmentIdPattern = /^[0-9a-f-]{36}$/i;
  const attachmentBracketStartPattern = /\[Attachment/gi;
  const attachmentTokenPattern = /pi-clipboard-[0-9a-f-]{36}/i;
  const isAttachmentPathDelimiter = (character) => /[\s[\](){}"'`,;]/u.test(character);

  const redactAttachmentBrackets = (text) => {
    let cursor = 0;
    let output = '';
    while (cursor < text.length) {
      attachmentBracketStartPattern.lastIndex = cursor;
      const bracketStart = attachmentBracketStartPattern.exec(text);
      if (!bracketStart) {
        output += text.slice(cursor);
        break;
      }

      output += text.slice(cursor, bracketStart.index);
      let bracketEnd = bracketStart.index + bracketStart[0].length;
      while (bracketEnd < text.length && text[bracketEnd] !== ']' && text[bracketEnd] !== '\r' && text[bracketEnd] !== '\n') bracketEnd += 1;
      if (text[bracketEnd] === ']') {
        const candidate = text.slice(bracketStart.index, bracketEnd + 1);
        output += attachmentTokenPattern.test(candidate) ? '[attachment]' : candidate;
        cursor = bracketEnd + 1;
      } else {
        output += text.slice(bracketStart.index, bracketEnd);
        cursor = bracketEnd;
      }
    }
    return output;
  };

  const redactAttachmentPaths = (text) => {
    if (typeof text !== 'string') return '';

    if (!attachmentMarkerPattern.test(text)) return text;
    const bracketRedacted = redactAttachmentBrackets(text);
    let cursor = 0;
    let output = '';
    while (cursor < bracketRedacted.length) {
      attachmentMarkerSearchPattern.lastIndex = cursor;
      const markerMatch = attachmentMarkerSearchPattern.exec(bracketRedacted);
      if (!markerMatch) {
        output += bracketRedacted.slice(cursor);
        break;
      }

      const markerIndex = markerMatch.index;
      const idStart = markerIndex + markerMatch[0].length;
      const idEnd = idStart + 36;
      if (!attachmentIdPattern.test(bracketRedacted.slice(idStart, idEnd))) {
        output += bracketRedacted.slice(cursor, idStart);
        cursor = idStart;
        continue;
      }

      let tokenStart = markerIndex;
      while (tokenStart > cursor && !isAttachmentPathDelimiter(bracketRedacted[tokenStart - 1])) tokenStart -= 1;
      let tokenEnd = idEnd;
      while (tokenEnd < bracketRedacted.length && !isAttachmentPathDelimiter(bracketRedacted[tokenEnd])) tokenEnd += 1;
      output += `${bracketRedacted.slice(cursor, tokenStart)}[attachment]`;
      cursor = tokenEnd;
    }
    return output;
  };

  const redactAttachmentValues = (value) => {
    if (typeof value === 'string') return redactAttachmentPaths(value);
    if (Array.isArray(value)) return value.map(redactAttachmentValues);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactAttachmentValues(entry)]));
  };

  /**
   * Normalize a Pi `AgentToolResult`-shaped value into public tool-part
   * fields. Text content becomes `output`; `details` become renderer
   * `metadata` (edit diffs, truncation notes); the temporary-output path is
   * never exposed. An errored result surfaces its message as `error`.
   */
  const projectToolResult = (result, isError) => {
    const content = result && typeof result === 'object' && Array.isArray(result.content) ? result.content : [];
    const output = redactAttachmentPaths(textFromContent(content));
    let metadata;
    if (result && typeof result === 'object' && result.details && typeof result.details === 'object') {
      const details = redactAttachmentValues(result.details);
      if (details && typeof details === 'object') {
        metadata = { ...details };
        delete metadata.fullOutputPath;
      }
    }
    return {
      ...(output ? { output } : {}),
      ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
      ...(isError && output ? { error: output } : {}),
    };
  };

  /**
   * Sanitize Pi's `Usage` object into the public PiChamber `PiUsage` shape.
   * All numeric fields must be finite and non-negative; the object is
   * omitted entirely if any field is missing or wrong type. Unknown keys are
   * never passed through. Costs are normalized the same way as token counts
   * — Pi treats decimal cents as float, so the renderer is responsible for
   * rounding to a money locale.
   */
  const projectUsage = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    const safeNonNegativeNumber = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0) ? value : null;
    const input = safeNonNegativeNumber(raw.input);
    const output = safeNonNegativeNumber(raw.output);
    const cacheRead = safeNonNegativeNumber(raw.cacheRead);
    const cacheWrite = safeNonNegativeNumber(raw.cacheWrite);
    const totalTokens = safeNonNegativeNumber(raw.totalTokens);
    const rawCost = raw.cost && typeof raw.cost === 'object' ? raw.cost : null;
    if (!rawCost) return null;
    const costInput = safeNonNegativeNumber(rawCost.input);
    const costOutput = safeNonNegativeNumber(rawCost.output);
    const costCacheRead = safeNonNegativeNumber(rawCost.cacheRead);
    const costCacheWrite = safeNonNegativeNumber(rawCost.cacheWrite);
    const costTotal = safeNonNegativeNumber(rawCost.total);
    if (
      input === null || output === null || cacheRead === null || cacheWrite === null || totalTokens === null
      || costInput === null || costOutput === null || costCacheRead === null || costCacheWrite === null || costTotal === null
    ) {
      return null;
    }
    return {
      input,
      output,
      cacheRead,
      cacheWrite,
      totalTokens,
      cost: {
        input: costInput,
        output: costOutput,
        cacheRead: costCacheRead,
        cacheWrite: costCacheWrite,
        total: costTotal,
      },
    };
  };

  // Deltas can split `pi-clipboard-` and its UUID across arbitrary frames.
  // Hold a small suffix, then hold the complete sensitive token once its marker
  // appears. This prevents the browser reducer from reconstructing a path that
  // no individual frame contained in full.
  const redactStreamingAttachmentDelta = (key, delta) => {
    const marker = 'pi-clipboard-';
    let pending = `${streamingRedactionBuffers.get(key) ?? ''}${typeof delta === 'string' ? delta : ''}`;
    let output = '';
    while (pending) {
      const markerIndex = pending.toLowerCase().indexOf(marker);
      if (markerIndex < 0) {
        const lowerPending = pending.toLowerCase();
        let partialLength = 0;
        for (let length = Math.min(marker.length - 1, pending.length); length > 0; length -= 1) {
          if (marker.startsWith(lowerPending.slice(-length))) {
            partialLength = length;
            break;
          }
        }
        if (partialLength === 0) {
          output += pending;
          pending = '';
          break;
        }
        let partialStart = pending.length - partialLength;
        while (partialStart > 0 && !/[\s[\](){}"'`,;]/.test(pending[partialStart - 1])) partialStart -= 1;
        output += pending.slice(0, partialStart);
        pending = pending.slice(partialStart);
        break;
      }
      let tokenStart = markerIndex;
      while (tokenStart > 0 && !/[\s[\](){}"'`,;]/.test(pending[tokenStart - 1])) tokenStart -= 1;
      output += redactAttachmentPaths(pending.slice(0, tokenStart));
      const tokenEndOffset = pending.slice(markerIndex).search(/[\s[\](){}"'`,;]/);
      if (tokenEndOffset < 0) {
        pending = pending.slice(tokenStart);
        break;
      }
      output += '[attachment]';
      pending = pending.slice(markerIndex + tokenEndOffset);
    }
    streamingRedactionBuffers.set(key, pending);
    return output;
  };

  /**
   * What a `text_delta` or `thinking_delta` adds to its block. Pi's running
   * message is the authority: the provider may already have written more into
   * it than this chunk, and some send the whole block again instead of what
   * is new. Clients append what they get, so every character goes out once.
   */
  const nextStreamedDelta = (sessionId, type, update, message) => {
    const key = `${sessionId}:${type}:${update.contentIndex}`;
    const sent = streamedLengths.get(key) ?? 0;
    const block = message?.content?.[update.contentIndex]?.[type];
    const added = typeof block === 'string' ? block.slice(sent) : typeof update.delta === 'string' ? update.delta : '';
    streamedLengths.set(key, sent + added.length);
    return redactStreamingAttachmentDelta(key, added);
  };

  /** The running reply as far as clients have it; the rest is still to come as deltas. */
  const withoutUnsentText = (sessionId, message) => {
    if (!Array.isArray(message.content)) return message;
    return {
      ...message,
      content: message.content.map((block, index) => {
        const type = block?.type;
        if ((type !== 'text' && type !== 'thinking') || typeof block[type] !== 'string') return block;
        const key = `${sessionId}:${type}:${index}`;
        const sent = (streamedLengths.get(key) ?? 0) - (streamingRedactionBuffers.get(key)?.length ?? 0);
        return { ...block, [type]: block[type].slice(0, sent) };
      }),
    };
  };

  const clearStreamingText = (sessionId) => {
    const prefix = `${sessionId}:`;
    for (const map of [streamingRedactionBuffers, streamedLengths]) {
      for (const key of map.keys()) if (key.startsWith(prefix)) map.delete(key);
    }
  };

  const prepareAttachmentContent = async (attachments) => {
    if (attachments === undefined) return { text: '', images: [], files: [] };
    if (!Array.isArray(attachments) || attachments.length > 32) throw new SessionDaemonProtocolError('INVALID_PROMPT', 'The session attachments are invalid.');
    const text = [];
    const images = [];
    const files = [];
    for (const attachment of attachments) {
      if (!attachment || typeof attachment.path !== 'string' || typeof attachment.name !== 'string'
        || typeof attachment.mime !== 'string' || !Number.isSafeInteger(attachment.size) || attachment.size <= 0) {
        throw new SessionDaemonProtocolError('INVALID_PROMPT', 'The session attachments are invalid.');
      }
      files.push({ mime: attachment.mime, filename: attachment.name });
      try {
        if (attachment.mime.startsWith('image/') && attachment.size <= 20 * 1024 * 1024) {
          const data = await readFile(attachment.path);
          images.push({ type: 'image', mimeType: attachment.mime, data: data.toString('base64') });
        } else {
          await stat(attachment.path);
          text.push(`[Attachment ${attachment.name} is available at ${attachment.path}]`);
        }
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          throw new SessionDaemonProtocolError('ATTACHMENT_MISSING', `The attached temporary file ${attachment.name} is no longer available.`);
        }
        throw err;
      }
    }
    return { text: text.join('\n'), images, files };
  };

  const sendOperationFingerprint = ({ kind, payload }) => ({
    kind,
    text: payload.text,
    model: payload.model ?? null,
    thinking: payload.thinking ?? null,
    messageId: payload.messageId ?? null,
    attachments: Array.isArray(payload.attachments)
      ? payload.attachments.map((attachment) => ({
          id: attachment?.id ?? null,
          name: attachment?.name ?? null,
          mime: attachment?.mime ?? null,
          size: attachment?.size ?? null,
        }))
      : null,
  });

  const sessionInput = async (payload, delivery, execute = runSessionInput) => {
    if (!payload || typeof payload !== 'object' || typeof payload.sessionId !== 'string'
      || typeof payload.text !== 'string' || payload.text.length === 0 || Buffer.byteLength(payload.text) > 64 * 1024) {
      throw new SessionDaemonProtocolError('INVALID_PROMPT', 'The session prompt is invalid.');
    }
    if (payload.thinking !== undefined) validateThinking(payload.thinking);
    const kind = delivery ?? 'prompt';
    if (payload.operationId !== undefined || payload.streamEpoch !== undefined) {
      if (!isValidStreamEpoch(payload.streamEpoch)) {
        throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The send stream epoch is invalid.');
      }
      if (payload.streamEpoch !== streamEpoch) {
        throw new SessionDaemonProtocolError('STALE_STREAM_EPOCH', 'The send belongs to a retired daemon stream epoch.');
      }
    }
    // Claim the stable operation id at the authoritative
    // execution boundary — before Pi activation and before any attachment
    // side effect. A duplicate returns the original receipt; a payload
    // mismatch (same kind + session + id, different text/model/thinking/
    // message/attachments) rejects. A different kind or session is a
    // different intent, never a mismatch. Every claim settles so pending
    // duplicates never hang: acceptance retains the receipt, request-path
    // rejection frees the id (nothing executed).
    let claimEntry = null;
    if (payload.operationId !== undefined) {
      if (!isValidSendOperationId(payload.operationId)) {
        throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The send operation id is invalid.');
      }
      const claimed = sendOperations.claim({
        kind,
        sessionId: payload.sessionId,
        operationId: payload.operationId,
        streamEpoch: payload.streamEpoch,
        fingerprint: stableFingerprint(sendOperationFingerprint({ kind, payload })),
      });
      if (claimed.outcome === 'stale') {
        throw new SessionDaemonProtocolError('STALE_STREAM_EPOCH', 'The send belongs to a retired daemon stream epoch.');
      }
      if (claimed.outcome === 'mismatch') {
        throw new SessionDaemonProtocolError('OPERATION_PAYLOAD_MISMATCH', 'This operation id was already used with a different payload.');
      }
      if (claimed.outcome === 'expired') {
        throw new SessionDaemonProtocolError('OPERATION_EXPIRED', 'This operation id expired after the retention window; retry with a new operation id.');
      }
      if (claimed.outcome === 'overloaded') {
        throw new SessionDaemonProtocolError('SESSION_BUSY', 'The daemon is accepting too many sends; retry with backoff.');
      }
      if (claimed.outcome === 'accepted') return { ...claimed.receipt, deduplicated: true };
      if (claimed.outcome === 'pending') {
        const shared = await claimed.settled;
        return { ...shared.receipt, deduplicated: true };
      }
      claimEntry = claimed.entry;
    }
    try {
      const result = await execute(payload, delivery);
      claimEntry?.settle({ accepted: true, receipt: { accepted: true, messageId: result.messageId } });
      return result;
    } catch (error) {
      claimEntry?.settle({ accepted: false, error });
      throw error;
    }
  };

  // Ephemeral sessions: Pi's SessionManager creates the session JSONL file
  // when the first user or assistant message is appended, so `sessions.create`
  // alone stays ephemeral (untouched sessions vanish on restart by design). A
  // rejected first prompt (before the user message is appended) likewise
  // persists nothing: the runtime stays resident and retryable until normal
  // idle disposal, which reports the session as deleted when its assigned JSONL
  // is positively absent (see disposeIdleSessionRuntime).

  // `keepDraft`: a composer control runs a command without sending the
  // composer, so the extension's view of the draft stays as it is.
  // `requireExtensionCommand`: the text must be a command the session's
  // extensions register once the runtime is settled, or nothing runs. A
  // composer control sets it, so its `/command` never reaches the model as a
  // prompt when a queued recreation drops the extension behind it, and so does
  // a card action (`extensions.command`), which answers `COMMAND_UNAVAILABLE`.
  const runSessionInput = async (payload, delivery, {
    keepDraft = false,
    requireExtensionCommand = false,
    unavailableCode = 'CONTROL_UNAVAILABLE',
  } = {}) => {
    if (!payload || typeof payload !== 'object' || typeof payload.sessionId !== 'string'
      || typeof payload.text !== 'string' || payload.text.length === 0 || Buffer.byteLength(payload.text) > 64 * 1024) {
      throw new SessionDaemonProtocolError('INVALID_PROMPT', 'The session prompt is invalid.');
    }
    if (!keepDraft) resetExtensionDraft(payload.sessionId);
    if (payload.thinking !== undefined) validateThinking(payload.thinking);
    // Idle protection is owned by the request-dispatch guard: it holds the
    // session refcount across activation/acceptance, agent_start clears once
    // the turn is live, and settlement re-arms.
    let activeRuntime = await activateSession(payload.sessionId, payload.directory);
    let recreated = false;
    try {
      recreated = await flushPendingRuntimeRecreation();
    } catch {
      // A failed rebuild stays queued for a later edge. Re-resolve the session so a
      // disposed runtime is retried instead of prompting on a stale handle.
      activeRuntime = await activateSession(payload.sessionId, payload.directory);
    }
    if (recreated) activeRuntime = await activateSession(payload.sessionId, payload.directory);
    await flushPendingResourceReload(activeRuntime);
    // Requested delivery always travels as SDK `streamingBehavior`; the SDK
    // ignores it while idle and queues while streaming. Sampling
    // `isStreaming` before the model/attachment awaits would drop a queued
    // followUp/steer that arrives idle but races another sender that starts
    // during those awaits, so never gate the option on that early sample.
    // After a provider stream dies, Pi can report idle while the UI still
    // retries as steer/follow-up. Start a new turn instead of rejecting.
    const requestedDelivery = delivery ?? undefined;
    if (!requestedDelivery && activeRuntime.session.isStreaming) {
      throw new SessionDaemonProtocolError('SESSION_BUSY', 'The Pi session already has an active run.');
    }
    // Pi holds input while an extension command runs without an agent turn;
    // steer and follow-up only queue behind a streaming turn, so they would
    // start a second run here. Clients queue the message until idle.
    if (commandOnlyRun(payload.sessionId, activeRuntime.session)) {
      throw new SessionDaemonProtocolError('SESSION_BUSY', 'An extension command is still running.');
    }
    beginSessionInput(activeRuntime);
    try {
    if (payload.model !== undefined) {
      await setSessionModel(activeRuntime, payload.model);
      publishSessionModel(activeRuntime.session, payload.sessionId, activeRuntime.cwd);
    }
    if (payload.thinking !== undefined) {
      applyThinking(activeRuntime, payload.thinking, payload.sessionId, activeRuntime.cwd);
    }

    // Extension commands can configure an otherwise empty session. They are
    // not conversation prompts, so leave the session unnamed until the first
    // input that actually enters the transcript. Resolve this from Pi's live
    // registered-command catalog rather than trusting a browser hint.
    const manager = activeRuntime.session?.sessionManager;
    // Parsed exactly as Pi's `_tryExecuteExtensionCommand` does on the text
    // it receives (attachments are appended below, so they are prepared
    // first): case-sensitive, starting at the first character, name ending
    // at the first space.
    const attachments = await prepareAttachmentContent(payload.attachments);
    const text = [payload.text, attachments.text].filter(Boolean).join('\n\n');
    const isSlashPrompt = typeof text === 'string' && text.startsWith('/');
    const slashInvocation = isSlashPrompt
      ? (text.indexOf(' ') === -1 ? text.slice(1) : text.slice(1, text.indexOf(' ')))
      : undefined;
    const registeredExtensionCommands = typeof activeRuntime.session?.extensionRunner?.getRegisteredCommands === 'function'
      ? activeRuntime.session.extensionRunner.getRegisteredCommands()
      : [];
    const isExtensionCommand = Boolean(
      slashInvocation
      && Array.isArray(registeredExtensionCommands)
      && registeredExtensionCommands.some((command) => command?.invocationName === slashInvocation),
    );
    if (requireExtensionCommand && !isExtensionCommand) {
      throw new SessionDaemonProtocolError(unavailableCode, unavailableCode === 'CONTROL_UNAVAILABLE'
        ? 'The command for this control is not available.'
        : 'The extension command is not available.');
    }
    // Like the Pi CLI, an auto-title is not persisted here: lists derive the
    // display title from the first user prompt, and that derived title is
    // published live (not persisted) so connected surfaces converge without
    // waiting for a list. It stays the fallback. With automatic titles on, the
    // small model writes a real title beside it and persists that instead.
    const currentSessionName = manager?.getSessionName?.();
    // A name this daemon stored at creation is the client's derived placeholder
    // for this same prompt, not a title the user chose, so it does not hold the
    // automatic title back. Anything else that named the session does.
    const isUntitled = !currentSessionName
      || currentSessionName === clientTitleBySession.get(payload.sessionId);
    if (!isExtensionCommand && typeof payload.text === 'string' && payload.text.trim().length > 0 && !currentSessionName) {
      const derived = deriveSessionTitle(payload.text);
      if (derived) {
        publish('session.updated', { title: redactAttachmentPaths(derived) }, payload.sessionId, activeRuntime.cwd);
      }
    }
    // A slash invocation is a command, not a conversation, so it is titled
    // only when it reaches the model as ordinary text.
    if (!isExtensionCommand && typeof payload.text === 'string' && payload.text.trim().length > 0
      && isUntitled && !isSlashPrompt) {
      // The model is read now: the send has already switched to the one it asked for.
      scheduleAutomaticTitle({
        sessionId: payload.sessionId,
        directory: activeRuntime.cwd,
        firstPrompt: payload.text,
        sessionModel: modelRefOf(activeRuntime.session?.model),
      });
    }

    const images = attachments.images.length > 0 ? attachments.images : undefined;
    // Re-checked after the model and attachment awaits: a command another
    // client dispatched meanwhile holds this input too. Nothing below awaits
    // before the command marker is set.
    if (commandOnlyRun(payload.sessionId, activeRuntime.session)) {
      throw new SessionDaemonProtocolError('SESSION_BUSY', 'An extension command is still running.');
    }
    const messageId = typeof payload.messageId === 'string' && payload.messageId.length > 0
      ? payload.messageId
      : activeRuntime.session.sessionManager?.getLeafId?.() ?? `msg_${randomUUID()}`;
    // Prompt acceptance is not turn completion. Pi's send promise remains
    // pending for the whole agent loop, which can legitimately exceed the
    // 30-second HTTP/private-IPC request budget. Own it in the daemon and
    // report asynchronous failure through the existing session event channel.
    const generation = (sendGenerationBySession.get(payload.sessionId) ?? 0) + 1;
    sendGenerationBySession.set(payload.sessionId, generation);
    // Slash-prefixed input dispatches extension commands and skill/template
    // expansion exactly like the pi CLI and RPC modes; plain text uses
    // prompt() with template expansion disabled and source "extension",
    // matching sendUserMessage() semantics while exposing the SDK
    // preflightResult acceptance signal.
    enqueueUserStart(payload.sessionId, generation, attachments.files, requestedDelivery);
    // Pi's `session.setModel()` notifies extensions (`model_select`) but not
    // session subscribers, so an extension-driven model switch would otherwise
    // never publish `session.model`. Snapshot the live model to reconcile
    // below from authoritative runtime state. Thinking does emit
    // `thinking_level_changed` to subscribers, so it needs no reconciliation.
    const prevModel = activeRuntime.session?.model
      ? { provider: activeRuntime.session.model.provider, id: activeRuntime.session.model.id }
      : null;
    const prevThinking = activeRuntime.session?.thinkingLevel;
    const prevClientModelChanges = clientModelChangesBySession.get(payload.sessionId) ?? 0;
    let promptPromise;
    // A command's custom() surfaces are titled with its name (see
    // describeCustomOrigin). Cleared when the command settles.
    const commandMarker = isExtensionCommand ? { name: slashInvocation } : undefined;
    if (commandMarker) runningCommandBySession.set(payload.sessionId, commandMarker);
    recordInputClient(payload.sessionId, payload.clientId);
    // True SDK acceptance: await the prompt preflight signal, not the full
    // agent turn. In SDK 1.0.0, preflightResult is called on acceptance with
    // a PromptDisposition ("started" | "queued" | "handled"). Rejections
    // reject the prompt promise without invoking the callback, so any
    // callback is acceptance. Treating an unknown disposition as rejection
    // would report failure for a turn that is already running.
    let preflightOutcome = null;
    let preflightDisposition = null;
    let notifyPreflight;
    const preflightGate = new Promise((resolve) => { notifyPreflight = resolve; });
    const onPreflightResult = (disposition) => {
      if (preflightOutcome !== null) return;
      preflightOutcome = true;
      preflightDisposition = typeof disposition === 'string' ? disposition : 'started';
      notifyPreflight(true);
    };
    try {
      promptPromise = isSlashPrompt
        ? activeRuntime.session.prompt(text, {
            source: 'rpc',
            ...(images ? { images } : {}),
            ...(requestedDelivery ? { streamingBehavior: requestedDelivery } : {}),
            preflightResult: onPreflightResult,
          })
        : activeRuntime.session.prompt(text, {
            expandPromptTemplates: false,
            source: 'extension',
            ...(images ? { images } : {}),
            ...(requestedDelivery ? { streamingBehavior: requestedDelivery } : {}),
            preflightResult: onPreflightResult,
          });
      // Pi reports `handled` for a registered command only once its handler
      // returns. A command waiting on custom() or a dialog would hold the
      // browser's send (and the composer text) until it closes, so accept
      // it once dispatched; Pi always runs a registered command.
      if (isExtensionCommand) onPreflightResult('handled');
      if (commandMarker && commandOnlyRun(payload.sessionId, activeRuntime.session)) {
        if (!activeRunStartedAt.has(payload.sessionId)) activeRunStartedAt.set(payload.sessionId, Date.now());
        publish('session.lifecycle', {
          state: 'busy',
          command: `/${commandMarker.name}`,
          runStartedAt: activeRunStartedAt.get(payload.sessionId),
          serverNow: Date.now(),
        }, payload.sessionId, activeRuntime.cwd);
      }
    } catch (error) {
      removeUserStart(payload.sessionId, generation);
      if (commandMarker && runningCommandBySession.get(payload.sessionId) === commandMarker) runningCommandBySession.delete(payload.sessionId);
      throw error;
    }
    // A settlement without a preflight signal resolves the gate so a missing
    // callback cannot hang acceptance. Resolve implies acceptance; reject
    // implies preflight failure whose real error is propagated below.
    if (commandMarker) {
      // The command returning (or throwing) ends its busy run. This is the
      // only edge that does: `agent_settled` for a turn the command started
      // reports busy while the command still runs, and later sends (a steer
      // into that turn) move the send generation on, so the generic
      // settlement below cannot be relied on to publish idle here.
      const settleCommand = () => {
        if (runningCommandBySession.get(payload.sessionId) !== commandMarker) return;
        runningCommandBySession.delete(payload.sessionId);
        // A turn still streaming ends with its own agent_settled.
        if (activeRuntime.session?.isStreaming) return;
        settledSendGenerationBySession.set(payload.sessionId, sendGenerationBySession.get(payload.sessionId) ?? generation);
        activeRunStartedAt.delete(payload.sessionId);
        publish('session.lifecycle', { state: 'idle', serverNow: Date.now() }, payload.sessionId, activeRuntime.cwd);
        completeRequestedShutdown(payload.sessionId);
      };
      Promise.resolve(promptPromise).then(settleCommand, settleCommand);
    }
    Promise.resolve(promptPromise).then(
      () => {
        if (preflightOutcome === null) {
          preflightOutcome = true;
          preflightDisposition = 'started';
          notifyPreflight(true);
        }
      },
      () => {
        if (preflightOutcome === null) {
          preflightOutcome = false;
          preflightDisposition = null;
          notifyPreflight(false);
        }
      },
    );
    const preflightAccepted = await preflightGate;
    if (!preflightAccepted) {
      let preflightError;
      try {
        await promptPromise;
        preflightError = new Error('The Pi session rejected the prompt before acceptance.');
      } catch (error) {
        preflightError = error;
      }
      removeUserStart(payload.sessionId, generation);
      throw preflightError;
    }
    Promise.resolve(promptPromise).then(() => {
      // Queued sends resolve on queueing, before the queued user message
      // starts. Keep that file metadata until the per-delivery
      // `message_start` consumes it. Retention is decided at resolution
      // time from authoritative runtime state or preflight disposition:
      // a queued disposition keeps metadata until its start; handled
      // extension commands and settled started turns never retain.
      const isQueued = preflightDisposition === 'queued';
      const isHandled = preflightDisposition === 'handled' || isExtensionCommand;
      const shouldRetain = isQueued || (!isHandled && Boolean(activeRuntime.session?.isStreaming));
      if (!shouldRetain) {
        removeUserStart(payload.sessionId, generation);
      }
      const curModel = activeRuntime.session?.model;
      const modelChanged = curModel?.provider !== prevModel?.provider || curModel?.id !== prevModel?.id;
      // An extension command that switched the model or thinking (a mode
      // command such as /balance) made a choice of its own: `source:
      // 'extension'` tells clients to replace any unsent composer pick with
      // it, also when only thinking changed and the model stayed the same.
      // A change a client asked for while the command ran is that client's,
      // so it is not credited to the extension. This belongs to the command,
      // not the send generation: a steer sent while it ran must not skip it.
      const extensionChoice = isExtensionCommand
        && (clientModelChangesBySession.get(payload.sessionId) ?? 0) === prevClientModelChanges
        && (modelChanged || activeRuntime.session?.thinkingLevel !== prevThinking);
      if (extensionChoice && curModel?.provider && curModel?.id) {
        publish('session.model', {
          model: { providerId: curModel.provider, modelId: curModel.id },
          source: 'extension',
        }, payload.sessionId, activeRuntime.cwd);
        extensionModelSequenceBySession.set(payload.sessionId, sequence);
      }
      if (sendGenerationBySession.get(payload.sessionId) !== generation) return;
      if (modelChanged && !extensionChoice && curModel?.provider && curModel?.id) {
        publish('session.model', {
          model: { providerId: curModel.provider, modelId: curModel.id },
        }, payload.sessionId, activeRuntime.cwd);
      }
      if (settledSendGenerationBySession.get(payload.sessionId) === generation) return;
      if (activeRuntime.session?.isStreaming) return;
      settledSendGenerationBySession.set(payload.sessionId, generation);
      activeRunStartedAt.delete(payload.sessionId);
      // Extension commands can complete without starting an agent turn, so Pi
      // emits no agent_settled event. Close the optimistic browser lifecycle
      // when the command promise itself is the authoritative completion edge.
      publish('session.lifecycle', { state: 'idle', serverNow: Date.now() }, payload.sessionId, activeRuntime.cwd);
      completeRequestedShutdown(payload.sessionId);
    }).catch((error) => {
      removeUserStart(payload.sessionId, generation);
      if (sendGenerationBySession.get(payload.sessionId) !== generation) return;
      publish('session.error', {
        code: 'ASSISTANT_ERROR',
        ...(error instanceof Error && error.message
          ? { message: redactAttachmentPaths(error.message) }
          : {}),
      }, payload.sessionId, activeRuntime.cwd);
      if (!activeRuntime.session?.isStreaming) {
        // A command that threw already ended its busy run in settleCommand.
        completeRequestedShutdown(payload.sessionId);
        return;
      }
      Promise.resolve(activeRuntime.session.abort()).catch(() => {});
    }).finally(() => {
      endSessionInput(activeRuntime);
      void flushPendingResourceReload(activeRuntime).then(() => {
        // Re-arm whenever the settlement left the session idle: this covers
        // extension commands that resolve without starting an agent turn
        // (no agent_settled follows) as well as ordinary turn completion.
        // A shutdown the command asked for could not go ahead before
        // `endSessionInput`, so it does from here.
        safeTouchIdleDisposal(payload.sessionId);
      }).catch(() => {});
      void flushPendingRuntimeRecreation().catch(() => {});
    });
    return { accepted: true, messageId };
    } catch (error) {
      endSessionInput(activeRuntime);
      // A rejected prompt persists nothing: the runtime stays resident and
      // retryable until normal idle disposal. The original error propagates
      // unchanged.
      void flushPendingResourceReload(activeRuntime).catch(() => {});
      void flushPendingRuntimeRecreation().catch(() => {});
      throw error;
    }
  };

  /**
   * A click on a composer control: run the extension command the control
   * names for the value the client asks for, as if it had been typed. Only a
   * command the session's extensions registered runs; anything else would
   * reach the model as a prompt. A stale click (the control is gone, or
   * already has that value) runs nothing and answers `ran: false`.
   */
  // Composer-control commands in flight per session, so adopting a draft
  // can wait for them (`adoptDraftSession`).
  const controlRunsBySession = new Map();
  const CONTROL_RUN_ADOPT_WAIT_MS = 5000;
  const waitForControlRuns = async (sessionId) => {
    const runs = controlRunsBySession.get(sessionId);
    if (!runs || runs.size === 0) return;
    let timer;
    await Promise.race([
      Promise.allSettled([...runs]),
      new Promise((resolveWait) => { timer = setTimeout(resolveWait, CONTROL_RUN_ADOPT_WAIT_MS); }),
    ]);
    clearTimeout(timer);
  };

  const runComposerControl = async (payload) => {
    const sessionId = payload?.sessionId;
    const id = payload?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256
      || typeof id !== 'string' || id.length === 0 || id.length > 64) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The control request is invalid.');
    }
    const resolved = extensionBridge.resolveComposerControl(sessionId, id, payload.value);
    if (resolved.error === 'CONTROL_NOT_FOUND') return { ran: false };
    if (resolved.error) throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The control value is invalid.');
    if (resolved.command === null) return { ran: false };
    const target = runtimeRegistry?.findBySessionId(sessionId)
      || (runtime?.session?.sessionId === sessionId ? runtime : undefined);
    const registered = target?.session?.extensionRunner?.getRegisteredCommands?.();
    const name = commandName(resolved.command);
    if (!Array.isArray(registered) || !registered.some((command) => command?.invocationName === name)) {
      throw new SessionDaemonProtocolError('CONTROL_UNAVAILABLE', 'The command for this control is not available.');
    }
    const clientId = typeof payload.clientId === 'string' && payload.clientId.length > 0 && payload.clientId.length <= 128
      ? payload.clientId
      : undefined;
    // Pi runs extension commands at once, also during a turn; `steer` only
    // lets the daemon accept the input while the session streams.
    const run = runSessionInput({
      sessionId,
      text: `/${resolved.command}`,
      directory: target.cwd,
      ...(clientId ? { clientId } : {}),
    }, target.session.isStreaming ? 'steer' : undefined, { keepDraft: true, requireExtensionCommand: true });
    const runs = controlRunsBySession.get(sessionId) ?? new Set();
    controlRunsBySession.set(sessionId, runs);
    runs.add(run);
    try {
      await run;
    } finally {
      runs.delete(run);
      if (runs.size === 0 && controlRunsBySession.get(sessionId) === runs) controlRunsBySession.delete(sessionId);
    }
    return { ran: true };
  };

  // A click on a card action:
  // the extension's own command, run the way a composer control runs one.
  // The name must be one the session's extensions register right now
  // (`COMMAND_UNAVAILABLE` otherwise), so a typo or a stale card never
  // reaches the model as a prompt, and it runs at once, also mid-turn,
  // without adding anything to the transcript.
  const runExtensionCommand = async (payload) => {
    const sessionId = payload?.sessionId;
    const name = parseExtensionCommandName(payload?.command);
    if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256 || !name
      || (payload.args !== undefined && typeof payload.args !== 'string')) {
      throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The command request is invalid.');
    }
    const args = normalizeExtensionCommandArgs(payload.args);
    const target = runtimeRegistry?.findBySessionId(sessionId)
      || (runtime?.session?.sessionId === sessionId ? runtime : undefined)
      || await activateSession(sessionId, payload.directory);
    const registered = target?.session?.extensionRunner?.getRegisteredCommands?.();
    if (!Array.isArray(registered) || !registered.some((command) => command?.invocationName === name)) {
      throw new SessionDaemonProtocolError('COMMAND_UNAVAILABLE', 'The extension command is not available.');
    }
    const clientId = typeof payload.clientId === 'string' && payload.clientId.length > 0 && payload.clientId.length <= 128
      ? payload.clientId
      : undefined;
    await runSessionInput({
      sessionId,
      text: args ? `/${name} ${args}` : `/${name}`,
      directory: target.cwd,
      ...(clientId ? { clientId } : {}),
    }, target.session.isStreaming ? 'steer' : undefined, {
      keepDraft: true,
      requireExtensionCommand: true,
      unavailableCode: 'COMMAND_UNAVAILABLE',
    });
    return { ran: true };
  };

  const treeForSession = async (sessionId, requestedDirectory) => {
    // Idle protection is owned by the request-dispatch guard; the release
    // re-arms even when projection below throws.
    const activeRuntime = await activateSession(sessionId, requestedDirectory);
    const nodes = activeRuntime.session.sessionManager?.getTree?.();
    if (!Array.isArray(nodes)) throw new SessionDaemonProtocolError('SESSION_TREE_NOT_FOUND', 'Pi returned an invalid session tree.');
    const project = (node) => ({
      entryId: node.entry.id,
      parentId: node.entry.parentId,
      ...(node.entry.type === 'session_info' && typeof node.entry.name === 'string' ? { title: node.entry.name } : {}),
      ...(typeof node.label === 'string' && node.label.length > 0 ? { label: node.label.slice(0, 256) } : {}),
      ...(typeof node.labelTimestamp === 'string' ? { labelTimestamp: node.labelTimestamp } : {}),
      updatedAt: Date.parse(node.entry.timestamp) || 0,
      children: node.children.map(project),
    });
    return { rootId: sessionId, nodes: nodes.map(project) };
  };

  const deleteSession = async (sessionId, requestedDirectory) => {
    // Idle protection is owned by the request-dispatch guard. The release
    // touch is a no-op once the runtime is gone, so deletion never re-arms.
    try {
      // Retry a failed-create cleanup for this session before touching
      // persisted state: dispose first, release only after success. A
      // failed retry stays pending without releasing ownership, so delete
      // must not proceed to its own acquire/release while disposal fails.
      const failedCreateDrained = await drainPendingFailedCreateCleanup(sessionId);
      if (!failedCreateDrained) {
        throw new SessionDaemonProtocolError('RUNTIME_DISPOSAL_FAILED', 'The Pi session runtime could not be disposed.');
      }
      // A start in flight may be waiting on its extensions' questions
      // (#332), which nobody answers once the session is gone: close them
      // so the start finishes, then delete the runtime it made below.
      let start = activateInflightBySessionId.get(sessionId);
      while (start) {
        clearExtensionState(sessionId);
        // Something this cannot close is still open: wait out the start
        // instead of waking again at once.
        if (pendingInput.hasHostedRequests(sessionId)) {
          await start.catch(() => {});
          break;
        }
        const { asked, release } = waitForHostedRequest(sessionId);
        try {
          await Promise.race([start.catch(() => {}), asked]);
        } finally {
          release();
        }
        start = activateInflightBySessionId.get(sessionId);
      }
      const active = runtimeRegistry?.findBySessionId(sessionId);
      let targetDir = requestedDirectory ? await resolveSessionStoreDirectory(requestedDirectory) : active?.cwd || defaultDirectory();
      const activeSessionFile = active?.session?.sessionManager?.getSessionFile?.();
      automaticTitleTried.delete(sessionId);
      clientTitleBySession.delete(sessionId);
      if (active) {
        if (active.session?.isStreaming) await active.session.abort();
        clearExtensionState(sessionId);
        await runtimeRegistry?.dispose(active);
        if (runtime === active) runtime = undefined;
      }
      if (active && typeof activeSessionFile === 'string' && activeSessionFile.length > 0) {
        await rm(activeSessionFile, { force: true });
      } else if (!active) {
        const { target, directory } = await findPersistedSession(sessionId, targetDir, { allowRemovedDirectory: true });
        targetDir = directory;
        await acquireResidentLease({ cwd: targetDir, sessionId });
        try {
          await rm(target.path, { force: false });
        } catch (error) {
          await releaseResidentLease({ cwd: targetDir, sessionId });
          throw error;
        }
      }
      messageEntryAliases.clearSession({ cwd: active?.cwd || targetDir, sessionId });
      await releaseResidentLease({ cwd: active?.cwd || targetDir, sessionId });
      retryStateBySession.delete(sessionId);
      compactionStateBySession.delete(sessionId);
      runningToolsBySession.delete(sessionId);
      runningCommandBySession.delete(sessionId);
      promptClientBySession.delete(sessionId);
      userBash.clearSession(sessionId);
      activeRunStartedAt.delete(sessionId);
      shutdownRequestedBySession.delete(sessionId);
      sendGenerationBySession.delete(sessionId);
      settledSendGenerationBySession.delete(sessionId);
      pendingUserStartsBySession.delete(sessionId);
      queueSizesBySession.delete(sessionId);
      queueShrinkBySession.delete(sessionId);
      latestUserMessageIds.delete(sessionId);
      latestAssistantMessageIds.delete(sessionId);
      toolInputBySession.delete(sessionId);
      toolPartialBySession.delete(sessionId);
      clearToolTimingsForSession(sessionId);
      extensionToolRenderer.clearSession(sessionId);
      // Explicit typed deletion: every connected and replaying client drops
      // catalog, transcript, activity, and caches. Archive and directory moves
      // keep the session id and never publish this event.
      publish('session.deleted', {}, sessionId, targetDir);
      // `session.deleted` already tells clients; drop pending-input state
      // without publishing a redundant `session.input`.
      pendingInput.forgetSession(sessionId);
    } finally {
      // Deletion never re-arms idle lifetime.
      clearIdleDisposal(sessionId);
    }
  };

  const publishSessionEvent = (sessionId, event, directory = defaultDirectory()) => {
    const owningRuntime = runtimeRegistry?.get({ cwd: directory, sessionId })
      || (runtime?.session?.sessionId === sessionId ? runtime : undefined);
    switch (event.type) {
      case 'message_start': {
        if (event.message?.role === 'user') {
          const content = event.message.content;
          const rawText = typeof content === 'string'
            ? content
            : Array.isArray(content)
              ? textFromContent(content)
              : '';
          const text = redactAttachmentPaths(
            rawText.replace(/(\r?\n)*\s*\[Attachment\s+.+?\s+is available at\s+[^\]]+\]/gi, ''),
          ).trim();
          const files = takeUserStart(sessionId)?.files ?? [];
          const messageId = `user-${sessionId}-${sequence + 1}`;
          messageEntryAliases.retain({ cwd: directory, sessionId, syntheticMessageId: messageId, message: event.message });
          latestUserMessageIds.set(sessionId, messageId);
          publish('assistant.message.start', {
            messageId,
            role: 'user',
            text,
            ...(files.length > 0 ? {
              files: files.map((file, index) => ({
                type: 'file',
                id: `${messageId}:file:${index}`,
                index,
                mime: file.mime,
                filename: file.filename,
              })),
            } : {}),
            startedAt: Number.isFinite(event.message.timestamp) ? event.message.timestamp : Date.now(),
          }, sessionId, directory);
        } else if (event.message?.role === 'assistant') {
          const messageId = `assistant-${sessionId}-${sequence + 1}`;
          messageEntryAliases.retain({ cwd: directory, sessionId, syntheticMessageId: messageId, message: event.message });
          clearStreamingText(sessionId);
          streamingMessageIds.set(sessionId, messageId);
          latestAssistantMessageIds.set(sessionId, messageId);
          const startedAt = Number.isFinite(event.message.timestamp) ? event.message.timestamp : Date.now();
          messageStartedAt.set(messageId, startedAt);
          publish('assistant.message.start', {
            messageId,
            role: 'assistant',
            ...(latestUserMessageIds.get(sessionId) ? { parentId: latestUserMessageIds.get(sessionId) } : {}),
            startedAt,
            ...(event.message.provider && event.message.model ? { model: { providerId: event.message.provider, modelId: event.message.model } } : {}),
          }, sessionId, directory);
        }
        break;
      }
      case 'message_update': {
        const update = event.assistantMessageEvent;
        const messageId = streamingMessageIds.get(sessionId) ?? latestAssistantMessageIds.get(sessionId) ?? `assistant-${sessionId}`;
        if (update.type === 'text_delta') {
          const delta = nextStreamedDelta(sessionId, 'text', update, event.message);
          if (delta) publish('assistant.message.delta', { messageId, partId: `${messageId}:text:${update.contentIndex}`, contentIndex: update.contentIndex, delta }, sessionId, directory);
        } else if (update.type === 'thinking_delta') {
          const delta = nextStreamedDelta(sessionId, 'thinking', update, event.message);
          if (delta) publish('assistant.thinking.delta', { messageId, partId: `${messageId}:thinking:${update.contentIndex}`, contentIndex: update.contentIndex, delta }, sessionId, directory);
        }
        break;
      }
      case 'message_end': {
        const eventRuntime = runtimeRegistry?.get({ cwd: directory, sessionId });
        const syntheticMessageId = event.message?.role === 'assistant'
          ? streamingMessageIds.get(sessionId) ?? latestAssistantMessageIds.get(sessionId)
          : event.message?.role === 'user'
            ? latestUserMessageIds.get(sessionId)
            : undefined;
        messageEntryAliases.observeMessageEnd({
          cwd: directory,
          sessionId,
          syntheticMessageId,
          message: event.message,
          sessionManager: eventRuntime?.session?.sessionManager,
        });
        if (event.message?.role === 'assistant') {
          const content = Array.isArray(event.message.content) ? event.message.content : [];
          const messageId = streamingMessageIds.get(sessionId) ?? latestAssistantMessageIds.get(sessionId) ?? `assistant-${sessionId}`;
          const startedAt = messageStartedAt.get(messageId) ?? Date.now();
          messageStartedAt.delete(messageId);
          const durationMs = Math.max(100, Date.now() - startedAt);
          const usage = projectUsage(event.message.usage);
          publish('assistant.message.end', {
            messageId,
            text: redactAttachmentPaths(textFromContent(content)),
            thinking: redactAttachmentPaths(content.filter((part) => part?.type === 'thinking').map((part) => part.thinking).join('')),
            durationMs,
            ...(content.some((part) => part?.type === 'toolCall') ? { continuing: true } : {}),
            ...(event.message.errorMessage ? { error: { code: 'ASSISTANT_ERROR', message: redactAttachmentPaths(event.message.errorMessage) } } : {}),
            ...(usage ? { usage } : {}),
          }, sessionId, directory);
          streamingMessageIds.delete(sessionId);
          clearStreamingText(sessionId);
        } else if (event.message?.role === 'custom') {
          publishExtensionCustomMessage(sessionId, event.message, directory);
        }
        break;
      }
      case 'entry_appended': {
        const entry = event.entry;
        if (entry?.type !== 'custom' || !isDisplayedExtensionEntryType(entry.customType)) break;
        if (isRetiredExtensionEntry(entry)) break;
        // A card saved again under its id replaces the one already shown.
        // Only such a card has an earlier entry to find, so every other
        // entry skips reading the branch.
        const branch = cardEntryId(entry) !== undefined ? owningRuntime?.session?.sessionManager?.getBranch?.() : undefined;
        const anchor = Array.isArray(branch) ? cardEntryAnchor(branch, entry) : entry;
        const timestamp = Date.parse(anchor.timestamp);
        publish('extension.entry', {
          id: typeof anchor.id === 'string' ? anchor.id : `ext-${sessionId}-${sequence + 1}`,
          customType: entry.customType,
          ...(entry.data !== undefined ? { data: redactAttachmentValues(entry.data) } : {}),
          createdAt: Number.isFinite(timestamp) ? timestamp : Date.now(),
        }, sessionId, directory);
        break;
      }
      case 'tool_execution_start': {
        if (typeof event.parentToolCallId === 'string' && event.parentToolCallId.length > 0) {
          break;
        }
        if (typeof event.toolCallId === 'string' && typeof event.toolName === 'string') {
          const tools = runningToolsBySession.get(sessionId) ?? new Map();
          tools.set(event.toolCallId, event.toolName);
          runningToolsBySession.set(sessionId, tools);
        }
        const messageId = streamingMessageIds.get(sessionId) ?? latestAssistantMessageIds.get(sessionId) ?? `assistant-${sessionId}`;
        const startedAt = Date.now();
        const activeRuntime = runtimeRegistry?.get({ cwd: directory, sessionId }) || runtime;
        const metadata = mergeToolPresentationMetadata(undefined, activeRuntime, directory, event.toolName, event.args);
        toolStartedAt.set(toolTimingKey(sessionId, event.toolCallId), startedAt);
        rememberToolInput(sessionId, event.toolCallId, event.args);
        const definition = extensionToolRenderer.resolve(activeRuntime?.session, event.toolName);
        let render;
        if (definition) {
          const toolCwd = activeRuntime?.cwd || directory;
          render = extensionToolRenderer.onStart({
            sessionId,
            toolCallId: event.toolCallId,
            definition,
            args: event.args,
            cwd: toolCwd,
          });
        }
        publish('session.tool.start', {
          toolCallId: event.toolCallId,
          partId: `${messageId}:tool:${event.toolCallId}`,
          messageId,
          name: event.toolName,
          toolName: event.toolName,
          state: 'running',
          ...(event.args !== undefined ? { input: redactAttachmentValues(event.args) } : {}),
          ...(metadata ? { metadata } : {}),
          ...(render ? { render } : {}),
          startedAt,
          serverNow: startedAt,
        }, sessionId, directory);
        break;
      }
      case 'tool_execution_update': {
        if (typeof event.parentToolCallId === 'string' && event.parentToolCallId.length > 0) {
          break;
        }
        const messageId = streamingMessageIds.get(sessionId) ?? latestAssistantMessageIds.get(sessionId) ?? `assistant-${sessionId}`;
        const startedAt = toolStartedAt.get(toolTimingKey(sessionId, event.toolCallId));
        const serverNow = Date.now();
        const activeRuntime = runtimeRegistry?.get({ cwd: directory, sessionId }) || runtime;
        const toolArgs = event.args ?? getToolInput(sessionId, event.toolCallId);
        const projected = projectToolResult(event.partialResult, false);
        rememberToolPartial(sessionId, event.toolCallId, projected);
        const metadata = mergeToolPresentationMetadata(projected.metadata, activeRuntime, directory, event.toolName, toolArgs);
        const definition = extensionToolRenderer.resolve(activeRuntime?.session, event.toolName);
        let render;
        if (definition) {
          const toolCwd = activeRuntime?.cwd || directory;
          const partId = `${messageId}:tool:${event.toolCallId}`;
          render = extensionToolRenderer.onUpdate({
            sessionId,
            toolCallId: event.toolCallId,
            definition,
            args: toolArgs,
            cwd: toolCwd,
            partialResult: event.partialResult,
            publish: (trailingRender) => {
              publish('session.tool.update', {
                toolCallId: event.toolCallId,
                partId,
                messageId,
                name: event.toolName,
                toolName: event.toolName,
                state: 'running',
                ...(Number.isFinite(startedAt) ? { startedAt } : {}),
                serverNow: Date.now(),
                ...(trailingRender ? { render: trailingRender } : {}),
              }, sessionId, directory);
            },
          });
        }
        publish('session.tool.update', {
          toolCallId: event.toolCallId,
          partId: `${messageId}:tool:${event.toolCallId}`,
          messageId,
          name: event.toolName,
          toolName: event.toolName,
          state: 'running',
          ...(event.args !== undefined ? { input: redactAttachmentValues(event.args) } : {}),
          ...projected,
          ...(metadata ? { metadata } : {}),
          ...(render ? { render } : {}),
          ...(Number.isFinite(startedAt) ? { startedAt } : {}),
          serverNow,
        }, sessionId, directory);
        break;
      }
      case 'tool_execution_end': {
        if (typeof event.parentToolCallId === 'string' && event.parentToolCallId.length > 0) {
          break;
        }
        const runningTools = runningToolsBySession.get(sessionId);
        if (runningTools?.delete(event.toolCallId) && runningTools.size === 0) runningToolsBySession.delete(sessionId);
        const messageId = streamingMessageIds.get(sessionId) ?? latestAssistantMessageIds.get(sessionId) ?? `assistant-${sessionId}`;
        const timingKey = toolTimingKey(sessionId, event.toolCallId);
        const startedAt = toolStartedAt.get(timingKey);
        const endedAt = Date.now();
        const toolArgs = event.args ?? getToolInput(sessionId, event.toolCallId);
        rememberCompletedToolTiming(sessionId, event.toolCallId, startedAt, endedAt);
        toolStartedAt.delete(timingKey);
        forgetToolInput(sessionId, event.toolCallId);
        const activeRuntime = runtimeRegistry?.get({ cwd: directory, sessionId }) || runtime;
        const projected = projectToolResult(event.result, event.isError === true);
        const metadata = mergeToolPresentationMetadata(projected.metadata, activeRuntime, directory, event.toolName, toolArgs);
        const definition = extensionToolRenderer.resolve(activeRuntime?.session, event.toolName);
        let render;
        if (definition) {
          const toolCwd = activeRuntime?.cwd || directory;
          render = extensionToolRenderer.onEnd({
            sessionId,
            toolCallId: event.toolCallId,
            definition,
            args: toolArgs,
            cwd: toolCwd,
            result: event.result,
            isError: event.isError === true,
          });
        }
        publish('session.tool.end', {
          toolCallId: event.toolCallId,
          partId: `${messageId}:tool:${event.toolCallId}`,
          messageId,
          name: event.toolName,
          toolName: event.toolName,
          state: event.isError ? 'error' : 'completed',
          isError: event.isError === true,
          ...projected,
          ...(metadata ? { metadata } : {}),
          ...(render ? { render } : {}),
          ...(Number.isFinite(startedAt) ? { startedAt } : {}),
          endedAt,
          serverNow: endedAt,
        }, sessionId, directory);
        break;
      }
      case 'queue_update': {
        const steeringLength = Array.isArray(event.steering) ? event.steering.length : 0;
        const followUpLength = Array.isArray(event.followUp) ? event.followUp.length : 0;
        // Authoritative ownership for the next user start: only a shrink
        // tells which SDK queue owns it. Enqueues grow; dequeues shrink
        // immediately before their `message_start`. No text matching.
        const previous = queueSizesBySession.get(sessionId);
        if (previous) {
          const steeringShrank = steeringLength < previous.steering;
          const followUpShrank = followUpLength < previous.followUp;
          if (steeringShrank && !followUpShrank) queueShrinkBySession.set(sessionId, 'steer');
          else if (followUpShrank && !steeringShrank) queueShrinkBySession.set(sessionId, 'followUp');
          else if (steeringShrank || followUpShrank) queueShrinkBySession.delete(sessionId);
        }
        queueSizesBySession.set(sessionId, { steering: steeringLength, followUp: followUpLength });
        publish('session.queue', { steering: steeringLength, followUp: followUpLength }, sessionId, directory);
        break;
      }
      case 'agent_start':
        clearIdleDisposal(sessionId);
        retryStateBySession.delete(sessionId);
        if (!activeRunStartedAt.has(sessionId)) activeRunStartedAt.set(sessionId, Date.now());
        // A model turn in a draft (a control's command calling
        // `sendUserMessage`) ends the draft: Pi has written the session
        // file with the user message by now, and the turn is real work the
        // user must be able to see. The session becomes an ordinary one
        // here, at the first event Pi reports for the turn. The drafting
        // client hears one last marked event, this busy state without a
        // `command`, and lets go of the draft; everything after it is
        // unmarked, so every client lists the session as running.
        if (draftSessionIds.has(sessionId)) {
          publish('session.lifecycle', { state: 'busy', runStartedAt: activeRunStartedAt.get(sessionId), serverNow: Date.now() }, sessionId, directory);
          draftSessionIds.delete(sessionId);
        }
        publish('session.lifecycle', { state: 'busy', runStartedAt: activeRunStartedAt.get(sessionId), serverNow: Date.now() }, sessionId, directory);
        break;
      case 'agent_end': {
        const finalMessage = event.messages?.at?.(-1);
        if (finalMessage?.role === 'assistant' && finalMessage.stopReason === 'aborted') {
          publish('session.interrupted', { reason: 'user-abort', streaming: false }, sessionId, directory);
        } else if (finalMessage?.role === 'assistant' && typeof finalMessage.errorMessage === 'string' && event.willRetry !== true) {
          publish('session.error', { code: 'ASSISTANT_ERROR', message: redactAttachmentPaths(finalMessage.errorMessage) }, sessionId, directory);
        }
        break;
      }
      case 'auto_retry_start': {
        const retry = {
          attempt: event.attempt,
          next: Date.now() + event.delayMs,
          message: redactAttachmentPaths(event.errorMessage),
        };
        retryStateBySession.set(sessionId, retry);
        if (!activeRunStartedAt.has(sessionId)) activeRunStartedAt.set(sessionId, Date.now());
        publish('session.lifecycle', { state: 'retry', ...retry, runStartedAt: activeRunStartedAt.get(sessionId), serverNow: Date.now() }, sessionId, directory);
        break;
      }
      case 'auto_retry_end':
        retryStateBySession.delete(sessionId);
        break;
      case 'agent_settled':
        retryStateBySession.delete(sessionId);
        activeRunStartedAt.delete(sessionId);
        settledSendGenerationBySession.set(sessionId, sendGenerationBySession.get(sessionId) ?? 0);
        latestUserMessageIds.delete(sessionId);
        latestAssistantMessageIds.delete(sessionId);
        toolInputBySession.delete(sessionId);
        toolPartialBySession.delete(sessionId);
        clearToolTimingsForSession(sessionId, { keepCompleted: true });
        extensionToolRenderer.clearSession(sessionId);
        // A missed tool_execution_end must not title later surfaces.
        runningToolsBySession.delete(sessionId);
        {
          // A turn the command started (sendUserMessage) ended while the
          // command still runs: the session stays busy until it returns.
          const command = commandOnlyRun(sessionId, owningRuntime?.session);
          if (command) {
            activeRunStartedAt.set(sessionId, Date.now());
            publish('session.lifecycle', { state: 'busy', command, runStartedAt: activeRunStartedAt.get(sessionId), serverNow: Date.now() }, sessionId, directory);
            // The command's own settlement publishes idle, completes a
            // requested shutdown, and re-arms idle disposal and pending
            // reloads; doing any of that now would end it mid-run.
            break;
          }
          publish('session.lifecycle', { state: 'idle', serverNow: Date.now() }, sessionId, directory);
        }
        if (!completeRequestedShutdown(sessionId)) {
          void flushPendingResourceReload(owningRuntime).then(() => {
            if (!shutdownRequestedBySession.has(sessionId)) scheduleIdleDisposal(sessionId);
          });
        }
        void flushPendingRuntimeRecreation().catch(() => {});
        break;
      case 'session_info_changed': {
        // An empty title means Pi cleared the name; clients fall back to
        // the derived first-prompt title.
        const title = typeof event.name === 'string' ? event.name.trim() : '';
        // Whatever named the session is no longer the creation placeholder.
        if (title && title !== clientTitleBySession.get(sessionId)) clientTitleBySession.delete(sessionId);
        publish('session.updated', { title: title ? redactAttachmentPaths(title).slice(0, 256) : '' }, sessionId, directory);
        break;
      }
      case 'model_select':
        if (event.model?.provider && event.model?.id) {
          publish('session.model', {
            model: { providerId: event.model.provider, modelId: event.model.id },
            ...(event.source === 'extension' ? { source: 'extension' } : {}),
          }, sessionId, directory);
          if (event.source === 'extension') extensionModelSequenceBySession.set(sessionId, sequence);
        }
        break;
      case 'thinking_level_changed':
        publish('session.thinking', { thinking: event.level }, sessionId, directory);
        break;
      case 'compaction_start': {
        clearIdleDisposal(sessionId);
        const compaction = { phase: 'running', reason: event.reason, startedAt: Date.now() };
        compactionStateBySession.set(sessionId, compaction);
        publish('session.compaction', compaction, sessionId, directory);
        break;
      }
      case 'summarization_retry_scheduled': {
        const current = compactionStateBySession.get(sessionId);
        if (!current || (current.phase !== 'running' && current.phase !== 'retrying')) break;
        const compaction = {
          ...current,
          phase: 'retrying',
          attempt: event.attempt,
          maxAttempts: event.maxAttempts,
          next: Date.now() + event.delayMs,
          message: redactAttachmentPaths(event.errorMessage),
        };
        compactionStateBySession.set(sessionId, compaction);
        publish('session.compaction', compaction, sessionId, directory);
        break;
      }
      case 'summarization_retry_attempt_start': {
        if (event.source !== 'compaction') break;
        const current = compactionStateBySession.get(sessionId);
        if (!current) break;
        const compaction = { ...current, phase: 'running' };
        compactionStateBySession.set(sessionId, compaction);
        publish('session.compaction', compaction, sessionId, directory);
        break;
      }
      case 'compaction_end': {
        const current = compactionStateBySession.get(sessionId);
        const phase = event.aborted ? 'aborted' : event.result ? 'completed' : 'failed';
        const compaction = {
          phase,
          ...(event.reason ? { reason: event.reason } : {}),
          ...(current?.startedAt ? { startedAt: current.startedAt } : {}),
          completedAt: Date.now(),
          ...(event.result && Number.isFinite(event.result.tokensBefore) && event.result.tokensBefore >= 0
            ? { tokensBefore: event.result.tokensBefore }
            : {}),
          ...(event.result && Number.isFinite(event.result.estimatedTokensAfter) && event.result.estimatedTokensAfter >= 0
            ? { estimatedTokensAfter: event.result.estimatedTokensAfter }
            : {}),
          willRetry: event.willRetry === true,
          ...(typeof event.errorMessage === 'string' ? { message: redactAttachmentPaths(event.errorMessage) } : {}),
        };
        compactionStateBySession.set(sessionId, compaction);
        publish('session.compaction', compaction, sessionId, directory);
        if (!event.willRetry) {
          void flushPendingResourceReload(owningRuntime).then(() => scheduleIdleDisposal(sessionId));
        }
        void flushPendingRuntimeRecreation().catch(() => {});
        break;
      }
      default:
        break;
    }
  };

  // Session engine router: all ownership-first dispatch lives in
  // `session-engine-router.js`; the daemon keeps thin call sites so upstream
  // Pi merges stay conflict-free. Each method guards on an empty registry,
  // so the zero-engine path runs exactly the Pi-only code.
  const engineRouter = createSessionEngineRouter({
    getRegistry: () => engineRegistry,
    resolveDirectory,
    resolveSessionStoreDirectory,
    sessionInput,
    redact: (value) => redactAttachmentValues(value),
    createError: (code, message) => new SessionDaemonProtocolError(code, message),
    logEngineError: (engineId, event, error) => logSessionEngineError(undefined, engineId, event, error),
    writeFrame,
    writeDetail: writeDetailResponse,
    publish,
    getStreamEpoch: () => streamEpoch,
    allocateSequence: () => ++sequence,
    protocolVersion: PROTOCOL_VERSION,
    pendingInput,
    getSequence: () => sequence,
    // What `pi.appendEntry` does, for `pichamber.card(ctx, ...)`, which has
    // the session but not the extension's `pi`. It writes through the
    // extension's own session, as `pi.appendEntry` does, so a card made in
    // `session_start` (before the runtime is registered) is saved too.
    appendSessionEntry: (session, customType, data) => {
      const manager = session?.sessionManager;
      if (!manager) throw new Error('The session is no longer available.');
      const entry = manager.getEntry(manager.appendCustomEntry(customType, data));
      if (entry) publishSessionEvent(session.sessionId, { type: 'entry_appended', entry }, manager.getCwd?.());
    },
  });

  const handleRequest = async (socket, message) => {
    if (message.protocolVersion !== PROTOCOL_VERSION || message.kind !== 'request' || typeof message.requestId !== 'string') {
      throw new SessionDaemonProtocolError('INVALID_REQUEST', 'The daemon request is invalid.');
    }

    if (engineRouter.hasEngines() && await engineRouter.dispatch(socket, message)) return;
    // Central idle-lifetime guard: hold one session refcount across the
    // whole dispatch so a concurrent short read cannot re-arm (or a timer
    // fire and dispose) while a longer operation on the same session is
    // still using its runtime. The release re-arms when idle-safe even
    // after failure, so failed reads cannot leak. Invalid ids never clear.
    const guardedSessionId = sessionIdForIdleGuard(message);
    const guard = acquireSessionAccess(guardedSessionId);
    try {
      switch (message.command) {
      case 'runtime.health':
        writeFrame(socket, {
          protocolVersion: PROTOCOL_VERSION,
          kind: 'response',
          requestId: message.requestId,
          result: {
            state: 'ready',
            sessionId: getSessionState().sessionId,
            lastSequence: sequence,
            streamEpoch,
            // Resident Pi runtimes, starting ones included. A server stops an
            // idle project daemon only when this is zero. A session open
            // can answer before its start ends (a question in
            // `session_start`, #332), so starts not registered yet count too.
            residentSessions: (runtimeRegistry?.size ?? 0)
              + runtimeStartPromises.size
              + [...activateInflightBySessionId.keys()].filter((id) => !runtimeRegistry?.findBySessionId(id)).length,
            capabilities: [
              // Public stream-lifetime identification: every event, snapshot,
              // and health result carries `streamEpoch`, and session read
              // responses stamp it so clients can reject stale-epoch data.
              'events.streamEpoch',
              'runtime.claim', 'runtime.shutdown',
              'projects.list', 'projects.select', 'sessions.list', 'sessions.create', 'sessions.open', 'sessions.messages', 'sessions.readPersisted', 'sessions.rename', 'sessions.generateTitle', 'sessions.delete',
              'sessions.tree', 'sessions.navigate', 'sessions.fork', 'sessions.clone', 'sessions.prompt',
              'sessions.steer', 'sessions.followUp', 'sessions.sendReceipt', 'sessions.pendingInput', 'sessions.abort', 'sessions.setModel',
              'sessions.setThinking', 'sessions.discardDraft', 'sessions.compact', 'sessions.bash', 'sessions.abortBash', 'sessions.release', 'engines.list', 'providers.list', 'providers.refresh', 'providers.config.get', 'providers.models.set', 'providers.models.add', 'providers.status', 'providers.hosts', 'providers.oauth.refresh', 'providers.login',
              'providers.login.respond', 'providers.login.status', 'providers.logout', 'settings.get', 'settings.set',
              'resources.list', 'resources.update', 'resources.prompts.create', 'resources.prompts.update', 'resources.prompts.delete',
              'extensions.list', 'extensions.respond', 'extensions.control', 'extensions.command', 'extensions.draft', 'extensions.palette',
              'extensions.config.list', 'extensions.config.set', 'extensions.packages.remove',
              'extensions.packages.install', 'extensions.packages.update',
              'openUrl.publish', 'archive.publish', 'plugins.configure', 'titles.configure',
              'extensions.custom.input', 'extensions.custom.viewport', 'extensions.custom.close', 'extensions.custom.focus', 'extensions.custom.reveal', 'extensions.custom.refresh',
            ],
            ...(Number.isInteger(healthMetadata.daemonPid) ? { daemonPid: healthMetadata.daemonPid } : {}),
            ...(typeof profileKey === 'string' && profileKey.length > 0 ? { profileKey } : {}),
            ...(typeof daemonId === 'string' && daemonId.length > 0 ? { daemonId } : {}),
            ...(typeof ownerServerInstanceId === 'string' && ownerServerInstanceId.length > 0 ? { serverInstanceId: ownerServerInstanceId } : {}),
            ...(Number.isInteger(ownerServerPid) && ownerServerPid > 0 ? { serverPid: ownerServerPid } : {}),
            ...(typeof daemonRuntime === 'string' && daemonRuntime.length > 0 ? { runtime: daemonRuntime } : {}),
            ...(typeof buildId === 'string' && buildId.length > 0 ? { buildId } : {}),
          },
        });
        return;
      case 'runtime.claim': {
        const nextOwner = message.payload?.serverInstanceId;
        const nextServerPid = message.payload?.serverPid;
        if (typeof nextOwner !== 'string' || nextOwner.length === 0
          || !Number.isInteger(nextServerPid) || nextServerPid <= 0) {
          throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The claiming server instance is invalid.');
        }
        if (ownerServerInstanceId !== null && nextOwner !== ownerServerInstanceId
          && ownerServerPid !== null && isServerProcessAlive(ownerServerPid)) {
          throw new SessionDaemonProtocolError('OWNERSHIP_CONFLICT', 'The current server still owns this daemon.');
        }
        await onOwnershipClaim?.({ serverInstanceId: nextOwner, serverPid: nextServerPid });
        ownerServerInstanceId = nextOwner;
        ownerServerPid = nextServerPid;
        writeFrame(socket, {
          protocolVersion: PROTOCOL_VERSION,
          kind: 'response',
          requestId: message.requestId,
          result: { claimed: true, serverInstanceId: ownerServerInstanceId, serverPid: ownerServerPid },
        });
        return;
      }
      case 'runtime.shutdown': {
        const caller = message.payload?.serverInstanceId;
        const callerDaemon = message.payload?.daemonId;
        if (typeof caller !== 'string' || caller.length === 0) {
          throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The shutting-down server instance is invalid.');
        }
        if ((ownerServerInstanceId !== null && caller !== ownerServerInstanceId)
          || (typeof daemonId === 'string' && daemonId.length > 0 && callerDaemon !== daemonId)) {
          throw new SessionDaemonProtocolError('OWNERSHIP_MISMATCH', 'The daemon is owned by another server instance.');
        }
        writeFrame(socket, {
          protocolVersion: PROTOCOL_VERSION,
          kind: 'response',
          requestId: message.requestId,
          result: { shutdown: true },
        });
        if (typeof onShutdown === 'function') {
          const shutdownHook = onShutdown;
          setImmediate(() => {
            try {
              shutdownHook();
            } catch {
              // Shutdown hooks own their own error handling; the response
              // has already been delivered.
            }
          });
        }
        return;
      }
      case 'projects.list':
        writeFrame(socket, {
          protocolVersion: PROTOCOL_VERSION,
          kind: 'response',
          requestId: message.requestId,
          result: {
            projects: Array.from(knownDirectories).map((dir) => ({
              directory: dir,
              selected: dir === activeDirectory,
            })),
          },
        });
        return;
      case 'projects.select': {
        const targetDir = await resolveDirectory(message.payload?.directory);
        activeDirectory = targetDir;
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result: { directory: targetDir } });
        return;
      }
      case 'engines.list': {
        writeFrame(socket, {
          protocolVersion: PROTOCOL_VERSION,
          kind: 'response',
          requestId: message.requestId,
          result: engineRouter.describe(),
        });
        return;
      }
      case 'providers.list': {
        const result = await listProviders(message.payload?.directory);
        if (!engineRouter.hasEngines()) {
          writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
          return;
        }
        const merged = await engineRouter.mergeProviders(result);
        writeFrame(socket, {
          protocolVersion: PROTOCOL_VERSION,
          kind: 'response',
          requestId: message.requestId,
          result: {
            providers: merged.providers,
            ...(merged.incompleteEngines ? { incompleteEngines: merged.incompleteEngines } : {}),
          },
        });
        return;
      }
      case 'providers.refresh': {
        const result = await refreshProviders(message.payload?.directory);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'providers.config.get': {
        const result = await getProviderConfiguration(message.payload?.providerId);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'providers.models.set': {
        const result = await setProviderModels(message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'providers.models.add': {
        const result = await addProviderModel(message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'providers.oauth.refresh': {
        const result = await refreshOAuthTokens(message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'providers.hosts': {
        const result = await listProviderHosts(message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'providers.status': {
        const result = await providerStatus(message.payload?.providerId);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'providers.login': {
        const result = await startProviderLogin(message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'providers.login.respond': {
        const result = respondProviderLogin(message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'providers.login.status': {
        const providerId = message.payload?.providerId;
        const loginId = message.payload?.loginId;
        if (typeof providerId !== 'string' || typeof loginId !== 'string') {
          throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The provider login identifier is invalid.');
        }
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result: { login: projectLoginAttempt(getLoginAttempt(providerId, loginId)) } });
        return;
      }
      case 'providers.logout': {
        const result = await logoutProvider(message.payload?.providerId);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'settings.get': {
        const result = readPiSettings(message.payload?.directory);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'settings.set': {
        const result = await setPiSettings(message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'plugins.configure': {
        // Private, server-only. A changed enabled set recreates runtimes at
        // the next safe edge; a state-only change reaches live runtimes
        // through their `pichamber.onStateChange` listeners.
        const { enabledChanged, plugins } = await pluginHost.configure(message.payload);
        const deferred = enabledChanged ? await scheduleRuntimeRecreation() : false;
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result: { plugins, enabledChanged, deferred } });
        return;
      }
      case 'titles.configure': {
        // Private, server-only: the title settings from the PiChamber sidecar.
        const result = configureTitleSettings(message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'resources.list': {
        const result = publicResources(await resourceCatalog(message.payload?.directory));
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'resources.update': {
        const result = await updateResource(message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'resources.prompts.create': {
        const result = await createPrompt(message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'resources.prompts.update': {
        const result = await updatePrompt(message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'resources.prompts.delete': {
        const result = await deletePrompt(message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'extensions.config.list': {
        const result = await listExtensionConfig(message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'extensions.config.set': {
        const result = await mutateExtensionConfig(message.payload, (target) => extensionConfigService.set(target, message.payload));
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'extensions.packages.remove': {
        const result = await mutateExtensionConfig(message.payload, (target) => extensionConfigService.removePackage(target, message.payload));
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'extensions.packages.install': {
        const result = await installExtensionPackage(message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'extensions.packages.update': {
        const result = await updateExtensionPackage(message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'extensions.respond': {
        const resolution = await resolveExtensionDialog(message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result: resolution });
        return;
      }
      case 'extensions.control': {
        const result = await runComposerControl(message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'extensions.command': {
        const result = await runExtensionCommand(message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'extensions.custom.input':
      case 'extensions.custom.viewport':
      case 'extensions.custom.close':
      case 'extensions.custom.focus':
      case 'extensions.custom.reveal':
      case 'extensions.custom.refresh': {
        const result = handleCustomCommand(message.command, message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'extensions.draft': {
        const sessionId = message.payload?.sessionId;
        const text = message.payload?.text;
        const revision = message.payload?.revision;
        if (typeof sessionId !== 'string' || sessionId.length === 0 || typeof text !== 'string' || !Number.isSafeInteger(revision) || revision < 0) {
          throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The draft payload is invalid.');
        }
        const result = updateExtensionDraft(sessionId, text, revision);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'extensions.palette': {
        const terminal = message.payload?.terminal;
        if (!isTerminalColors(terminal)) {
          throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The terminal colours are invalid.');
        }
        // Pi's theme setting is global; a project's own setting is not read.
        const settings = createSettingsManager({ cwd: defaultDirectory(), agentDir, projectTrusted: false });
        // Unreadable settings are a failure, not the system theme: the
        // browser keeps PiChamber's colours instead of caching a wrong answer.
        if (settings.drainErrors().length > 0) throw new SessionDaemonProtocolError('PI_SETTINGS_INVALID', 'Pi settings could not be read.');
        const themeSetting = settings.getThemeSetting();
        const result = await resolveExtensionPalette({ themeSetting, terminal });
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'extensions.list': {
        const requestedExtensionsDir = message.payload?.directory || message.payload?.cwd;
        const activeRuntime = await ensureRuntime(requestedExtensionsDir ? outsideSandbox(await resolveDirectory(requestedExtensionsDir)) : undefined);
        const extensionSession = activeRuntime.session;
        const extensionPaths = typeof extensionSession?.extensionRunner?.getExtensionPaths === 'function'
          ? extensionSession.extensionRunner.getExtensionPaths()
          : [];
        const registeredCommands = typeof extensionSession?.extensionRunner?.getRegisteredCommands === 'function'
          ? extensionSession.extensionRunner.getRegisteredCommands()
          : [];
        writeFrame(socket, {
          protocolVersion: PROTOCOL_VERSION,
          kind: 'response',
          requestId: message.requestId,
          result: {
            directory: activeRuntime.cwd,
            extensions: (Array.isArray(extensionPaths) ? extensionPaths : [])
              .filter((extensionPath) => typeof extensionPath === 'string' && extensionPath.length > 0)
              // Opaque id only: server filesystem paths must never reach the
              // browser (see DOCUMENTATION.md route invariants).
              .map((extensionPath) => ({
                id: createHash('sha256').update(extensionPath).digest('hex').slice(0, 16),
                name: resolveExtensionName(extensionSession, extensionPath),
              })),
            commands: (Array.isArray(registeredCommands) ? registeredCommands : [])
              .filter((command) => command && typeof command.invocationName === 'string')
              .map((command) => ({
                name: command.invocationName,
                ...(typeof command.description === 'string' ? { description: command.description } : {}),
                source: 'extension',
                ...(typeof command.sourceInfo?.scope === 'string' ? { scope: command.sourceInfo.scope } : {}),
              })),
          },
        });
        return;
      }
      case 'archive.publish': {
        // The PiChamber server changed a session's archive mark (its own
        // metadata, not Pi state). Publishing it on the session's stream
        // tells every device to re-list that folder; the server's archive
        // store stays the authority.
        const sessionId = message.payload?.sessionId;
        if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256 || typeof message.payload?.archived !== 'boolean') {
          throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'A session id and an archived flag are required.');
        }
        const requestedDirectory = typeof message.payload?.directory === 'string' && message.payload.directory.length > 0 && message.payload.directory.length <= 4096
          ? message.payload.directory
          : undefined;
        const residentCwd = runtimeRegistry?.findBySessionId?.(sessionId)?.cwd;
        const directory = requestedDirectory ?? (typeof residentCwd === 'string' && residentCwd.length > 0 ? residentCwd : undefined);
        publish('session.archive', { archived: message.payload.archived }, sessionId, directory);
        writeFrame(socket, {
          protocolVersion: PROTOCOL_VERSION,
          kind: 'response',
          requestId: message.requestId,
          result: { published: true },
        });
        return;
      }
      case 'openUrl.publish': {
        // An Open request from the PiChamber server's intake. Not
        // session-scoped on input: the daemon attributes it and publishes a
        // `session.openUrl` event. It is never stored in a transcript; the
        // replay log may resend it, and devices ignore stale ones by age.
        const url = normalizeOpenRequestUrl(message.payload?.url);
        if (!url) throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'An http(s) URL is required.');
        const residentRuntimes = new Set();
        if (runtime?.session?.sessionId) residentRuntimes.add(runtime);
        for (const tracked of runtimeRegistry?.listAll?.() ?? []) residentRuntimes.add(tracked);
        // Drafts are no target: no client shows them.
        const residents = [...residentRuntimes]
          .filter((tracked) => !draftSessionIds.has(tracked?.session?.sessionId))
          .map((tracked) => ({
            sessionId: tracked?.session?.sessionId,
            directory: typeof tracked?.cwd === 'string' && tracked.cwd.length > 0 ? tracked.cwd : (defaultDirectory()),
            busy: tracked?.session?.isStreaming === true
              || tracked?.session?.isCompacting === true
              || activeSessionInputs.has(tracked),
          }));
        const target = resolveOpenRequestSession({
          requestedSessionId: typeof message.payload?.sessionId === 'string' && !draftSessionIds.has(message.payload.sessionId)
            ? message.payload.sessionId
            : undefined,
          residents,
          recent: lastPublishedSession,
        });
        if (target) {
          publish('session.openUrl', {
            id: `open-${randomUUID()}`,
            url,
            attributed: target.attributed,
            createdAt: Date.now(),
          }, target.sessionId, target.directory);
        }
        writeFrame(socket, {
          protocolVersion: PROTOCOL_VERSION,
          kind: 'response',
          requestId: message.requestId,
          result: target
            ? { published: true, sessionId: target.sessionId, attributed: target.attributed }
            : { published: false },
        });
        return;
      }
      case 'sessions.release': {
        writeFrame(socket, {
          protocolVersion: PROTOCOL_VERSION,
          kind: 'response',
          requestId: message.requestId,
          result: await releaseDirectories(message.payload),
        });
        return;
      }
      case 'sessions.pendingInput': {
        // Daemon-level pending-input state for every session with an open
        // request. No arguments, not session-scoped, never routed to
        // engines: engine summaries are already folded into the index.
        writeFrame(socket, {
          protocolVersion: PROTOCOL_VERSION,
          kind: 'response',
          requestId: message.requestId,
          result: { sessions: pendingInput.list().filter((entry) => !draftSessionIds.has(entry?.sessionId)), sequence, streamEpoch },
        });
        return;
      }
      case 'sessions.list': {
        const sessions = await listSessionItems(message.payload?.directory || message.payload?.cwd);
        if (!engineRouter.hasEngines()) {
          writeFrame(socket, {
            protocolVersion: PROTOCOL_VERSION,
            kind: 'response',
            requestId: message.requestId,
            // Stamp the stream lifetime so clients can reject a listing that a
            // previous daemon process generated after an epoch change.
            result: { sessions, streamEpoch },
          });
          return;
        }
        const listDir = message.payload?.directory || message.payload?.cwd;
        const listTargetDir = await resolveSessionStoreDirectory(listDir);
        const merged = await engineRouter.mergeSessionList(sessions, listTargetDir);
        writeFrame(socket, {
          protocolVersion: PROTOCOL_VERSION,
          kind: 'response',
          requestId: message.requestId,
          result: {
            sessions: merged.sessions,
            streamEpoch,
            ...(merged.incompleteEngines ? { incompleteEngines: merged.incompleteEngines } : {}),
          },
        });
        return;
      }
      case 'sessions.open': {
        const detail = await openSessionDetail(message.payload?.sessionId, message.payload?.directory || message.payload?.cwd, { limit: message.payload?.limit });
        writeDetailResponse(socket, message.requestId, detail);
        return;
      }
      case 'sessions.messages': {
        const detail = await openSessionDetail(message.payload?.sessionId, message.payload?.directory || message.payload?.cwd, {
          before: message.payload?.before,
          limit: message.payload?.limit,
        });
        writeDetailResponse(socket, message.requestId, {
          ...detail,
          hasMoreBefore: detail.hasMoreBefore === true,
        });
        return;
      }
      case 'sessions.readPersisted': {
        const detail = await readPersistedSession(message.payload);
        const frame = { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result: detail };
        if (Buffer.byteLength(JSON.stringify(frame)) > MAX_FRAME_BYTES) {
          throw new SessionDaemonProtocolError('DAEMON_RESPONSE_TOO_LARGE', 'The daemon response exceeds the IPC frame limit.');
        }
        writeFrame(socket, frame);
        return;
      }
      case 'sessions.rename': {
        await renameSession(message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result: {} });
        return;
      }
      case 'sessions.generateTitle': {
        const result = await generateTitleForSession(message.payload);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'sessions.discardDraft': {
        // Not in the session-access guard: holding access would make the
        // disposal it asks for unsafe.
        const sessionId = message.payload?.sessionId;
        if (!isValidIdleSessionId(sessionId)) throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The draft session is invalid.');
        const result = await discardDraftSession(sessionId);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'sessions.delete': {
        await deleteSession(message.payload?.sessionId, message.payload?.directory || message.payload?.cwd);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result: {} });
        return;
      }
      case 'sessions.tree': {
        const result = await treeForSession(message.payload?.sessionId, message.payload?.directory || message.payload?.cwd);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'sessions.navigate': {
        const activeRuntime = await activateSession(message.payload?.sessionId, message.payload?.directory || message.payload?.cwd);
        const requestedId = message.payload?.messageId;
        if (typeof requestedId !== 'string' || requestedId.length === 0) throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The requested tree entry is invalid.');
        const messageId = messageEntryAliases.resolve({
          cwd: activeRuntime.cwd,
          sessionId: message.payload.sessionId,
          requestedId,
          sessionManager: activeRuntime.session.sessionManager,
        });
        const previousLeafId = activeRuntime.session.sessionManager?.getLeafId?.() ?? null;
        const result = await activeRuntime.session.navigateTree(messageId);
        if (result?.cancelled) throw new SessionDaemonProtocolError('SESSION_TREE_NOT_FOUND', 'Pi cancelled tree navigation.');
        const newLeafId = activeRuntime.session.sessionManager?.getLeafId?.() ?? null;
        const navigation = {
          targetEntryId: messageId,
          previousLeafId: typeof previousLeafId === 'string' ? previousLeafId : null,
          newLeafId: typeof newLeafId === 'string' ? newLeafId : null,
          ...(typeof result?.editorText === 'string' && result.editorText.length > 0 ? { editorText: result.editorText } : {}),
        };
        const navigateDetail = projectActiveSession(activeRuntime, activeRuntime.cwd);
        writeDetailResponse(socket, message.requestId, { ...navigateDetail, navigation });
        return;
      }
      case 'sessions.fork':
      case 'sessions.clone': {
        const activeRuntime = await activateSession(message.payload?.sessionId, message.payload?.directory || message.payload?.cwd);
        const requestedId = message.command === 'sessions.fork' ? message.payload?.messageId : activeRuntime.session.sessionManager?.getLeafId?.();
        if (typeof requestedId !== 'string' || requestedId.length === 0) throw new SessionDaemonProtocolError('SESSION_TREE_NOT_FOUND', 'The Pi session has no fork point.');
        const entryId = message.command === 'sessions.fork'
          ? messageEntryAliases.resolve({
            cwd: activeRuntime.cwd,
            sessionId: message.payload.sessionId,
            requestedId,
            sessionManager: activeRuntime.session.sessionManager,
          })
          : requestedId;
        const result = await activeRuntime.fork(entryId, { position: 'at' });
        if (result.cancelled) throw new SessionDaemonProtocolError('SESSION_CREATE_CANCELLED', 'Pi cancelled session creation.');
        if (typeof activeRuntime.session?.sessionId === 'string') {
          await acquireResidentLease({ cwd: activeRuntime.cwd, sessionId: activeRuntime.session.sessionId });
        }
        rememberRuntimeSession();
        const forkedDetail = projectActiveSession(activeRuntime, activeRuntime.cwd);
        // The guard re-arms the source session on release; arm the forked
        // identity explicitly since it was created inside this dispatch.
        touchIdleDisposal(activeRuntime.session?.sessionId);
        writeDetailResponse(socket, message.requestId, forkedDetail);
        return;
      }
      case 'sessions.create': {
        if ((engineRouter.hasEngines() || message.payload?.engine !== undefined) && await engineRouter.create(socket, message)) return;
        const result = await createSession(message.payload);
        writeDetailResponse(socket, message.requestId, result);
        return;
      }
      case 'sessions.prompt':
      case 'sessions.steer':
      case 'sessions.followUp': {
        const payload = message.payload?.sessionId ? message.payload : { ...message.payload, sessionId: getSessionState().sessionId };
        const result = await sessionInput(payload, message.command === 'sessions.steer' ? 'steer' : message.command === 'sessions.followUp' ? 'followUp' : undefined);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result });
        return;
      }
      case 'sessions.sendReceipt': {
        // Exact read-only receipt lookup for an uncertain send. Requires the
        // full `kind + sessionId + operationId + streamEpoch` identity; never invokes Pi,
        // never mutates the registry except bounded expiry eviction inside
        // `query()`. Returns `accepted` (retained receipt), `pending`
        // (still-accepting claim), `expired` (seen but retention gone —
        // outcome unknown, never assume success), or `unknown` (never seen
        // in this retention window, tombstone pressure, post-restart, or
        // rejected before Pi ran so nothing executed).
        const payload = message.payload ?? {};
        const kind = payload.kind;
        const sessionId = payload.sessionId;
        const operationId = payload.operationId;
        const requestedEpoch = payload.streamEpoch;
        if ((kind !== 'prompt' && kind !== 'steer' && kind !== 'followUp')
          || typeof sessionId !== 'string' || sessionId.length === 0
          || !isValidSendOperationId(operationId)
          || (requestedEpoch !== undefined && !isValidStreamEpoch(requestedEpoch))) {
          throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'The send receipt lookup is invalid.');
        }
        const lookup = sendOperations.query({ kind, sessionId, operationId, streamEpoch: requestedEpoch });
        if (lookup.status === 'accepted') {
          writeFrame(socket, {
            protocolVersion: PROTOCOL_VERSION,
            kind: 'response',
            requestId: message.requestId,
            result: { status: 'accepted', receipt: lookup.receipt },
          });
          return;
        }
        writeFrame(socket, {
          protocolVersion: PROTOCOL_VERSION,
          kind: 'response',
          requestId: message.requestId,
          result: { status: lookup.status },
        });
        return;
      }
      case 'sessions.abort': {
        const activeRuntime = await activateSession(message.payload?.sessionId, message.payload?.directory || message.payload?.cwd);
        const streaming = activeRuntime.session.isStreaming;
        await activeRuntime.session.abort();
        if (streaming) publish('session.interrupted', { reason: 'user-abort', streaming: true }, message.payload.sessionId, activeRuntime.cwd);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result: {} });
        return;
      }
      case 'sessions.setModel': {
        const activeRuntime = await activateSession(message.payload?.sessionId, message.payload?.directory || message.payload?.cwd);
        noteClientModelChange(message.payload.sessionId);
        await setSessionModel(activeRuntime, message.payload?.model);
        publishSessionModel(activeRuntime.session, message.payload.sessionId, activeRuntime.cwd);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result: {} });
        return;
      }
      case 'sessions.setThinking': {
        const activeRuntime = await activateSession(message.payload?.sessionId, message.payload?.directory || message.payload?.cwd);
        noteClientModelChange(message.payload.sessionId);
        applyThinking(activeRuntime, message.payload?.thinking, message.payload.sessionId, activeRuntime.cwd);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result: {} });
        return;
      }
      case 'sessions.bash': {
        let request;
        try {
          request = validateUserBashRequest(message.payload);
        } catch (error) {
          throw new SessionDaemonProtocolError(error.code ?? 'INVALID_ARGUMENT', error.message);
        }
        const activeRuntime = await activateSession(message.payload?.sessionId, message.payload?.directory || message.payload?.cwd);
        // Held like every other input while an extension command runs.
        if (commandOnlyRun(message.payload.sessionId, activeRuntime.session)) {
          throw new SessionDaemonProtocolError('SESSION_BUSY', 'An extension command is still running.');
        }
        // A `!command` is input too: an extension's user_bash handler can
        // open custom() surfaces, drawn at the size of the tab that ran it.
        recordInputClient(message.payload.sessionId, message.payload.clientId);
        let started;
        try {
          started = userBash.start({
            sessionId: message.payload.sessionId,
            directory: activeRuntime.cwd,
            session: activeRuntime.session,
            ...request,
          });
        } catch (error) {
          if (error instanceof UserBashError) throw new SessionDaemonProtocolError(error.code, error.message);
          throw error;
        }
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result: { accepted: true, id: started.id } });
        return;
      }
      case 'sessions.abortBash': {
        const activeRuntime = await activateSession(message.payload?.sessionId, message.payload?.directory || message.payload?.cwd);
        userBash.abort(activeRuntime.session);
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result: {} });
        return;
      }
      case 'sessions.compact': {
        if (message.payload?.thinking !== undefined) validateThinking(message.payload.thinking);
        if (message.payload?.customInstructions !== undefined
          && (typeof message.payload.customInstructions !== 'string' || message.payload.customInstructions.length > 20_000)) {
          throw new SessionDaemonProtocolError('INVALID_ARGUMENT', 'Compaction instructions must be a string no longer than 20,000 characters.');
        }
        const activeRuntime = await activateSession(message.payload?.sessionId, message.payload?.directory || message.payload?.cwd);
        const currentCompaction = compactionStateBySession.get(message.payload.sessionId);
        if (activeRuntime.session.isCompacting || currentCompaction?.phase === 'running' || currentCompaction?.phase === 'retrying') {
          throw new SessionDaemonProtocolError('SESSION_BUSY', 'This session is already compacting.');
        }
        if (commandOnlyRun(message.payload.sessionId, activeRuntime.session)) {
          throw new SessionDaemonProtocolError('SESSION_BUSY', 'An extension command is still running.');
        }
        if (message.payload?.model !== undefined) {
          await setSessionModel(activeRuntime, message.payload.model);
          publishSessionModel(activeRuntime.session, message.payload.sessionId, activeRuntime.cwd);
        }
        if (message.payload?.thinking !== undefined) {
          applyThinking(activeRuntime, message.payload.thinking, message.payload.sessionId, activeRuntime.cwd);
        }
        // Again after the model await, which a command dispatch can overtake.
        if (commandOnlyRun(message.payload.sessionId, activeRuntime.session)) {
          throw new SessionDaemonProtocolError('SESSION_BUSY', 'An extension command is still running.');
        }
        Promise.resolve(activeRuntime.session.compact(message.payload?.customInstructions)).catch((error) => {
          const current = compactionStateBySession.get(message.payload.sessionId);
          // Pi already published how this one ended. The outcome of an earlier
          // compaction says nothing about this failure.
          if (current !== currentCompaction && (current?.phase === 'completed' || current?.phase === 'failed' || current?.phase === 'aborted')) return;
          const compaction = {
            phase: 'failed',
            reason: 'manual',
            ...(current !== currentCompaction && current?.startedAt ? { startedAt: current.startedAt } : {}),
            completedAt: Date.now(),
            message: redactAttachmentPaths(error instanceof Error ? error.message : 'Compaction failed.'),
            willRetry: false,
          };
          compactionStateBySession.set(message.payload.sessionId, compaction);
          publish('session.compaction', compaction, message.payload.sessionId, activeRuntime.cwd);
          touchIdleDisposal(message.payload.sessionId);
        });
        writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'response', requestId: message.requestId, result: { accepted: true } });
        return;
      }
      default:
        throw new SessionDaemonProtocolError('UNKNOWN_COMMAND', 'The daemon command is not supported.');
    }
    } finally {
      if (guard !== undefined) releaseSessionAccess(guard);
    }
  };

  const onConnection = (socket) => {
    let authenticated = false;
    let requestChain = Promise.resolve();
    const decoder = new StringDecoder('utf8');
    let buffer = '';

    const reject = (error) => {
      if (authenticated) {
        writeFrame(socket, {
          protocolVersion: PROTOCOL_VERSION,
          kind: 'error',
          error: { code: error.code ?? 'INVALID_REQUEST' },
        });
      }
      socket.destroy();
    };

    socket.on('data', (chunk) => {
      buffer += decoder.write(chunk);

      while (true) {
        const newline = buffer.indexOf('\n');
        if (newline === -1) {
          if (Buffer.byteLength(buffer) > MAX_FRAME_BYTES) {
            reject(new SessionDaemonProtocolError('FRAME_TOO_LARGE', 'The daemon frame is too large.'));
          }
          break;
        }
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (line.length === 0) continue;
        if (Buffer.byteLength(line) > MAX_FRAME_BYTES) {
          reject(new SessionDaemonProtocolError('FRAME_TOO_LARGE', 'The daemon frame is too large.'));
          return;
        }

        try {
          const message = JSON.parse(line);
          if (!authenticated) {
            if (message.kind !== 'authenticate' || message.credential !== credential) {
              throw new SessionDaemonProtocolError('UNAUTHORIZED', 'The daemon client is not authorized.');
            }
            authenticated = true;
            clients.add(socket);
            writeFrame(socket, { protocolVersion: PROTOCOL_VERSION, kind: 'authenticated' });
            const requestedSessionId = typeof message.sessionId === 'string' && message.sessionId.length > 0 ? message.sessionId : undefined;
            const fromSequence = Number.isSafeInteger(message.fromSequence) && message.fromSequence >= 0 ? message.fromSequence : undefined;
            // Stream-lifetime identity the client's cursor was established
            // under (capability negotiation). A cursor stamped with a
            // different epoch belongs to a retired sequence space: even when
            // this daemon's sequence numerically overtook it, replaying from
            // it would silently skip the head of the new sequence space.
            // Subscribers without the marker cannot prove which sequence
            // space their cursor belongs to. Reject that shape instead of
            // silently treating it as a valid resume.
            const requestedEpoch = typeof message.streamEpoch === 'string' && message.streamEpoch.length > 0 && message.streamEpoch.length <= 128
              ? message.streamEpoch
              : undefined;
            if (fromSequence !== undefined && requestedEpoch === undefined) {
              throw new SessionDaemonProtocolError(
                'DAEMON_PROTOCOL_MISMATCH',
                'A replay cursor requires its stream epoch.',
              );
            }
            const epochMismatch = requestedEpoch !== undefined && requestedEpoch !== streamEpoch;
            // Contiguity is judged on the global retained suffix while delivery
            // stays session-filtered, so a filtered client never replays through
            // a gap left by eviction, an oversized event, an empty ring, or a
            // future cursor: all of those take the snapshot fallback below.
            // Replay additionally requires the epoch marker. The validation
            // above rejects a cursor that cannot be tied to an epoch.
            if (fromSequence !== undefined && requestedEpoch !== undefined && !epochMismatch && replayLog.canReplay(fromSequence, sequence)) {
              for (const cachedLine of replayLog.linesAfter(fromSequence, requestedSessionId)) writeLine(socket, cachedLine);
            } else {
              // A supplied cursor that cannot be replayed is a resync: the
              // snapshot is the client's recovery baseline for a missed replay
              // window, a daemon restart, or a cursor from a retired epoch.
              publishSnapshot(socket, requestedSessionId, { resync: fromSequence !== undefined || epochMismatch === true });
            }
            writeCustomKeyframes(socket, requestedSessionId);
            continue;
          }
          requestChain = requestChain.then(() => handleRequest(socket, message)).catch((error) => reject(error));
        } catch (error) {
          reject(error);
          return;
        }
      }
    });

    socket.on('close', () => clients.delete(socket));
    socket.on('error', () => clients.delete(socket));
  };

  return {
    get endpoint() {
      return endpoint;
    },
    get isStarted() {
      return started;
    },
    async start() {
      if (started) return;
      stopping = false;
      await validatePiSessionJsonlDirectory({ cwd, agentDir });
      runtimeRegistry = createSessionRuntimeRegistry({
        onSessionEvent: ({ cwd: eventCwd, sessionId: eventSessionId }, event) => publishSessionEvent(eventSessionId, event, eventCwd),
      });
      engineRegistry = await createSessionEngineRegistry({
        factories: engines,
        host: {
          publish: (...args) => engineRouter.publish(...args),
          prepareAttachments: (attachments) => prepareAttachmentContent(attachments),
          streamEpoch,
          agentDir,
          dataDir: resolvePiChamberDataDir(),
          logger: (engineId, event, error) => logSessionEngineError(undefined, engineId, event, error),
          createError: (code, message) => new SessionDaemonProtocolError(code, message),
        },
        redact: (value) => redactAttachmentValues(value),
      });

      try {
        if (platform !== 'win32') {
          await mkdir(dirname(endpoint), { recursive: true, mode: 0o700 });
          await chmod(dirname(endpoint), 0o700);
          try {
            await lstat(endpoint);
            throw new SessionDaemonProtocolError('ENDPOINT_IN_USE', 'The daemon endpoint already exists.');
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
          }
        }

        server = createServer(onConnection);
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen({ path: endpoint }, () => {
            server.off('error', reject);
            resolve();
          });
        });
        if (platform !== 'win32') await chmod(endpoint, 0o600);
        started = true;
      } catch (error) {
        messageEntryAliases.clear();
        await engineRegistry?.disposeAll().catch(() => {});
        engineRegistry = undefined;
        await disposeRuntime();
        server = undefined;
        throw error;
      }
    },
    async stop() {
      if (!started) return;
      // Async request and reload completions may still release their guards
      // while teardown awaits sockets/disposal. They must not arm new timers.
      stopping = true;
      clearAllIdleDisposals();
      for (const attempt of loginAttempts.values()) {
        attempt.controller.abort();
        attempt.rejectPrompt?.(new Error('Provider login cancelled.'));
        clearTimeout(attempt.expiry);
      }
      loginAttempts.clear();
      retryStateBySession.clear();
      compactionStateBySession.clear();
      activeRunStartedAt.clear();
      toolStartedAt.clear();
      toolPartialBySession.clear();
      completedToolTimings.clear();
      shutdownRequestedBySession.clear();
      releaseRequestedBySession.clear();
      sendGenerationBySession.clear();
      settledSendGenerationBySession.clear();
      runningToolsBySession.clear();
      runningCommandBySession.clear();
      promptClientBySession.clear();
      pendingUserStartsBySession.clear();
      queueSizesBySession.clear();
      queueShrinkBySession.clear();
      latestUserMessageIds.clear();
      latestAssistantMessageIds.clear();
      for (const client of clients) client.destroy();
      clients.clear();
      messageEntryAliases.clear();
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
      // Teardown must not double-dispose a runtime with an in-flight idle
      // disposal or release its lease twice: stop new timers, wait for the
      // racing disposal, then dispose what remains.
      clearAllIdleDisposals();
      activeSessionRequests.clear();
      const inFlightIdleDisposals = [...disposingSessionPromises.values()];
      if (inFlightIdleDisposals.length > 0) {
        await Promise.allSettled(inFlightIdleDisposals);
      }
      disposingSessionPromises.clear();
      disposingSessionIds.clear();
      pendingRuntimeRecreation = false;
      runtimeRecreationRevision += 1;
      pendingProviderCatalogRevision = 0;
      await disposeRuntime();
      // Retry failed-create cleanups at the existing ownership-release
      // phase: dispose first, release only after success. A failed retry
      // stays pending without releasing ownership. Each entry is removed
      // only when still current so a newer owner's record is never erased.
      for (const pendingFailedCreate of [...pendingFailedCreateCleanups.values()]) {
        await drainPendingFailedCreateCleanup(pendingFailedCreate.sessionId).catch(() => false);
      }
      if (engineRegistry) {
        try {
          await engineRegistry.disposeAll();
        } catch {
          // An engine disposal failure must not prevent remaining teardown.
        }
        engineRegistry = undefined;
      }
      server = undefined;
      started = false;
      if (platform !== 'win32') await rm(endpoint, { force: true });
    },
  };
}

function writeFrame(socket, frame) {
  if (!socket.destroyed) socket.write(`${JSON.stringify(frame)}\n`);
}

function writeLine(socket, line) {
  if (!socket.destroyed) socket.write(line);
}

