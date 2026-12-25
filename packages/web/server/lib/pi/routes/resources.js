import {
  asIs, integer, isOptional, listOf, matching, nonEmptyString, oneOf, pick, pickAll, requireInput, requireShape, string, stringUpTo,
} from '../public-fields.js';
import { projectExtensionList, projectResources } from '../public-projections.js';
import { bodyOf, directoryFrom, isOptionalUpTo, queryDirectory } from './http.js';

const RESOURCE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const isResourceScope = (value) => value === 'global' || value === 'project';

/** The prompt fields a request sets, checked. */
const readPromptFields = ({ name, description, content, location }) => {
  requireInput((name === undefined || matching(RESOURCE_NAME_PATTERN)(name))
    && isOptional('string', description) && isOptional('string', content)
    && (location === undefined || isResourceScope(location)));
  return { name, description, content, location };
};

/** The snippet fields a request sets, checked. */
const readSnippetFields = ({ name, content, description, aliases, scope, directory }) => {
  const isName = (value) => typeof value === 'string' && RESOURCE_NAME_PATTERN.test(value.trim());
  requireInput((name === undefined || isName(name))
    && (content === undefined || stringUpTo(200_000)(content))
    && isOptionalUpTo(4_000, description)
    && (aliases === undefined || (Array.isArray(aliases) && aliases.length <= 10 && aliases.every(isName)))
    && (scope === undefined || isResourceScope(scope))
    && isOptional('string', directory));
  return pick({ name, content, description, aliases, scope, directory }, {
    name: asIs, content: asIs, description: asIs, aliases: asIs, scope: asIs, directory: asIs,
  });
};

const writeSnippetError = (res, error) => {
  const code = string(error?.code) ?? 'SNIPPETS_INVALID';
  res.status({ SNIPPET_NOT_FOUND: 404, SNIPPETS_INVALID: 500 }[code] ?? 400).json({ error: { code } });
};

/** Skills, prompts, instruction files, commands and snippets. */
export const registerResourceRoutes = (route, { mainDaemon, daemonForClientDirectory, snippetsStore }) => {
  route('get', '/resources', async (req) => {
    const directory = queryDirectory(req);
    return projectResources(await (await daemonForClientDirectory(directory)).request('resources.list', { directory }));
  });

  route('get', '/commands', async (req) => {
    const directory = queryDirectory(req);
    const runtime = await daemonForClientDirectory(directory);
    const [resourceList, extensionList] = await Promise.all([
      runtime.request('resources.list', { directory }),
      runtime.request('extensions.list', { directory }),
    ]);
    const resources = projectResources(resourceList);
    const extensions = projectExtensionList(extensionList);
    // Pi's `getCommands()` exposes skills as `skill:name`, prompts
    // as `name`, and extensions under their registered invocation name
    // (including Pi-generated `:suffix` disambiguation). Mirror that
    // executable identity here so `/` autocomplete inserts what Pi executes.
    // Precedence at execution time is extension > skill/prompt expansion,
    // with PiChamber-local system commands intercepting before Pi.
    const command = (source, name, { description, location }) => ({ name, description, source, scope: location });
    return {
      directory: extensions.directory,
      commands: [
        ...extensions.commands,
        ...resources.prompts.map((prompt) => command('prompt', prompt.name, prompt)),
        ...resources.skills.map((skill) => command('skill', `skill:${skill.name}`, skill)),
      ],
    };
  });

  const projectSnippets = (snippets) => {
    requireShape(Array.isArray(snippets));
    return {
      snippets: snippets.map((snippet) => {
        requireShape(Array.isArray(snippet?.aliases) && isOptional('string', snippet.description));
        return {
          ...pickAll(snippet, { id: nonEmptyString, name: nonEmptyString, content: string, scope: oneOf('global', 'project') }),
          ...pick(snippet, { description: nonEmptyString, aliases: listOf(string), createdAt: integer, updatedAt: integer }),
          directory: snippet.scope === 'project' ? string(snippet.directory) : undefined,
        };
      }),
      // Where the server keeps every snippet, so a user can point an agent at it.
      file: nonEmptyString(snippetsStore.file),
    };
  };

  route('get', '/snippets', async (req) => projectSnippets(await snippetsStore.list(directoryFrom(req))), (res) => writeSnippetError(res));

  route('post', '/snippets', async (req, res) => {
    const fields = readSnippetFields(bodyOf(req));
    requireInput(fields.name !== undefined && fields.content !== undefined);
    const snippets = projectSnippets(await snippetsStore.create({ scope: 'global', ...fields }));
    res.status(201);
    return snippets;
  }, writeSnippetError);

  route('put', '/snippets/:snippetId', async (req) => (
    projectSnippets(await snippetsStore.update(req.params.snippetId, readSnippetFields(bodyOf(req)), directoryFrom(req)))
  ), writeSnippetError);

  route('delete', '/snippets/:snippetId', async (req) => (
    projectSnippets(await snippetsStore.remove(req.params.snippetId, directoryFrom(req)))
  ), writeSnippetError);

  // A project's own prompts and instruction files are changed by the daemon
  // that runs the project: for a sandboxed project that is its sandbox
  // daemon, since the main daemon never loads that project. Resources in
  // Pi's agent folder stay with the main daemon; a sandbox cannot write them.
  const changeResource = async (req, command, payload) => {
    const directory = directoryFrom(req);
    const daemon = directory && !(command === 'resources.prompts.create' && payload.location === 'global')
      ? await daemonForClientDirectory(directory)
      : mainDaemon();
    return projectResources(await daemon.request(command, { ...payload, directory }));
  };

  route('put', '/resources/:resourceId', (req) => {
    const content = req.body?.content;
    requireInput(typeof content === 'string');
    return changeResource(req, 'resources.update', { resourceId: req.params.resourceId, content });
  });

  route('post', '/resources/prompts', async (req, res) => {
    const fields = readPromptFields(bodyOf(req));
    requireInput(Object.values(fields).every((value) => value !== undefined));
    const resources = await changeResource(req, 'resources.prompts.create', fields);
    res.status(201);
    return resources;
  });

  route('put', '/resources/prompts/:resourceId', (req) => {
    const fields = readPromptFields(bodyOf(req));
    requireInput(Object.values(fields).some((value) => value !== undefined));
    return changeResource(req, 'resources.prompts.update', { resourceId: req.params.resourceId, ...fields });
  });

  route('delete', '/resources/prompts/:resourceId', (req) => (
    changeResource(req, 'resources.prompts.delete', { resourceId: req.params.resourceId })
  ));
};
