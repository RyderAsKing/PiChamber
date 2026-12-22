import React from 'react';
import { DndContext } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Icon } from '@/components/icon/Icon';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu';
import { MiddleTruncate } from '@/components/ui/MiddleTruncate';
import { ProjectIcon } from '@/components/ui/ProjectIcon';
import { WorkingMark } from '@/components/ui/WorkingMark';
import type { GitWorktree } from '@/lib/api/types';
import { sessionEvents } from '@/lib/sessionEvents';
import { cn } from '@/lib/utils';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useSidebarSpaceStore } from '@/stores/useSidebarSpaceStore';
import { useWorktreeProjects } from '@/stores/useWorktreeStore';
import { useBusyDirectories } from './hooks/useBusyDirectories';
import { useFolderSorting } from './hooks/useFolderSorting';
import { useSidebar } from './sidebarContext';
import { worktreeLabel, type WorktreesByProject } from './sidebarSections';
import type { SidebarProject } from './types';
import { sidebarRowIconClassName, sidebarRowLabelClassName } from './utils';

interface SpaceRowProps {
  selected: boolean;
  icon: React.ReactNode;
  label: React.ReactNode;
  onClick: () => void;
  title?: string;
  indented?: boolean;
  /** Marks at the end of the row. */
  children?: React.ReactNode;
  /** Items of the row's menu, from a right click or a long press. */
  menu?: React.ReactNode;
}

const SpaceRow: React.FC<SpaceRowProps> = ({ selected, icon, label, onClick, title, indented = false, children, menu }) => {
  const { mobileVariant } = useSidebar();
  const row = (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-pressed={selected}
      style={{ touchAction: 'manipulation' }}
      className={cn(
        'relative flex w-full items-center gap-1.5 rounded-xl px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
        mobileVariant && 'py-1.5',
        indented && 'pl-6',
        selected ? 'bg-interactive-selection text-foreground' : 'text-muted-foreground hover:bg-interactive-hover hover:text-foreground',
      )}
    />
  );
  const content = (
    <>
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        {icon}
        {typeof label === 'string' ? <span className={sidebarRowLabelClassName}>{label}</span> : label}
      </span>
      {children ? <span className="ml-1 flex shrink-0 items-center gap-1">{children}</span> : null}
    </>
  );
  if (!menu) return React.cloneElement(row, undefined, content);
  return (
    <ContextMenu>
      <ContextMenuTrigger render={row}>{content}</ContextMenuTrigger>
      <ContextMenuContent className="min-w-[160px]">{menu}</ContextMenuContent>
    </ContextMenu>
  );
};

const working = <WorkingMark size="sm" className="shrink-0 text-primary" />;

interface FolderSpaceProps {
  project: SidebarProject;
  worktrees: readonly GitWorktree[];
  isBusy: (path: string) => boolean;
  sortable: boolean;
  onSelect: (project: SidebarProject, worktreePath: string | null) => void;
  onEdit: (projectId: string) => void;
  onCloseWorktree: (project: SidebarProject, worktree: GitWorktree) => void;
}

