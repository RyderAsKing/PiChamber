import React from 'react';

import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { FileTypeIcon } from '@/components/icons/FileTypeIcon';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { FileChangeMark, FolderChangeMark } from '@/components/views/files/FileChangeMark';
import type { FileStatus } from '@/components/views/files/fileChange';
import type { FileOperation } from '@/components/views/files/FileOperationDialog';
import { getFileName } from '@/components/views/files/filesViewModel';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { copyWithToast } from '@/lib/copyWithToast';
import { isDesktopLocalOriginActive, isDesktopShell } from '@/lib/desktop';
import { cn, getRevealLabel } from '@/lib/utils';
import { dragFile } from './dragFile';

type SidebarFileRowProps = {
  root: string;
  path: string;
  isFolder: boolean;
  isExpanded: boolean;
  isActive: boolean;
  status: FileStatus | null;
  /** Changed files inside a folder. */
  modified?: number;
  added?: number;
  onActivate: (path: string, isFolder: boolean) => void;
  onAsk: (kind: FileOperation['kind'], path: string) => void;
};

type Action = { label: string; icon: IconName; run: () => void };

/** One file or folder of the tree, with the same menu on right click and behind its button. */
export const SidebarFileRow = React.memo<SidebarFileRowProps>(({
  root, path, isFolder, isExpanded, isActive, status, modified = 0, added = 0, onActivate, onAsk,
}) => {
  const { files } = useRuntimeAPIs();
  const name = getFileName(path);

  const groups: Action[][] = [
    [
      { label: 'Rename', icon: 'edit', run: () => onAsk('rename', path) },
      { label: 'Copy path', icon: 'file-copy', run: () => void copyWithToast(path, 'path') },
      ...(isFolder ? [] : [{
        label: isDesktopShell() ? 'Save' : 'Download',
        icon: 'download' as const,
        run: () => { files.downloadFile(path, { directory: root }).catch(() => toast.error('Operation failed')); },
      }]),
      // Only the computer the files are on can show them.
      ...(isDesktopShell() && isDesktopLocalOriginActive() ? [{
        label: getRevealLabel(),
        icon: 'folder-received' as const,
        run: () => { files.revealPath(path).catch(() => toast.error('Failed to reveal path')); },
      }] : []),
    ],
    isFolder ? [
      { label: 'New file', icon: 'file-add', run: () => onAsk('createFile', path) },
      { label: 'New folder', icon: 'folder-add', run: () => onAsk('createFolder', path) },
    ] : [],
    [{ label: 'Delete', icon: 'delete-bin', run: () => onAsk('delete', path) }],
  ];
  const renderMenu = (Item: typeof ContextMenuItem | typeof DropdownMenuItem, Separator: React.ElementType) => (
    groups.filter((group) => group.length > 0).map((group, index) => (
      <React.Fragment key={group[0].label}>
        {index > 0 ? <Separator /> : null}
        {group.map((action) => (
          <Item key={action.label} onClick={action.run} className={action.label === 'Delete' ? 'text-destructive focus:text-destructive' : undefined}>
            <Icon name={action.icon} className="mr-2 size-4" /> {action.label}
          </Item>
        ))}
      </React.Fragment>
    ))
  );

  // The row's menu button takes the mark's place on hover.
  const markClassName = 'group-hover:invisible group-focus-within:invisible';
  return (
    <ContextMenu>
      <ContextMenuTrigger render={<div className="group relative flex items-center" />}>
        <button
          type="button"
          onClick={() => onActivate(path, isFolder)}
          draggable
          onDragStart={(event) => dragFile(event, root, path)}
          className={cn(
            'flex w-full cursor-grab items-center gap-1.5 rounded-md px-2 py-1 text-left text-foreground transition-colors select-none active:cursor-grabbing group-hover:pr-8 group-focus-within:pr-8',
            isActive ? 'bg-interactive-selection/70' : 'hover:bg-interactive-hover/40',
          )}
        >
          {isFolder
            ? <Icon name={isExpanded ? 'folder-open' : 'folder-3'} className="size-4 shrink-0 text-muted-foreground" />
            : <FileTypeIcon filePath={path} />}
          <span className="min-w-0 flex-1 truncate typography-meta" title={path}>{name}</span>
          {status ? <FileChangeMark status={status} className={markClassName} /> : null}
          {modified || added ? <FolderChangeMark badge={{ modified, added }} className={markClassName} /> : null}
        </button>
        <div className="absolute right-1 top-1/2 -translate-y-1/2 opacity-0 focus-within:opacity-100 group-hover:opacity-100">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" className="size-6" title="File menu" aria-label="File menu">
                <Icon name="more-2-fill" className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" side="bottom">{renderMenu(DropdownMenuItem, DropdownMenuSeparator)}</DropdownMenuContent>
          </DropdownMenu>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="min-w-[180px]">{renderMenu(ContextMenuItem, ContextMenuSeparator)}</ContextMenuContent>
    </ContextMenu>
  );
});
