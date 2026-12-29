import React from 'react';

import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { FileTypeIcon } from '@/components/icons/FileTypeIcon';
import { useOpenContextEditorFile } from '@/components/layout/context-panel/useOpenContextEditorFile';
import { openDraftMiniChat } from '@/components/session/openMiniChat';
import { useSessionPlaces } from '@/components/session/sidebar/hooks/useSessionPlaces';
import { useOrderedSessions } from '@/components/session/sidebar/hooks/useSwitcherItems';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from '@/components/ui/command';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { KeyHints } from '@/components/ui/KeyHints';
import { MiddleTruncate } from '@/components/ui/MiddleTruncate';
import { ProjectIcon } from '@/components/ui/ProjectIcon';
import { buildRuntimeContext, isPageAvailable } from '@/components/views/settings/settingsViewHelpers';
import { useDialogPresence } from '@/hooks/useDialogPresence';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useFileSearch } from '@/hooks/useFileSearch';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { resolveGlobalSessionDirectory } from '@/lib/chat/sessionDirectory';
import { getSessionDisplayTitle } from '@/lib/chat/sessionTitle';
import { canUseElectronDesktopIPC, isDesktopShell } from '@/lib/desktop';
import { useDeviceInfo } from '@/lib/device';
import { getProjectDisplayLabel } from '@/lib/projectDisplayLabel';
import { scoreByFuzzyQuery } from '@/lib/search/fuzzySearch';
import { sessionEvents } from '@/lib/sessionEvents';
import { getSettingsNavIcon, SETTINGS_PAGE_METADATA } from '@/lib/settings/metadata';
import { formatShortcutForDisplay, getEffectiveShortcutCombo } from '@/lib/shortcuts';
import { cn } from '@/lib/utils';
import { useGitStore } from '@/stores/useGitStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useUIStore } from '@/stores/useUIStore';
import { useSessionUIStore } from '@/sync/session-ui-store';

interface PaletteRow {
  id: string;
  title: string;
  icon: React.ReactNode;
  /** What the typed text is looked for in, when that is more than the title. */
  searchText?: string;
  shortcutId?: string;
  /** Quiet text at the end of the row. */
  detail?: string | null;
  branch?: string | null;
  run: () => void;
}

interface PaletteGroup {
  heading: string;
  rows: PaletteRow[];
  /** How well its best row matches; the smallest comes first. */
  score: number;
}

/** The rows that match the typed text. Commands and settings match by word, names also by a near miss. */
const search = (heading: string, rows: PaletteRow[], query: string, options: { threshold?: number; noFuzzy?: boolean }): PaletteGroup => {
  const matches = scoreByFuzzyQuery(rows, query, (row) => row.searchText ?? row.title, { limit: 7, ...options });
  return { heading, rows: matches.map((match) => match.item), score: matches[0]?.score ?? Infinity };
};

/** The server already searched the files, so every hit stays; the best names lead. */
const rankFiles = (rows: PaletteRow[], query: string): PaletteGroup => {
  const matches = scoreByFuzzyQuery(rows, query, (row) => row.searchText ?? row.title, { threshold: 0.4 });
  return { heading: 'Files', rows: [...new Set([...matches.map((match) => match.item), ...rows])], score: matches[0]?.score ?? 1 };
};

const useCommandRows = (directory: string): PaletteRow[] => React.useMemo(() => {
  const ui = useUIStore.getState();
  const command = (id: string, title: string, icon: IconName, run: () => void, shortcutId?: string): PaletteRow => ({ id, title, icon: <Icon name={icon} />, run, shortcutId });
  return [
    command('new-session', 'New session', 'chat-new', () => useSessionUIStore.getState().openNewSessionDraft(), 'new_chat'),
    ...(canUseElectronDesktopIPC() ? [command('new-mini-chat', 'New Mini Chat window', 'window', openDraftMiniChat, 'new_mini_chat')] : []),
    // Found by the names its dialog and buttons use, too.
    { ...command('add-project', 'Add new project', 'folder-add', () => sessionEvents.requestDirectoryDialog()), searchText: 'Add new project Add project Add folder' },
    command('toggle-sidebar', 'Toggle sidebar', 'layout-left', ui.toggleSidebar, 'toggle_sidebar'),
    ...(directory ? [
      command('toggle-terminal', 'Toggle terminal', 'terminal-box', () => ui.openContextSurface(directory, 'terminal'), 'toggle_terminal'),
      command('context-usage', 'Show context usage', 'pie-chart', () => ui.openContextOverview(directory)),
    ] : []),
    command('open-settings', 'Open settings…', 'settings-3', () => ui.setSettingsDialogOpen(true), 'open_settings'),
  ];
}, [directory]);

