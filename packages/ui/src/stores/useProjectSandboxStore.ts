import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import { piClient, PiRequestError } from '@/lib/pi/client';
import type {
  PiProjectSandboxSetting,
  PiProjectSandboxState,
  PiSandboxDefaults,
  PiSandboxDefaultsUpdate,
  PiSandboxLauncherStatus,
  PiSandboxProfile,
} from '@/lib/pi/protocol';
import { getRuntimeKey, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { settingUpdate } from '@/components/sections/projects/projectSandboxDraft';

/**
 * The server's last answers about project sandboxes (#242), for Settings and
 * the terminal note. `status` tells "not loaded" and "failed" from an empty
 * list, so a failed read never says that nothing is sandboxed; what was read
 * before stays on screen. Another server starts from nothing.
 */
type ProjectSandboxLoadStatus = 'idle' | 'loading' | 'ready' | 'failed';

interface ProjectSandboxStoreState {
  launchers: PiSandboxLauncherStatus[] | null;
  launchersStatus: ProjectSandboxLoadStatus;
  rechecking: boolean;
  projects: Record<string, PiProjectSandboxState>;
  projectsStatus: ProjectSandboxLoadStatus;
  defaults: PiSandboxDefaults | null;
  defaultsStatus: ProjectSandboxLoadStatus;
  savingDefaults: boolean;
  defaultsError: string | null;
  /** The launcher profile in use; null with `ready` when the server has none. */
  profile: PiSandboxProfile | null;
  profileStatus: ProjectSandboxLoadStatus;
  savingProfile: boolean;
  /** Why the last profile save or reset failed, cleared by the next one. */
  profileErrors: string[];
  /** Projects with a save in flight. */
  saving: Record<string, true>;
  /** Last save error per project, cleared by the next successful save. */
  saveErrors: Record<string, string>;
  loadLaunchers: () => Promise<void>;
  recheck: () => Promise<void>;
  loadProjects: () => Promise<void>;
  saveProject: (projectId: string, setting: PiProjectSandboxSetting) => Promise<boolean>;
  loadDefaults: () => Promise<void>;
  saveDefaults: (defaults: PiSandboxDefaultsUpdate) => Promise<boolean>;
  loadProfile: () => Promise<void>;
  /** Save `content` as the custom profile. */
  saveProfile: (content: string) => Promise<boolean>;
  /** Remove the custom profile. */
  resetProfile: () => Promise<boolean>;
  reset: () => void;
}

const initial = () => ({
  launchers: null,
  launchersStatus: 'idle' as const,
  rechecking: false,
  projects: {},
  projectsStatus: 'idle' as const,
  defaults: null,
  defaultsStatus: 'idle' as const,
  savingDefaults: false,
  defaultsError: null,
  profile: null,
  profileStatus: 'idle' as const,
  savingProfile: false,
  profileErrors: [],
  saving: {},
  saveErrors: {},
});

/** Reads that belong to the previous server, or are older than another of their kind, are dropped. */
let server = 0;
const newest = { launchers: 0, projects: 0, defaults: 0, profile: 0 };
/**
 * Changes when a project or default save starts and when it ends, answered or
 * not. A list read across such a change is read again, and a save that another
 * one crossed reads the list instead of trusting its own answer, since it
 * cannot tell which the server took last.
 */
let saves = 0;

/** Requests are held to the server they started on; a retry after a switch must not reach the other one. */
const runtimeScope = (): { runtimeKey: string } => ({ runtimeKey: getRuntimeKey() });

const codeOf = (error: unknown) => (error instanceof PiRequestError ? error.code : null);

/** Refused by validation or an unknown project: nothing was stored. */
const savedNothing = (error: unknown): boolean =>
  ['INVALID_SANDBOX_SETTING', 'PROJECT_NOT_FOUND'].includes(codeOf(error) ?? '');

const REFUSALS: Record<string, string> = {
  HOSTS: 'The server refused an allowed host. Use host names such as api.example.com, without a scheme, path or port.',
  PORTS: 'The server refused a local port. Use port numbers from 1 to 65535.',
  REFUSED_PORT: 'Ports 80 and 443 cannot be local ports, because they would reach any host. Add the host instead.',
  FOLDERS: 'The server refused an extra folder. Use full paths on the server machine.',
};

const projectErrorText = (error: unknown): string => {
  if (codeOf(error) === 'PROJECT_NOT_FOUND') return 'This project no longer exists on the server.';
  if (codeOf(error) !== 'INVALID_SANDBOX_SETTING') return 'The sandbox setting could not be saved.';
  return REFUSALS[(error as PiRequestError).reason ?? ''] ?? 'The server refused this setting. Check the hosts, ports and folders.';
};

const defaultsErrorText = (error: unknown): string => {
  if (codeOf(error) !== 'INVALID_SANDBOX_SETTING') return 'The sandbox default could not be saved.';
  return (error as PiRequestError).reason === 'MODE'
    ? 'The saved default could not be read. Choose whether projects are sandboxed by default first.'
    : 'The server refused this setting. Check the hosts.';
};

const profileErrorText = (error: unknown): string[] => {
  if (codeOf(error) !== 'INVALID_SANDBOX_PROFILE') return ['The sandbox profile could not be saved.'];
  const { messages } = error as PiRequestError;
  return messages?.length ? messages : ['nono does not accept this profile.'];
};

const byId = (projects: PiProjectSandboxState[]) => Object.fromEntries(projects.map((project) => [project.projectId, project]));

const without = <T,>(record: Record<string, T>, id: string): Record<string, T> => {
  const rest = { ...record };
  delete rest[id];
  return rest;
};

export const useProjectSandboxStore = create<ProjectSandboxStoreState>()(
  devtools(
    (set, get) => {
      const load = async <T,>(
        kind: keyof typeof newest,
        read: () => Promise<T>,
        show: (answer: T) => Partial<ProjectSandboxStoreState>,
      ): Promise<void> => {
        const at = server;
        const request = ++newest[kind];
        const isNewest = () => at === server && request === newest[kind];
        const status = `${kind}Status` as const;
        set({ [status]: 'loading' });
        try {
          let savesBefore: number;
          let answer: T;
          do {
            savesBefore = saves;
            answer = await read();
            if (!isNewest()) return;
          } while (savesBefore !== saves && (kind === 'projects' || kind === 'defaults'));
          set({ ...show(answer), [status]: 'ready' });
        } catch {
          if (isNewest()) set({ [status]: 'failed' });
        }
      };

      const reload = () => Promise.all([get().loadProjects(), get().loadDefaults()]);

      /** Sends one save. Null: another server is in use now. */
      const save = async <T,>(send: () => Promise<T>): Promise<{ answer: T; crossed: boolean } | { error: unknown } | null> => {
        const at = server;
        const started = ++saves;
        const result = await send().then((answer) => ({ answer, crossed: saves !== started }), (error: unknown) => ({ error }));
        if (at !== server) return null;
        saves += 1;
        return result;
      };

      // Any profile read still out is older than the change. A refusal stored
      // nothing; another failure may have, so the profile is read again.
      const changeProfile = async (send: () => Promise<PiSandboxProfile | null>): Promise<boolean> => {
        const at = server;
        newest.profile += 1;
        set({ savingProfile: true });
        try {
          const profile = await send();
          if (at !== server) return false;
          newest.profile += 1;
          set({ profile, profileStatus: 'ready', savingProfile: false, profileErrors: [] });
          // A profile change clears failed starts.
          void get().loadProjects();
          return true;
        } catch (error) {
          if (at !== server) return false;
          set({ savingProfile: false, profileErrors: profileErrorText(error) });
          if (codeOf(error) !== 'INVALID_SANDBOX_PROFILE') await get().loadProfile();
          return false;
        }
      };

      return {
        ...initial(),

        loadLaunchers: () => load('launchers', () => piClient.getSandboxStatus(), ({ launchers }) => ({ launchers })),
        loadProjects: () => load('projects', () => piClient.listProjectSandboxes(runtimeScope()), ({ projects }) => ({ projects: byId(projects) })),
        loadDefaults: () => load('defaults', () => piClient.getSandboxDefaults(runtimeScope()), (defaults) => ({ defaults })),
        loadProfile: () => load('profile', () => piClient.getSandboxProfile(runtimeScope()), (profile) => ({ profile })),

        recheck: async () => {
          const at = server;
          set({ rechecking: true });
          await load('launchers', () => piClient.recheckSandbox(), ({ launchers }) => ({ launchers }));
          if (at !== server) return;
          set({ rechecking: false });
          // A launcher that became available changes every project's availability.
          if (get().launchersStatus === 'ready') await get().loadProjects();
        },

        saveProject: async (projectId, setting) => {
          // Only what changed against the copy this device holds; the server
          // keeps the rest.
          const update = settingUpdate(setting, get().projects[projectId]);
          if (Object.keys(update).length === 0) return true;
          set((state) => ({ saving: { ...state.saving, [projectId]: true } }));
          const result = await save(() => piClient.setProjectSandbox(projectId, update, runtimeScope()));
          if (!result) return false;
          set((state) => ({ saving: without(state.saving, projectId) }));
          if ('error' in result) {
            set((state) => ({ saveErrors: { ...state.saveErrors, [projectId]: projectErrorText(result.error) } }));
            if (!savedNothing(result.error)) await reload();
            return false;
          }
          set((state) => ({
            projects: { ...state.projects, [projectId]: result.answer },
            saveErrors: without(state.saveErrors, projectId),
          }));
          if (result.crossed) await get().loadProjects();
          return true;
        },

        saveDefaults: async (next) => {
          set({ savingDefaults: true });
          const result = await save(() => piClient.setSandboxDefaults(next, runtimeScope()));
          if (!result) return false;
          if ('error' in result) {
            set({ savingDefaults: false, defaultsError: defaultsErrorText(result.error) });
            if (!savedNothing(result.error)) await reload();
            return false;
          }
          set({ savingDefaults: false, defaultsError: null });
          if (result.crossed) {
            await reload();
            return true;
          }
          // Every project that follows the default changed with it.
          const { defaults, projects } = result.answer;
          set({ defaults, defaultsStatus: 'ready', projects: byId(projects), projectsStatus: 'ready' });
          return true;
        },

        saveProfile: (content) => changeProfile(() => piClient.saveSandboxProfile(content, runtimeScope())),
        resetProfile: () => changeProfile(() => piClient.resetSandboxProfile(runtimeScope())),

        reset: () => {
          server += 1;
          set(initial());
        },
      };
    },
    { name: 'project-sandbox-store' },
  ),
);

subscribeRuntimeEndpointChanged(() => useProjectSandboxStore.getState().reset());
