import React from 'react';

import { FileTypeIcon } from '@/components/icons/FileTypeIcon';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useFilesViewShowGitignored } from '@/lib/filesViewShowGitignored';
import type { ProjectFileSearchHit } from '@/lib/fsApi';
import { normalizeFilePath } from '@/lib/path-utils';
import { fuzzyMatch } from '@/lib/utils';
import { useCommandCatalog, type CatalogCommand } from '@/stores/useCommandCatalogStore';
import { useFileSearchStore } from '@/stores/useFileSearchStore';
import { useFilesViewTabsStore } from '@/stores/useFilesViewTabsStore';
import { useSnippetsStore } from '@/stores/useSnippetsStore';
import { useUIStore } from '@/stores/useUIStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import type { Snippet } from '@/types/snippet';
import type { AutocompleteKind } from '../language/triggers';
import { ComposerPicker, type ComposerPickerHandle, type PickerListbox, type PickerOption } from './ComposerPicker';
import { COMMAND_SOURCES, listCommands } from './commandList';

type MentionFile = Pick<ProjectFileSearchHit, 'name' | 'path' | 'relativePath'>;

interface PickerProps {
  ref?: React.Ref<ComposerPickerHandle>;
  /** What is typed after the `/`, `@` or `#`. */
  query: string;
  onClose: () => void;
  onListboxChange?: (listbox: PickerListbox | null) => void;
}

export interface ComposerAutocompletePopupsProps extends PickerProps {
  /** Which picker is open, if any. The prompt language decides, not this component. */
  open: AutocompleteKind | null;
  onCommandSelect: (command: CatalogCommand) => void;
  onSnippetSelect: (trigger: string) => void;
  onFileSelect: (file: MentionFile) => void;
}

function CommandPicker({ query, onSelect, ...picker }: PickerProps & { onSelect: (command: CatalogCommand) => void }) {
  const isPhone = useUIStore((state) => state.isMobile);
  const hasSession = useSessionUIStore((state) => Boolean(state.currentSessionId));
  const { commands, isLoading } = useCommandCatalog(useEffectiveDirectory());
  const [source, setSource] = React.useState<CatalogCommand['source'] | null>(null);
  const options = React.useMemo(
    () => listCommands(hasSession ? commands : commands.filter((command) => command.source !== 'system'), query, source).map((command): PickerOption => ({
      key: command.id,
      title: `/${command.invocationName}`,
      mono: true,
      badge: COMMAND_SOURCES[command.source].name,
      description: command.description,
      onPick: () => onSelect(command),
    })),
    [commands, hasSession, onSelect, query, source],
  );

  return (
    <ComposerPicker
      {...picker}
      label="Commands"
      options={options}
      loading={isLoading}
      emptyText="No commands found"
      header={isPhone ? undefined : (
        <div role="group" aria-label="Filter commands" className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border/60 px-2 py-1.5">
          {([null, 'system', 'prompt', 'skill', 'extension'] as const).map((value) => (
            <Button
              key={value ?? 'all'}
              variant="chip"
              size="xs"
              aria-pressed={source === value}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setSource(value)}
            >
              {value ? COMMAND_SOURCES[value].filter : 'All'}
            </Button>
          ))}
        </div>
      )}
    />
  );
}

/** Opens the settings on a new snippet with a name that is still free. */
const createSnippet = () => {
  const { snippets, setSnippetDraft, setSelectedSnippet } = useSnippetsStore.getState();
  const taken = new Set(snippets.map((snippet) => snippet.name));
  let name = 'new-snippet';
  for (let count = 1; taken.has(name); count += 1) name = `new-snippet-${count}`;
  setSnippetDraft({ name, scope: 'global' });
  setSelectedSnippet(null);
  const { setSettingsPage, setSettingsDialogOpen } = useUIStore.getState();
  setSettingsPage('snippets');
  setSettingsDialogOpen(true);
};

/** A project's own snippets come first. */
const bySourceThenName = (a: Snippet, b: Snippet) =>
  Number(b.source === 'project') - Number(a.source === 'project') || a.name.localeCompare(b.name);

