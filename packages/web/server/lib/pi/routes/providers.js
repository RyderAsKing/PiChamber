import { isOptional, isRecord, nonEmptyString, requireInput } from '../public-fields.js';
import {
  projectEngines, projectProviderConfig, projectProviderLogin, projectProviders, projectProviderStatus,
} from '../public-projections.js';
import { bodyOf, queryDirectory } from './http.js';

/** Model providers and engines. They live in Pi's own config, so only the main daemon serves them. */
export const registerProviderRoutes = (route, { mainDaemon, piConfigChanged }) => {
  // A project's own extensions can add models, so the answer is for one folder.
  route('get', '/providers', async (req) => (
    projectProviders(await mainDaemon().request('providers.list', { directory: queryDirectory(req) }))
  ));
  route('get', '/engines', async () => projectEngines(await mainDaemon().request('engines.list')));
  route('post', '/providers/refresh', async (req) => (
    projectProviders(await mainDaemon().request('providers.refresh', { directory: nonEmptyString(req.body?.directory) }))
  ));

  /** A provider command that may write Pi's config, answered through `project`. */
  const changeProvider = async (command, payload, project) => {
    const result = project(await mainDaemon().request(command, payload));
    if (result.login === undefined || result.login.state === 'complete') piConfigChanged();
    return result;
  };

  route('get', '/providers/:providerId/config', async (req) => (
    projectProviderConfig(await mainDaemon().request('providers.config.get', { providerId: req.params.providerId }))
  ));

  route('put', '/providers/:providerId/models', async (req) => {
    requireInput(isRecord(req.body));
    return changeProvider('providers.models.set', { ...req.body, providerId: req.params.providerId }, projectProviderConfig);
  });

  route('post', '/providers/:providerId/models', async (req, res) => {
    requireInput(isRecord(req.body));
    const { id, name, reasoning, thinkingLevelMap, input, contextWindow, maxTokens } = req.body;
    requireInput(typeof id === 'string' && isOptional('string', name) && isOptional('boolean', reasoning)
      && (thinkingLevelMap === undefined || isRecord(thinkingLevelMap))
      && (input === undefined || Array.isArray(input))
      && [contextWindow, maxTokens].every((limit) => limit === undefined || Number.isSafeInteger(limit)));
    const added = await changeProvider('providers.models.add', {
      providerId: req.params.providerId,
      model: { id, name, reasoning, thinkingLevelMap, input, contextWindow, maxTokens },
    }, projectProviderConfig);
    res.status(201);
    return added;
  });

  route('get', '/providers/:providerId/status', async (req) => (
    projectProviderStatus(await mainDaemon().request('providers.status', { providerId: req.params.providerId }))
  ));

  route('post', '/providers/:providerId/login', async (req, res) => {
    const { type, apiKey } = bodyOf(req);
    requireInput(['api_key', 'oauth'].includes(type) && isOptional('string', apiKey));
    const login = await changeProvider('providers.login', { providerId: req.params.providerId, type, apiKey }, projectProviderLogin);
    res.status(202);
    return login;
  });

  route('get', '/providers/:providerId/login/:loginId', (req) => {
    const { providerId, loginId } = req.params;
    return changeProvider('providers.login.status', { providerId, loginId }, projectProviderLogin);
  });

  route('post', '/providers/:providerId/login/:loginId/respond', (req) => {
    const { providerId, loginId } = req.params;
    const value = req.body?.value;
    requireInput(typeof value === 'string');
    return changeProvider('providers.login.respond', { providerId, loginId, value }, projectProviderLogin);
  });

  route('post', '/providers/:providerId/logout', (req) => (
    changeProvider('providers.logout', { providerId: req.params.providerId }, projectProviderStatus)
  ));
};
