import React from 'react';
import type { EditorView } from '@codemirror/view';

import { MobileSurfaceHeader } from '@/apps/MobileSurfaceHeader';
import { Icon } from '@/components/icon/Icon';
import { FileTypeIcon } from '@/components/icons/FileTypeIcon';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { CodeMirrorEditor } from '@/components/ui/CodeMirrorEditor';
import { ScrollableOverlay } from '@/components/ui/ScrollableOverlay';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { copyWithToast } from '@/lib/copyWithToast';
import { isFilePathWithinDirectory, normalizeFilePath } from '@/lib/path-utils';
import { codeLensExtension, type LspPosition } from '@/lib/lsp/codeLens';
import { fileUriToPath } from '@/lib/lsp/fileUri';
import { navigationExtension } from '@/lib/lsp/navigation';
import { useLspEditorExtension } from '@/lib/lsp/useLspEditorExtension';
import { getClientPlatform } from '@/lib/platform';
import { getProjectDisplayLabel } from '@/lib/projectDisplayLabel';
import { cn, getModifierLabel, hasModifier } from '@/lib/utils';
import { useGitStatus } from '@/stores/useGitStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useUIStore } from '@/stores/useUIStore';
import { GoToLineDialog } from '../GoToLineDialog';
import { FileActionsMenu, FileActionsToolbar, type FileAction } from './FileActions';
import { FileDocument } from './fileDocument';
import { FilePathBar } from './FilePathBar';
import { BinaryNotice, FileMessage, FormatPreview, ImagePreview, PdfPreview, SourceView, SvgPreview } from './FilePreview';
import { FileSaveConflictDialog } from './FileSaveConflictDialog';
import { classifyGitFileStatus } from './fileTreeStatus';
import { getDisplayPath, getFileName, joinPath } from './filesViewModel';
import { useCaretAboveKeyboard, useEditorExtensions, useRequestedPosition } from './useCodeEditor';
import { useViewMode, type FileFormat } from './useViewMode';

/** A longer file is shown cut, to read. */
const MAX_EDIT_CHARS = 200_000;
const AUTO_SAVE_DELAY_MS = 1500;
const CHECK_INTERVAL_MS = 2000;

/** What choosing the other way of showing the file is called. */
const SHOW_LABELS: Record<FileFormat, { preview: string; edit: string }> = {
  markdown: { preview: 'Show preview', edit: 'Show source' },
  html: { preview: 'Show page preview', edit: 'Show source' },
  json: { preview: 'Show as tree', edit: 'Show as text' },
  diagram: { preview: 'Show diagram', edit: 'Edit diagram source' },
  text: { preview: 'Read only', edit: 'Edit file' },
};

type FileEditorProps = {
  root: string;
  path: string;
  isVisible: boolean;
  wrapLines: boolean;
  onWrapLinesChange: (wrap: boolean) => void;
  /** On a phone, the way back to the folder the file is in. */
  onBack?: () => void;
};

/** The project's name, or the folder's own (a worktree, say), as the sidebar names it. */
const useRootLabel = (root: string) => {
  const project = useProjectsStore((state) => state.projects.find((entry) => normalizeFilePath(entry.path) === root));
  return project ? getProjectDisplayLabel(project) : getFileName(root);
};

