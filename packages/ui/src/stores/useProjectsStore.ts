import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import type { ProjectEntry } from '@/lib/api/types';
import type { DesktopSettings } from '@/lib/desktop';
import { updateDesktopSettings } from '@/lib/persistence';
import { normalizeDefaultModel, normalizeFolderPath, normalizeIconBackground, readProjectEntries } from '@/lib/projectEntries';
import { createProjectIdFromPath } from '@/lib/projectId';
import { getDeferredSafeStorage } from './utils/safeStorage';
import { useDirectoryStore } from './useDirectoryStore';
import { expandTilde } from '@/lib/directoryPathKey';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeApiBaseUrl } from '@/lib/runtime-switch';
import { errorMessage } from '@/lib/errorMessage';

type IconResult = { ok: boolean; error?: string };

interface ProjectsStore {
  projects: ProjectEntry[];
  activeProjectId: string | null;

  addProject: (path: string) => ProjectEntry | null;
  removeProject: (id: string) => void;
  setActiveProject: (id: string) => void;
  setActiveProjectIdOnly: (id: string) => void;
  updateProjectMeta: (id: string, meta: {
    label?: string;
    icon?: string | null;
    color?: string | null;
    iconBackground?: string | null;
    defaultModel?: string | null;
  }) => void;
  uploadProjectIcon: (id: string, file: File) => Promise<IconResult>;
  removeProjectIcon: (id: string) => Promise<IconResult>;
  reorderProjects: (fromIndex: number, toIndex: number) => void;
  resetForRuntimeSwitch: () => void;
  synchronizeFromSettings: (settings: DesktopSettings) => void;
  getActiveProject: () => ProjectEntry | null;
}

const safeStorage = getDeferredSafeStorage();

const serverAddress = (value: unknown): string => (typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '');

const runtimeStorageKey = (name: 'projects' | 'activeProjectId'): string => {
  const server = serverAddress(getRuntimeApiBaseUrl());
  return server ? `${name}:${encodeURIComponent(server)}` : name;
};

/** The entry without an address in its key belonged to the app's own local server. */
const readCached = (name: 'projects' | 'activeProjectId'): string | null => {
  const localOrigin = typeof window === 'undefined'
    ? ''
    : serverAddress((window as typeof window & { __PICHAMBER_LOCAL_ORIGIN__?: string }).__PICHAMBER_LOCAL_ORIGIN__);
  return safeStorage.getItem(runtimeStorageKey(name))
    || (localOrigin && serverAddress(getRuntimeApiBaseUrl()) === localOrigin ? safeStorage.getItem(name) : null);
};

const normalizeProjectPath = (value: string): string => normalizeFolderPath(
  expandTilde(value, safeStorage.getItem('homeDirectory') || useDirectoryStore.getState().homeDirectory),
);

const deriveProjectLabel = (path: string): string => {
  const name = path.split('/').filter(Boolean).at(-1);
  return name ? name.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) : 'Root';
};

const ICON_MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  svg: 'image/svg+xml',
};

const resolveUploadMime = (file: File): string | undefined => {
  const type = file.type.trim().toLowerCase();
  const isSupported = Object.values(ICON_MIME_BY_EXTENSION).includes(type);
  return isSupported ? type : ICON_MIME_BY_EXTENSION[file.name.toLowerCase().split('.').at(-1) ?? ''];
};

const readFileAsDataUrl = (file: File): Promise<string> => new Promise((resolve, reject) => {
  const reader = new FileReader();
  const fail = () => reject(new Error('Failed to read icon file'));
  reader.onerror = fail;
  reader.onload = () => (typeof reader.result === 'string' && reader.result ? resolve(reader.result) : fail());
  reader.readAsDataURL(file);
});

const readPersistedProjects = (): ProjectEntry[] => {
  try {
    return readProjectEntries(JSON.parse(readCached('projects') || '[]'), normalizeProjectPath);
  } catch {
    return [];
  }
};

