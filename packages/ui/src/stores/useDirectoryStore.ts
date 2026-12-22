import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import { piClient } from '@/lib/pi/client';
import { getFilesystemHome } from '@/lib/fsApi';
import { getDesktopHomeDirectory, isDesktopLocalOriginActive, isDesktopShell } from '@/lib/desktop';
import { subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { updateDesktopSettings } from '@/lib/persistence';
import { useFileSearchStore } from '@/stores/useFileSearchStore';
import { streamDebugEnabled } from '@/stores/utils/streamDebug';
import { getDeferredSafeStorage } from './utils/safeStorage';

interface DirectoryStore {

  currentDirectory: string;
  directoryHistory: string[];
  historyIndex: number;
  homeDirectory: string;
  hasPersistedDirectory: boolean;
  isHomeReady: boolean;
  isSwitchingDirectory: boolean;

  setDirectory: (path: string, options?: { showOverlay?: boolean }) => void;
  goBack: () => void;
  goForward: () => void;
  goToParent: () => void;
  goHome: () => Promise<void>;
  resetForRuntimeSwitch: () => void;
  discardUnconfirmedBootDirectory: () => string | null;
  confirmBootDirectory: () => void;
  synchronizeHomeDirectory: (path: string, options?: { authoritative?: boolean }) => void;
}

let cachedHomeDirectory: string | null = null;
let homeResolveGeneration = 0;
const safeStorage = getDeferredSafeStorage();
const persistedLastDirectory = safeStorage.getItem('lastDirectory');
const initialHasPersistedDirectory =
  typeof persistedLastDirectory === 'string' && persistedLastDirectory.length > 0;


const invalidateFileSearchCache = (scope?: string | null) => {
  try {
    useFileSearchStore.getState().invalidateDirectory(scope);
  } catch (error) {
    console.warn('Failed to invalidate file search cache:', error);
  }
};

const normalizeDirectoryPath = (value: string): string => {
  const trimmed = value.trim();
  if (!trimmed) {
    return trimmed;
  }
  const normalized = trimmed
    .replace(/\\/g, '/')
    .replace(/^([a-z]):/, (_, letter: string) => letter.toUpperCase() + ':');
  if (normalized.length > 1) {
    return normalized.replace(/\/+$/, '');
  }
  return normalized;
};

const resolveTildePath = (path: string, homeDir?: string | null): string => {
  const trimmed = path.trim();
  if (!trimmed.startsWith('~')) {
    return trimmed;
  }
  if (trimmed === '~') {
    return homeDir || trimmed;
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return homeDir ? `${homeDir}${trimmed.slice(1)}` : trimmed;
  }
  return trimmed;
};

const resolveDirectoryPath = (path: string, homeDir?: string | null): string => {
  const expanded = resolveTildePath(path, homeDir);
  return normalizeDirectoryPath(expanded);
};

const getStoredHomeDirectory = (): string | null => {
  const raw = safeStorage.getItem('homeDirectory');
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return null;
  }
  const normalized = normalizeDirectoryPath(raw);
  return normalized.length > 0 ? normalized : null;
};

const getStoredLastDirectory = (): string | null => {
  const raw = safeStorage.getItem('lastDirectory');
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return null;
  }
  const normalized = normalizeDirectoryPath(raw);
  return normalized.length > 0 ? normalized : null;
};

const getProcessHomeDirectory = (): string | null => {
  if (typeof process === 'undefined') {
    return null;
  }

  const env = process?.env;
  const nodeHome = env?.HOME || env?.USERPROFILE || ((env?.HOMEDRIVE && env?.HOMEPATH) ? `${env.HOMEDRIVE}${env.HOMEPATH}` : undefined);
  if (typeof nodeHome === 'string' && nodeHome.trim().length > 0) {
    const normalized = normalizeDirectoryPath(nodeHome);
    return normalized.length > 0 ? normalized : null;
  }

  const cwd = process?.cwd?.();
  if (typeof cwd === 'string' && cwd.trim().length > 0) {
    const normalized = normalizeDirectoryPath(cwd);
    return normalized.length > 0 ? normalized : null;
  }

  return null;
};

const getHomeDirectory = () => {

  if (typeof window !== 'undefined') {
    if (cachedHomeDirectory) return cachedHomeDirectory;

    const desktopHome =
      isDesktopLocalOriginActive()
      && typeof window.__PICHAMBER_HOME__ === 'string'
      && window.__PICHAMBER_HOME__.length > 0
        ? window.__PICHAMBER_HOME__
        : null;

    if (desktopHome && desktopHome.length > 0) {
      cachedHomeDirectory = desktopHome;
      safeStorage.setItem('homeDirectory', desktopHome);
      return desktopHome;
    }

    const storedHome = isDesktopLocalOriginActive() ? getStoredHomeDirectory() : null;
    if (storedHome) {
      cachedHomeDirectory = storedHome;
      return storedHome;
    }
  }

  const processHome = (!isDesktopShell() || isDesktopLocalOriginActive())
    ? getProcessHomeDirectory()
    : null;
  if (processHome) {
    return processHome;
  }
  return '/';
};


