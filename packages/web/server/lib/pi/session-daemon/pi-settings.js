// Pi's default model, thinking level and project trust, global and per project.
import { hasTrustRequiringProjectResources, SettingsManager } from '@earendil-works/pi-coding-agent';

import { isPiThinkingLevel } from '../thinking-levels.js';
import { createExtensionPaletteResolver, isTerminalColors } from './extension-palette.js';
import { invalidArgument, isId, SessionDaemonProtocolError } from './ipc-protocol.js';

const defaultsOf = ({ defaultProvider, defaultModel, defaultThinkingLevel }) => ({
  ...(defaultProvider ? { defaultProvider } : {}),
  ...(defaultModel ? { defaultModel } : {}),
  ...(defaultThinkingLevel ? { defaultThinking: defaultThinkingLevel } : {}),
});

const requireSettings = ({ scope, defaultModel, defaultThinking, trust }) => {
  if (scope !== 'global' && scope !== 'project') throw invalidArgument('The Pi settings request is invalid.');
  if ([defaultModel, defaultThinking, trust].every((value) => value === undefined)) throw invalidArgument('The Pi settings request is empty.');
  if (defaultModel && !(isId(defaultModel.providerId) && isId(defaultModel.modelId))) throw invalidArgument('The Pi default model is invalid.');
  if (defaultThinking && !isPiThinkingLevel(defaultThinking)) throw invalidArgument('The Pi default thinking level is invalid.');
  if (![undefined, null, true, false].includes(trust)) throw invalidArgument('The project trust decision is invalid.');
};

export const createPiSettings = ({ agentDir, directories, configWrites, refresh, resolvePalette = createExtensionPaletteResolver() }) => {
  const open = (cwd, projectTrusted) => SettingsManager.create(cwd, agentDir, { projectTrusted });

  const read = (directory = directories.defaultDirectory()) => {
    const trust = directories.trustOf(directory);
    const manager = open(directory, trust === true);
    const global = manager.getGlobalSettings();
    return {
      global: { ...defaultsOf(global), ...(global.defaultProjectTrust ? { defaultProjectTrust: global.defaultProjectTrust } : {}) },
      project: {
        trusted: trust === true,
        ...(trust === false ? { denied: true } : {}),
        ...(trust === null && hasTrustRequiringProjectResources(directory) ? { requiresTrust: true } : {}),
        ...(trust ? defaultsOf(manager.getProjectSettings()) : {}),
      },
    };
  };

  /** Save the fields the request holds; null clears one. */
  const save = async (manager, { scope, defaultModel, defaultThinking }) => {
    if (scope === 'global') {
      if (defaultModel !== undefined) manager.setDefaultModelAndProvider(defaultModel?.providerId, defaultModel?.modelId);
      if (defaultThinking !== undefined) manager.setDefaultThinkingLevel(defaultThinking ?? undefined);
    } else {
      const set = (key, value) => manager.updateProjectSettings(key, (settings) => {
        if (value) settings[key] = value;
        else delete settings[key];
      });
      if (defaultModel !== undefined) {
        set('defaultProvider', defaultModel?.providerId);
        set('defaultModel', defaultModel?.modelId);
      }
      if (defaultThinking !== undefined) set('defaultThinkingLevel', defaultThinking);
    }
    await manager.flush();
    if (manager.drainErrors().length > 0) throw new SessionDaemonProtocolError('PI_SETTINGS_INVALID', 'Pi settings could not be written.');
  };

  return {
    read,
    async update(payload) {
      requireSettings(payload);
      const { scope, defaultModel, defaultThinking, trust } = payload;
      const directory = await directories.resolveDirectory(payload.directory);
      const changesDefaults = defaultModel !== undefined || defaultThinking !== undefined;
      await configWrites.withLock(async () => {
        if (trust !== undefined) directories.setTrust(directory, trust);
        const isTrusted = directories.savedTrustOf(directory) === true;
        if (!changesDefaults) return;
        if (scope === 'project' && !isTrusted) throw new SessionDaemonProtocolError('PROJECT_UNTRUSTED', 'The project is not trusted.');
        await save(open(directory, isTrusted), payload);
      });
      const deferred = trust !== undefined && await refresh.recreateResident();
      return { ...read(directory), ...(deferred ? { deferred } : {}) };
    },
    /** The colours of Pi's theme in the browser's terminal palette, for extension surfaces. */
    async readPalette({ terminal }) {
      if (!isTerminalColors(terminal)) throw invalidArgument('The terminal colours are invalid.');
      // Pi's theme is a global setting.
      const settings = open(directories.defaultDirectory(), false);
      // Reported, so the browser does not keep a wrong palette.
      if (settings.drainErrors().length > 0) throw new SessionDaemonProtocolError('PI_SETTINGS_INVALID', 'Pi settings could not be read.');
      return resolvePalette({ themeSetting: settings.getThemeSetting(), terminal });
    },
  };
};