const cacheActiveProjectId = (activeProjectId: string | null) => {
  const key = runtimeStorageKey('activeProjectId');
  if (activeProjectId) safeStorage.setItem(key, activeProjectId);
  else safeStorage.removeItem(key);
};

const cacheProjects = (projects: ProjectEntry[], activeProjectId: string | null) => {
  safeStorage.setItem(runtimeStorageKey('projects'), JSON.stringify(projects));
  cacheActiveProjectId(activeProjectId);
};

const persistProjects = (projects: ProjectEntry[], activeProjectId: string | null) => {
  cacheProjects(projects, activeProjectId);
  void updateDesktopSettings({ projects, activeProjectId: activeProjectId ?? undefined });
};

const initialProjects = readPersistedProjects();

/**
 * Whether the open folder is this client's own: picked here, or taken from the
 * server at startup. The document also names the folder last opened by any
 * client, and comes with every save, so it must not move this one again.
 */
let hasOwnFolder = false;

const persistedActiveProjectId = readCached('activeProjectId')?.trim();

const requestIcon = async (
  id: string,
  failure: string,
  request: () => RequestInit | Promise<RequestInit>,
): Promise<IconResult> => {
  try {
    const init = await request();
    const response = await runtimeFetch(`/api/projects/${encodeURIComponent(id)}/icon`, {
      ...init,
      headers: { ...init.headers, Accept: 'application/json' },
    });
    const payload = (await response.json().catch(() => null)) as { error?: string; settings?: DesktopSettings } | null;
    if (!response.ok) return { ok: false, error: payload?.error || failure };
    if (payload?.settings) useProjectsStore.getState().synchronizeFromSettings(payload.settings);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error, failure) };
  }
};

