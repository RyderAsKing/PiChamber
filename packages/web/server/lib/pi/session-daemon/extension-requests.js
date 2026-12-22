// What browsers ask of a session's extensions: the keys and size of a
// `custom()` surface, the composer draft, and what is loaded. Clicks that run
// a command are session input (session-input.js).
import { createHash } from 'node:crypto';

import { isValidCustomInputItems } from '../extension-protocol.js';
import { resolveExtensionName } from './extension-name.js';
import { invalidArgument, isId } from './ipc-protocol.js';
import { browserId } from './session-input.js';

export const createExtensionRequests = ({ directories, residency, extensions, customHost }) => {
  /**
   * A command for one surface. One that is gone answers `accepted: false`, so
   * a late key from another device is no error.
   */
  const onSurface = (run, isValid = () => true) => ({ sessionId, viewport, ...payload }) => {
    const surfaceId = browserId(payload.surfaceId);
    if (!isId(sessionId) || !surfaceId || !isValid(payload)) throw invalidArgument('The extension surface request is invalid.');
    return run({
      ...payload,
      sessionId,
      surfaceId,
      clientId: browserId(payload.clientId),
      viewport: viewport && typeof viewport === 'object' ? viewport : undefined,
    });
  };
  /** One that may name no surface. */
  const onSession = (run) => ({ sessionId, surfaceId, clientId, viewport, claim }) => {
    if (!isId(sessionId)) throw invalidArgument('The extension surface request is invalid.');
    return run({
      sessionId,
      surfaceId: browserId(surfaceId),
      clientId: browserId(clientId),
      viewport: viewport && typeof viewport === 'object' ? viewport : undefined,
      claim: claim === true,
    });
  };

  return {
    commands: {
      'extensions.custom.input': onSurface(customHost.input, ({ items }) => isValidCustomInputItems(items)),
      'extensions.custom.close': onSurface(customHost.close),
      'extensions.custom.focus': onSurface(customHost.focus),
      'extensions.custom.reveal': onSurface(customHost.reveal, ({ revealed }) => typeof revealed === 'boolean'),
      'extensions.custom.viewport': onSession(customHost.reportViewport),
      'extensions.custom.refresh': onSession(customHost.refresh),
    },

    updateDraft({ sessionId, text, revision }) {
      if (!isId(sessionId) || typeof text !== 'string' || !Number.isSafeInteger(revision) || revision < 0) {
        throw invalidArgument('The draft payload is invalid.');
      }
      return extensions.updateExtensionDraft(sessionId, text, revision);
    },

    /** The extensions and commands of a folder. Their files are never named. */
    async list(directory) {
      const { cwd, session } = await residency.runtimeFor(directory && directories.outsideSandbox(await directories.resolveDirectory(directory)));
      return {
        directory: cwd,
        extensions: session.extensionRunner.getExtensionPaths().map((path) => ({
          id: createHash('sha256').update(path).digest('hex').slice(0, 16),
          name: resolveExtensionName(session, path),
        })),
        commands: session.extensionRunner.getRegisteredCommands().map(({ invocationName, description, sourceInfo }) => ({
          name: invocationName,
          ...(description ? { description } : {}),
          source: 'extension',
          ...(sourceInfo?.scope ? { scope: sourceInfo.scope } : {}),
        })),
      };
    },
  };
};
