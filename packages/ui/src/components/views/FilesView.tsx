import React from 'react';

import { expandHomeDirectory, useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { normalizeFilePath } from '@/lib/path-utils';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useFilesViewTabsStore } from '@/stores/useFilesViewTabsStore';
import { useUIStore } from '@/stores/useUIStore';
import { FileEditor } from './files/FileEditor';
import { FileMessage } from './files/FilePreview';
import { PhoneFolder, PhoneMessage } from './files/PhoneFolder';

type FilesViewProps = {
  /** A phone has no tree beside the file, so its folders are shown here. */
  chrome?: 'desktop' | 'mobile';
  /** Nothing is read again and no shortcut works while the view is hidden. */
  isVisible?: boolean;
};

/** The selected file of the folder in use. */
export const FilesView: React.FC<FilesViewProps> = ({ chrome = 'desktop', isVisible = true }) => {
  const root = normalizeFilePath(useEffectiveDirectory());
  const runtimeKey = useFilesViewTabsStore((state) => state.activeRuntimeKey);
  const tabs = useFilesViewTabsStore((state) => state.byRoot[root]);
  const target = useUIStore((state) => normalizeFilePath(state.pendingFileNavigation?.path));
  const asked = useUIStore((state) => (chrome === 'mobile' ? normalizeFilePath(state.pendingFileFocusPath) : ''));
  const wrapsByDefault = useUIStore((state) => state.wrapLinesByDefault);
  const [wrapsHere, setWrapsHere] = React.useState<boolean | null>(null);
  const place = JSON.stringify([runtimeKey, root]);
  const [onPhone, setOnPhone] = React.useState<{ place: string; path: string } | null>(null);

  const isPhone = chrome === 'mobile';
  const selected = tabs?.selectedPath ?? tabs?.openPaths[0] ?? null;
  const shown = !isPhone
    ? selected
    : onPhone?.place === place && tabs?.openPaths.includes(onPhone.path) ? onPhone.path : null;

  const open = React.useCallback((path: string) => {
    useFilesViewTabsStore.getState().setSelectedPath(root, path, { allowOutsideRoot: true });
    setOnPhone({ place, path });
  }, [place, root]);
  React.useEffect(() => {
    if (!(target || asked)) return;
    const ui = useUIStore.getState();
    // A phone loads this view on demand, and the project or server may have changed since the file was asked for.
    if (isPhone && ui.pendingFilePlace) {
      const { homeDirectory, isHomeReady } = useDirectoryStore.getState();
      const { directory } = ui.pendingFilePlace;
      const isElsewhere = root && normalizeFilePath(expandHomeDirectory(directory, homeDirectory, isHomeReady)) !== root;
      if (isElsewhere || ui.pendingFilePlace.runtimeKey !== runtimeKey) {
        ui.setPendingFileNavigation(null);
        ui.setPendingFileFocusPath(null);
        return;
      }
    }
    if (!root) return;
    open(target || asked);
    // A phone has no tab to open the file, and taking the request here keeps the editor from raising the keyboard.
    if (asked) ui.setPendingFileFocusPath(null);
  }, [asked, isPhone, open, root, runtimeKey, target]);

  if (!root && isPhone) return <PhoneMessage>Select a project to browse files.</PhoneMessage>;
  return (
    <>
      {shown ? (
        <FileEditor
          key={`${place}${shown}`}
          root={root}
          path={shown}
          isVisible={isVisible}
          wrapLines={wrapsHere ?? wrapsByDefault}
          onWrapLinesChange={setWrapsHere}
          onBack={isPhone ? () => setOnPhone(null) : undefined}
        />
      ) : isPhone ? null : <FileMessage>Pick a file from the tree.</FileMessage>}
      {/* Kept behind the file, so going back finds the folder and the search as they were. */}
      {isPhone ? (
        <div className={shown ? 'hidden' : 'h-full'}>
          <PhoneFolder key={place} root={root} isVisible={isVisible && !shown} onOpenFile={open} />
        </div>
      ) : null}
    </>
  );
};
