import type { MobileAppActions } from '@/apps/mobileAppContext';
import { ensureOutsideFileGrantForDesktop } from '@/lib/outsideFileGrants';
import { getDirectoryForFilePath, toAbsoluteFilePath } from '@/lib/path-utils';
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
    if (!mobileActions) await ensureOutsideFileGrantForDesktop(absolutePath, directory);
    const ui = useUIStore.getState();
    const owner = directory || getDirectoryForFilePath(directory, absolutePath);
    if (line === undefined) ui.openContextFile(owner, absolutePath);
    else ui.openContextFileAtLine(owner, absolutePath, line, 1);
    mobileActions?.openFiles();
};
