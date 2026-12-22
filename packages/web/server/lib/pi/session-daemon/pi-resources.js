// The skills, prompt templates and AGENTS.md files Pi reads for a folder, and
// the edits PiChamber makes to them.
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { isPathInside } from '../../path-inside.js';
import { invalidArgument, SessionDaemonProtocolError } from './ipc-protocol.js';

const MAX_CONTENT_CHARS = 200_000;

// An id says nothing about where the file is: server paths never reach a browser.
const idOf = (kind, filePath) => `${kind}:${createHash('sha256').update(filePath).digest('base64url')}`;

const locationOf = ({ scope, origin } = {}) => {
  if (scope === 'project') return 'project';
  if (origin === 'package') return 'package';
  return scope === 'user' ? 'global' : 'path';
};

const promptsOf = (loader) => loader.getPrompts().prompts.map(({ name, description, content, filePath, sourceInfo }) => ({
  id: idOf('prompt', filePath),
  kind: 'prompt',
  name,
  ...(description ? { description } : {}),
  location: locationOf(sourceInfo),
  content,
  // Not one that comes with a package, an extension, or a path in the settings.
  editable: sourceInfo?.origin === 'top-level' && ['user', 'project'].includes(sourceInfo.scope),
  filePath,
}));

const publicCatalog = (catalog) => Object.fromEntries(Object.entries(catalog)
  .map(([kind, resources]) => [kind, resources.map(({ filePath, ...resource }) => resource)]));

const splitPromptFile = (raw) => {
  const frontmatter = raw.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/)?.[0] ?? '';
  return { frontmatter, body: raw.slice(frontmatter.length) };
};
const withDescription = (frontmatter, description) => {
  if (description === undefined) return frontmatter;
  const line = `description: ${JSON.stringify(description)}`;
  if (!frontmatter) return `---\n${line}\n---\n`;
  const lines = frontmatter.split(/\r?\n/);
  const existing = lines.findIndex((candidate) => /^description\s*:/.test(candidate));
  if (existing >= 0) lines[existing] = line;
  else lines.splice(lines.lastIndexOf('---'), 0, line);
  return lines.join('\n');
};

const isPromptField = {
  name: (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value),
  description: (value) => typeof value === 'string' && value.length <= 4_000,
  content: (value) => typeof value === 'string' && value.length <= MAX_CONTENT_CHARS,
  location: (value) => value === 'global' || value === 'project',
};

const notEditable = (what) => new SessionDaemonProtocolError('RESOURCE_NOT_FOUND', `The requested Pi ${what} is not editable.`);
const isMissing = (error) => error?.code === 'ENOENT';

