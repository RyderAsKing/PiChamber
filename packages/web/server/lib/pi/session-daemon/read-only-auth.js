import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';

// A sandbox daemon reads auth.json through a symlink in its shadow agent
// folder to the real file, which it may only read. Pi 1.7 locks auth.json at
// its resolved path, even to read it (#11655), so the lock folder would land
// beside the real file, where the sandbox cannot write. Pi then keeps an empty
// credential list and every turn fails with "No API key found". Pi's own
// `ReadOnlyAuthStorage` (what `pi auth --no-refresh` uses) reads without a lock
// and refuses every write, so an OAuth refresh still fails inside the sandbox
// and is redone by the main daemon (see ../sandbox/DOCUMENTATION.md, "OAuth").
// The package does not export it; the Pi pin is exact and sdk-upgrade.test.js
// fails if the module or class moves.
const piAuthStorageUrl = () => {
  const entry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
  return pathToFileURL(join(dirname(entry), 'core', 'auth-storage.js')).href;
};

let readOnlyAuthStorageClass;

export const loadReadOnlyAuthStorage = async () => {
  if (readOnlyAuthStorageClass) return readOnlyAuthStorageClass;
  const { ReadOnlyAuthStorage } = await import(piAuthStorageUrl());
  if (typeof ReadOnlyAuthStorage !== 'function') {
    throw new Error('The pinned Pi SDK has no ReadOnlyAuthStorage.');
  }
  readOnlyAuthStorageClass = ReadOnlyAuthStorage;
  return readOnlyAuthStorageClass;
};

/**
 * The model runtime `createAgentSessionServices` would build for this agent
 * folder, with credentials read from auth.json without a lock and never
 * written. Same models.json and models-store.json as Pi's default.
 */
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
