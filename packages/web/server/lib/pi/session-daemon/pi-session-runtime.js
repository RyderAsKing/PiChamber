// Creates Pi runtimes, and prepares this process for the extensions they load:
// importing this module sets the markers extensions look for.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  SessionManager,
} from '@earendil-works/pi-coding-agent';

import { resolvePiChamberDataDir } from '../../pichamber-data-dir.js';
import { getPiRuntimeExtensionFactories } from './builtin-extensions.js';
import { resolveExtensionMode } from './extension-ui-mode.js';
import { createPichamberApi } from './pichamber-api.js';
import { getSessionLivenessRegistry } from './session-liveness.js';
import { getPiSessionDirectory } from './session-jsonl.js';

// `globalThis.pichamber` is the extension API and the documented way to detect
// PiChamber. `__PICHAMBER__` is what extensions written for 1.0.6 and 1.0.7
// check, and `PICHAMBER` is for the processes they start.
globalThis.__PICHAMBER__ ??= Object.freeze({
  version: 1,
  protocol: 'pichamber-extension-ui',
  // What new sessions get; a session's own `ctx.mode` is authoritative.
  get mode() {
    return resolveExtensionMode({ dataDir: resolvePiChamberDataDir() });
  },
});
globalThis.pichamber ??= createPichamberApi();
process.env.PICHAMBER ||= '1';
getSessionLivenessRegistry();

// Extensions that run the pi CLI as a child process (subagent runners) find it
// through `process.argv[1]`. In the detached daemon that is daemon-process.js,
// which exits 64 with no output, so point it at the installed CLI instead.
// Tests and in-process hosts keep their own argv.
if (process.argv[1]?.endsWith('daemon-process.js')) {
  try {
    // The SDK is ESM-only, so resolve through import.meta rather than require.
    const packageRoot = dirname(dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))));
    const { bin } = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
    const cliEntry = join(packageRoot, typeof bin === 'string' ? bin : bin.pi);
    if (existsSync(cliEntry)) process.argv[1] = cliEntry;
  } catch {}
}

/**
 * Start a Pi runtime. The hooks run for every session it creates, also when a
 * new, resumed or forked session replaces the first: `beforeSession(manager)`
 * tells the daemon a session's id before Pi starts it, and
 * `createExtensionBindings(session)` binds its extensions.
 */
export async function createPiSessionRuntime({ cwd, agentDir = getAgentDir(), sessionFile }, hooks = {}) {
  const { beforeSession, createServices = createAgentSessionServices, pluginExtensionFactories, createExtensionBindings } = hooks;
  const createRuntime = async ({ cwd: runtimeCwd, agentDir: runtimeAgentDir, sessionManager, sessionStartEvent }) => {
    beforeSession?.(sessionManager);
    const services = await createServices({
      cwd: runtimeCwd,
      agentDir: runtimeAgentDir,
      resourceLoaderOptions: {
        // PiChamber plugins load after Pi's built-ins (plugin-host.js).
        extensionFactories: [...(await getPiRuntimeExtensionFactories()), ...(pluginExtensionFactories?.() ?? [])],
      },
    });
    const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent });
    if (createExtensionBindings) await created.session.bindExtensions(createExtensionBindings(created.session));
    return { ...created, services, diagnostics: services.diagnostics };
  };

  const sessionDirectory = getPiSessionDirectory({ cwd, agentDir });
  return createAgentSessionRuntime(createRuntime, {
    cwd,
    agentDir,
    sessionManager: sessionFile
      ? SessionManager.open(sessionFile, sessionDirectory, cwd)
      : SessionManager.create(cwd, sessionDirectory),
  });
}