const normalizeHomeCandidate = (value?: string | null) => {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const normalized = trimmed.replace(/\\/g, '/');
  if (normalized.length > 1) {
    const withoutTrailingSlash = normalized.replace(/\/+$/, '');
    if (withoutTrailingSlash && withoutTrailingSlash.length > 0) {
      if (withoutTrailingSlash === '/') {
        return null;
      }
      return withoutTrailingSlash;
    }
  }
  if (normalized === '/' || normalized.length === 0) {
    return null;
  }
  return normalized;
};

const persistResolvedHome = (resolved: string) => {
  cachedHomeDirectory = resolved;
  if (typeof window !== 'undefined') {
    safeStorage.setItem('homeDirectory', resolved);
  }
  void updateDesktopSettings({ homeDirectory: resolved });
  return resolved;
};

const initializeHomeDirectory = async (
  generation = homeResolveGeneration,
): Promise<{ home: string; authoritative: boolean }> => {
  const acceptCandidate = (candidate?: string | null, allowRoot = false) => {
    if (generation !== homeResolveGeneration) return null;
    if (allowRoot && typeof candidate === 'string' && candidate.trim().replace(/\\/g, '/') === '/') {
      return persistResolvedHome('/');
    }
    const normalized = normalizeHomeCandidate(candidate);
    return normalized ? persistResolvedHome(normalized) : null;
  };

  try {
    const fsHome = await getFilesystemHome();
    const resolved = acceptCandidate(fsHome, true);
    if (resolved) {
      return { home: resolved, authoritative: true };
    }
  } catch (filesystemError) {
    console.warn('Failed to obtain filesystem home directory:', filesystemError);
  }

  // Electron's native home belongs to the local desktop server. It must not
  // be used as a fallback after switching to a remote/WSL runtime, otherwise
  // an unauthenticated or unavailable `/api/fs/home` request turns into a
  // Windows path being sent to a Linux daemon.
  if (isDesktopLocalOriginActive()) {
    try {
      const desktopHome = await getDesktopHomeDirectory();
      const resolved = acceptCandidate(desktopHome);
      if (resolved) {
        return { home: resolved, authoritative: true };
      }
    } catch (desktopError) {
      console.warn('Failed to obtain desktop-integrated home directory:', desktopError);
    }
  }

  const fallback = getHomeDirectory();
  const resolvedFallback = acceptCandidate(fallback);
  if (resolvedFallback) {
    return { home: resolvedFallback, authoritative: true };
  }

  return { home: fallback, authoritative: false };
};

const initialHomeDirectory = getHomeDirectory();
const initialCurrentDirectory = (() => {
  const persisted = getStoredLastDirectory();
  if (persisted) {
    return resolveDirectoryPath(persisted, initialHomeDirectory);
  }
  return initialHomeDirectory;
})();

if (initialCurrentDirectory) {
  piClient.setDirectory(initialCurrentDirectory);
}
// The directory this client booted in when it came from the local cache of the
// server's `lastDirectory`. It stays unconfirmed until the server's own
// settings arrive.
let unconfirmedBootDirectory: string | null = initialHasPersistedDirectory ? initialCurrentDirectory : null;
const initialIsHomeReady = Boolean(initialHomeDirectory && initialHomeDirectory !== '/');