const FolderSpace: React.FC<FolderSpaceProps> = ({ project, worktrees, isBusy, sortable, onSelect, onEdit, onCloseWorktree }) => {
  const expanded = useSidebarSpaceStore((state) => state.selectedSpaceId === project.id);
  const selectedWorktree = useSidebarSpaceStore((state) => state.selectedWorktreePath);
  const worktreeError = useWorktreeProjects().get(project.normalizedPath)?.error;
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: project.id, disabled: !sortable });
  // Open, the folder speaks for its own checkout; closed, for its worktrees too.
  const isWorking = isBusy(project.normalizedPath) || (!expanded && worktrees.some((worktree) => isBusy(worktree.path)));
  return (
    <>
      <div ref={setNodeRef} style={{ transform: CSS.Translate.toString(transform), transition }} className={cn(isDragging && 'opacity-60')}>
        <SpaceRow
          selected={expanded && !selectedWorktree}
          onClick={() => onSelect(project, null)}
          label={project.label}
          icon={(
            // Without dnd-kit's `attributes`: their role="button" gets a 36px minimum
            // width on phones, which would indent the label.
            <span
              className={cn('inline-flex size-4 shrink-0 items-center justify-center', sortable && 'cursor-grab touch-none select-none active:cursor-grabbing')}
              aria-label={sortable ? `Reorder ${project.label}` : undefined}
              {...(sortable ? listeners : undefined)}
            >
              <ProjectIcon directory={project.normalizedPath} label={project.label} className={sidebarRowIconClassName} />
            </span>
          )}
          menu={(
            <>
              <ContextMenuItem onClick={() => onEdit(project.id)}><Icon name="edit" className="mr-2 size-3.5" />Edit folder</ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem
                onClick={() => useProjectsStore.getState().removeProject(project.id)}
                className="text-destructive focus:text-destructive"
              >
                <Icon name="close" className="mr-2 size-3.5" />Close folder
              </ContextMenuItem>
            </>
          )}
        >
          {isWorking ? working : null}
          {worktreeError ? (
            <span title={worktreeError} aria-label="Worktree discovery failed">
              <Icon name="error-warning" className="size-4 text-[var(--status-warning)]" />
            </span>
          ) : null}
          {worktrees.length > 0 ? <Icon name={expanded ? 'arrow-down-s' : 'arrow-right-s'} className="size-4 text-muted-foreground" /> : null}
        </SpaceRow>
      </div>
      {expanded ? worktrees.map((worktree) => {
        const label = worktreeLabel(worktree);
        const worktreeIsWorking = isBusy(worktree.path);
        return (
          <SpaceRow
            key={worktree.path}
            indented
            selected={selectedWorktree === worktree.path}
            onClick={() => onSelect(project, worktree.path)}
            title={worktree.path}
            icon={<Icon name="git-branch" className={cn(sidebarRowIconClassName, 'text-muted-foreground')} />}
            label={worktree.branch ? <MiddleTruncate value={label} showTitle={false} className="typography-ui-label font-normal" /> : label}
            menu={(
              <ContextMenuItem
                title={worktreeIsWorking ? 'Stop the active session before closing this worktree.' : undefined}
                onClick={() => onCloseWorktree(project, worktree)}
                className="text-destructive focus:text-destructive"
              >
                <Icon name="close" className="mr-2 size-3.5" />Close worktree
              </ContextMenuItem>
            )}
          >
            {worktreeIsWorking ? working : null}
          </SpaceRow>
        );
      }) : null}
    </>
  );
};

/** The Workspace view's folder picker: All sessions, or one folder and its worktrees. */
export const SidebarSpacesBar: React.FC<{
  projects: readonly SidebarProject[];
  worktreesByProject: WorktreesByProject;
  /** Shows a folder, one of its worktrees, or every session for `null`. */
  onSelect: (project: SidebarProject | null, worktreePath: string | null) => void;
  onEdit: (projectId: string) => void;
  onCloseWorktree: (project: SidebarProject, worktree: GitWorktree) => void;
}> = ({ projects, worktreesByProject, onSelect, ...actions }) => {
  const allSelected = useSidebarSpaceStore((state) => state.selectedSpaceId === null);
  const isBusy = useBusyDirectories();
  const sorting = useFolderSorting();
  return (
    <div className="select-none space-y-0.5 border-b border-border/40 px-2 pb-2 pt-1">
      <SpaceRow
        selected={allSelected}
        onClick={() => onSelect(null, null)}
        icon={<Icon name="chat-history" className={sidebarRowIconClassName} />}
        label="All sessions"
      />
      <DndContext {...sorting}>
        <SortableContext items={projects.map((project) => project.id)} strategy={verticalListSortingStrategy}>
          {projects.map((project) => (
            <FolderSpace
              key={project.id}
              project={project}
              worktrees={worktreesByProject.get(project.normalizedPath) ?? []}
              isBusy={isBusy}
              sortable={projects.length > 1}
              onSelect={onSelect}
              {...actions}
            />
          ))}
        </SortableContext>
      </DndContext>
      <SpaceRow
        selected={false}
        onClick={() => sessionEvents.requestDirectoryDialog()}
        icon={<Icon name="add" className={sidebarRowIconClassName} />}
        label="Add folder"
      />
    </div>
  );
};
