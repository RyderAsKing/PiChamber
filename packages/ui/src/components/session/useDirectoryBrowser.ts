import React from 'react';
import { toast } from '@/components/ui';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { isFilesystemError, type FilesystemErrorReason } from '@/lib/api/files-errors';
import { canRequestNativeDirectoryAccess, requestDirectoryAccess } from '@/lib/desktop';
import { errorMessage } from '@/lib/errorMessage';
import { getFilesystemHome, pickLocalDirectory } from '@/lib/fsApi';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { asFolder, folderKey, folderOf, nameOf, parentOf, toAbsolute, toShown, withoutEnd } from './addFolderPaths';

/** One folder's subfolders, with the path as shown and as the server knows it. */
type Listing = { shown: string; absolute: string; names: string[]; error: FilesystemErrorReason | null };

/** `target` is the path field's value once the row is opened. */
export type BrowseRow = { name: string; isParent: boolean; target: string; isAdded: boolean };

/** How long a folder may take to list before the list says it's loading. */
const LOADING_NOTICE_DELAY_MS = 250;

/** The system's own dialog: the desktop app's, or one opened on the server's screen. Null when it is cancelled. */
const pickWithSystemDialog = async (from: string): Promise<string | null> => {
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
  const [freshHome, setFreshHome] = React.useState('');
  const home = freshHome || storedHome;
  const [query, setQuery] = React.useState('~/');
  const [listing, setListing] = React.useState<Listing | null>(null);
  const [isSlow, setSlow] = React.useState(false);
  const [isPicking, setPicking] = React.useState(false);
  const [showHidden, setShowHidden] = React.useState(false);
  const lastMove = React.useRef(0);

  React.useEffect(() => {
    void getFilesystemHome({ fresh: true }).then((path) => setFreshHome(path ?? ''));
  }, []);

  const folder = folderOf(query);
  const location = home ? toAbsolute(folder, home) : '';
  const isSettled = listing?.shown === folder && listing.absolute === location;

  const read = React.useCallback(async (shown: string, absolute: string): Promise<Listing> => {
    try {
      const { entries } = await files.listDirectory(absolute);
      const names = entries.filter((entry) => entry.isDirectory).map((entry) => entry.name);
      return { shown, absolute, names: names.sort((left, right) => left.localeCompare(right)), error: null };
    } catch (error) {
      return { shown, absolute, names: [], error: isFilesystemError(error) ? error.reason : 'unknown' };
    }
  }, [files]);

  // The first folder and typed ones; a move arrives with its listing.
  React.useEffect(() => {
    if (!location || isSettled) return;
    let isCurrent = true;
    const timer = window.setTimeout(() => setSlow(true), LOADING_NOTICE_DELAY_MS);
    void read(folder, location).then((next) => { if (isCurrent) setListing(next); });
    return () => {
      isCurrent = false;
      window.clearTimeout(timer);
      setSlow(false);
    };
  }, [folder, isSettled, location, read]);

  /** Shows this folder once it is read. False when something newer took its place. */
  const moveTo = async (path: string, nextQuery = path): Promise<boolean> => {
    const move = ++lastMove.current;
    const next = await read(path, toAbsolute(path, home));
    if (move !== lastMove.current) return false;
    setListing(next);
    setQuery(nextQuery);
    return true;
  };

  const browse = async () => {
    if (isPicking) return;
    setPicking(true);
    try {
      const path = await pickWithSystemDialog(target);
      if (path) await moveTo(toShown(path, home));
    } catch (error) {
      toast.error('Couldn’t pick a folder', { description: errorMessage(error, 'Unknown error occurred.') });
    } finally {
      setPicking(false);
    }
  };

  const typedName = nameOf(query);
  const error = isSettled ? listing.error : null;
  const names = isSettled ? listing.names : [];
  const target = home ? withoutEnd(toAbsolute(query, home)) : '';
  const isAdded = addedFolders.has(folderKey(target));

  const rows: BrowseRow[] = [];
  if (listing && !listing.error) {
    const { shown, absolute } = listing;
    // Until a typed folder is read, the part of the path typed into the one
    // still shown filters it, so the list doesn't jump when the read finishes.
    const filter = isSettled ? typedName : query.startsWith(shown) ? query.slice(shown.length).split('/')[0] : '';
    const parent = parentOf(shown);
    if (parent) rows.push({ name: nameOf(withoutEnd(shown)), isParent: true, target: parent, isAdded: false });
    for (const name of listing.names) {
      if (!name.toLowerCase().startsWith(filter.toLowerCase())) continue;
      if (name.startsWith('.') && !showHidden && !filter.startsWith('.')) continue;
      const isAdded = addedFolders.has(folderKey(`${asFolder(absolute)}${name}`));
      rows.push({ name, isParent: false, target: `${asFolder(shown)}${name}/`, isAdded });
    }
  }

  return {
    query,
    type: (value: string) => {
      lastMove.current += 1;
      setQuery(value);
    },
    /** The folder being looked at, as shown and as the server knows it. */
    folder,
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
    /** The deepest folder known to exist that a new one goes in: the server only creates inside one that does. */
    createIn: error === null ? location : query.startsWith('~') ? home : (/^([a-z]:)?\//i.exec(query)?.[0] ?? location),
    isNew: isSettled && Boolean(target) && !isAdded && (error === null || error === 'not-found')
      && (typedName ? !names.includes(typedName) : error === 'not-found'),
    moveTo,
    retry: () => moveTo(folder, query),
    browse,
    isPicking,
    /** The desktop app's dialog also grants the app access to what is picked. */
    canGrantAccess: canRequestNativeDirectoryAccess(),
    showHidden,
    setShowHidden,
  };
}
