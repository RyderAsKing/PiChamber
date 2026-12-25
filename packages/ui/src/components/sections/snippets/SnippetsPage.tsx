import React from 'react';

import { Icon } from '@/components/icon/Icon';
import {
  ResourceCode,
  ResourceEditorPage,
  ResourceListPage,
} from '@/components/sections/shared/ResourceLibrary';
import { freeResourceName, splitAliases, type ResourceForm } from '@/components/sections/shared/resourceItems';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { copyTextToClipboard } from '@/lib/clipboard';
import { invalidateSnippetsLoadCache, useSnippetsStore } from '@/stores/useSnippetsStore';

const KIND = {
  noun: 'Snippet',
  title: 'Snippets',
  description: 'Text snippets that expand as #name in the composer.',
  icon: 'file-text',
  prefix: '#',
  settingsItem: 'snippets.create',
  contentSettingsItem: 'snippets.content',
} as const;

/** PiChamber-owned snippets — literal `#name` text expansion. */
export const SnippetsPage: React.FC = () => {
  const directory = useEffectiveDirectory();
  const store = useSnippetsStore();
  const { loadSnippets, snippetsFile, snippetDraft: draft, selectedSnippetId } = store;
  const items = React.useMemo(
    () => store.snippets
      .map((snippet) => ({ ...snippet, scope: snippet.source }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    [store.snippets],
  );
  const selected = items.find((snippet) => snippet.id === selectedSnippetId) ?? null;

  React.useEffect(() => {
    void loadSnippets(directory);
  }, [directory, loadSnippets]);

  if (selectedSnippetId !== null || draft) {
    const save = async (form: ResourceForm, saved: ResourceForm) => {
      const { name, content, description, scope } = form;
      const aliases = splitAliases(form.aliases);
      const ok = selected
        ? await store.updateSnippet(selected.id, {
          ...(name !== saved.name ? { name } : {}),
          ...(content !== saved.content ? { content } : {}),
          ...(description !== saved.description ? { description } : {}),
          ...(form.aliases.trim() !== saved.aliases ? { aliases } : {}),
          ...(scope !== saved.scope ? { scope, ...(scope === 'project' ? { directory } : {}) } : {}),
        }, directory)
        : await store.createSnippet(name, content, { description, aliases, scope, directory });
      if (ok) toast.success(selected ? 'Snippet updated' : 'Snippet created');
      else toast.error(selected ? 'Failed to update snippet' : 'Failed to create snippet');
      return ok;
    };
    return (
      <ResourceEditorPage
        kind={KIND}
        item={selected}
        draft={draft}
        directory={directory}
        onBack={() => {
          store.setSnippetDraft(null);
          store.setSelectedSnippet(null);
        }}
        onSave={save}
        onDelete={async () => {
          const ok = selected !== null && await store.deleteSnippet(selected.id, directory);
          if (ok) toast.success('Snippet deleted');
          else toast.error('Failed to delete snippet');
          return ok;
        }}
        newDescription="Create a reusable text snippet"
        scopeHint={(scope) => (scope === 'project'
          ? 'Available only in this project. Project snippets override same-named global snippets.'
          : 'Available in every project.')}
        descriptionPlaceholder="What does this snippet do?"
        descriptionHint="Optional. Shown in the snippet card and autocomplete."
        aliasesHint="Optional alternate # triggers, comma-separated. They expand to the same literal text."
        contentInfo="Snippets perform literal text replacement. Type #name in chat to insert the content."
        editor={() => ({})}
      />
    );
  }

  const copyFilePath = async () => {
    const result = await copyTextToClipboard(snippetsFile ?? '');
    if (result.ok) toast.success('Snippets file path copied');
    else toast.error('Could not copy the path');
  };

  return (
    <ResourceListPage
      kind={KIND}
      items={items}
      isLoading={store.isLoading}
      onRefresh={() => {
        invalidateSnippetsLoadCache(directory);
        return loadSnippets(directory);
      }}
      onSelect={(snippet) => store.setSelectedSnippet(snippet.id)}
      onCreate={() => {
        store.setSnippetDraft({ name: freeResourceName('new-snippet', items), scope: 'global' });
        store.setSelectedSnippet(null);
      }}
      createHint="Reusable text expansion"
      emptyHint={<>Snippets are reusable text. Create one and use it in chat as <ResourceCode>#my-snippet</ResourceCode>.</>}
      headerExtra={snippetsFile ? (
        <Button
          variant="ghost"
          size="icon"
          onClick={() => void copyFilePath()}
          aria-label="Copy snippets file path"
          title={`Copy snippets file path: ${snippetsFile}`}
        >
          <Icon name="file-copy" className="size-4" />
        </Button>
      ) : null}
    />
  );
};
