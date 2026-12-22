// Bringing changed Pi configuration into the runtimes in memory. Changed
// prompts are loaded into each affected runtime. Everything else needs new
// runtimes, all of them at once. Both wait until the sessions are idle, and
// callers report a change that still waits as `deferred`.
import { createSerialQueue } from './ipc-protocol.js';

export const createRuntimeRefresh = ({ residency, extensions, publish, onReloaded }) => {
  // Bumped by every change, so one that lands during a recreation gets another.
  let revision = 0;
  let appliedRevision = 0;
  let providersChanged = false;
  let recreation;

  /** Runtimes whose resources changed, and those loading them now. */
  const outdated = new Set();
  const reloads = new Map();
  const oneReloadAtATime = createSerialQueue();

  const isPending = () => appliedRevision < revision;
  // Questions left open do not count: nothing says when they end, so a
  // recreation cancels them, as a daemon restart does.
  const isBusy = (runtime) => residency.isWorking(runtime) || residency.hasBackgroundWork(runtime);
  const canRecreate = () => isPending() && !residency.list().some(isBusy);

  const disposeAll = async (options) => {
    outdated.clear();
    await Promise.allSettled(reloads.values());
    await residency.disposeAll(options);
  };

  const recreate = async () => {
    try {
      while (canRecreate()) {
        const target = revision;
        await disposeAll({ recreate: true });
        // The daemon stopped meanwhile.
        if (!isPending()) return;
        const runtime = await residency.runtimeFor();
        if (providersChanged) {
          providersChanged = target !== revision;
          publish('extension.catalog', { providers: true }, runtime.session.sessionId, runtime.cwd);
        }
        appliedRevision = target;
      }
    } finally {
      // Extensions have had their `session_start` to declare their panels
      // again; one whose session did not come back cannot.
      extensions.removeStaleExtensionPanels((sessionId) => !residency.find(sessionId));
      for (const { session } of residency.list()) extensions.extensionSessionStarted(session.sessionId);
    }
  };

  /** Recreate now if it is due and possible. One that fails stays due, for the next idle moment. */
  const applyPending = async () => {
    if (!canRecreate()) return;
    recreation ??= recreate().finally(() => { recreation = undefined; });
    await recreation.catch(() => {});
  };

  const applyReload = async (runtime) => {
    // A change may have landed after a reload under way had read the files.
    await reloads.get(runtime);
    if (!outdated.has(runtime) || isBusy(runtime)) return;
    residency.idle.cancel(runtime.session.sessionId);
    const reload = reloads.get(runtime) ?? oneReloadAtATime(async () => {
      if (!outdated.has(runtime) || isBusy(runtime)) return;
      outdated.delete(runtime);
      await extensions.reloadSession(runtime.session);
      onReloaded(runtime);
    }).catch(() => {
      outdated.add(runtime);
      publish('extension.error', { source: '<runtime>', event: 'reload', message: 'Pi resources could not be reloaded.' },
        runtime.session.sessionId, runtime.cwd);
    }).finally(() => reloads.delete(runtime));
    reloads.set(runtime, reload);
    await reload;
  };

  residency.watchReloads((runtime) => reloads.has(runtime));

  return {
    isPending,
    applyPending,
    applyReload,
    /** The settings are saved: recreate every runtime. Answers whether that has to wait. */
    async recreateAll({ providers = false } = {}) {
      revision += 1;
      providersChanged ||= providers;
      await applyPending();
      return isPending();
    },
    /** Recreate only what is there: with nothing in memory the next start reads the change anyway. */
    async recreateResident() {
      return residency.list().length > 0 && this.recreateAll();
    },
    /** Load changed prompts, of one folder or of every one. Answers whether some runtime has to wait. */
    async reloadPrompts(directory, { everywhere }) {
      const affected = everywhere ? residency.list() : residency.listIn(directory);
      await Promise.all(affected.map((runtime) => {
        outdated.add(runtime);
        return applyReload(runtime);
      }));
      return affected.some((runtime) => outdated.has(runtime));
    },
    async stop() {
      appliedRevision = revision;
      providersChanged = false;
      await disposeAll();
    },
  };
};
