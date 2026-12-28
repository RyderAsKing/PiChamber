import type { MobileAppActions } from '@/apps/mobileAppContext';
import { ensureOutsideFileGrantForDesktop, readFileState } from '@/lib/outsideFileGrants';
import { getDirectoryForFilePath, isFilePathWithinDirectory, toAbsoluteFilePath } from '@/lib/path-utils';
import { useUIStore } from '@/stores/useUIStore';

/** Opens a file a tool worked on in the Files panel, or the phone app's Files pane. */
export const openToolFile = async (
    directory: string,
    path: string,
    line: number | undefined,
    mobileActions: MobileAppActions | null,
): Promise<void> => {
    const absolutePath = toAbsoluteFilePath(directory, path);
    if (!absolutePath) return;
    const isLatest = useUIStore.getState().beginFileOpen();
    // An extra folder of a sandboxed project needs no grant, and with one its files could not be edited.
    const needsGrant = !mobileActions && !isFilePathWithinDirectory(absolutePath, directory)
        && !(directory && await readFileState(absolutePath, directory) === 'exists');
    if (needsGrant && isLatest()) await ensureOutsideFileGrantForDesktop(absolutePath, directory);
    if (!isLatest()) return;
    const ui = useUIStore.getState();
    const owner = directory || getDirectoryForFilePath(directory, absolutePath);
    if (line === undefined) ui.openContextFile(owner, absolutePath);
    else ui.openContextFileAtLine(owner, absolutePath, line, 1);
    mobileActions?.openFiles();
};