/** One open file: where it is, what can be done with it, and its content to read or edit. */
export const FileEditor: React.FC<FileEditorProps> = ({ root, path, isVisible, wrapLines, onWrapLinesChange, onBack }) => {
  const { files } = useRuntimeAPIs();
  const document = React.useMemo(() => FileDocument.of(files, root, path), [files, root, path]);
  const file = React.useSyncExternalStore(document.subscribe, document.getState);
  const { format, mode, show, choose } = useViewMode(path);
  const autoSave = useUIStore((state) => state.autoSaveEnabled);
  const vimMode = useUIStore((state) => state.fileEditorKeymap === 'vim');
  const showsToolbar = useUIStore((state) => state.expandedEditorToolbar);
  const gitStatus = useGitStatus(root);
  const rootLabel = useRootLabel(root);
  const [view, setView] = React.useState<EditorView | null>(null);
  const [searchOpen, setSearchOpen] = React.useState(false);
  const [goingToLine, setGoingToLine] = React.useState(false);

  const isPhone = Boolean(onBack);
  const displayPath = getDisplayPath(root, path);
  const isInside = isFilePathWithinDirectory(path, root);
  const isReady = file.status === 'ready';
  // Android's web view cannot show a PDF, so there it is one more file to save.
  const kind = file.kind === 'pdf' && getClientPlatform() === 'android' ? 'binary' : file.kind;
  const canEdit = isReady && kind === 'text' && isInside && file.content.length <= MAX_EDIT_CHARS;
  const isEditing = canEdit && mode === 'edit';
  const isDirty = file.draft !== file.content;
  // Edits not saved yet can be saved from the preview too.
  const hasEdits = canEdit && (isEditing || isDirty || format === 'diagram');

  React.useEffect(() => document.open(), [document]);

  React.useEffect(() => {
    if (!isVisible) return;
    const check = () => { if (!window.document.hidden) void document.check(); };
    check();
    const timer = window.setInterval(check, CHECK_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [document, isVisible]);

  React.useEffect(() => {
    if (!autoSave || !isDirty || file.refused || file.saving) return;
    const timer = window.setTimeout(() => void document.save(), AUTO_SAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [autoSave, document, file.draft, file.refused, file.saving, isDirty]);

  React.useEffect(() => {
    if (!isVisible || !canEdit) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!hasModifier(event) || event.shiftKey || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === 's') void document.save();
      else if (key === 'f' && isEditing) setSearchOpen(true);
      else return;
      event.preventDefault();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [canEdit, document, isEditing, isVisible]);

  const showEditor = React.useCallback(() => show('edit'), [show]);
  useRequestedPosition({ path, ready: file.status !== 'loading', canEdit, editing: isEditing, showEditor, view });
  useCaretAboveKeyboard(isPhone ? view : null);
  const baseExtensions = useEditorExtensions(path, wrapLines);
  const lspExtension = useLspEditorExtension({
    directory: root,
    filePath: path,
    // Hidden keep-alive views must not hold an LSP plugin for the same URI.
    active: isEditing && isVisible && isInside && file.status === 'ready',
  });
  const revealLocation = React.useCallback((uri: string, position: LspPosition): boolean => {
    const targetPath = fileUriToPath(uri);
    if (!targetPath) return false;
    useUIStore.getState().setPendingFileNavigation({
      path: targetPath,
      line: position.line + 1,
      column: position.character + 1,
    });
    return true;
  }, []);
  const extensions = React.useMemo(() => [
    ...baseExtensions,
    ...(lspExtension ?? []),
    // Always attached: without an LSP plugin these stay idle.
    codeLensExtension(),
    navigationExtension({ revealLocation }),
  ], [baseExtensions, lspExtension, revealLocation]);

  const download = (intent?: 'share') => {
    files.downloadFile(path, intent && { intent }).catch(() => {
      toast.error(intent ? 'Could not share the file' : 'Operation failed');
    });
  };
  // Only on Android are saving and sharing two different things.
  const share = getClientPlatform() === 'android' ? () => download('share') : undefined;

  const other = mode === 'preview' ? 'edit' : 'preview';
  const canSwitch = isReady && kind === 'text' && (format !== 'text' || canEdit);
  const modifier = getModifierLabel();
  const groups: FileAction[][] = [
    hasEdits ? [
      ...(isDirty && !file.saving
        ? [{ label: 'Save now', icon: 'save-3' as const, hint: `${modifier}+S`, run: () => void document.save() }]
        : []),
      {
        label: 'Save automatically',
        icon: autoSave ? 'file-check-fill' : 'file-check',
        on: autoSave,
        run: () => useUIStore.getState().setAutoSaveEnabled(!autoSave),
      },
    ] : [],
    isReady && kind === 'text' ? [
      ...(canSwitch ? [{ label: SHOW_LABELS[format][other], icon: 'eye' as const, run: () => choose(other) }] : []),
      { label: 'Wrap long lines', icon: 'text-wrap', on: wrapLines, run: () => onWrapLinesChange(!wrapLines) },
      ...(isEditing ? [
        { label: 'Find in file', icon: 'search' as const, hint: `${modifier}+F`, run: () => setSearchOpen(true) },
        { label: 'Go to line', icon: 'menu-fold-2' as const, run: () => setGoingToLine(true) },
      ] : []),
    ] : [],
    [
      ...((kind === 'text' || kind === 'svg') && file.draft
        ? [{ label: 'Copy contents', icon: 'clipboard' as const, run: () => void copyWithToast(file.draft, 'contents') }]
        : []),
      { label: 'Copy path', icon: 'file-copy-2', run: () => void copyWithToast(displayPath, 'path') },
      { label: 'Download', icon: 'download', run: () => download() },
      ...(share ? [{ label: 'Share', icon: 'share' as const, run: share }] : []),
    ],
  ];

  const saving = file.saving ? 'Saving…' : isDirty && (!autoSave || file.refused) ? 'Unsaved' : null;
  const savingNote = saving ? <span className="shrink-0 px-1 typography-micro text-muted-foreground">{saving}</span> : null;

  const change = gitStatus?.files?.find((entry) => entry.path === displayPath);
  const status = change ? classifyGitFileStatus(change) : null;
  const showChanges = change && status !== 'git-deleted'
    ? () => {
      // A change that is all staged has nothing left in the working tree to show.
      const isStaged = !' ?'.includes(change.index) && change.working_dir === ' ';
      useUIStore.getState().openContextDiff(root, change.path, isStaged);
    }
    : undefined;

  const readOptions = document.readOptions;
  const version = String(file.version);
  const assetQuery = {
    path,
    directory: root,
    allowOutsideWorkspace: readOptions.allowOutsideWorkspace ? 'true' : undefined,
    outsideFileGrant: readOptions.outsideFileGrant,
    version,
  };

  const renderContent = () => {
    if (file.status === 'failed') return <FileMessage error>{file.error}</FileMessage>;
    if (file.status === 'loading') {
      // On a desktop it is there almost at once, and a mark would only flash.
      return isPhone ? (
        <div className="flex items-center gap-2 p-3 typography-ui text-muted-foreground"><WorkingMark className="size-4" />Loading...</div>
      ) : null;
    }
    if (kind === 'svg') return <SvgPreview path={path} source={file.content} />;
    if (kind === 'image') return <ImagePreview path={path} query={assetQuery} />;
    if (kind === 'pdf') return <PdfPreview path={path} query={assetQuery} />;
    if (kind === 'binary') return <BinaryNotice onDownload={() => download()} onShare={share} />;
    if (mode === 'preview' && format !== 'text') {
      return <FormatPreview format={format} path={path} root={root} text={file.draft} version={version} onEdit={(text) => { if (canEdit) document.edit(text); }} />;
    }
    if (isEditing) {
      return (
        <CodeMirrorEditor
          value={file.draft}
          onChange={(text) => document.edit(text)}
          vimMode={vimMode}
          extensions={extensions}
          className="h-full"
          onViewReady={setView}
          onViewDestroy={() => setView(null)}
          enableSearch
          searchOpen={searchOpen}
          onSearchOpenChange={setSearchOpen}
        />
      );
    }
    const isCut = file.draft.length > MAX_EDIT_CHARS;
    return <SourceView path={path} wrapLines={wrapLines} text={isCut ? `${file.draft.slice(0, MAX_EDIT_CHARS)}\n\n… truncated …` : file.draft} />;
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background text-foreground">
      <FileSaveConflictDialog document={document} file={file} />
      {isPhone ? (
        <MobileSurfaceHeader
          leading={(
            <Button type="button" variant="ghost" size="icon" aria-label="Back" onClick={onBack} style={{ touchAction: 'manipulation' }}>
              <Icon name="arrow-left" className="size-4" />
            </Button>
          )}
          icon={<FileTypeIcon filePath={path} className="size-4 shrink-0" />}
          title={getFileName(path)}
          actions={<>{savingNote}<FileActionsMenu path={displayPath} groups={groups} large /></>}
        />
      ) : (
        <FilePathBar
          path={displayPath}
          status={status}
          rootLabel={rootLabel}
          onRevealFolder={isInside ? (folder) => useUIStore.getState().revealInFileTree(folder ? joinPath(root, folder) : root) : undefined}
          onShowChanges={showChanges}
          className="border-b border-border/60"
        >
          {savingNote}
          {showsToolbar ? <FileActionsToolbar path={displayPath} groups={groups} /> : (
            <>
              {format === 'markdown' && canSwitch ? <PreviewToggle on={mode === 'preview'} onToggle={() => choose(other)} /> : null}
              <FileActionsMenu path={displayPath} groups={groups} />
            </>
          )}
        </FilePathBar>
      )}
      <div className="relative min-h-0 min-w-0 flex-1">
        {goingToLine && view ? <GoToLineDialog view={view} onClose={() => setGoingToLine(false)} /> : null}
        <ScrollableOverlay outerClassName="h-full min-w-0" className="h-full min-w-0">{renderContent()}</ScrollableOverlay>
      </div>
    </div>
  );
};

const PreviewToggle: React.FC<{ on: boolean; onToggle: () => void }> = ({ on, onToggle }) => {
  const label = on ? 'Switch to edit mode' : 'Switch to preview mode';
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          onClick={onToggle}
          className={cn('size-7 p-0', on
            ? 'bg-[var(--interactive-selection)] text-[var(--interactive-selection-foreground)] hover:bg-[var(--interactive-selection)]'
            : 'text-muted-foreground hover:text-foreground')}
          aria-label={label}
        >
          <Icon name={on ? 'eye' : 'eye-off'} className="size-4" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={6}>{label}</TooltipContent>
    </Tooltip>
  );
};