function SnippetPicker({ query, onSelect, ...picker }: PickerProps & { onSelect: (trigger: string) => void }) {
  const { onClose } = picker;
  const snippets = useSnippetsStore((state) => state.snippets);
  const loadSnippets = useSnippetsStore((state) => state.loadSnippets);
  const directory = useEffectiveDirectory();
  React.useEffect(() => { void loadSnippets(directory); }, [directory, loadSnippets]);

  const options = React.useMemo(() => {
    const typed = query.trim();
    const matches = snippets.filter((snippet) => [snippet.name, ...snippet.aliases].some((name) => fuzzyMatch(name, typed)));
    return [
      {
        key: 'new',
        title: 'Create a new snippet',
        description: 'Save reusable text for the # picker',
        onPick: () => { createSnippet(); onClose(); },
      },
      ...matches.sort(bySourceThenName).map((snippet, index): PickerOption => ({
        key: `${snippet.source}:${snippet.id}`,
        title: `#${snippet.name}`,
        mono: true,
        badge: snippet.source === 'project' ? 'Project' : 'Global',
        description: (snippet.description || snippet.content).slice(0, 200),
        separated: index === 0,
        onPick: () => onSelect(snippet.aliases.includes(typed) ? typed : snippet.name),
      })),
    ];
  }, [onClose, onSelect, query, snippets]);

  // Without a match nothing is selected, so Enter sends a message that ends in "#123".
  const initialIndex = options.length > 1 ? 1 : query ? -1 : 0;
  return <ComposerPicker {...picker} label="Snippets" options={options} initialIndex={initialIndex} emptyText="" />;
}

const MAX_RECENT = 6;
const NO_HITS = { query: '', failed: false, folders: [] as MentionFile[], files: [] as MentionFile[] };

function FilePicker({ query, onSelect, ...picker }: PickerProps & { onSelect: (file: MentionFile) => void }) {
  const directory = useEffectiveDirectory() ?? '';
  const root = normalizeFilePath(directory);
  const tabs = useFilesViewTabsStore((state) => state.byRoot[root]);
  const searchFiles = useFileSearchStore((state) => state.searchFiles);
  const respectGitignore = !useFilesViewShowGitignored();
  const typed = query.trim().replace(/^\.?\/+/, '').toLowerCase();
  const search = useDebouncedValue(typed, 180);
  const [hits, setHits] = React.useState(NO_HITS);

  React.useEffect(() => {
    if (!directory || !search) {
      setHits(NO_HITS);
      return;
    }
    let current = true;
    const find = (type: 'file' | 'directory', limit: number) =>
      searchFiles(directory, search, limit, { includeHidden: true, respectGitignore, type });
    void Promise.all([find('directory', 20), find('file', 80)])
      .then(([folders, files]) => ({ query: search, failed: false, folders, files }), () => ({ ...NO_HITS, query: search, failed: true }))
      .then((found) => { if (current) setHits(found); });
    return () => { current = false; };
  }, [directory, respectGitignore, search, searchFiles]);

  const options = React.useMemo(() => {
    const recent = [...new Set([tabs?.selectedPath, ...[...(tabs?.openPaths ?? [])].reverse()])]
      .filter((path): path is string => Boolean(path))
      .map((path): MentionFile => ({
        path,
        name: path.slice(path.lastIndexOf('/') + 1),
        relativePath: path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path,
      }))
      .filter((file) => file.relativePath.toLowerCase().includes(typed))
      .slice(0, MAX_RECENT);
    const recentPaths = new Set(recent.map((file) => file.path));
    const files = hits.files.filter((file) => !recentPaths.has(file.path)).slice(0, 15);
    const folders = hits.folders.slice(0, 10);
    const row = (group: MentionFile[], icon: (file: MentionFile) => React.ReactNode) => (file: MentionFile, index: number): PickerOption => ({
      key: file.path,
      title: file.name,
      icon: icon(file),
      hint: file.relativePath.slice(0, -file.name.length).replace(/\/$/, ''),
      separated: index === 0 && group !== folders && (folders.length > 0 || group === files && recent.length > 0),
      onPick: () => onSelect(file),
    });
    const fileIcon = (file: MentionFile) => <FileTypeIcon filePath={file.path} className="size-3.5 shrink-0" />;
    return [
      ...folders.map(row(folders, () => <Icon name="folder-3-fill" className="size-3.5 shrink-0 text-primary/60" />)),
      ...recent.map(row(recent, fileIcon)),
      ...files.map(row(files, fileIcon)),
    ];
  }, [hits, onSelect, root, tabs, typed]);

  return (
    <ComposerPicker
      {...picker}
      label="Files"
      className="max-w-[640px]"
      options={options}
      loading={Boolean(directory) && hits.query !== typed}
      emptyText={hits.failed ? 'Files could not be searched' : typed ? 'No matches found' : 'Type to search files'}
    />
  );
}

/** The composer's three pickers, one at a time: `/` commands, `#` snippets and `@` files. */
export function ComposerAutocompletePopups({ open, onCommandSelect, onSnippetSelect, onFileSelect, ...picker }: ComposerAutocompletePopupsProps) {
  switch (open) {
    case 'command': return <CommandPicker {...picker} onSelect={onCommandSelect} />;
    case 'snippet': return <SnippetPicker {...picker} onSelect={onSnippetSelect} />;
    case 'mention': return <FilePicker {...picker} onSelect={onFileSelect} />;
    default: return null;
  }
}
