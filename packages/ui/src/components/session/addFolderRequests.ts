import { runtimeFetch } from '@/lib/runtime-fetch';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { withoutEnd } from './addFolderPaths';

/**
 * The Add folder dialog's three ways to finish. Each ends with the folder added
 * and a new session's draft open in it, or throws what the person should read.
 * All are safe to repeat: creating a folder or repository that exists changes
 * nothing, and a clone refuses a destination that exists.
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

const createFolder = (path: string, location: string) =>
  post('/api/fs/mkdir', 'Couldn’t create the folder.', { path }, location);

const addAndOpen = (path: string): void => {
  const project = useProjectsStore.getState().addProject(path);
  if (!project) throw new Error('PiChamber couldn’t add this folder. Check that the path is a folder.');
  useSessionUIStore.getState().openNewSessionDraft({ selectedProjectId: project.id, directoryOverride: project.path });
};

/** With `createIn`, the folder is made first, inside that one. */
export const addFolder = async (path: string, createIn?: string): Promise<void> => {
  if (createIn) await createFolder(path, createIn);
  addAndOpen(path);
};

/** Clones into a new folder inside `location`, named after the repository. */
export const cloneRepository = async (remoteUrl: string, location: string): Promise<void> => {
  const { path } = await post('/api/fs/clone', 'The clone failed.', {
    remoteUrl: remoteUrl.trim(),
    destinationPath: `${withoutEnd(location)}/`,
  }).catch((error: Error) => {
    // Git puts its progress and "fatal:" before the reason; the reason is what helps.
    const reason = error.message.replace(/^Cloning into '[^']*'\.\.\.\s*/, '').replace(/^fatal:\s*/, '');
    throw new Error(reason.charAt(0).toUpperCase() + reason.slice(1));
  });
  if (typeof path !== 'string' || !path) {
    throw new Error('The clone finished, but the server didn’t say where. Add the folder from Folder on this server.');
  }
  addAndOpen(path);
};

export const createProject = async (location: string, name: string, withGit: boolean): Promise<void> => {
  const path = `${withoutEnd(location)}/${name.trim()}`;
  await createFolder(path, location);
  if (withGit) {
    await post('/api/git/init', 'git init failed.', {}, path).catch((error: Error) => {
      throw new Error(`The folder was created, but git init failed: ${error.message}`);
    });
  }
  addAndOpen(path);
};