export const useProjectsStore = create<ProjectsStore>()(
  devtools((set, get) => ({
    projects: initialProjects,
    activeProjectId: (initialProjects.find(({ id }) => id === persistedActiveProjectId) ?? initialProjects[0])?.id ?? null,

    addProject: (path) => {
      const normalizedPath = normalizeProjectPath(path);
      if (!normalizedPath) return null;
      const existing = get().projects.find((project) => project.path === normalizedPath);
      if (existing) {
        get().setActiveProject(existing.id);
        return existing;
      }

      const now = Date.now();
      const entry: ProjectEntry = {
        id: createProjectIdFromPath(normalizedPath),
        path: normalizedPath,
        label: deriveProjectLabel(normalizedPath),
        addedAt: now,
        lastOpenedAt: now,
      };
      set({ projects: [...get().projects, entry] });
      get().setActiveProject(entry.id);
      return entry;
    },

    removeProject: (id) => {
      const { activeProjectId, projects } = get();
      const nextProjects = projects.filter((project) => project.id !== id);
      const nextActive = nextProjects.find((project) => project.id === activeProjectId)
        ?? (activeProjectId === id ? nextProjects[0] : undefined);
      set({ projects: nextProjects, activeProjectId: nextActive?.id ?? null });
      persistProjects(nextProjects, nextActive?.id ?? null);

      if (nextActive) useDirectoryStore.getState().setDirectory(nextActive.path);
      else void useDirectoryStore.getState().goHome();
    },

    setActiveProject: (id) => {
      const { projects, activeProjectId } = get();
      const target = projects.find((project) => project.id === id);
      if (target) hasOwnFolder = true;
      if (!target || activeProjectId === id) return;

      const nextProjects = projects.map((project) => (project === target ? { ...project, lastOpenedAt: Date.now() } : project));
      set({ projects: nextProjects, activeProjectId: id });
      persistProjects(nextProjects, id);
      useDirectoryStore.getState().setDirectory(target.path);
    },

    setActiveProjectIdOnly: (id: string) => {
      const { projects, activeProjectId } = get();
      if (!projects.some((project) => project.id === id)) return;
      hasOwnFolder = true;
      if (activeProjectId === id) return;

      // Session/worktree navigation changes only the active pointer. Keeping
      // the project list reference stable prevents every project-wide sidebar,
      // Git, and catalog selector from rebuilding on each switch.
      set({ activeProjectId: id });
      cacheActiveProjectId(id);
      void updateDesktopSettings({ activeProjectId: id });
    },

    updateProjectMeta: (id, { label, icon, color, iconBackground, defaultModel }) => {
      const nextProjects = get().projects.map((project) => {
        if (project.id !== id) return project;
        const updated = { ...project };
        if (label?.trim()) updated.label = label.trim();
        if (icon !== undefined) updated.icon = icon;
        if (color !== undefined) updated.color = color;
        if (iconBackground !== undefined) updated.iconBackground = normalizeIconBackground(iconBackground);
        if (defaultModel !== undefined) {
          updated.defaultModel = normalizeDefaultModel(defaultModel);
          if (!updated.defaultModel) delete updated.defaultModel;
        }
        return updated;
      });
      set({ projects: nextProjects });
      persistProjects(nextProjects, get().activeProjectId);
    },

    uploadProjectIcon: async (id, file) => {
      const mime = resolveUploadMime(file);
      if (!mime) return { ok: false, error: 'Only PNG, JPEG, and SVG are supported' };
      if (file.size <= 0) return { ok: false, error: 'Icon file is empty' };
      if (file.size > 5 * 1024 * 1024) return { ok: false, error: 'Icon exceeds size limit (5 MB)' };

      return requestIcon(id, 'Failed to upload project icon', async () => {
        const dataUrl = (await readFileAsDataUrl(file)).replace(/^data:[^;]+;/i, `data:${mime};`);
        return { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dataUrl }) };
      });
    },

    removeProjectIcon: (id) => requestIcon(id, 'Failed to remove project icon', () => ({ method: 'DELETE' })),

    reorderProjects: (fromIndex, toIndex) => {
      const { projects, activeProjectId } = get();
      const moved = projects[fromIndex];
      if (!moved || !projects[toIndex] || fromIndex === toIndex) return;
      const nextProjects = projects.filter((project) => project !== moved);
      nextProjects.splice(toIndex, 0, moved);
      set({ projects: nextProjects });
      persistProjects(nextProjects, activeProjectId);
    },

    resetForRuntimeSwitch: () => {
      // Project paths are runtime-owned. Do not rehydrate the previous
      // runtime's cache here: a Windows path can be syntactically valid in
      // storage while being unusable by a Linux/WSL daemon. The authenticated
      // settings snapshot for the new runtime is the authority and will
      // repopulate this store.
      hasOwnFolder = false;
      set({ projects: [], activeProjectId: null });
    },

    synchronizeFromSettings: (settings: DesktopSettings) => {
      const incomingProjects = readProjectEntries(settings.projects, normalizeProjectPath);
      const current = get();
      const isStillOwn = (hasOwnFolder || settings.activeProjectId === undefined) && incomingProjects.some((project) => project.id === current.activeProjectId);
      const incomingActive = isStillOwn ? current.activeProjectId : settings.activeProjectId?.trim() || null;
      hasOwnFolder = incomingActive !== null;

      const projectsChanged = JSON.stringify(current.projects) !== JSON.stringify(incomingProjects);
      const activeChanged = current.activeProjectId !== incomingActive;
      if (!projectsChanged && !activeChanged) return;

      set({ projects: incomingProjects, activeProjectId: incomingActive });
      cacheProjects(incomingProjects, incomingActive);

      // Keeping the open folder must not move the current directory back to its root.
      if (incomingActive && !isStillOwn) {
        const activeProject = incomingProjects.find((project) => project.id === incomingActive);
        if (activeProject) useDirectoryStore.getState().setDirectory(activeProject.path);
      }
    },

    getActiveProject: () => get().projects.find((project) => project.id === get().activeProjectId) ?? null,
  }), { name: 'projects-store' })
);

if (typeof window !== 'undefined') {
  window.addEventListener('pichamber:settings-synced', (event: Event) => {
    const detail = (event as CustomEvent<DesktopSettings>).detail;
    if (detail && typeof detail === 'object') {
      useProjectsStore.getState().synchronizeFromSettings(detail);
    }
  });
}
