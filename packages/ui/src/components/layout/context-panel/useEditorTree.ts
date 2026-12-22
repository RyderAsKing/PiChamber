import React from 'react';
import { useUIStore } from '@/stores/useUIStore';

/** Below this width an open file and the file tree don't both fit readably. */
const EDITOR_WITH_TREE_MIN_WIDTH = 720;

export interface EditorTree {
  shown: boolean;
  /** No file is open and the panel is narrow: it is all tree, which cannot be hidden. */
  fillsPanel: boolean;
  /** Over the file or the whole panel, not beside the file. */
  overlay: boolean;
  toggle: () => void;
  /** Folds a tree that lies over the file. */
  dismiss: (() => void) | undefined;
}

/**
 * Whether the Files panel shows its tree. In a narrow panel an open file has
 * all the room: the tree shows only when asked for, laid over the file, and
 * folds again when the next file opens.
 */
export const useEditorTree = (openFile: string | null, hasOpenFile: boolean, panelWidth: number | null): EditorTree => {
  const visible = useUIStore((state) => state.contextEditorTreeVisible);
  const reveal = useUIStore((state) => state.fileTreeReveal);
  const toggleVisible = useUIStore((state) => state.toggleContextEditorTree);
  const [asked, setAsked] = React.useState(false);
  const narrow = panelWidth !== null && panelWidth < EDITOR_WITH_TREE_MIN_WIDTH;
  const crowded = narrow && hasOpenFile;

  React.useEffect(() => setAsked(false), [openFile]);
  // A folder picked in the open file's path bar needs the tree on screen; the
  // tree itself opens to the folder and clears the request.
  React.useEffect(() => {
    if (!reveal) return;
    if (crowded) setAsked(true);
    else if (!useUIStore.getState().contextEditorTreeVisible) toggleVisible();
  }, [crowded, reveal, toggleVisible]);

  return {
    shown: crowded ? asked : narrow || visible,
    fillsPanel: narrow && !hasOpenFile,
    overlay: narrow,
    toggle: crowded ? () => setAsked((shown) => !shown) : toggleVisible,
    dismiss: crowded ? () => setAsked(false) : undefined,
  };
};