export const useDirectoryStore = create<DirectoryStore>()(
  devtools(
    (set, get) => ({

      currentDirectory: initialCurrentDirectory,
      directoryHistory: [initialCurrentDirectory],
      historyIndex: 0,
      homeDirectory: initialHomeDirectory,
      hasPersistedDirectory: initialHasPersistedDirectory,
      isHomeReady: initialIsHomeReady,
      isSwitchingDirectory: false,

      setDirectory: (path: string, options?: { showOverlay?: boolean }) => {
        void options;
        const homeDir = cachedHomeDirectory || get().homeDirectory || safeStorage.getItem('homeDirectory');
        const resolvedPath = resolveDirectoryPath(path, homeDir);
        if (streamDebugEnabled()) {
          console.log('[DirectoryStore] setDirectory called with path:', resolvedPath);
        }

        piClient.setDirectory(resolvedPath);
        invalidateFileSearchCache();

        set((state) => {
          const newHistory = [...state.directoryHistory.slice(0, state.historyIndex + 1), resolvedPath];

          safeStorage.setItem('lastDirectory', resolvedPath);
          void updateDesktopSettings({ lastDirectory: resolvedPath });

          return {
            currentDirectory: resolvedPath,
            directoryHistory: newHistory,
            historyIndex: newHistory.length - 1,
            hasPersistedDirectory: true,
            isHomeReady: true,
            isSwitchingDirectory: false,
          };
        });
      },

      goBack: () => {
        const state = get();
        if (state.historyIndex > 0) {
          const newIndex = state.historyIndex - 1;
          const newDirectory = state.directoryHistory[newIndex];

          piClient.setDirectory(newDirectory);
          invalidateFileSearchCache();

          safeStorage.setItem('lastDirectory', newDirectory);

          void updateDesktopSettings({ lastDirectory: newDirectory });

          set({
            currentDirectory: newDirectory,
            historyIndex: newIndex,
            hasPersistedDirectory: true,
            isHomeReady: true,
            isSwitchingDirectory: false,
          });
        }
      },

      goForward: () => {
        const state = get();
        if (state.historyIndex < state.directoryHistory.length - 1) {
          const newIndex = state.historyIndex + 1;
          const newDirectory = state.directoryHistory[newIndex];

          piClient.setDirectory(newDirectory);
          invalidateFileSearchCache();

          safeStorage.setItem('lastDirectory', newDirectory);

          void updateDesktopSettings({ lastDirectory: newDirectory });

          set({
            currentDirectory: newDirectory,
            historyIndex: newIndex,
            hasPersistedDirectory: true,
            isHomeReady: true,
            isSwitchingDirectory: false,
          });
        }
      },

      goToParent: () => {
        const { currentDirectory, setDirectory } = get();
        const homeDir = cachedHomeDirectory || get().homeDirectory || getHomeDirectory();

        if (currentDirectory === homeDir || currentDirectory === '/') {
          return;
        }

        const cleanPath = currentDirectory.endsWith('/')
          ? currentDirectory.slice(0, -1)
          : currentDirectory;

        const lastSlash = cleanPath.lastIndexOf('/');
        if (lastSlash === -1) {
          const home = cachedHomeDirectory || getHomeDirectory();
          setDirectory(home);
        } else if (lastSlash === 0) {
          setDirectory('/');
        } else {
          setDirectory(cleanPath.substring(0, lastSlash));
        }
      },

      goHome: async () => {
        const homeDir =
          cachedHomeDirectory ||
          get().homeDirectory ||
          (await initializeHomeDirectory()).home;
        get().setDirectory(homeDir);
      },

      // The server's settings arrived without a last directory, so it no longer
      // vouches for the cached one this client booted in (the folder is gone,
      // or another machine's path had been stored). Leave it for home and
      // report the dropped path so the open draft can let go of it too.
      discardUnconfirmedBootDirectory: () => {
        const stale = unconfirmedBootDirectory;
        unconfirmedBootDirectory = null;
        const state = get();
        if (!stale || state.currentDirectory !== stale) return null;
        // '/' is the placeholder until the server reports its home; the home
        // sync fills an empty directory in, but would leave a draft on '/'.
        const home = state.isHomeReady && state.homeDirectory !== '/' ? state.homeDirectory : '';
        safeStorage.removeItem('lastDirectory');
        piClient.setDirectory(home);
        invalidateFileSearchCache();
        set({
          currentDirectory: home,
          directoryHistory: home ? [home] : [],
          historyIndex: home ? 0 : -1,
          hasPersistedDirectory: false,
          isSwitchingDirectory: false,
        });
        return stale;
      },

      // The server's settings named a last directory: the boot question is
      // answered. A later response without one (another client moved to a
      // folder that has since gone) is not about the path this client booted
      // in, and must not pull it out of the folder it is working in.
      confirmBootDirectory: () => {
        unconfirmedBootDirectory = null;
      },

      resetForRuntimeSwitch: () => {
        unconfirmedBootDirectory = null;
        cachedHomeDirectory = null;
        homeResolveGeneration += 1;
        safeStorage.removeItem('lastDirectory');
        safeStorage.removeItem('homeDirectory');
        invalidateFileSearchCache();
        piClient.setDirectory('');
        set({
          currentDirectory: '',
          directoryHistory: [],
          historyIndex: -1,
          homeDirectory: '',
          hasPersistedDirectory: false,
          isHomeReady: false,
          isSwitchingDirectory: false,
        });
      },

      synchronizeHomeDirectory: (homePath: string, options?: { authoritative?: boolean }) => {
        const state = get();
        const resolvedHome = homePath;
        cachedHomeDirectory = resolvedHome;
        const needsUpdate = state.homeDirectory !== resolvedHome;
        const savedLastDirectory = safeStorage.getItem('lastDirectory');
        const hasSavedLastDirectory = typeof savedLastDirectory === 'string' && savedLastDirectory.length > 0;
        const shouldReplaceCurrent =
          !hasSavedLastDirectory &&
          (
            state.currentDirectory === '/' ||
            state.currentDirectory === state.homeDirectory ||
            !state.currentDirectory
          );

        // Still on the '/' placeholder from a boot that did not know the home,
        // while the server's saved directory arrived in storage meanwhile:
        // that saved directory is where this client belongs, not '/'.
        const savedDirectoryToAdopt =
          hasSavedLastDirectory && !state.isHomeReady && (state.currentDirectory === '/' || !state.currentDirectory)
            ? resolveDirectoryPath(savedLastDirectory as string, resolvedHome)
            : null;

        const resolvedReady = typeof resolvedHome === 'string'
          && resolvedHome !== ''
          && (options?.authoritative === true || resolvedHome !== '/');

        if (!needsUpdate && !shouldReplaceCurrent && !savedDirectoryToAdopt) {
          if (!state.isHomeReady && resolvedReady) {
            set({ isHomeReady: true });
          }
          return;
        }

        const resolvedCurrent = savedDirectoryToAdopt
          ?? (state.currentDirectory
            ? resolveDirectoryPath(state.currentDirectory, resolvedHome)
            : state.currentDirectory);
        const resolvedHistory = savedDirectoryToAdopt
          ? [savedDirectoryToAdopt]
          : state.directoryHistory.map((entry) => resolveDirectoryPath(entry, resolvedHome));
        const historyChanged = resolvedHistory.some((entry, index) => entry !== state.directoryHistory[index]);
        const currentChanged = Boolean(resolvedCurrent && resolvedCurrent !== state.currentDirectory);

        const updates: Partial<DirectoryStore> = {
          homeDirectory: resolvedHome,
          hasPersistedDirectory: hasSavedLastDirectory,
          isHomeReady: resolvedReady
        };

        if (shouldReplaceCurrent) {
          updates.currentDirectory = resolvedHome;
          updates.directoryHistory = [resolvedHome];
          updates.historyIndex = 0;
          updates.isSwitchingDirectory = false;
        } else if (currentChanged || historyChanged) {
          updates.currentDirectory = resolvedCurrent as string;
          updates.directoryHistory = resolvedHistory;
          updates.historyIndex = Math.min(state.historyIndex, resolvedHistory.length - 1);
          updates.isSwitchingDirectory = false;
        }

        set(() => updates as Partial<DirectoryStore>);

        if ((shouldReplaceCurrent || currentChanged) && resolvedReady) {
          const nextDirectory = shouldReplaceCurrent ? resolvedHome : (resolvedCurrent as string);
          piClient.setDirectory(nextDirectory);
          invalidateFileSearchCache();
          safeStorage.setItem('lastDirectory', nextDirectory);
          void updateDesktopSettings({ lastDirectory: nextDirectory });

        }

        void updateDesktopSettings({ homeDirectory: resolvedHome });
      }
    }),
    {
      name: 'directory-store'
    }
  )
);

