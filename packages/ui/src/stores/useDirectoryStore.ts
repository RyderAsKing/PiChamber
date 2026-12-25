import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import { piClient } from '@/lib/pi/client';
import { getFilesystemHome } from '@/lib/fsApi';
import { isDesktopLocalOriginActive } from '@/lib/desktop';
import { expandTilde } from '@/lib/directoryPathKey';
import { subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { updateDesktopSettings } from '@/lib/persistence';
import { getDeferredSafeStorage } from './utils/safeStorage';

interface DirectoryStore {
  currentDirectory: string;
  /** '/' stands in for a home the server has not reported yet. */
  homeDirectory: string;
  isHomeReady: boolean;

  setDirectory: (path: string) => void;
  goHome: () => Promise<void>;
  resetForRuntimeSwitch: () => void;
  discardUnconfirmedBootDirectory: () => string | null;
  confirmBootDirectory: (standInFor: string | null) => boolean;
  synchronizeHomeDirectory: (path: string) => void;
}

const safeStorage = getDeferredSafeStorage();

const normalizeDirectoryPath = (value: string): string => {
  const normalized = value
    .trim()
    .replace(/\\/g, '/')
    .replace(/^([a-z]):/, (_, letter: string) => `${letter.toUpperCase()}:`);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
};

const resolveDirectoryPath = (path: string, home?: string | null): string =>
  normalizeDirectoryPath(expandTilde(path, home));

const isKnownHome = (home: string | null | undefined): home is string => Boolean(home) && home !== '/';

const readHome = (value: string | null | undefined): string | null => {
  const home = normalizeDirectoryPath(value ?? '');
  return isKnownHome(home) ? home : null;
};

/**
 * What this device knows of the server's home without asking. It only counts
 * for the desktop app on its own local server: after switching to a remote or
 * WSL runtime, a Windows path would reach a Linux daemon.
 */
const getLocalHome = (): string => (isDesktopLocalOriginActive()
  ? readHome(window.__PICHAMBER_HOME__) ?? readHome(safeStorage.getItem('homeDirectory'))
  : null) ?? '/';

const resolveHome = async (): Promise<string> => {
  try {
    const home = readHome(await getFilesystemHome());
    if (home) return home;
  } catch (error) {
    console.warn('Failed to obtain filesystem home directory:', error);
  }
  return getLocalHome();
};

const initialHomeDirectory = getLocalHome();
const cachedDirectory = resolveDirectoryPath(safeStorage.getItem('lastDirectory') ?? '', initialHomeDirectory);
const initialCurrentDirectory = cachedDirectory || initialHomeDirectory;
piClient.setDirectory(initialCurrentDirectory);

// The directory this client booted in when it came from the local cache of the
// server's `lastDirectory`. It stays unconfirmed until the server's own
// settings arrive.
let unconfirmedBootDirectory = cachedDirectory || null;

// Home is in view only because neither this client nor, so far, the server's
// settings named a folder. Only the first settings answer may move it: a later
// one tells of a folder another client went to.
let homeStandsIn = false;
let settingsHaveAnswered = false;

const saveLastDirectory = (directory: string): void => {
  safeStorage.setItem('lastDirectory', directory);
  void updateDesktopSettings({ lastDirectory: directory });
};

export const useDirectoryStore = create<DirectoryStore>()(
  devtools(
    (set, get) => ({
      currentDirectory: initialCurrentDirectory,
      homeDirectory: initialHomeDirectory,
      isHomeReady: isKnownHome(initialHomeDirectory),

      setDirectory: (path) => {
        const directory = resolveDirectoryPath(path, get().homeDirectory || safeStorage.getItem('homeDirectory'));
        homeStandsIn = false;
        piClient.setDirectory(directory);
        saveLastDirectory(directory);
        set({ currentDirectory: directory, isHomeReady: true });
      },

      goHome: async () => get().setDirectory(get().homeDirectory || (await resolveHome())),

      // The server's settings arrived without a last directory, so it no longer
      // vouches for the cached one this client booted in (the folder is gone,
      // or another machine's path had been stored). Leave it for home and
      // report the dropped path so the open draft can let go of it too.
      discardUnconfirmedBootDirectory: () => {
        const stale = unconfirmedBootDirectory;
        unconfirmedBootDirectory = null;
        homeStandsIn = false;
        settingsHaveAnswered = true;
        const { currentDirectory, homeDirectory, isHomeReady } = get();
        if (!stale || currentDirectory !== stale) return null;
        // The home sync fills an empty directory in, but would leave a draft on
        // the '/' placeholder.
        const home = isHomeReady && homeDirectory !== '/' ? homeDirectory : '';
        safeStorage.removeItem('lastDirectory');
        piClient.setDirectory(home);
        set({ currentDirectory: home });
        return stale;
      },

      // The server's settings named a last directory: the boot question is
      // answered. A later response without one (another client moved to a
      // folder that has since gone) is not about the path this client booted
      // in, and must not pull it out of the folder it is working in.
      // On a new device home may have arrived first. It then makes way for the
      // given folder, which is null to keep it; the result tells whether it did.
      confirmBootDirectory: (standInFor) => {
        const isStandIn = homeStandsIn;
        unconfirmedBootDirectory = null;
        homeStandsIn = false;
        settingsHaveAnswered = true;
        if (!isStandIn || !standInFor) return false;
        const directory = resolveDirectoryPath(standInFor, get().homeDirectory);
        piClient.setDirectory(directory);
        set({ currentDirectory: directory });
        return true;
      },

      resetForRuntimeSwitch: () => {
        unconfirmedBootDirectory = null;
        homeStandsIn = false;
        settingsHaveAnswered = false;
        // The switch subscription below has already dropped the old server's
        // home lookup and started the new one, so this must not cancel it.
        safeStorage.removeItem('lastDirectory');
        safeStorage.removeItem('homeDirectory');
        piClient.setDirectory('');
        set({ currentDirectory: '', homeDirectory: '', isHomeReady: false });
      },

      synchronizeHomeDirectory: (home) => {
        const { currentDirectory, homeDirectory, isHomeReady } = get();
        const saved = safeStorage.getItem('lastDirectory');
        const isPlaceholder = !currentDirectory || currentDirectory === '/';

        let next = currentDirectory && resolveDirectoryPath(currentDirectory, home);
        const followsHome = !saved && (isPlaceholder || currentDirectory === homeDirectory);
        if (followsHome) {
          next = home;
        } else if (saved && !isHomeReady && isPlaceholder) {
          // Still on the '/' placeholder from a boot that did not know the home,
          // while the server's saved directory arrived in storage meanwhile:
          // that saved directory is where this client belongs, not '/'.
          next = resolveDirectoryPath(saved, home);
        }

        set({ homeDirectory: home, isHomeReady: isKnownHome(home), currentDirectory: next });
        if (!isKnownHome(home)) return;
        safeStorage.setItem('homeDirectory', home);
        void updateDesktopSettings({ homeDirectory: home });
        if (followsHome) {
          // Home stands in until a folder is picked. Saving it would replace
          // the folder the server remembers, which may still be on its way.
          homeStandsIn = !settingsHaveAnswered;
          piClient.setDirectory(home);
        } else if (next !== currentDirectory) {
          piClient.setDirectory(next);
          saveLastDirectory(next);
        }
      },
    }),
    { name: 'directory-store' },
  ),
);

// A restored remote runtime answers `/api/fs/home` with 401 until this
// client's credential is applied, a moment after boot. A failed read is not an
// answer: it is retried, and only the last attempt falls back to '/'.
const HOME_RETRY_DELAYS_MS = [500, 1500, 4000, 10000];
let homeResolveGeneration = 0;

const resolveHomeForRuntime = async (): Promise<void> => {
  const generation = ++homeResolveGeneration;
  for (const retryDelay of [...HOME_RETRY_DELAYS_MS, null]) {
    const home = await resolveHome();
    if (generation !== homeResolveGeneration) return;
    if (isKnownHome(home) || retryDelay === null) {
      useDirectoryStore.getState().synchronizeHomeDirectory(home);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelay));
    if (generation !== homeResolveGeneration) return;
  }
};

if (typeof window !== 'undefined') {
  void resolveHomeForRuntime();

  // Host switches happen in place (no page reload), so the home directory
  // must be re-resolved from the new runtime's authoritative source instead
  // of keeping the previous host's value.
  subscribeRuntimeEndpointChanged(() => void resolveHomeForRuntime());
}
