import React from 'react';

import type { ProjectFileSearchHit } from '@/lib/fsApi';
import { useFileSearchStore } from '@/stores/useFileSearchStore';
import { useDebouncedValue } from './useDebouncedValue';

interface FileSearch {
  directory: string;
  query: string;
  /** How many of each to ask for. */
  files: number;
  folders?: number;
  includeHidden?: boolean;
  respectGitignore?: boolean;
}

const NOTHING = { query: '', failed: false, files: [] as ProjectFileSearchHit[], folders: [] as ProjectFileSearchHit[] };

/**
 * The files of a folder that match, a moment after the typing stops. `searching` holds from the first keystroke until
 * the answer to it is here; the hits of the text before stay in the meantime.
 */
export function useFileSearch({ directory, query, files, folders = 0, includeHidden = true, respectGitignore = true }: FileSearch) {
  const wanted = query.trim();
  const asked = useDebouncedValue(wanted, 180);
  const [answer, setAnswer] = React.useState({ ...NOTHING, directory });

  React.useEffect(() => {
    if (!directory || !asked) {
      setAnswer({ ...NOTHING, directory });
      return;
    }
    let current = true;
    const find = (type: 'file' | 'directory', limit: number) => (limit === 0 ? []
      : useFileSearchStore.getState().searchFiles(directory, asked, limit, { includeHidden, respectGitignore, type }));
    void Promise.all([find('file', files), find('directory', folders)])
      .then(([foundFiles, foundFolders]) => ({ ...NOTHING, files: foundFiles, folders: foundFolders }), () => ({ ...NOTHING, failed: true }))
      .then((found) => { if (current) setAnswer({ ...found, query: asked, directory }); });
    return () => { current = false; };
  }, [asked, directory, files, folders, includeHidden, respectGitignore]);

  const shown = answer.directory === directory ? answer : NOTHING;
  return { ...shown, searching: Boolean(directory && wanted) && shown.query !== wanted };
}