const useSettingsRows = (isMobile: boolean): PaletteRow[] => React.useMemo(() => {
  const context = buildRuntimeContext(isDesktopShell(), isMobile);
  return SETTINGS_PAGE_METADATA.filter((page) => page.slug !== 'home' && isPageAvailable(page, context)).map((page) => ({
    id: `settings:${page.slug}`,
    title: page.title,
    icon: <Icon name={getSettingsNavIcon(page.slug) ?? 'settings-3'} />,
    searchText: `${page.title} ${page.group} ${(page.keywords ?? []).join(' ')}`,
    run: () => {
      const { setSettingsPage, setSettingsDialogOpen } = useUIStore.getState();
      setSettingsPage(page.slug);
      setSettingsDialogOpen(true);
    },
  }));
}, [isMobile]);

const useSessionRows = (): PaletteRow[] => {
  const sessions = useOrderedSessions();
  const placeOf = useSessionPlaces();
  return React.useMemo(() => sessions.map((session) => {
    const { projectLabel, branchLabel } = placeOf(session);
    return {
      id: `session:${session.id}`,
      title: getSessionDisplayTitle(session),
      icon: <Icon name="chat-ai-3" />,
      detail: projectLabel,
      branch: branchLabel,
      run: () => useSessionUIStore.getState().setCurrentSession(session.id, resolveGlobalSessionDirectory(session)),
    };
  }), [placeOf, sessions]);
};

const useFolderRows = (): PaletteRow[] => {
  const projects = useProjectsStore((state) => state.projects);
  return React.useMemo(() => projects.map((project) => {
    const title = getProjectDisplayLabel(project);
    return {
      id: `project:${project.id}`,
      title,
      icon: <ProjectIcon directory={project.path} label={title} />,
      searchText: `${title} ${project.path}`,
      detail: project.path,
      run: () => useSessionUIStore.getState().openNewSessionDraft({ selectedProjectId: project.id, directoryOverride: project.path }),
    };
  }), [projects]);
};

/** Branch names show once a folder's git state is known, so it is read for the sessions on screen. */
const useBranchesOf = (rows: readonly PaletteRow[]) => {
  const { git } = useRuntimeAPIs();
  const shown = rows.map((row) => row.id.replace('session:', '')).join('\0');
  React.useEffect(() => {
    if (!git || !shown) return;
    const { getDirectoryForSession } = useSessionUIStore.getState();
    const directories = new Set(shown.split('\0').map((id) => getDirectoryForSession(id)));
    for (const directory of directories) {
      if (directory) void useGitStore.getState().ensureStatus(directory, git);
    }
  }, [git, shown]);
};

/**
 * The palette reads every session, branch and project to build its lists, so a
 * closed one is not mounted: it would redo that work on each store change with
 * nothing on screen.
 */
export const CommandPalette: React.FC = () => {
  const { isPresent, onOpenChangeComplete } = useDialogPresence(useUIStore((state) => state.isCommandPaletteOpen));
  return isPresent ? <CommandPaletteDialog onOpenChangeComplete={onOpenChangeComplete} /> : null;
};

