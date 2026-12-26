import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerFsRoutes } from '../fs/routes.js';
import { resolveGitBinary } from '../git/binary.js';
import { registerGitRoutes } from '../git/routes.js';
import { registerGitHubRoutes } from '../github/index.js';
import { createLspRuntime } from '../lsp/runtime.js';
import { createPreviewProxyRuntime } from '../preview/proxy-runtime.js';
import { createServerBrowserRuntime } from '../server-browser/runtime.js';
import { mergePathValues } from '../server/path-utils.js';
import { createTerminalRuntime } from '../terminal/runtime.js';
import { createSttRuntime } from '../stt/runtime.js';
import { parseSpeechModelsUrl } from '../stt/local/model-catalog.js';
import { findExecutableOnPath, isExecutableFile } from '../tunnels/executable-search.js';

export const normalizeDirectoryPath = (value) => {
  if (typeof value !== 'string') return '';
  return path.resolve(value === '~' ? os.homedir() : value);
};

const buildAugmentedPath = () => mergePathValues(process.env.PATH || '', process.env.Path || '', path.delimiter);

const resolveProjectDirectory = async (req) => {
  const header = typeof req.get === 'function' ? req.get('x-pichamber-directory') : null;
  const query = Array.isArray(req.query?.directory) ? req.query.directory[0] : req.query?.directory;
  const requested = typeof query === 'string' && query.trim() ? query.trim() : (typeof header === 'string' ? header.trim() : '');
  if (!requested) return { directory: process.cwd(), error: null };
  try {
    const resolved = normalizeDirectoryPath(requested);
    const stats = await fs.promises.stat(resolved);
    if (!stats.isDirectory()) return { directory: null, error: 'Specified path is not a directory' };
    return { directory: await fs.promises.realpath(resolved), error: null };
  } catch {
    return { directory: null, error: 'Directory not found' };
  }
};

export const registerWorkspaceIntegrations = ({
  app, server, express, uiAuthController, dataDir, liveRevocation, security, sandboxForDirectory,
}) => {
  registerGitRoutes(app);
  registerGitHubRoutes(app);
  registerFsRoutes(app, {
    normalizeDirectoryPath,
    resolveProjectDirectory,
    buildAugmentedPath,
    resolveGitBinaryForSpawn: resolveGitBinary,
    configRoots: [path.join(os.homedir(), '.config'), path.join(dataDir, 'projects')],
  });
  const terminalRuntime = createTerminalRuntime({
    app,
    server,
    fs,
    path,
    uiAuthController,
    liveRevocation,
    buildAugmentedPath,
    findExecutable: findExecutableOnPath,
    isExecutable: isExecutableFile,
    security,
  });
  // An unusable mirror address is not replaced by the default host: local
  // model downloads fail with the same message, shown in Settings.
  try { parseSpeechModelsUrl(process.env.PICHAMBER_SPEECH_MODELS_URL); }
  catch (error) { console.warn(`[stt] ${error.message} Local speech model downloads fail until it is fixed.`); }
  const sttRuntime = createSttRuntime({
    app,
    server,
    express,
    uiAuthController,
    liveRevocation,
    security,
    modelsDir: path.join(dataDir, 'speech-models'),
    // A mirror serving Hugging Face's /<repo>/resolve/<revision>/<file> paths;
    // downloads are still checked against the pinned sizes and checksums.
    modelsUrl: process.env.PICHAMBER_SPEECH_MODELS_URL || undefined,
    configFile: path.join(dataDir, 'stt', 'config.json'),
  });
  const lspRuntime = createLspRuntime({
    app,
    server,
    express,
    uiAuthController,
    liveRevocation,
    isRequestOriginAllowed: security.isRequestOriginAllowed,
    isCrossSiteRequest: security.isCrossSiteRequest,
    rejectWebSocketUpgrade: security.rejectWebSocketUpgrade,
    sandboxForDirectory,
    dataDir,
    buildAugmentedPath,
  });
  createPreviewProxyRuntime({ app, server, express, uiAuthController, security });
  const serverBrowserRuntime = createServerBrowserRuntime({
    app,
    server,
    express,
    dataDir,
    uiAuthController,
    liveRevocation,
    security,
  });
  return {
    shutdown: async () => {
      await Promise.allSettled([terminalRuntime.shutdown(), sttRuntime.shutdown(), lspRuntime.shutdown(), serverBrowserRuntime.shutdown()]);
    },
  };
};
