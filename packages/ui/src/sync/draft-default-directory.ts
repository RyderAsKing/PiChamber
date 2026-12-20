/** "Don't work in a folder": the server's home by name, expanded by the daemon. */
const GLOBAL_SESSION_DIRECTORY = '~';

/**
 * Where a new-session draft with no folder of its own starts: the folder the
 * session store is focused on, else "Don't work in a folder". With no folder
 * focused the composer shows that target, so the draft session and the first
 * send use it too. Without this fallback, a draft opened while the server's
 * home was still unknown had no folder at all, and its first send failed
 * before making a request.
 */
export const resolveDraftDefaultDirectory = (focusedDirectory: string | null | undefined): string => (
  focusedDirectory || GLOBAL_SESSION_DIRECTORY
);