const CommandPaletteDialog: React.FC<{ onOpenChangeComplete: (open: boolean) => void }> = ({ onOpenChangeComplete }) => {
  const isOpen = useUIStore((state) => state.isCommandPaletteOpen);
  const setOpen = useUIStore((state) => state.setCommandPaletteOpen);
  const shortcutOverrides = useUIStore((state) => state.shortcutOverrides);
  const { isMobile } = useDeviceInfo();
  const directory = useEffectiveDirectory() ?? '';
  const openFile = useOpenContextEditorFile(directory);

  // Cleared on open, not on close, so the rows stay through the closing animation.
  const [query, setQuery] = React.useState('');
  React.useEffect(() => {
    if (isOpen) setQuery('');
  }, [isOpen]);
  const typed = query.trim();

  const commands = useCommandRows(directory);
  const settings = useSettingsRows(isMobile);
  const sessions = useSessionRows();
  const folders = useFolderRows();
  const { files, searching } = useFileSearch({ directory, query, files: 10, includeHidden: false });

  const groups = React.useMemo<PaletteGroup[]>(() => {
    if (!typed) {
      return [{ heading: 'Commands', rows: commands, score: 0 }, { heading: 'Sessions', rows: sessions.slice(0, 5), score: 0 }];
    }
    const fileRows = files.map((file): PaletteRow => ({
      id: `file:${file.path}`,
      title: file.name,
      icon: <FileTypeIcon filePath={file.path} />,
      searchText: `${file.name} ${file.relativePath}`,
      detail: file.relativePath.slice(0, -file.name.length).replace(/\/$/, ''),
      run: () => void openFile(file.path),
    }));
    return [
      search('Commands', commands, typed, { noFuzzy: true }),
      search('Settings', settings, typed, { noFuzzy: true }),
      search('Sessions', sessions, typed, { threshold: 0.2 }),
      rankFiles(fileRows, typed),
      search('Projects', folders, typed, { threshold: 0.4 }),
    ].filter((group) => group.rows.length > 0).sort((a, b) => a.score - b.score);
  }, [commands, files, folders, openFile, sessions, settings, typed]);
  useBranchesOf(groups.find((group) => group.heading === 'Sessions')?.rows ?? []);

  return (
    <Dialog open={isOpen} onOpenChange={setOpen} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogHeader className="sr-only">
        <DialogTitle>Command palette</DialogTitle>
        <DialogDescription>Search files, sessions, and commands.</DialogDescription>
      </DialogHeader>
      <DialogContent
        showCloseButton={false}
        className={cn(
          'w-full max-w-xl gap-0 self-start overflow-hidden rounded-2xl p-0',
          // Same frame as the Add folder palette: anchored near the top, so a
          // longer result list only moves the bottom edge.
          'mt-[max(env(safe-area-inset-top),0.25rem)] max-h-[calc(100%-0.5rem)] sm:mt-[10vh] sm:max-h-[80vh]',
        )}
      >
        <Command
          shouldFilter={false}
          className={cn(
            'rounded-none',
            '[&_[data-slot=command-input-wrapper]]:h-12 [&_[data-slot=command-input-wrapper]]:border-border/60 [&_[data-slot=command-input-wrapper]]:px-3.5',
            // The typography-* classes are plain CSS and take no variants, so
            // descendants get the matching font-size tokens directly.
            '[&_[cmdk-input]]:h-12 [&_[cmdk-input]]:text-[length:var(--text-markdown)] md:[&_[cmdk-input]]:text-[length:var(--text-ui-label)]',
            '[&_[cmdk-list]]:p-1.5 [&_[cmdk-group]]:p-0 [&_[cmdk-group]+[cmdk-group]]:mt-1',
            '[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:pt-1.5 [&_[cmdk-group-heading]]:text-[length:var(--text-micro)]',
            '[&_[cmdk-item]]:gap-2.5 [&_[cmdk-item]]:px-2.5 [&_[cmdk-item]]:py-1.5 [&_[cmdk-item]]:text-[length:var(--text-ui-label)]',
          )}
        >
          <CommandInput value={query} onValueChange={setQuery} placeholder="Search files, sessions, commands..." />
          <CommandList>
            {searching ? null : <CommandEmpty>No results found.</CommandEmpty>}
            {groups.map(({ heading, rows }) => (
              <CommandGroup key={heading} heading={heading}>
                {rows.map((row) => (
                  <CommandItem key={row.id} value={row.id} onSelect={() => { setOpen(false); row.run(); }}>
                    {row.icon}
                    <span className="min-w-0 truncate">{row.title}</span>
                    {row.shortcutId ? (
                      <CommandShortcut>{formatShortcutForDisplay(getEffectiveShortcutCombo(row.shortcutId, shortcutOverrides))}</CommandShortcut>
                    ) : null}
                    {/* Folder and branch give way before the title does. */}
                    {row.detail || row.branch ? (
                      <span className="ml-auto inline-flex min-w-0 max-w-[45%] shrink items-center gap-1.5 text-muted-foreground typography-meta">
                        {row.detail ? <MiddleTruncate value={row.detail} /> : null}
                        {row.branch ? (
                          <span className="inline-flex min-w-0 items-center gap-1">
                            <Icon name="git-branch" className="size-3.5 shrink-0" />
                            <MiddleTruncate value={row.branch} />
                          </span>
                        ) : null}
                      </span>
                    ) : null}
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
            {searching ? <div className="px-3 py-2 typography-meta text-muted-foreground">Searching files...</div> : null}
          </CommandList>
        </Command>
        {isMobile ? null : (
          <div className="flex min-h-10 shrink-0 items-center border-t border-border/60 bg-[var(--surface-muted)]/40 px-3 py-2 typography-micro text-muted-foreground">
            <KeyHints hints={[
              { keys: ['↑', '↓'], label: 'Navigate' },
              { keys: ['↵'], label: 'Open' },
              { keys: ['Esc'], label: 'Close', onSelect: () => setOpen(false) },
            ]} />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
};