/** `createServices({ cwd })` loads a folder's resources anew, without a runtime. */
export const createPiResources = ({ agentDir, directories, residency, refresh, configWrites, createServices }) => {
  const readCatalog = async (requestedDirectory) => {
    // A sandboxed project's own resources are its sandbox daemon's to read.
    const directory = directories.outsideSandbox(await directories.resolveDirectory(requestedDirectory));
    await refresh.applyPending();
    const { services: { resourceLoader: loader } } = await residency.runtimeFor(directory);
    const skills = await Promise.all(loader.getSkills().skills.map(async ({ name, description, filePath, sourceInfo }) => {
      const content = await readFile(filePath, 'utf8').catch(() => '');
      return {
        id: idOf('skill', filePath),
        kind: 'skill',
        name,
        ...(description ? { description } : {}),
        location: locationOf(sourceInfo),
        editable: false,
        ...(content ? { content } : {}),
        filePath,
      };
    }));
    const agentsFile = (filePath, location, content) => ({
      id: idOf('agents', filePath), kind: 'agents', name: basename(filePath), location, content, editable: true, filePath,
    });
    const agents = loader.getAgentsFiles().agentsFiles
      .map(({ path, content }) => agentsFile(path, isPathInside(agentDir, path) ? 'global' : 'project', content));
    // Offered also where there is none yet.
    for (const [location, folder] of [['global', agentDir], ['project', directory]]) {
      const path = join(folder, 'AGENTS.md');
      if (!agents.some(({ filePath }) => filePath === path)) agents.push(agentsFile(path, location, ''));
    }
    return { skills, prompts: promptsOf(loader), agents };
  };

  /** Write a file whole; without `replace`, only where there is none yet. */
  const writeFileWhole = (filePath, content, { replace = true } = {}) => configWrites.withLock(async () => {
    const temporary = `${filePath}.${randomUUID()}.tmp`;
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    try {
      await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600 });
      await (replace ? rename : link)(temporary, filePath);
    } catch (error) {
      throw !replace && error?.code === 'EEXIST' ? invalidArgument('The Pi prompt template already exists.') : error;
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  });

  /**
   * Answer a changed prompt with the new catalog. A busy session keeps its old
   * prompts until its turn ends, so the files are read again for the answer.
   */
  const answerPromptChange = async (locations, directory) => {
    const deferred = await refresh.reloadPrompts(directory, { everywhere: locations.includes('global') });
    const catalog = await readCatalog(directory);
    const { resourceLoader } = await createServices({ cwd: directories.outsideSandbox(directory) });
    const prompts = [
      ...catalog.prompts.filter(({ editable }) => !editable),
      ...promptsOf(resourceLoader).filter(({ editable }) => editable),
    ];
    return { ...publicCatalog({ ...catalog, prompts }), ...(deferred ? { deferred } : {}) };
  };

  const promptsFolder = (location, directory) => join(location === 'global' ? agentDir : join(directory, '.pi'), 'prompts');
  const requireTrusted = (payload, directory) => {
    if (!payload.directory) throw invalidArgument('Project prompt templates require an explicit directory.');
    if (directories.savedTrustOf(directory) !== true) throw new SessionDaemonProtocolError('PROJECT_UNTRUSTED', 'The project is not trusted.');
  };
  const findPrompt = async (payload, directory) => {
    const prompt = (await readCatalog(directory)).prompts.find(({ id, editable }) => id === payload.resourceId && editable);
    if (!prompt || !isPathInside(promptsFolder(prompt.location, directory), prompt.filePath)) throw notEditable('prompt template');
    if (prompt.location === 'project') requireTrusted(payload, directory);
    return prompt;
  };

  return {
    list: async ({ directory }) => publicCatalog(await readCatalog(directory)),

    /** Replace the text of a prompt, below its frontmatter, or of an AGENTS.md. */
    update: (payload) => configWrites.inOrder(async () => {
      const { resourceId, content } = payload;
      if (typeof resourceId !== 'string' || !isPromptField.content(content)) throw invalidArgument('The Pi resource update is invalid.');
      const directory = await directories.resolveDirectory(payload.directory);
      const catalog = await readCatalog(directory);
      const resource = [...catalog.prompts, ...catalog.agents].find(({ id, editable }) => id === resourceId && editable);
      if (!resource) throw notEditable('resource');
      if (resource.kind === 'prompt') {
        const previous = await readFile(resource.filePath, 'utf8').catch((error) => (isMissing(error) ? '' : Promise.reject(error)));
        await writeFileWhole(resource.filePath, `${splitPromptFile(previous).frontmatter}${content}`);
        return answerPromptChange([resource.location], directory);
      }
      await writeFileWhole(resource.filePath, content);
      if (!await refresh.recreateAll()) return publicCatalog(await readCatalog(directory));
      const agents = catalog.agents.map((agent) => (agent === resource ? { ...agent, content } : agent));
      return { ...publicCatalog({ ...catalog, agents }), deferred: true };
    }),

    createPrompt: (payload) => configWrites.inOrder(async () => {
      if (Object.entries(isPromptField).some(([field, isValid]) => !isValid(payload[field]))) throw invalidArgument('The Pi prompt template is invalid.');
      const { name, description, content, location } = payload;
      const directory = await directories.resolveDirectory(payload.directory);
      if (location === 'project') requireTrusted(payload, directory);
      await writeFileWhole(join(promptsFolder(location, directory), `${name}.md`), `${withDescription('', description)}${content}`, { replace: false });
      return answerPromptChange([location], directory);
    }),

    updatePrompt: (payload) => configWrites.inOrder(async () => {
      const changes = Object.keys(isPromptField).filter((field) => payload[field] !== undefined);
      if (changes.length === 0 || changes.some((field) => !isPromptField[field](payload[field]))) {
        throw invalidArgument('The Pi prompt template update is invalid.');
      }
      const directory = await directories.resolveDirectory(payload.directory);
      const prompt = await findPrompt(payload, directory);
      const { name = prompt.name, location = prompt.location } = payload;
      if (location === 'project') requireTrusted(payload, directory);
      const previous = await readFile(prompt.filePath, 'utf8').catch((error) => {
        throw isMissing(error) ? notEditable('prompt template') : error;
      });
      const { frontmatter, body } = splitPromptFile(previous);
      const content = `${withDescription(frontmatter, payload.description)}${payload.content ?? body}`;
      if (name === prompt.name && location === prompt.location) {
        await writeFileWhole(prompt.filePath, content);
        return answerPromptChange([location], directory);
      }
      const destination = join(promptsFolder(location, directory), `${name}.md`);
      await writeFileWhole(destination, content, { replace: false });
      try {
        await rm(prompt.filePath);
      } catch (error) {
        await rm(destination, { force: true }).catch(() => {});
        throw error;
      }
      return answerPromptChange([prompt.location, location], directory);
    }),

    deletePrompt: (payload) => configWrites.inOrder(async () => {
      const directory = await directories.resolveDirectory(payload.directory);
      const prompt = await findPrompt(payload, directory);
      await rm(prompt.filePath);
      return answerPromptChange([prompt.location], directory);
    }),
  };
};
