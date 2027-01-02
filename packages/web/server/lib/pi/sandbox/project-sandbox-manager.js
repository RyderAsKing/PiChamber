import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';

import { isPathInside } from '../../path-inside.js';
import { MAIN_DAEMON_KEY } from '../session-daemon/daemon-pool.js';
import { createLauncherState, sandboxUnavailable } from './launcher-state.js';
import { listWorktreeDirs, planSandboxedProjects, readGitProjectId, readSandboxedProjects } from './project-plans.js';
import { isProtectedFolder } from './project-sandbox.js';
import { readProjectSandbox, readSandboxDefaults } from './project-sandbox-setting.js';
import { createSandboxLaunch } from './sandbox-launch.js';
import { createSandboxedFoldersStore } from './sandboxed-folders.js';
import { createSessionDrains } from './session-drains.js';
import { createSessionLocations } from './session-locations.js';
import { createTrustResets } from './trust-resets.js';
import { createWorktreeIdStore } from './worktree-ids.js';

// Commands a sandboxed project may run on the main daemon while its own
// daemon is stopped or unavailable. Listing reads transcripts on disk and
// runs no Pi code; an archive signal only publishes an event. Everything
// else would start a Pi runtime (extensions, tools) and must run in the
// sandbox or not at all.
const MAIN_DAEMON_READS = new Set(['sessions.list', 'archive.publish']);
// Transcript reads a sandboxed project answers from disk when its sandbox
// cannot start: the main daemon's `sessions.readPersisted` parses the JSONL
// into a read-only detail and starts no Pi runtime, extension, or tool.
const READ_ONLY_FALLBACK = new Set(['sessions.open', 'sessions.messages']);
// Polling and status reads that do not count as using a project: the
// sidebar and pending-input polls must not keep an idle daemon running.
const PASSIVE_COMMANDS = new Set(['sessions.list', 'sessions.pendingInput', 'sessions.sendReceipt']);
const DEFAULT_IDLE_STOP_MS = 10 * 60_000;
const IDLE_CHECK_MS = 60_000;
const DRAIN_POLL_MS = 1_000;
// Pi's own error text when a turn needs an OAuth token refresh it cannot
// write (`refreshStoredOAuthCredential` in pi-ai): the sandbox's auth.json
// is read-only, so the refresh must happen in the main daemon.
const OAUTH_REFRESH_FAILURE = /\b(?:OAuth refresh failed|Credential store modify failed) for \S/;

const daemonUnavailable = (message) => Object.assign(new Error(message), { code: 'DAEMON_UNAVAILABLE' });
const isInAny = (roots, directory) => roots.some((root) => isPathInside(root, directory));

const requestDirectory = (payload) => {
  const value = typeof payload?.directory === 'string' ? payload.directory : payload?.cwd;
  return typeof value === 'string' && isAbsolute(value) ? resolve(value) : null;
};

/** Why a plan (project-plans.js) may not start a sandbox at all, or null. */
const planBlocker = ({ invalid, isIdUnverified, isSessionFolderShared }) => {
  if (invalid) return 'INVALID_SANDBOX_SETTING';
  if (isIdUnverified) return 'SANDBOX_WORKTREE_IDS_UNREADABLE';
  return isSessionFolderShared ? 'SANDBOX_SESSION_FOLDER_SHARED' : null;
};

/**
 * Owns the sandbox daemons of sandboxed projects (#242). For every project
 * whose setting is `nono` it registers one runtime in the daemon pool that
 * owns the project root and its worktree root, so nothing in that project
 * can route to the main daemon. The daemon starts on the first Pi-running
 * command (sandbox-launch.js). When the launcher or the launch fails, every
 * Pi-running command fails with SANDBOX_UNAVAILABLE and the reason; listing
 * still works. A daemon with no resident sessions for `idleStopMs` stops.
 *
 * Whenever a project's sessions change daemons (turned on or off, a changed
 * setting, a stale daemon after a Pi config change, a new worktree), the old
 * daemon drains (session-drains.js).
 */
