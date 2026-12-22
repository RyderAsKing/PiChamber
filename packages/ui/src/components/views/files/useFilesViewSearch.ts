import React from 'react';

import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { useFilesViewShowGitignored } from '@/lib/filesViewShowGitignored';
import { normalizeFilePath } from '@/lib/path-utils';
import { useFileSearchStore } from '@/stores/useFileSearchStore';
import { isListed, type FileNode } from './filesViewModel';

type Answer = { query: string; results: FileNode[]; failed: boolean };
const NOTHING: FileNode[] = [];

/**
 * Files whose name matches. `searching` holds from the first keystroke until
 * the answer to it is here, so an older answer is never read as the new one.
 * On a phone ignored files are always found, as its folders always list them.
 */
export function useFilesViewSearch({ directory, query, phone = false }: { directory: string; query: string; phone?: boolean }) {
  const showIgnored = useFilesViewShowGitignored();
  const wanted = query.trim();
  const asked = useDebouncedValue(wanted, 200);
  const [answer, setAnswer] = React.useState<Answer | null>(null);

  React.useEffect(() => {
    setAnswer(null);
    if (!directory || !asked) return;
    let current = true;
    useFileSearchStore.getState().searchFiles(directory, asked, phone ? 40 : 150, {
      includeHidden: true, respectGitignore: !phone && !showIgnored, type: 'file',
    }).then(
      (hits) => {
        if (!current) return;
        const results = hits
          .filter((hit) => isListed(hit.relativePath ?? hit.path, showIgnored))
          .map((hit): FileNode => ({ name: hit.name, path: normalizeFilePath(hit.path), type: 'file', relativePath: hit.relativePath }));
        setAnswer({ query: asked, results, failed: false });
      },
      () => { if (current) setAnswer({ query: asked, results: NOTHING, failed: true }); },
    );
    return () => { current = false; };
  }, [asked, directory, phone, showIgnored]);

  const isAnswered = answer?.query === wanted;
  return {
    results: isAnswered ? answer.results : NOTHING,
    searching: Boolean(directory && wanted) && !isAnswered,
    failed: isAnswered && answer.failed,
  };
}
