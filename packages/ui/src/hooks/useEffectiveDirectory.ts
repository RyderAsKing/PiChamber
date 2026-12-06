import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSessionDirectory } from '@/sync/sync-context';
import { useDirectoryStore } from '@/stores/useDirectoryStore';

/**
 * Hook that resolves the effective working directory for tabs (Git, Diff, Files, Terminal).
 *
 * Priority order:
 * 1. Session directory (for active sessions)
 * 2. Draft session directoryOverride (when creating a new session)
 * 3. Fallback directory from DirectoryStore
 */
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

export const useEffectiveDirectory = (): string | undefined => {
    const currentSessionId = useSessionUIStore((s) => s.currentSessionId);
    const newSessionDraft = useSessionUIStore((s) => s.newSessionDraft);
    const currentSessionDirectory = useSessionDirectory(currentSessionId);
    const fallbackDirectory = useDirectoryStore((s) => s.currentDirectory);
    const homeDirectory = useDirectoryStore((s) => s.homeDirectory);
    const isHomeReady = useDirectoryStore((s) => s.isHomeReady);

    // If we have an active session, use its directory
    if (currentSessionId && currentSessionDirectory) {
        return expandHomeDirectory(currentSessionDirectory, homeDirectory, isHomeReady);
    }

    // If a draft session is open, use its directoryOverride
    if (newSessionDraft?.open && newSessionDraft.directoryOverride) {
        return expandHomeDirectory(newSessionDraft.directoryOverride, homeDirectory, isHomeReady);
    }

    // Fall back to the global directory
    return expandHomeDirectory(fallbackDirectory, homeDirectory, isHomeReady);
};
