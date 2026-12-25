/** Which project and folder a new-session draft opens on. */

import { normalizePath } from '@/lib/pathNormalization';
import { resolveProjectForSessionDirectory } from '@/lib/projectResolution';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { buildAvailableWorktreesByProject, useWorktreeStore } from '@/stores/useWorktreeStore';
import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';
import { GLOBAL_PROJECT_ID, findHomeProject, isGlobalSessionDirectory } from './global-session-directory';

const DRAFT_TARGET_STORAGE_KEY = 'oc.chatInput.lastDraftTarget';

export type DraftTarget = {
  projectId: string | null;
  directory: string | null;
};

// The target names a folder on one server, so it is stored with the runtime it
// was chosen on and read back only there. An entry from another runtime (or one
// written before entries carried a runtime) is ignored: after a switch its path
// would become the new server's working directory, e.g. a Windows home sent to
// a Linux server.
export const readPersistedDraftTarget = (): DraftTarget | null => {
  try {
    const saved = JSON.parse(getDeferredSafeStorage().getItem(DRAFT_TARGET_STORAGE_KEY) ?? 'null') as {
      projectId?: unknown;
      directory?: string;
      runtimeKey?: unknown;
    } | null;
    if (saved?.runtimeKey !== getRuntimeKey()) return null;
    return {
      projectId: typeof saved.projectId === 'string' ? saved.projectId : null,
      directory: normalizePath(saved.directory),
    };
  } catch {
    return null;
  }
};

export const persistDraftTarget = (target: DraftTarget): void => {
  try {
    getDeferredSafeStorage().setItem(
      DRAFT_TARGET_STORAGE_KEY,
      JSON.stringify({ ...target, runtimeKey: getRuntimeKey() }),
    );
  } catch {
    // Only a convenience for the next draft.
  }
};

export const findProjectForDirectory = (directory: string | null) => {
  const { projects } = useProjectsStore.getState();
  return resolveProjectForSessionDirectory(
    projects,
    buildAvailableWorktreesByProject(projects, useWorktreeStore.getState()),
    directory,
    useDirectoryStore.getState().homeDirectory,
  );
};

/** In order: what the caller named, the folder in view, the last draft's target, the active project. */
export const resolveDraftTarget = (requested: {
  selectedProjectId?: string | null;
  directoryOverride?: string | null;
  automatic?: boolean;
} = {}): DraftTarget & {
  /** Select the project like the folder picker would, or the composer moves the draft to the active one. */
  activateProject?: boolean;
} => {
  const { projects, getActiveProject } = useProjectsStore.getState();
  const { currentDirectory, homeDirectory, isHomeReady } = useDirectoryStore.getState();
  // Until the server reports its home, '/' is a placeholder, not a place the
  // user chose. A draft must not adopt it: its directory is fixed once opened,
  // so the terminal and files would stay at '/' after home arrives. Left empty,
  // the draft follows the directory store instead.
  const withoutPlaceholder = (directory: string | null | undefined): string | null => (
    !isHomeReady && directory === '/' ? null : normalizePath(directory)
  );
  // On a browser's first visit home is in view only because no folder was
  // chosen yet. Left empty, that draft follows the project the server's
  // settings name, which may arrive after home does.
  const isFirstDraft = requested.automatic
    && isGlobalSessionDirectory(currentDirectory, homeDirectory)
    && !readPersistedDraftTarget()?.projectId;
  const inView = isFirstDraft ? null : withoutPlaceholder(currentDirectory);
  const directory = normalizePath(requested.directoryOverride);

  // A project registered at home replaces "Don't work in a folder".
  const homeProject = findHomeProject(projects, homeDirectory);
  const atHome = homeProject && {
    projectId: homeProject.id,
    directory: normalizePath(homeProject.path),
    activateProject: true,
  };

  // Home sessions belong to the global target, not to whichever folder the
  // sidebar has active, so a draft opened from one without a target keeps it.
  const inheritsGlobal = requested.selectedProjectId === undefined
    && requested.directoryOverride === undefined
    && isGlobalSessionDirectory(inView, homeDirectory);
  if (inheritsGlobal || requested.selectedProjectId === GLOBAL_PROJECT_ID) {
    return atHome ?? {
      projectId: GLOBAL_PROJECT_ID,
      directory: directory ?? normalizePath(homeDirectory || getDeferredSafeStorage().getItem('homeDirectory') || '~'),
    };
  }

  const project = projects.find(({ id }) => id === requested.selectedProjectId);
  if (project) return { projectId: project.id, directory: directory ?? normalizePath(project.path) };

  const target = directory ?? inView;
  if (target) return { projectId: findProjectForDirectory(target)?.id ?? null, directory: target };

  const saved = readPersistedDraftTarget();
  const savedDirectory = withoutPlaceholder(saved?.directory);
  if (saved?.projectId === GLOBAL_PROJECT_ID) {
    return atHome ?? { projectId: GLOBAL_PROJECT_ID, directory: savedDirectory };
  }
  const fallback = findProjectForDirectory(savedDirectory)
    ?? projects.find(({ id }) => id === saved?.projectId)
    ?? getActiveProject()
    ?? projects[0];
  return { projectId: fallback?.id ?? null, directory: savedDirectory ?? normalizePath(fallback?.path) };
};
