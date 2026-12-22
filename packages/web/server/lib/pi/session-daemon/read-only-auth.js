import { join } from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';

import { importPiDistModule } from './pi-dist-module.js';

// A sandbox daemon reads auth.json through a symlink in its shadow agent
// folder to the real file, which it may only read. Pi 1.7 locks auth.json at
// its resolved path, even to read it (#11655), so the lock folder would land
// beside the real file, where the sandbox cannot write. Pi then keeps an empty
// credential list and every turn fails with "No API key found". Pi's own
// `ReadOnlyAuthStorage` (what `pi auth --no-refresh` uses) reads without a lock
// and refuses every write, so an OAuth refresh still fails inside the sandbox
// and is redone by the main daemon (see ../sandbox/DOCUMENTATION.md, "OAuth").
export const loadReadOnlyAuthStorage = async () => (await importPiDistModule('core', 'auth-storage.js')).ReadOnlyAuthStorage;

/** The model runtime Pi would build for this agent folder, with credentials read from auth.json without a lock and never written. */
export const createReadOnlyAuthModelRuntime = async ({ agentDir, signal }) => {
  const ReadOnlyAuthStorage = await loadReadOnlyAuthStorage();
  return ModelRuntime.create({
    credentials: new ReadOnlyAuthStorage(join(agentDir, 'auth.json')),
    modelsPath: join(agentDir, 'models.json'),
    signal,
  });
};

/** Wraps a `createAgentSessionServices`-shaped factory to use that runtime. */
export const withReadOnlyAuth = (createServices) => async (options) => createServices({
  ...options,
  modelRuntime: options.modelRuntime ?? await createReadOnlyAuthModelRuntime({
    agentDir: options.agentDir,
    signal: options.modelRuntimeSignal,
  }),
});
