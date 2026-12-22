// The Extensions page: listing, switching, installing, updating and removing
// Pi extensions and packages (extension-config.js), with the locks a change
// needs and the new runtimes that follow it.
import { resolve } from 'node:path';
import { hasTrustRequiringProjectResources } from '@earendil-works/pi-coding-agent';

import { createExtensionConfig } from './extension-config.js';
import { describeRuntimeReplacements } from './extension-replacements.js';
import { createSerialQueue } from './ipc-protocol.js';

export const createExtensionSettings = ({ agentDir, directories, configWrites, residency, refresh, pluginHost }) => {
  const config = createExtensionConfig({ agentDir });
  // npm and git can run for minutes, so they hold neither the shared lock nor
  // the queue of changes. They run one at a time here, and only the settings
  // write afterwards takes both.
  const serializeInstall = createSerialQueue();

  const targetOf = async ({ directory: requested }) => {
    const directory = requested?.trim?.() ? await directories.resolveDirectory(requested) : undefined;
    return {
      cwd: directories.defaultDirectory(),
      directory,
      // As Pi has it: a project with nothing that needs trust counts as trusted.
      trusted: Boolean(directory) && (directories.savedTrustOf(directory) ?? !hasTrustRequiringProjectResources(directory)),
    };
  };

  /**
   * What a runtime in memory left out because another extension took its names.
   * Unknown without one, or while it predates a change; none is started for it.
   */
  const replacementsIn = ({ directory, cwd }) => {
    const runtime = refresh.isPending() ? undefined : residency.residentIn(resolve(directory ?? cwd));
    return runtime && describeRuntimeReplacements({
      session: runtime.session,
      configuredPluginIds: pluginHost.configuredIds(),
      registeredNames: pluginHost.registeredNames(),
    });
  };
  const listFor = async (target) => config.list(target, replacementsIn(target));

  const answerChange = async (target) => {
    const deferred = await refresh.recreateResident();
    return { ...await listFor(target), ...(deferred ? { deferred } : {}) };
  };
  /** Run a settings write under the lock, with the trust of that moment. */
  const change = (payload, write) => configWrites.inOrder(async () => answerChange(await configWrites.withLock(async () => {
    const target = await targetOf(payload);
    await write(target);
    return target;
  })));

  return {
    list: async (payload) => listFor(await targetOf(payload)),
    set: (payload) => change(payload, (target) => config.set(target, payload)),
    remove: (payload) => change(payload, (target) => config.removePackage(target, payload)),
    async install(payload) {
      let answer;
      const { installedId } = await config.installPackage(await targetOf(payload), payload, {
        serializeInstall,
        resolveTarget: () => targetOf(payload),
        withWriteLock: async (write) => { answer = await change(payload, write); },
      });
      return { ...answer, installedId };
    },
    async update(payload) {
      await config.updatePackage(await targetOf(payload), payload, { serializeInstall, resolveTarget: () => targetOf(payload) });
      return configWrites.inOrder(async () => answerChange(await targetOf(payload)));
    },
  };
};
