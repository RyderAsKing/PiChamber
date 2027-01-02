// Which Pi sessions this daemon has in memory: starting them, reopening them
// from their file, answering for a folder, and letting go of them with their
// lease and everything kept for them.
import { stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

import { isPathInside } from '../../path-inside.js';
import { redactAttachmentPaths } from './attachments.js';
import { invalidArgument, isId } from './ipc-protocol.js';
import { createSessionRuntimeRegistry } from './runtime-registry.js';
import { trackSessionCompaction } from './session-activity.js';
import { createSessionIdle } from './session-idle.js';
import { validatePiSessionJsonlFile } from './session-jsonl.js';
import { getSessionLivenessRegistry } from './session-liveness.js';

/** Whether Pi never wrote the session. Only a missing file proves it, not one that cannot be read. */
const isFileAbsent = async (file) => (
  isId(file) && stat(file).then(() => false, (error) => error?.code === 'ENOENT'));

/** The file Pi assigned to a session, written or not. */
const sessionFileOf = ({ sessionManager }) => {
  try {
    return sessionManager.getSessionFile();
  } catch {
    return undefined;
  }
};

/**
 * `createRuntime(options, hooks)` starts a Pi runtime, `findStored(sessionId,
 * directory)` locates a session's file, `onSessionEvent(sessionId, event,
 * directory)` gets every Pi event, `settleControls(sessionId)` waits for the
 * commands a draft's controls run, and `forgetDetails({ cwd, sessionId })`
 * drops what other modules keep for a session that is gone.
 */
export const createSessionResidency = ({
  agentDir,
  idleTimeoutMs,
  directories,
  leases,
  activity,
  publish,
  createRuntime,
  createExtensionBindings,
  findStored,
  onSessionEvent,
  settleControls,
  forgetDetails,
  pendingInput,
  userBash,
  customHost,
  extensions,
  toolRenderer,
}) => {
  const registry = createSessionRuntimeRegistry({
    onSessionEvent: ({ cwd, sessionId }, event) => onSessionEvent(sessionId, event, cwd),
    // A fork, or an extension that starts or switches sessions: the runtime
    // now owns another session, and no longer the one it had.
    onSessionReplaced: async (previous, next) => {
      await leases.acquire(next);
      await leases.release(previous);
    },
    // Every runtime session, daemon-compacted or extension-compacted, marks its
    // request through the same instance method before Pi can settle the run.
    onSessionFollowed: ({ sessionId, session }) => trackSessionCompaction(session, sessionId, activity),
  });
  // The runtime of the session in use, and the last such session, which a
  // request that names no session means once its runtime is gone.
  let active;
  let dormant;
  // Sessions being opened: `{ task, starting }`. `starting` is the session
  // while Pi runs its extensions' `session_start`, which may wait on the user
  // before the runtime is registered (#332).
  const openings = new Map();
  /** Runtimes being started to answer for a folder. */
  const starts = new Map();
  // Sessions started for a new-session draft, before its first send. Lists
  // leave them out and their events carry `draft: true`: only the client that
  // drafts uses them, for its composer controls and model.
  const drafts = new Set();
  /** Fresh sessions Pi started for `runtimeFor`, which no client asked for. */
  const implicitSessions = new WeakSet();
  /** Inputs accepted and not settled, by runtime. */
  const inputs = new Map();
  // Sessions whose creation failed and whose runtime could not be disposed.
  // They keep their lease until it is.
  const failedCreates = new Map();
  const liveness = getSessionLivenessRegistry();

  const find = (sessionId) => registry.findBySessionId(sessionId);
  const directoryOf = (sessionId) => find(sessionId)?.cwd ?? openings.get(sessionId)?.starting?.cwd ?? directories.defaultDirectory();

  /** An extension's background work, such as a subagent that will wake the session (session-liveness.js). */
  const hasBackgroundWork = ({ session, cwd }) => liveness.hasActiveProvider(
    { sessionId: session.sessionId, sessionFile: sessionFileOf(session) },
    (name, error) => publish('extension.error', {
      source: 'extension.liveness',
      event: 'isActive',
      message: redactAttachmentPaths(`${name}: ${String(error?.message ?? error ?? 'The session liveness check failed.')}`),
    }, session.sessionId, cwd),
  );
  const isUrgent = (sessionId) => {
    const { releaseRequested, shutdownRequested } = activity.of(sessionId);
    return releaseRequested || shutdownRequested;
  };
  const isHeld = (sessionId) => !drafts.has(sessionId) && !isUrgent(sessionId) && hasBackgroundWork(find(sessionId));

  /** Work that ends by itself: a turn, a compaction, a shell command, an input being accepted. */
  const isWorking = (runtime) => {
    const { sessionId, isStreaming, isCompacting, isBashRunning } = runtime.session;
    return Boolean(isStreaming || isCompacting || isBashRunning || userBash.isActive(sessionId) || inputs.has(runtime));
  };

  const canDispose = (sessionId) => {
    const runtime = find(sessionId);
    if (!runtime) return false;
    // Nobody else sees a draft, so a dialog left open in it would keep it forever.
    if (drafts.has(sessionId)) return true;
    return !isWorking(runtime)
      && !idle.isInUse(sessionId)
      && !activity.of(sessionId).retry
      && !activity.isCompacting(sessionId)
      && !isReloading(runtime)
      // A question stays for a user who comes back later.
      && !pendingInput.hasHostedRequests(sessionId)
      && !customHost.hasOpenSurfaces(sessionId);
  };
  let isReloading = () => false;

  const remember = () => {
    if (active) dormant = { sessionId: active.session.sessionId, sessionFile: sessionFileOf(active.session), cwd: active.cwd };
  };

  /**
   * The session is gone for good, so every client drops it. Call this only
   * once its lease is released: another daemon may create it again.
   */
  const forget = ({ cwd, sessionId }) => {
    if (dormant?.sessionId === sessionId) dormant = undefined;
    activity.forget(sessionId);
    forgetDetails({ cwd, sessionId });
    publish('session.deleted', {}, sessionId, cwd);
    // Clients know from `session.deleted`; no `session.input` on top of it.
    pendingInput.forgetSession(sessionId);
  };

  const unload = async (sessionId) => {
    const runtime = find(sessionId);
    const { cwd } = runtime;
    // Pi writes the file with the first message, so a session that never got
    // one is gone once its runtime is.
    const file = sessionFileOf(runtime.session);
    inputs.delete(runtime);
    try {
      if (drafts.has(sessionId)) {
        extensions.clearExtensionState(sessionId);
        await runtime.session.abort().catch(() => {});
        await settleControls(sessionId);
      }
      if (runtime === active) remember();
      extensions.clearExtensionState(sessionId);
      toolRenderer.clearSession(sessionId);
      activity.of(sessionId).toolCalls.clear();
      await registry.dispose(runtime);
      // Checked while the lease still keeps other daemons from creating it.
      const isGone = await isFileAbsent(file);
      const { released } = await leases.release({ cwd, sessionId });
      activity.unload(sessionId);
      userBash.clearSession(sessionId);
      if (runtime === active) active = undefined;
      if (isGone && released) forget({ cwd, sessionId });
    } catch {
      // It stays resident, with its lease.
      publish('session.error', { code: 'RUNTIME_DISPOSAL_FAILED' }, sessionId, cwd);
    }
    // After its deletion went out marked as a draft's.
    if (!find(sessionId)) drafts.delete(sessionId);
  };

  const idle = createSessionIdle({ timeoutMs: idleTimeoutMs, canDispose, isHeld, isUrgent, dispose: unload });

  /** Start a runtime and register it, under the lease of the session it reopens. */
  const load = async ({ cwd, sessionId, sessionFile }, hooks) => {
    if (sessionId) await leases.acquire({ cwd, sessionId });
    let runtime;
    try {
      directories.refuseSandboxed(cwd);
      runtime = await createRuntime({ cwd, agentDir, ...(sessionFile ? { sessionFile } : {}) }, hooks);
      registry.register(runtime);
      return runtime;
    } catch (error) {
      await Promise.resolve(runtime?.dispose()).catch(() => {});
      if (sessionId && !find(sessionId)) await leases.release({ cwd, sessionId });
      throw error;
    }
  };

  /** The session's runtime, started from its file when it is not in memory. Concurrent calls share one start. */
  const reopen = (sessionId, locate) => {
    const current = openings.get(sessionId);
    if (current) return current.task;
    const opening = {};
    const createBindings = (session) => {
      // Not for a session the runtime moves on to later.
      if (openings.get(sessionId) === opening && session.sessionId === sessionId) {
        opening.starting = { session, cwd: session.sessionManager.getCwd() };
      }
      return createExtensionBindings(session);
    };
    openings.set(sessionId, opening);
    opening.task = (async () => {
      await idle.disposed(sessionId);
      return find(sessionId) ?? await load({ ...await locate(), sessionId }, { createExtensionBindings: createBindings });
    })().finally(() => openings.delete(sessionId));
    return opening.task;
  };

  const activate = (runtime) => {
    active = runtime;
    directories.activate(runtime.cwd);
    remember();
    return runtime;
  };

  const open = async (sessionId, directory) => {
    const runtime = await reopen(sessionId, async () => {
      const stored = await findStored(sessionId, directory);
      return { cwd: stored.directory, sessionFile: stored.path };
    });
    // Selecting a folder records it, also when the session is somewhere else.
    if (directory) await directories.resolveDirectory(directory).catch(() => {});
    // A draft answers its own commands but is never the session in use.
    return drafts.has(sessionId) ? runtime : activate(runtime);
  };

  /** A resident runtime that can answer for a folder. A draft's cannot: its events are only for one client. */
  const residentIn = (directory) => {
    const runtimes = registry.listByDirectory(directory).filter(({ session }) => !drafts.has(session.sessionId));
    return runtimes.includes(active) ? active : runtimes[0];
  };

  const startIn = async (cwd) => {
    // Somebody may have deleted its file since. One that is there and cannot
    // be read is still reported.
    const last = dormant;
    if (last && await isFileAbsent(last.sessionFile) && dormant === last) dormant = undefined;
    const isActiveFolder = !active && cwd === resolve(directories.defaultDirectory());
    let runtime;
    if (dormant && resolve(dormant.cwd) === cwd) {
      const { sessionId, sessionFile } = dormant;
      runtime = await reopen(sessionId, async () => {
        await validatePiSessionJsonlFile(sessionFile);
        return { cwd, sessionFile };
      });
    } else {
      runtime = await load({ cwd });
      implicitSessions.add(runtime.session);
    }
    // A runtime for another folder must not take over from the session in use.
    if (isActiveFolder) return activate(runtime);
    idle.touch(runtime.session.sessionId);
    return runtime;
  };

  return {
    drafts,
    idle,
    find,
    directoryOf,
    open,
    activate,
    forget,
    residentIn,
    hasBackgroundWork: (runtime) => isHeld(runtime.session.sessionId),
    isWorking,
    /** `isReloading(runtime)`: its resources are being loaded again (runtime-refresh.js). */
    watchReloads: (check) => { isReloading = check; },
    get active() { return active; },
    get currentSessionId() { return active?.session.sessionId ?? dormant?.sessionId; },
    /** Every runtime in memory, the one in use first. */
    list: () => [...new Set([active, ...registry.listAll()])].filter(Boolean),
    listIn: (directory) => registry.listByDirectory(directory),
    isImplicit: (session) => implicitSessions.has(session),
    /** Runtimes in memory or starting: a daemon without any can be stopped. */
    get size() { return registry.size + starts.size + [...openings.keys()].filter((id) => !find(id)).length; },
    /** Sessions currently working, opening, waiting on user input, or held by extension background work. */
    countBusy() {
      const opening = [...openings.keys()].filter((id) => !find(id)).length;
      const busyResident = registry.listAll().filter((runtime) => {
        const { sessionId } = runtime.session;
        return drafts.has(sessionId) ? isWorking(runtime) : (!canDispose(sessionId) || isHeld(sessionId));
      }).length;
      return starts.size + opening + busyResident;
    },
    /** The session Pi is starting, while its extensions may be asking something. */
    startingSession: (sessionId) => (find(sessionId) ? undefined : openings.get(sessionId)?.starting),
    opening: (sessionId) => openings.get(sessionId)?.task,

    /**
     * A runtime in this folder, for what belongs to a folder and not to a
     * session (models, resources). It is never one of another folder, whose
     * extensions and skills would be reported for the wrong project.
     */
    async runtimeFor(directory = directories.defaultDirectory()) {
      const cwd = resolve(directory);
      const resident = residentIn(cwd);
      if (resident) return resident;
      if (!starts.has(cwd)) starts.set(cwd, startIn(cwd).finally(() => starts.delete(cwd)));
      return starts.get(cwd);
    },

    /** Take in a new session's runtime, whose lease is held. */
    adopt(runtime) {
      registry.register(runtime);
      idle.touch(runtime.session.sessionId);
    },
    /** Dispose the runtime of a session that could not be created, now or at a later `retryFailedCreate`. */
    async discardFailedCreate(runtime) {
      failedCreates.set(runtime.session.sessionId, { runtime, cwd: runtime.cwd, sessionId: runtime.session.sessionId });
      return this.retryFailedCreate(runtime.session.sessionId);
    },
    /** Whether nothing is left of a failed creation of this session. */
    async retryFailedCreate(sessionId) {
      const failed = failedCreates.get(sessionId);
      if (!failed) return true;
      failed.disposal ??= failed.runtime.dispose().finally(() => { failed.disposal = undefined; });
      try {
        await failed.disposal;
      } catch {
        return false;
      }
      failedCreates.delete(sessionId);
      await leases.release(failed);
      return true;
    },

    beginInput: (runtime) => { inputs.set(runtime, (inputs.get(runtime) ?? 0) + 1); },
    endInput(runtime) {
      const remaining = (inputs.get(runtime) ?? 0) - 1;
      if (remaining > 0) inputs.set(runtime, remaining);
      else inputs.delete(runtime);
    },

    /** An extension asked to end the session, which can go now that it is idle. */
    completeShutdown(sessionId) {
      if (!activity.of(sessionId).shutdownRequested) return false;
      void idle.disposeIfIdle(sessionId);
      return true;
    },

    /** Dispose a runtime whose session is about to be deleted. */
    async disposeForDeletion(runtime) {
      if (runtime.session.isStreaming) await runtime.session.abort();
      extensions.clearExtensionState(runtime.session.sessionId);
      await registry.dispose(runtime);
      if (active === runtime) active = undefined;
    },

    /**
     * Dispose every runtime. With `recreate` they are created again next
     * (runtime-refresh.js), so extension panels stay, marked stale, until
     * their extensions declare them again.
     */
    async disposeAll({ recreate = false } = {}) {
      await idle.settle();
      remember();
      toolRenderer.dispose();
      inputs.clear();
      if (recreate) for (const sessionId of drafts) extensions.clearExtensionPanels(sessionId);
      extensions.clearExtensionState(undefined, recreate ? 'recreate' : undefined);
      pendingInput.clear();
      const leased = registry.listAll().map(({ cwd, session }) => ({ cwd, sessionId: session.sessionId }));
      await registry.disposeAll();
      active = undefined;
      // Announced while still marked, so only the drafting client hears it.
      for (const { sessionId, cwd } of leased) if (drafts.has(sessionId)) publish('session.deleted', {}, sessionId, cwd);
      drafts.clear();
      // A session that was never written cannot be reopened, so the next start
      // makes a fresh one.
      const last = dormant;
      const isGone = last && await isFileAbsent(last.sessionFile);
      const released = await Promise.all(leased.map((lease) => leases.release(lease)));
      if (!isGone) return;
      if (dormant === last) dormant = undefined;
      if (released[leased.findIndex(({ sessionId }) => sessionId === last.sessionId)]?.released) forget(last);
    },

    /**
     * Let go of every session in these folders, which move to another daemon
     * (#247): idle ones now, busy ones once they are idle. The server asks
     * again until nothing is pending.
     */
    async releaseDirectories(requested) {
      if (!Array.isArray(requested) || requested.length === 0 || requested.length > 64
        || requested.some((directory) => typeof directory !== 'string' || !isAbsolute(directory))) {
        throw invalidArgument('The folders to release are invalid.');
      }
      const isReleased = (directory) => requested.some((root) => isPathInside(resolve(root), resolve(directory)));
      const released = [];
      const pending = [];
      for (const { cwd, session: { sessionId } } of registry.listAll()) {
        if (!isReleased(cwd)) continue;
        activity.of(sessionId).releaseRequested = true;
        await idle.disposeIfIdle(sessionId);
        (find(sessionId) || leases.isUnreleased(sessionId) ? pending : released).push({ sessionId, directory: resolve(cwd) });
      }
      const seen = new Set([...released, ...pending].map(({ sessionId }) => sessionId));
      for (const lease of leases.listUnreleased()) {
        if (!isReleased(lease.cwd) || seen.has(lease.sessionId) || find(lease.sessionId)) continue;
        const { skipped } = await leases.retryRelease(lease);
        (skipped || leases.isUnreleased(lease.sessionId) ? pending : released)
          .push({ sessionId: lease.sessionId, directory: resolve(lease.cwd) });
      }
      return { released, pending };
    },

    /** The last chance for runtimes whose failed creation could not be cleaned up. */
    async retryFailedCreates() {
      for (const sessionId of failedCreates.keys()) await this.retryFailedCreate(sessionId);
    },
  };
};
