import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { asFolder, folderOf, parentOf } from './addFolderPaths';

/**
 * The Add folder dialog's three ways to finish. Each ends with the folder added
 * and a new session's draft open in it, or throws what the person should read.
 * All are safe to repeat: creating a folder or repository that exists changes
 * nothing, and a clone refuses a destination that exists. None carries on after
 * a switch to another server, which would add a folder that is not there; the
 * same server on a new connection is fine.
 */
const post = async (path: string, failure: string, body: unknown, directory?: string): Promise<Record<string, unknown>> => {
  const response = await runtimeFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    query: directory ? { directory } : undefined,
    body: JSON.stringify(body),
  });
  const answer = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (response.ok) return answer ?? {};
  throw new Error(typeof answer?.error === 'string' && answer.error.trim() ? answer.error.trim() : failure);
};

const requireServer = (server: string, message = 'You switched servers before this finished. Try again.'): void => {
  if (getRuntimeKey() !== server) throw new Error(message);
};

/**
 * What the server says of a folder that cannot hold the new one while one above
 * it may: it does not exist yet, or it is a link that leads somewhere else.
 */
const TRY_ABOVE = new Set(['Directory not found', 'Path is outside of active workspace']);

/** Makes a folder and any missing one above it. The server only creates inside a folder that exists. */
const createFolder = async (path: string, server: string): Promise<void> => {
  for (let inside = folderOf(path); ;) {
    const failure = await post('/api/fs/mkdir', 'Couldn’t create the folder.', { path }, inside).then(() => null, (error: Error) => error);
    requireServer(server);
    if (!failure) return;
    const above = TRY_ABOVE.has(failure.message) ? parentOf(inside) : null;
    if (!above) throw failure;
    inside = above;
  }
};

const addAndOpen = (path: string): void => {
  const project = useProjectsStore.getState().addProject(path);
  if (!project) throw new Error('PiChamber couldn’t add this folder. Check that the path is a folder.');
  useSessionUIStore.getState().openNewSessionDraft({ selectedProjectId: project.id, directoryOverride: project.path });
};

export const addFolder = async (path: string, options: { create: boolean }): Promise<void> => {
  if (options.create) await createFolder(path, getRuntimeKey());
  addAndOpen(path);
};

/** Clones into a new folder inside `location`, named after the repository. */
export const cloneRepository = async (remoteUrl: string, location: string): Promise<void> => {
  const server = getRuntimeKey();
  const { path } = await post('/api/fs/clone', 'The clone failed.', {
    remoteUrl: remoteUrl.trim(),
    destinationPath: asFolder(location),
  }).catch((error: Error) => {
    // Git puts its progress and "fatal:" before the reason; the reason is what helps.
    const reason = error.message.replace(/^Cloning into '[^']*'\.\.\.\s*/, '').replace(/^fatal:\s*/, '');
    throw new Error(reason.charAt(0).toUpperCase() + reason.slice(1));
  });
  if (typeof path !== 'string' || !path) {
    throw new Error('The clone finished, but the server didn’t say where. Add the folder from Folder on this server.');
  }
  requireServer(server, `The clone finished on the server you switched from, in ${path}. Add the folder there.`);
  addAndOpen(path);
};

/** Creates `location/name`, and `location` when it is missing. */
export const createProject = async (location: string, name: string, withGit: boolean): Promise<void> => {
  const server = getRuntimeKey();
  const path = `${asFolder(location)}${name.trim()}`;
  await createFolder(path, server);
  if (withGit) {
    await post('/api/git/init', 'git init failed.', {}, path).catch((error: Error) => {
      throw new Error(`The folder was created, but git init failed: ${error.message}`);
    });
    requireServer(server);
  }
  addAndOpen(path);
};
