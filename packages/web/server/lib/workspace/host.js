import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProxyMiddleware, responseInterceptor } from 'http-proxy-middleware';
import { registerFsRoutes } from '../fs/routes.js';
import { registerGitRoutes } from '../git/routes.js';
import { registerGitHubRoutes } from '../github/index.js';
import { createPreviewProxyRuntime } from '../preview/proxy-runtime.js';
import { createServerBrowserRuntime } from '../server-browser/runtime.js';
import { createRequestSecurityRuntime } from '../security/request-security.js';
import { mergePathValues } from '../server/path-utils.js';
import { createTerminalRuntime } from '../terminal/runtime.js';
import { createSttRuntime } from '../stt/runtime.js';
import { parseSpeechModelsUrl } from '../stt/local/model-catalog.js';
import { getExecutableSearchDirectories } from '../tunnels/executable-search.js';

export const normalizeDirectoryPath = (value) => {
  if (typeof value !== 'string') return '';
  const requested = value.trim();
  return path.resolve(requested === '~' ? os.homedir() : requested);
};

const buildAugmentedPath = () => mergePathValues(process.env.PATH || '', process.env.Path || '', path.delimiter);

const searchPathFor = (name) => {
  for (const directory of getExecutableSearchDirectories()) {
    const candidate = path.join(directory, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return name;
};

const isExecutable = (filePath) => {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return fs.existsSync(filePath);
  }
};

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
  app, server, express, uiAuthController, dataDir, liveRevocation = null,
  security = createRequestSecurityRuntime(),
}) => {
  registerGitRoutes(app);
  registerGitHubRoutes(app);
  registerFsRoutes(app, {
    os,
    path,
    fsPromises: fs.promises,
    spawn,
    crypto,
    normalizeDirectoryPath,
    resolveProjectDirectory,
    buildAugmentedPath,
    resolveGitBinaryForSpawn: () => searchPathFor(process.platform === 'win32' ? 'git.exe' : 'git'),
    configRoots: [path.join(os.homedir(), '.config'), path.join(dataDir, 'projects')],
  });
  const terminalRuntime = createTerminalRuntime({
    app,
    server,
    express,
    fs,
    path,
    uiAuthController,
    liveRevocation,
    buildAugmentedPath,
    searchPathFor,
    isExecutable,
    isRequestOriginAllowed: security.isRequestOriginAllowed,
    isCrossSiteRequest: security.isCrossSiteRequest,
    rejectWebSocketUpgrade: security.rejectWebSocketUpgrade,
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
    isRequestOriginAllowed: security.isRequestOriginAllowed,
    isCrossSiteRequest: security.isCrossSiteRequest,
    rejectWebSocketUpgrade: security.rejectWebSocketUpgrade,
    modelsDir: path.join(dataDir, 'speech-models'),
    // A mirror serving Hugging Face's /<repo>/resolve/<revision>/<file> paths;
    // downloads are still checked against the pinned sizes and checksums.
    modelsUrl: process.env.PICHAMBER_SPEECH_MODELS_URL || undefined,
    configFile: path.join(dataDir, 'stt', 'config.json'),
  });
  createPreviewProxyRuntime({
    crypto,
    URL,
    createProxyMiddleware,
    responseInterceptor,
  }).attach(app, {
    server,
    express,
    uiAuthController,
    isRequestOriginAllowed: security.isRequestOriginAllowed,
    isCrossSiteRequest: security.isCrossSiteRequest,
    rejectWebSocketUpgrade: security.rejectWebSocketUpgrade,
  });
  const serverBrowserRuntime = createServerBrowserRuntime({
    app,
    server,
    express,
    dataDir,
    uiAuthController,
    liveRevocation,
    isRequestOriginAllowed: security.isRequestOriginAllowed,
    isCrossSiteRequest: security.isCrossSiteRequest,
    rejectWebSocketUpgrade: security.rejectWebSocketUpgrade,
  });
  return {
    shutdown: async () => {
      await Promise.allSettled([terminalRuntime.shutdown(), sttRuntime.shutdown(), serverBrowserRuntime.shutdown()]);
    },
  };
};
