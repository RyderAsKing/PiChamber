import { getRegisteredRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import { sanitizeStarterRefs, type DraftStarterRef } from './draftStarters';
import { getFilesystemHomeState } from './fsApi';
import { normalizePath } from './pathNormalization';
import { createProjectIdFromPath } from './projectId';

/**
 * PiChamber's own settings for one project: its Run actions and pinned
 * starters, in `projects/<id from its path>.json` of the server's PiChamber
 * data directory. Reads and writes throw when they fail. A write never follows
 * a failed read: other settings share the file, and would be lost.
 */

export type ProjectRef = { id: string; path: string };

export interface ProjectAction {
  id: string;
  name: string;
  command: string;
  icon: string | null;
  /** Open the first address the command prints, or `openUrl` when set. */
  autoOpenUrl?: boolean;
  openUrl?: string;
}

type ProjectConfig = Record<string, unknown>;

const configPathOf = async (projectPath: string): Promise<string> => {
  const { home, pichamberDataDir } = await getFilesystemHomeState();
  // A server too old to name its data directory keeps it in the usual place.
  const dataDirectory = normalizePath(pichamberDataDir) ?? (home && `${normalizePath(home)}/.config/pichamber`);
  if (!dataDirectory) throw new Error('The server did not answer');
  return `${dataDirectory}/projects/${createProjectIdFromPath(projectPath)}.json`;
};

const parseConfig = (content: string): ProjectConfig | null => {
  if (!content.trim()) return {};
  try {
    const config: unknown = JSON.parse(content);
    return config && typeof config === 'object' && !Array.isArray(config) ? config as ProjectConfig : null;
  } catch {
    return null;
  }
};

const openConfig = async ({ path }: ProjectRef) => {
  const projectPath = normalizePath(path);
  const files = getRegisteredRuntimeAPIs()?.files;
  if (!projectPath || !files) throw new Error('No project open');
  const file = await configPathOf(projectPath);
  // The folder is named so that this never depends on which one is open.
  const { content, revision } = await files.readFile(file, { optional: true, directory: projectPath });
  const config = parseConfig(content);
  if (!config) throw new Error(`${file} is damaged`);
  return {
    config,
    save: (next: ProjectConfig) => files.writeFile(
      file,
      JSON.stringify({ ...next, projectPath }, null, 2),
      revision === undefined ? undefined : { expectedRevision: revision },
    ),
  };
};

let lastWrite: Promise<unknown> = Promise.resolve();

/** Changes one setting from what the file holds now. Changes wait for each other. */
const changeConfig = <T>(project: ProjectRef, key: string, read: (value: unknown) => T, change: (current: T) => T): Promise<T> => {
  const write = lastWrite.catch(() => undefined).then(async () => {
    const { config, save } = await openConfig(project);
    const next = change(read(config[key]));
    await save({ ...config, [key]: next });
    return next;
  });
  lastWrite = write;
  return write;
};

const text = (value: unknown, limit: number): string => (typeof value === 'string' ? value.trim().slice(0, limit) : '');

const readActions = (value: unknown): ProjectAction[] => {
  const actions = new Map<string, ProjectAction>();
  for (const entry of Array.isArray(value) ? value : []) {
    if (!entry || typeof entry !== 'object') continue;
    const id = text(entry.id, 200);
    const name = text(entry.name, 80);
    const command = text(entry.command, 4000);
    const openUrl = text(entry.openUrl, 2000);
    if (!id || !name || !command || actions.has(id)) continue;
    actions.set(id, {
      id,
      name,
      command,
      icon: text(entry.icon, 80) || null,
      ...(entry.autoOpenUrl === true && { autoOpenUrl: true }),
      ...(openUrl && { openUrl }),
    });
  }
  return [...actions.values()];
};

export const getProjectActions = async (project: ProjectRef): Promise<ProjectAction[]> =>
  readActions((await openConfig(project)).config.projectActions);

export const saveProjectActions = (project: ProjectRef, actions: ProjectAction[]): Promise<ProjectAction[]> =>
  changeConfig(project, 'projectActions', readActions, () => readActions(actions));

export const getProjectDraftStarters = async (project: ProjectRef): Promise<DraftStarterRef[]> =>
  sanitizeStarterRefs((await openConfig(project)).config.draftStarters);

export const changeProjectDraftStarters = (
  project: ProjectRef,
  change: (current: DraftStarterRef[]) => DraftStarterRef[],
): Promise<DraftStarterRef[]> => changeConfig(project, 'draftStarters', sanitizeStarterRefs, change);
