import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSessionDirectory } from '@/sync/sync-context';
import { useDirectoryStore } from '@/stores/useDirectoryStore';

/**
 * "Don't work in a folder" carries `~` as its directory. That is a name for
 * the server's home, not a path: entries listed under it come back absolute,
 * so the Files tree, the terminal and git must be given the home itself.
 * Until the home is known the name is passed on as it is: the server expands
 * it, as it did before this existed, and no other folder stands in for it.
 */
export const expandHomeDirectory = (
    directory: string | null | undefined,
    homeDirectory: string | null | undefined,
    isHomeReady: boolean,
): string | undefined => {
    if (!directory) return undefined;
    if (directory !== '~' && !directory.startsWith('~/')) return directory;
    // Choosing a folder marks the home ready while it may still be the `/`
    // placeholder, so that placeholder never counts as a known home.
    if (!isHomeReady || !homeDirectory || homeDirectory === '/') return directory;
    const rest = directory.slice(1).replace(/^\/+/, '');
    if (!rest) return homeDirectory;
    return `${homeDirectory.replace(/\/+$/, '')}/${rest}`;
};

type DirectorySources = Pick<ReturnType<typeof useDirectoryStore.getState>, 'currentDirectory' | 'homeDirectory' | 'isHomeReady'>;

const resolveDirectory = (
    sessionDirectory: string | null | undefined,
    draft: { open?: boolean; directoryOverride?: string | null } | null | undefined,
    { currentDirectory, homeDirectory, isHomeReady }: DirectorySources,
): string | undefined => expandHomeDirectory(
    sessionDirectory || (draft?.open && draft.directoryOverride) || currentDirectory,
    homeDirectory,
    isHomeReady,
);

/**
 * The folder the Git, Files and Terminal panels work in: the open session's,
 * else the one the new-session draft names, else the current folder.
 */
export const useEffectiveDirectory = (): string | undefined => {
    const currentSessionId = useSessionUIStore((s) => s.currentSessionId);
    const newSessionDraft = useSessionUIStore((s) => s.newSessionDraft);
    const sessionDirectory = useSessionDirectory(currentSessionId);
    const currentDirectory = useDirectoryStore((s) => s.currentDirectory);
    const homeDirectory = useDirectoryStore((s) => s.homeDirectory);
    const isHomeReady = useDirectoryStore((s) => s.isHomeReady);
    return resolveDirectory(
        currentSessionId ? sessionDirectory : null,
        newSessionDraft,
        { currentDirectory, homeDirectory, isHomeReady },
    );
};

/** The same folder, read once outside React. */
export const getEffectiveDirectory = (): string | undefined => {
    const { currentSessionId, newSessionDraft, getDirectoryForSession } = useSessionUIStore.getState();
    return resolveDirectory(
        currentSessionId ? getDirectoryForSession(currentSessionId) : null,
        newSessionDraft,
        useDirectoryStore.getState(),
    );
};
