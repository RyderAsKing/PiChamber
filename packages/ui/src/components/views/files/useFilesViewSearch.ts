import React from 'react';

import { useFileSearch } from '@/hooks/useFileSearch';
import { useFilesViewShowGitignored } from '@/lib/filesViewShowGitignored';
import { normalizeFilePath } from '@/lib/path-utils';
import { isListed, type FileNode } from './filesViewModel';

/**
 * Files whose name matches; none until the answer to what is typed is here, so an older one is never read as it.
 * On a phone ignored files are always found, as its folders always list them.
 */
export function useFilesViewSearch({ directory, query, phone = false }: { directory: string; query: string; phone?: boolean }) {
  const showIgnored = useFilesViewShowGitignored();
  const { files, searching, failed } = useFileSearch({ directory, query, files: phone ? 40 : 150, respectGitignore: !phone && !showIgnored });
  const results = React.useMemo(() => (searching ? [] : files
    .filter((hit) => isListed(hit.relativePath ?? hit.path, showIgnored))
    .map((hit): FileNode => ({ name: hit.name, path: normalizeFilePath(hit.path), type: 'file', relativePath: hit.relativePath }))),
  [files, searching, showIgnored]);
  return { results, searching, failed: failed && !searching };
}
