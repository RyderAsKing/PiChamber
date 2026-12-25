import React from 'react';

import { useCommandCatalog } from '@/stores/useCommandCatalogStore';
import { useSnippetsStore } from '@/stores/useSnippetsStore';
import { useInputStore } from '@/sync/input-store';
import type { ComposerLanguageContext } from './tokenize';

/**
 * The names the message box highlights: commands, snippets, attached files and
 * the mentions the user picked. An unknown `/word` or `#word` stays plain text.
 */
export function useComposerLanguage(directory: string | undefined, isShell: boolean, confirmedMentions: ReadonlySet<string>): ComposerLanguageContext {
  const { commands } = useCommandCatalog(directory);
  const knownSlashNames = React.useMemo(() => new Set(commands.map((command) => command.invocationName.toLowerCase())), [commands]);

  const snippets = useSnippetsStore((state) => state.snippets);
  React.useEffect(() => { void useSnippetsStore.getState().loadSnippets(directory); }, [directory]);
  const knownSnippetTriggers = React.useMemo(
    () => new Set(snippets.flatMap(({ name, aliases }) => [name, ...aliases ?? []]).map((name) => name.toLowerCase())),
    [snippets],
  );

  const files = useInputStore((state) => state.attachedFiles);
  const attachmentFilenames = React.useMemo(() => files.map((file) => file.filename), [files]);

  return React.useMemo(() => ({
    inputMode: isShell ? 'shell' : 'normal',
    confirmedMentions,
    knownSlashNames,
    knownSnippetTriggers,
    attachmentFilenames,
  }), [attachmentFilenames, confirmedMentions, isShell, knownSlashNames, knownSnippetTriggers]);
}