export const createProjectSandboxManager = ({
  daemonPool,
  uiSettingsStore,
  launcher,
  dataDir,
  // The real Pi agent folder, or an (async) function returning it, so the
  // Pi SDK loads only once a project is sandboxed.
  agentDir,
  getServerPort,
  hasConnectedDevices = () => false,
  // Extra supervisor options (port, version), read at each launch so the
  // bound port is known.
  supervisorOptions = () => ({}),
  // Folders switched from sandboxed to off whose Pi trust must stay "ask"
  // (trust-ask.js); without one nothing is recorded.
  trustAsk,
  idleStopMs = DEFAULT_IDLE_STOP_MS,
  now = Date.now,
  setInterval: startTimer = setInterval,
  clearInterval: stopTimer = clearInterval,
  // What tests replace: `readRoots`, `tmpParent`, `createSupervisor`, `createIntake`.
  ...launchOptions
}) => {
  const log = (message, code) => console.warn(`[pi-sandbox] ${message}`, code ?? '');
  const getMainDaemon = () => daemonPool.main();
  const requireMainDaemon = () => {
    const main = getMainDaemon();
    if (!main) throw daemonUnavailable('The Pi session daemon is unavailable.');
    return main;
  };
  let agentDirValue = null;
  const resolveAgentDir = async () => {
    agentDirValue ??= resolve(typeof agentDir === 'function' ? await agentDir() : agentDir);
    return agentDirValue;
  };

  // projectId -> its entry: `plan` (project-plans.js), the pool `key` and
  // `runtime`, and `launched` while its daemon runs (sandbox-launch.js, plus
  // `unwatch` and `idleSince`).
  const projects = new Map();
  let idleTimer = null;
  let stopped = false;

  const sandboxedFolders = () => [...new Set([...projects.values()].flatMap((entry) => entry.plan.directories))];
  const worktreeIds = createWorktreeIdStore({ dataDir });
  // For main-daemon commands that may start a runtime to answer: the main
  // daemon must not start one in a sandboxed project.
  const folderRecord = createSandboxedFoldersStore({ dataDir });
  const launcherState = createLauncherState(launcher);
  const trustResets = createTrustResets({ trustAsk, getMainDaemon, log });
  const launch = createSandboxLaunch({
    getMainDaemon, sandboxedFolders, launcher, dataDir, resolveAgentDir, getServerPort, hasConnectedDevices, supervisorOptions, log, ...launchOptions,
  });
  const { directoryForSession, isSessionWithin } = createSessionLocations({
    resolveAgentDir,
    projects: () => [...projects.values()].map((entry) => entry.plan),
    drainingProjects: () => drains.projects(),
  });
  const drains = createSessionDrains({ daemonPool, isSessionWithin, pollMs: DRAIN_POLL_MS, now, startTimer, stopTimer, log });

  /** The first pool key of a project from `generation` on that no draining daemon still holds. */
  const takeKey = (entry, generation) => {
    entry.generation = generation;
    entry.key = `sandbox:${entry.projectId}${generation === 0 ? '' : `:${generation}`}`;
    if (drains.hasKey(entry.key)) takeKey(entry, generation + 1);
  };

  const updatePool = (entry) => {
    if (projects.get(entry.projectId) !== entry) return;
    daemonPool.register(entry.key, { runtime: entry.runtime, directories: entry.plan.directories });
  };

  /** Take the running daemon from its entry; the caller stops it. */
  const detach = (entry) => {
    const { launched } = entry;
    entry.launched = null;
    launched?.unwatch?.();
    return launched;
  };

  const stopDaemon = async (entry) => {
    const launched = detach(entry);
    if (!launched) return;
    entry.stopping = launched.stop();
    await entry.stopping;
    entry.stopping = null;
    updatePool(entry);
  };

  /**
   * Hand the running sandbox daemon of `entry` over to a drain, so the
   * entry's next command starts a fresh one. The old daemon keeps its pool
   * key (and so its event stream) but owns no folder; the entry moves to a
   * new key, unless its project is no longer sandboxed (`isSwitch`).
   */
  const retire = async (entry, { isSwitch = false } = {}) => {
    const launched = detach(entry);
    if (!launched) return;
    const { supervisor } = launched;
    const { key } = entry;
    const runtime = {
      isLive: () => true,
      request: (command, payload) => supervisor.request(command, payload),
      subscribe: (options) => supervisor.subscribe(options),
      health: () => supervisor.health(),
    };
    daemonPool.register(key, { runtime, directories: [] });
    if (!isSwitch) {
      takeKey(entry, entry.generation + 1);
      updatePool(entry);
    }
    await drains.start({
      key,
      runtime,
      directories: launched.plan.directories,
      isSwitch,
      sandboxed: true,
      project: entry.plan,
      onDone: async () => {
        await launched.stop();
        // Only while the key still holds this runtime; a later registration
        // under the same key is someone else's.
        daemonPool.unregister(key, runtime);
      },
    });
  };
  const retireAll = async () => {
    for (const entry of [...projects.values()]) await retire(entry);
  };

  // A running daemon whose Pi config files, worktrees or launcher profile
  // changed since it started is replaced: it drains, and the next command
  // starts a new one.
  const replaceStale = async (entry) => {
    const { launched } = entry;
    if (!launched || !await launch.isStale(launched, entry.plan) || entry.launched !== launched) return;
    await retire(entry);
  };

  // A sandboxed turn that failed because Pi could not refresh its OAuth
  // token: the main daemon refreshes, and the changed auth.json replaces
  // this daemon at its next idle edge.
  const watchDaemon = async (entry, launched) => {
    try {
      const unwatch = await launched.supervisor.subscribe({
        onEvent: (frame) => {
          if (frame?.event !== 'session.error' || !OAUTH_REFRESH_FAILURE.test(frame.payload?.message)) return;
          launch.refreshOAuth()
            .then(() => replaceStale(entry))
            .catch((error) => log('OAuth recovery failed', error?.code));
        },
        onError: () => {},
      });
      if (entry.launched === launched) launched.unwatch = unwatch;
      else unwatch?.();
    } catch (error) {
      log('Sandbox daemon event watch unavailable', error?.code);
    }
  };

  const startDaemon = async (entry) => {
    try {
      await launcherState.probe();
      const reason = launcherState.unavailableReason ?? planBlocker(entry.plan);
      if (reason) throw sandboxUnavailable(reason);
      const launched = await launch.start(entry.plan);
      // A setting saved meanwhile must not be answered by a daemon holding
      // the old grants.
      if (stopped || projects.get(entry.projectId) !== entry || launched.plan.settingKey !== entry.plan.settingKey) {
        await launched.stop();
        throw sandboxUnavailable('SANDBOX_SETTING_CHANGED');
      }
      entry.launched = launched;
      entry.failure = null;
      updatePool(entry);
      void watchDaemon(entry, launched);
      return launched.supervisor;
    } catch (error) {
      entry.failure = error.reason;
      throw error;
    }
  };

  const ensureStarted = async (entry) => {
    if (entry.stopping) await entry.stopping;
    if (entry.launched) return entry.launched.supervisor;
    entry.starting ??= startDaemon(entry).finally(() => { entry.starting = null; });
    return entry.starting;
  };

  // A transcript the sandbox cannot open, read from its JSONL by the main
  // daemon. The detail is the project stream's, not main's: anything main
  // could number (epoch, input state) is dropped, and it is marked
  // read-only so clients commit it as history without live state. Sends
  // still go to the sandbox and fail with SANDBOX_UNAVAILABLE.
  const readPersisted = async (payload, readOnlyReason) => {
    const { streamEpoch: _epoch, inputState: _inputState, ...detail } = await requireMainDaemon().request('sessions.readPersisted', payload);
    return { ...detail, readOnly: true, readOnlyReason };
  };

  // The main daemon's answer for a project whose daemon is not running. A
  // list answers for this project's stream, but live state in it is numbered
  // by the main daemon's: drop it. Sessions the main daemon still runs here
  // reach clients through the drain merge, stamped with the main stream.
  const readFromMain = async (command, payload) => {
    const result = await requireMainDaemon().request(command, payload);
    if (command !== 'sessions.list' || !Array.isArray(result?.sessions)) return result;
    const { streamEpoch: _epoch, sessions, ...rest } = result;
    return { ...rest, sessions: sessions.map(({ live: _live, inputState: _inputState, ...row }) => row) };
  };

  // A folder in the project's worktree root that the running daemon has no
  // grant for (a worktree added since it started).
  const isUngrantedWorktree = ({ plan: { worktreeRoot }, launched }, directory) => Boolean(launched && worktreeRoot && directory)
    && directory !== worktreeRoot && isPathInside(worktreeRoot, directory) && !isInAny(launched.inputs.worktrees, directory);

  const createRuntime = (entry) => {
    const requireRunning = () => {
      if (!entry.launched) throw daemonUnavailable('The project sandbox daemon is not running.');
      return entry.launched.supervisor;
    };
    const run = async (command, payload, isActive) => {
      // A new worktree changes the grants: the running daemon drains and
      // a new one with the worktree starts.
      if (isActive && isUngrantedWorktree(entry, requestDirectory(payload))) await retire(entry);
      let supervisor;
      try {
        supervisor = await ensureStarted(entry);
      } catch (error) {
        if (error?.code !== 'SANDBOX_UNAVAILABLE' || !READ_ONLY_FALLBACK.has(command)) throw error;
        return readPersisted(payload, error.reason);
      }
      return supervisor.request(command, payload);
    };
    return {
      // Only a running sandbox daemon is live: pending input and the
      // notification watcher fan out to it, and never start one.
      isLive: () => Boolean(entry.launched),
      async request(command, payload) {
        // A worktree of this project outside its granted folder: lists and
        // transcripts are read by the main daemon, and nothing runs there.
        const directory = requestDirectory(payload);
        const isOutside = Boolean(directory) && isInAny(entry.plan.outsideWorktrees, directory);
        if ((isOutside || !entry.launched) && MAIN_DAEMON_READS.has(command)) return readFromMain(command, payload);
        if (isOutside) {
          if (READ_ONLY_FALLBACK.has(command)) return readPersisted(payload, 'SANDBOX_WORKTREE_OUTSIDE_FOLDER');
          throw sandboxUnavailable('SANDBOX_WORKTREE_OUTSIDE_FOLDER');
        }
        if (PASSIVE_COMMANDS.has(command)) return run(command, payload, false);
        entry.inFlight += 1;
        entry.lastUsedAt = now();
        try {
          return await run(command, payload, true);
        } finally {
          entry.inFlight -= 1;
          entry.lastUsedAt = now();
        }
      },
      subscribe: (options) => requireRunning().subscribe(options),
      health: () => requireRunning().health(),
    };
  };

  // Stop a daemon once it has had no resident sessions and no requests for
  // `idleStopMs`, and replace one whose config went stale.
  const checkIdle = async () => {
    for (const entry of projects.values()) {
      await replaceStale(entry).catch((error) => log('Sandbox staleness check failed', error?.code));
      const { launched } = entry;
      if (!launched || entry.inFlight > 0) continue;
      const health = await launched.supervisor.request('runtime.health').catch(() => null);
      if (!health || entry.launched !== launched || entry.inFlight > 0) continue;
      if (health.residentSessions !== 0) {
        launched.idleSince = null;
        continue;
      }
      launched.idleSince ??= now();
      if (now() - Math.max(launched.idleSince, entry.lastUsedAt ?? 0) >= idleStopMs) await stopDaemon(entry);
    }
    await trustResets.retry();
  };

  /** Take an entry that is no longer in `projects` out of the pool and stop its daemon. */
  const dropEntry = async (entry) => {
    if (entry.starting) await entry.starting.catch(() => {});
    // Only while the key still holds this entry's runtime.
    daemonPool.unregister(entry.key, entry.runtime);
    await stopDaemon(entry);
  };

  /** A project that stops being sandboxed: its daemon drains into the main daemon. */
  const removeEntry = async (entry) => {
    projects.delete(entry.projectId);
    if (entry.starting) await entry.starting.catch(() => {});
    // Sessions the main daemon was still finishing before they moved into
    // this sandbox stay where they are.
    await drains.cancelMain(entry.plan.directories);
    await trustResets.add([entry.plan.projectRoot, ...await listWorktreeDirs(entry.plan.worktreeRoot)]);
    if (entry.launched && !stopped) await retire(entry, { isSwitch: true });
    else await dropEntry(entry);
  };

  /** Add a project to the pool, or bring its entry in line with a new plan. */
  const applyPlan = async (projectId, plan) => {
    const existing = projects.get(projectId);
    const previous = existing?.plan;
    const entry = existing ?? {
      projectId, launched: null, starting: null, stopping: null, failure: null, inFlight: 0, lastUsedAt: null,
    };
    entry.plan = plan;
    if (!existing) {
      entry.runtime = createRuntime(entry);
      takeKey(entry, 0);
      projects.set(projectId, entry);
    }
    if (previous?.settingKey !== plan.settingKey || planBlocker(previous) !== planBlocker(plan)) entry.failure = null;
    updatePool(entry);
    // Sessions the main daemon runs in a newly sandboxed project move into
    // the sandbox.
    const main = getMainDaemon();
    if (!existing && main) await drains.start({ key: MAIN_DAEMON_KEY, runtime: main, directories: plan.directories, isSwitch: true });
    // A changed setting replaces a running daemon. So does another project
    // that now uses a session folder this sandbox is granted, or an owner
    // who withdrew a limit this host has: running turns finish, then the
    // next command fails closed.
    const { launched } = entry;
    if (launched && (launched.plan.settingKey !== plan.settingKey || plan.isSessionFolderShared
      || launcherState.unavailableReason === 'SANDBOX_LIMITS_NOT_ACCEPTED')) await retire(entry);
  };

  // Whether the pool may be out of line with the stored settings: no
  // reconcile has succeeded yet (the server listens before its first one),
  // or the last one failed. Routes refuse Pi-running commands until a
  // reconcile succeeds (`needsReconcile`).
  let reconcileFailed = true;
  // Queued or running: until the last one ends, a plan may be older than the settings.
  let reconcilesPending = 0;
  let reconcileChain = Promise.resolve();

  const reconcileNow = async () => {
    if (stopped) return;
    const settings = await uiSettingsStore.read();
    launcherState.acceptLimits(readSandboxDefaults(settings).defaults.acceptedLimits);
    const sandboxed = readSandboxedProjects(settings);
    for (const entry of [...projects.values()]) {
      if (sandboxed.get(entry.projectId)?.projectRoot !== entry.plan.projectRoot) await removeEntry(entry);
    }
    const plans = await planSandboxedProjects({
      settings,
      sandboxed,
      dataDir,
      worktreeIds,
      knownIdOf: (projectId) => {
        const plan = projects.get(projectId)?.plan;
        return plan && !plan.isIdUnverified ? plan.gitProjectId : null;
      },
      log,
    });
    // Written before anything is registered or drained: a project that left
    // the sandbox is the main daemon's again, and the main daemon must
    // already refuse every folder about to be sandboxed, or a request on
    // its way there could start a runtime the drain below never sees.
    await folderRecord.set([...sandboxedFolders(), ...[...plans.values()].flatMap((plan) => plan.directories)]);
    for (const [projectId, plan] of plans) await applyPlan(projectId, plan);
    // The main daemon reads this before it starts a runtime; a failed write
    // fails the reconcile, so routes stay closed rather than run a sandboxed
    // project on it.
    await folderRecord.set(sandboxedFolders());
    await trustResets.resume();
    if (!idleTimer && !stopped && (projects.size > 0 || trustResets.isPending)) {
      idleTimer = startTimer(() => checkIdle().catch(() => {}), IDLE_CHECK_MS);
      idleTimer?.unref?.();
    }
  };

  /**
   * Bring the pool in line with the stored project settings. Runs one at a
   * time: two passes working from different settings would otherwise undo
   * each other's registrations and leave a sandboxed project unowned.
   */
  const reconcile = () => {
    reconcilesPending += 1;
    const run = reconcileChain.then(async () => {
      try {
        await reconcileNow();
        reconcileFailed = false;
      } catch (error) {
        reconcileFailed = true;
        throw error;
      } finally {
        reconcilesPending -= 1;
      }
    });
    reconcileChain = run.catch(() => {});
    return run;
  };

  // The save already happened; a failed apply is retried before the next
  // Pi-running request (`needsReconcile`) and must not read as a failed save.
  const reconcileAfterSave = () => reconcile().catch((error) => log('Could not apply the saved sandbox settings', error?.code));

  const ownedBySandbox = (directory) => {
    const owner = daemonPool.forDirectory(directory);
    return [...projects.values()].some((entry) => entry.runtime === owner);
  };

  // A project sandboxed before it had any worktree owns no worktree root
  // yet. The first request into a PiChamber worktree nobody owns picks the
  // root up before it is routed.
  const worktreeBase = join(resolve(dataDir), 'worktree');
  const adoptWorktree = async (directory) => {
    if (!directory.startsWith(`${worktreeBase}${sep}`) || ownedBySandbox(directory)) return;
    for (const { plan } of projects.values()) {
      if (plan.gitProjectId || !await readGitProjectId(plan.projectRoot)) continue;
      await reconcile();
      return;
    }
  };

  /**
   * The folder to pick a daemon by for a folder a client named. While any
   * project is sandboxed it is spelled the way the daemon will read it
   * (trimmed, `~` as the home folder), and a spelling that reaches a
   * sandboxed project through a symlink routes to that project. Anything
   * that is not an absolute path is refused, since the pool would hand it
   * to the main daemon.
   */
  const routeDirectory = async (value) => {
    if (typeof value !== 'string' || value.length === 0 || projects.size === 0) return value;
    const trimmed = value.trim();
    const named = trimmed === '~' ? homedir() : trimmed;
    if (!isAbsolute(named)) throw Object.assign(new Error('The directory path must be absolute.'), { code: 'INVALID_ARGUMENT' });
    const directory = resolve(named);
    const real = await realpath(directory).catch(() => directory);
    for (const spelling of new Set([directory, real])) {
      await adoptWorktree(spelling);
      if (ownedBySandbox(spelling)) return spelling;
    }
    return directory;
  };

  /**
   * The extra folders of the sandboxed project that owns `directory`, by
   * real path, for the Files panel. None when the project is not sandboxed,
   * its setting is unreadable, or the stored settings are not applied yet. A
   * folder a sandbox would refuse, or one that is not there, is left out.
   */
  const extraFoldersFor = async (directory) => {
    if (reconcileFailed || reconcilesPending > 0 || typeof directory !== 'string' || !isAbsolute(directory)) return [];
    const owner = daemonPool.forDirectory(directory);
    const plan = [...projects.values()].find((entry) => entry.runtime === owner)?.plan;
    if (!plan || plan.invalid || plan.setting.extraFolders.length === 0) return [];
    const protectedDirs = { dataDir, agentDir: await resolveAgentDir() };
    const folders = await Promise.all(plan.setting.extraFolders.map(async ({ path, access }) => {
      const real = await realpath(path).catch(() => null);
      return real && ![path, real].some((folder) => isProtectedFolder(folder, protectedDirs)) ? [{ path: real, access }] : [];
    }));
    return folders.flat();
  };

  const availabilityOf = (entry) => {
    if (!entry) return { state: 'off' };
    const reason = planBlocker(entry.plan) ?? launcherState.unavailableReason
      // A start refused for limits says nothing once they are accepted.
      ?? (entry.failure === 'SANDBOX_LIMITS_NOT_ACCEPTED' ? null : entry.failure);
    return reason ? { state: 'unavailable', reason } : { state: 'available' };
  };

  const listProjects = async () => {
    const settings = await uiSettingsStore.read();
    if (projects.size > 0) await launcherState.probe();
    const stored = (Array.isArray(settings.projects) ? settings.projects : []).filter((project) => typeof project?.id === 'string');
    return stored.map((project) => {
      const { setting, invalid } = readProjectSandbox(project);
      const entry = projects.get(project.id);
      return {
        projectId: project.id,
        mode: entry ? 'nono' : 'off',
        launcher: entry ? launcher.id : null,
        availability: availabilityOf(entry),
        // The project's own choice: `default` follows the host default.
        choice: invalid ? 'nono' : (setting?.mode ?? 'default'),
        allowHosts: setting?.allowHosts ?? [],
        allowLocalPorts: setting?.allowLocalPorts ?? [],
        extraFolders: setting?.extraFolders ?? [],
      };
    });
  };

  /** Forget failed starts, so the next command of each project tries again. */
  const forgetFailures = () => {
    for (const entry of projects.values()) entry.failure = null;
  };

  /**
   * The launcher profile in use on this host, for the owner: where the
   * built-in and custom files are, which one launches use, and its text.
   * Null when the launcher has no profile here (unsupported platform).
   */
  const sandboxProfile = async () => {
    const profile = await launcher.profile();
    if (!profile) return null;
    const { custom, path, builtInPath, customPath, content, unreadable } = profile;
    return { launcher: launcher.id, custom, path, builtInPath, customPath, content, ...(unreadable ? { unreadable: true } : {}) };
  };
  // Running sandbox daemons drain and the next command starts one under the
  // new profile. A start that failed on the old one says nothing about it.
  const profileChanged = async () => {
    await retireAll();
    forgetFailures();
    return sandboxProfile();
  };

  return {
    /** Launcher state for the public status route (no paths, no raw output). */
    launcherStatus: async ({ recheck = false } = {}) => {
      const { available, version, limits = [], code } = await launcherState.probe({ recheck });
      if (recheck) forgetFailures();
      return [{
        id: launcher.id,
        available,
        ...(version ? { version } : {}),
        // What this host cannot enforce, and whether the owner accepted it.
        ...(limits.length > 0 ? { limits: [...limits], limitsAccepted: launcherState.unavailableReason === null } : {}),
        ...(available ? {} : { reason: code }),
      }];
    },
    listProjects,
    /** Save one project's setting, apply it, and return its public state. */
    setProjectSandbox: async (projectId, patch) => {
      await uiSettingsStore.setProjectSandbox(projectId, patch);
      await reconcileAfterSave();
      return (await listProjects()).find((project) => project.projectId === projectId);
    },
    /** The host's sandbox default. */
    sandboxDefaults: async () => {
      const { defaults, invalid } = readSandboxDefaults(await uiSettingsStore.read());
      return { ...defaults, ...(invalid ? { invalid: true } : {}) };
    },
    /** Save the host's sandbox default (`mode`, `allowHosts`,
     *  `acceptedLimits`, or several; a field left out keeps its stored
     *  value), apply it to every project it reaches, and return it. */
    setSandboxDefaults: async (patch) => {
      const { defaults } = readSandboxDefaults(await uiSettingsStore.setSandboxDefaults(patch));
      await reconcileAfterSave();
      return defaults;
    },
    sandboxProfile,
    /** Save the owner's custom profile and replace running sandbox daemons. */
    setSandboxProfile: async (content) => {
      await launcher.saveProfile(content);
      return profileChanged();
    },
    /** Remove the custom profile and replace running sandbox daemons. */
    resetSandboxProfile: async () => {
      await launcher.resetProfile();
      return profileChanged();
    },
    reconcile,
    /** Whether the last reconcile failed, so the pool cannot be trusted to
     *  own every sandboxed project. */
    needsReconcile: () => reconcileFailed,
    routeDirectory,
    extraFoldersFor,
    /** Whether any project is sandboxed (directory-less session commands
     *  then route by the transcript's folder). */
    hasSandboxedProjects: () => projects.size > 0,
    /** The launcher a directory's sessions run under, or null. */
    sandboxFor: (directory) => (ownedBySandbox(directory) ? { launcher: launcher.id } : null),
    /**
     * Where a session runs right now, for its public row: `sandboxed` when
     * a sandbox daemon runs it, and `pendingSwitch: { to }` while it waits
     * in the old daemon to switch mode after its turn.
     */
    sessionState: (sessionId, directory) => {
      const willBeSandboxed = ownedBySandbox(directory);
      const held = drains.holding(sessionId);
      if (!held) return { sandboxed: willBeSandboxed };
      // The switch is to wherever the folder's sessions run now: a project
      // turned off and on again while a turn runs is no switch at all.
      const isSwitch = held.isSwitch && willBeSandboxed !== held.sandboxed;
      return { sandboxed: held.sandboxed, ...(isSwitch ? { pendingSwitch: { to: willBeSandboxed ? 'nono' : 'off' } } : {}) };
    },
    /**
     * Whether the daemon registered as `key` may report on a session: the
     * session must belong to a folder that daemon owns or is draining. The
     * event stream asks before it passes a project daemon's frames on.
     */
    sessionOnDaemon: (key, sessionId, directory) => {
      const owner = [...projects.values()].find((entry) => entry.key === key);
      return isSessionWithin([...(owner?.plan.directories ?? []), ...drains.directoriesOf(key)], sessionId, directory);
    },
    drainingSession: drains.holding,
    sendEpochFor: drains.sendEpochFor,
    /**
     * PiChamber wrote Pi config (models, settings, credentials, trust):
     * running sandbox daemons drain and are replaced.
     */
    configChanged: retireAll,
    directoryForSession,
    checkIdle,
    stop: async () => {
      stopped = true;
      if (idleTimer) stopTimer(idleTimer);
      const entries = [...projects.values()];
      projects.clear();
      await Promise.allSettled(entries.map(dropEntry));
      await drains.stop();
    },
  };
};