// A restored remote runtime answers `/api/fs/home` with 401 until this
// client's credential is applied, a moment after boot. A failed read is not an
// answer: it is retried, and only the last attempt falls back to '/'.
const HOME_RETRY_DELAYS_MS = [500, 1500, 4000, 10000];
const isUnresolvedHome = (home: string): boolean => !home || home === '/';

const resolveHomeForRuntime = (generation: number, attempt = 0): void => {
  void initializeHomeDirectory(generation).then(({ home, authoritative }) => {
    if (generation !== homeResolveGeneration) return;
    const retryDelay = !authoritative && isUnresolvedHome(home) ? HOME_RETRY_DELAYS_MS[attempt] : undefined;
    if (retryDelay !== undefined) {
      setTimeout(() => {
        if (generation === homeResolveGeneration) resolveHomeForRuntime(generation, attempt + 1);
      }, retryDelay);
      return;
    }
    useDirectoryStore.getState().synchronizeHomeDirectory(home, { authoritative });
  });
};

if (typeof window !== 'undefined') {
  resolveHomeForRuntime(homeResolveGeneration);

  // Host switches happen in place (no page reload), so the home directory
  // must be re-resolved from the new runtime's authoritative source instead
  // of keeping the previous host's value cached.
  subscribeRuntimeEndpointChanged(() => {
    cachedHomeDirectory = null;
    resolveHomeForRuntime(++homeResolveGeneration);
  });
}
