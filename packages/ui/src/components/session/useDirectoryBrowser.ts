import React from 'react';
import { toast } from '@/components/ui';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { isFilesystemError, type FilesystemErrorReason } from '@/lib/api/files-errors';
import { canRequestNativeDirectoryAccess, requestDirectoryAccess } from '@/lib/desktop';
import { errorMessage } from '@/lib/errorMessage';
import { getFilesystemHome, pickLocalDirectory } from '@/lib/fsApi';
import { getRuntimeKey, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useUIStore } from '@/stores/useUIStore';
import { asFolder, asOnePath, expandHome, folderKey, folderOf, isWholePath, nameOf, parentOf, startFolder, withSlashes, withoutEnd } from './addFolderPaths';

/** One folder's subfolders. */
type Listing = { folder: string; names: string[]; error: FilesystemErrorReason | null };

/** `target` is the path field's value once the row is opened. */
export type BrowseRow = { name: string; isParent: boolean; target: string; isAdded: boolean };

/** How long a folder may take to list before the list says it's loading. */
const LOADING_NOTICE_DELAY_MS = 250;

/** The system's own dialog: the desktop app's, or one opened on the server's screen. Null when it is cancelled. */
export const pickWithSystemDialog = async (from: string): Promise<string | null> => {
  if (!canRequestNativeDirectoryAccess()) return pickLocalDirectory(from);
  const { path, error } = await requestDirectoryAccess(from);
  if (error && error !== 'Directory selection cancelled') throw new Error(error);
  return path ?? null;
};

/**
 * The folder listing behind the Add folder dialog's path field.
 *
 * Moving between folders reads the next folder first and switches the path and
 * the list together, so the list never empties on the way. A newer move or
 * anything typed supersedes it. While a typed path is still being read, the
 * list keeps showing the last folder read; its rows carry their own targets, so
 * they stay correct to click.
 */
export function useDirectoryBrowser(addedFolders: Set<string>) {
  const { files } = useRuntimeAPIs();
  const storedHome = useDirectoryStore((state) => state.homeDirectory);
  const defaultFolder = useUIStore((state) => state.defaultProjectsDir);
  const [freshHome, setFreshHome] = React.useState('');
  const home = freshHome || storedHome;
  // Null until the person types a path or moves to one. Until then the field
  // follows the default folder and the home, which can arrive after it opens.
  const [chosen, setChosen] = React.useState<string | null>(null);
  // `~/` is a shortcut for typing: the field shows the folder it stands for.
  const query = chosen === null ? startFolder(defaultFolder, home) : chosen.startsWith('~/') ? expandHome(chosen, home) : chosen;
  const [listing, setListing] = React.useState<Listing | null>(null);
  const [isSlow, setSlow] = React.useState(false);
  const [isPicking, setPicking] = React.useState(false);
  const [showHidden, setShowHidden] = React.useState(false);
  const lastMove = React.useRef(0);

  // Folders and the home are one server's: another one starts over.
  const server = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeKey);
  React.useEffect(() => {
    let isCurrent = true;
    void getFilesystemHome({ fresh: true }).then((path) => { if (isCurrent) setFreshHome(path ?? ''); });
    return () => {
      isCurrent = false;
      lastMove.current += 1;
      setFreshHome('');
      setChosen(null);
      setListing(null);
    };
  }, [server]);

  const isUsable = Boolean(home) && isWholePath(query);
  const location = isUsable ? asFolder(expandHome(folderOf(query), home)) : '';
  const isSettled = isUsable && listing?.folder === location;

  const read = React.useCallback(async (folder: string): Promise<Listing> => {
    try {
      const { entries } = await files.listDirectory(folder);
      const names = entries.filter((entry) => entry.isDirectory).map((entry) => entry.name);
      return { folder, names: names.sort((left, right) => left.localeCompare(right)), error: null };
    } catch (error) {
      return { folder, names: [], error: isFilesystemError(error) ? error.reason : 'unknown' };
    }
  }, [files]);

  // The first folder and typed ones; a move arrives with its listing.
  React.useEffect(() => {
    if (!location || isSettled) return;
    let isCurrent = true;
    const timer = window.setTimeout(() => setSlow(true), LOADING_NOTICE_DELAY_MS);
    void read(location).then((next) => { if (isCurrent) setListing(next); });
    return () => {
      isCurrent = false;
      window.clearTimeout(timer);
      setSlow(false);
    };
  }, [isSettled, location, read]);

  /** Shows this folder once it is read. False when something newer took its place. */
  const moveTo = async (folder: string, nextQuery = folder): Promise<boolean> => {
    const move = ++lastMove.current;
    const next = await read(folder);
    if (move !== lastMove.current) return false;
    setListing(next);
    setChosen(nextQuery);
    return true;
  };

  const browse = async () => {
    if (isPicking) return;
    setPicking(true);
    try {
      const path = await pickWithSystemDialog(target);
      if (path) await moveTo(asFolder(withSlashes(path)));
    } catch (error) {
      toast.error('Couldn’t pick a folder', { description: errorMessage(error, 'Unknown error occurred.') });
    } finally {
      setPicking(false);
    }
  };

  const typedName = query === '~' ? '' : nameOf(query);
  const error = isSettled ? listing.error : null;
  const names = isSettled ? listing.names : [];
  const target = isUsable ? withoutEnd(expandHome(query.trim(), home)) : '';
  const isAdded = addedFolders.has(folderKey(target));

  const rows: BrowseRow[] = [];
  if (listing) {
    const { folder } = listing;
    // Until a typed folder is read, the part of the path typed into the one
    // still shown filters it, so the list doesn't jump when the read finishes.
    const filter = isSettled ? typedName : query.startsWith(folder) ? query.slice(folder.length).split('/')[0] : '';
    const parent = parentOf(folder);
    if (parent) rows.push({ name: nameOf(withoutEnd(folder)), isParent: true, target: parent, isAdded: false });
    for (const name of listing.names) {
      if (!name.toLowerCase().startsWith(filter.toLowerCase())) continue;
      if (name.startsWith('.') && !showHidden && !filter.startsWith('.')) continue;
      const isAdded = addedFolders.has(folderKey(`${folder}${name}`));
      rows.push({ name, isParent: false, target: `${folder}${name}/`, isAdded });
    }
  }

  return {
    query,
    type: (value: string) => {
      lastMove.current += 1;
      setChosen(asOnePath(value, query, home));
    },
    /** The folder being looked at. Empty until the server's home is known, and for a path that isn't whole. */
    location,
    /** What is typed after it: a filter, or a folder still to be made. */
    typedName,
    rows,
    names,
    /** Why the folder can't be listed. */
    error,
    /** False while the folder the path points at is still being read. */
    isSettled,
    /** True once that has taken long enough to say so. */
    isSlow,
    target,
    isAdded,
    isNew: isSettled && Boolean(target) && !isAdded && (error === null || error === 'not-found')
      && (typedName ? !names.includes(typedName) : error === 'not-found'),
    moveTo,
    retry: () => moveTo(location, query),
    browse,
    isPicking,
    /** The desktop app's dialog also grants the app access to what is picked. */
    canGrantAccess: canRequestNativeDirectoryAccess(),
    showHidden,
    setShowHidden,
  };
}
