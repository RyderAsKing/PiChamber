import React from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ScrollShadow } from '@/components/ui/ScrollShadow';
import { OverlayScrollbar } from '@/components/ui/OverlayScrollbar';
import { Icon } from '@/components/icon/Icon';
import { useLastRequest } from '@/hooks/useLastRequest';
import type { GitStatus } from '@/lib/api/types';
import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';
import { ChangeRow, MoveButton } from './ChangeRow';
import { changesTreeRows } from './changesTree';
import { isConflictedStatusFile, type GitStatusFile } from './gitStatusPredicates';
import type { MoveDirection } from './useGitIndexMoves';

const GROUPS = [
  { id: 'staged', title: 'Staged', direction: 'unstage', symbol: '-', verb: 'Unstage' },
  { id: 'working', title: 'Changes', direction: 'stage', symbol: '+', verb: 'Stage' },
] as const;

const INDENT_PX = 14;
const VIRTUALIZE_FROM = 1000;
const DIVIDER = 'before:pointer-events-none before:absolute before:left-0 before:right-2 before:top-0 before:border-t before:border-border/60';

interface ChangesPanelProps {
  staged: GitStatusFile[];
  working: GitStatusFile[];
  diffStats: GitStatus['diffStats'];
  reverting: ReadonlySet<string>;
  onMove: (paths: string[], direction: MoveDirection) => void;
  onViewDiff: (path: string, staged: boolean) => void;
  onRevert: (path: string) => void;
  onRevertAll: (paths: string[]) => Promise<void>;
}

/** The changed files in two groups, staged and not, as a list or a folder tree. */
export const ChangesPanel: React.FC<ChangesPanelProps> = ({ diffStats, reverting, onMove, onViewDiff, onRevert, onRevertAll, ...filesOf }) => {
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const isTree = useUIStore((state) => state.gitChangesViewMode === 'tree');
  // Groups and top-level folders start open, deeper folders closed. This holds the ones switched.
  const [toggled, setToggled] = React.useState<ReadonlySet<string>>(new Set());
  const [pathsToRevert, setPathsToRevert] = React.useState<string[] | null>(null);
  const [isRevertingAll, setIsRevertingAll] = React.useState(false);
  const revertCount = useLastRequest(pathsToRevert)?.length ?? 0;

  const toggle = (key: string) => setToggled((last) => {
    const next = new Set(last);
    if (!next.delete(key)) next.add(key);
    return next;
  });

  const rows = GROUPS.flatMap((group, groupIndex) => {
    const files = filesOf[group.id];
    if (files.length === 0) return [];
    const isOpen = !toggled.has(group.id);
    const header = (
      <div className={cn('flex items-center gap-2 py-2 pr-2', groupIndex > 0 && filesOf.staged.length > 0 && 'mt-1 border-t border-border/40')}>
        <MoveButton label={`${group.verb} all changes`} symbol={group.symbol} onClick={() => onMove(files.map((file) => file.path), group.direction)} />
        <button
          type="button"
          onClick={() => toggle(group.id)}
          className="flex min-w-0 flex-1 items-center gap-2 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--interactive-focus-ring)]"
          aria-expanded={isOpen}
        >
          <h3 className="truncate typography-ui-header font-semibold text-foreground">{group.title}</h3>
          <span className="typography-meta text-muted-foreground">{files.length}</span>
          <Icon name="arrow-down-s" className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', !isOpen && '-rotate-90')} />
        </button>
      </div>
    );
    const folderKey = (path: string) => `${group.id} ${path}`;
    const items = !isOpen ? [] : isTree
      ? changesTreeRows(files, (path) => path.includes('/') === toggled.has(folderKey(path)))
      : files.map((file) => ({ kind: 'file' as const, depth: 0, file }));
    return [{ key: group.id, hasDivider: false, content: header }, ...items.map((item, index) => ({
      key: folderKey(item.kind === 'file' ? item.file.path : `${item.path}/`),
      hasDivider: index > 0,
      content: (
        <div style={{ paddingLeft: item.depth * INDENT_PX }}>
          {item.kind === 'file' ? (
            <ChangeRow
              file={item.file}
              isInTree={isTree}
              stats={diffStats?.[item.file.path]}
              moveButton={<MoveButton label={`${group.verb} ${item.file.path}`} symbol={group.symbol} onClick={() => onMove([item.file.path], group.direction)} />}
              onViewDiff={() => onViewDiff(item.file.path, group.id === 'staged')}
              onRevert={group.id === 'working' && !isConflictedStatusFile(item.file) ? () => onRevert(item.file.path) : undefined}
              isReverting={reverting.has(item.file.path)}
            />
          ) : (
            <div className="flex items-center gap-2 py-1.5 pr-2">
              <button
                type="button"
                onClick={() => toggle(folderKey(item.path))}
                className="flex min-w-0 flex-1 items-center gap-2 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--interactive-focus-ring)]"
                aria-expanded={item.isOpen}
              >
                <Icon name={item.isOpen ? 'folder-open-fill' : 'folder-3-fill'} className="size-4 shrink-0 text-primary/60" />
                <span className="min-w-0 flex-1 truncate typography-ui-label text-foreground" title={item.path}>{item.name}</span>
                <span className="shrink-0 typography-micro text-muted-foreground">{item.files.length}</span>
              </button>
              <MoveButton label={`${group.verb} all changes in ${item.path}`} symbol={group.symbol} onClick={() => onMove(item.files.map((file) => file.path), group.direction)} />
            </div>
          )}
        </div>
      ),
    }))];
  });
  // Last in the list, so it scrolls with the files it is about.
  rows.push({
    key: 'revert-all',
    hasDivider: false,
    content: (
      <div className="flex justify-end py-2 pr-2">
        <Button
          variant="ghost"
          size="sm"
          // A partly staged file is in both groups.
          onClick={() => setPathsToRevert([...new Set([...filesOf.staged, ...filesOf.working].map((file) => file.path))])}
          disabled={reverting.size > 0}
          className="gap-1.5 text-status-error hover:bg-status-error/10 hover:text-status-error"
        >
          <Icon name="arrow-go-back" className="size-3.5" />
          Revert all
        </Button>
      </div>
    ),
  });

  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: rows.length,
    enabled: rows.length >= VIRTUALIZE_FROM,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 34,
    overscan: 12,
    getItemKey: (index) => rows[index]?.key ?? index,
  });

  const revertAll = async () => {
    setIsRevertingAll(true);
    await onRevertAll(pathsToRevert ?? []);
    setIsRevertingAll(false);
    setPathsToRevert(null);
  };

  return (
    <>
      <div className="relative flex h-full min-h-0 w-full flex-col overflow-hidden">
        <ScrollShadow ref={scrollRef} className="overlay-scrollbar-target overlay-scrollbar-container min-h-0 w-full flex-1 overflow-x-hidden overflow-y-auto">
          {rows.length >= VIRTUALIZE_FROM ? (
            <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
              {virtualizer.getVirtualItems().map(({ index, start }) => (
                <div
                  key={rows[index].key}
                  data-index={index}
                  ref={virtualizer.measureElement}
                  className={cn('absolute left-0 top-0 w-full', rows[index].hasDivider && DIVIDER)}
                  style={{ transform: `translateY(${start}px)` }}
                >
                  {rows[index].content}
                </div>
              ))}
            </div>
          ) : (
            <div role="group" aria-label="Changed files">
              {rows.map(({ key, hasDivider, content }) => <div key={key} className={cn('relative', hasDivider && DIVIDER)}>{content}</div>)}
            </div>
          )}
        </ScrollShadow>
        <OverlayScrollbar containerRef={scrollRef} disableHorizontal />
      </div>

      <Dialog open={pathsToRevert !== null} onOpenChange={(open) => { if (!open && !isRevertingAll) setPathsToRevert(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Revert all changes?</DialogTitle>
            <DialogDescription>
              {`Revert ${revertCount} changed ${revertCount === 1 ? 'file' : 'files'}? This cannot be undone.`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setPathsToRevert(null)} disabled={isRevertingAll}>Cancel</Button>
            <Button variant="destructive" size="sm" onClick={() => void revertAll()} disabled={isRevertingAll}>
              {isRevertingAll ? 'Reverting...' : 'Revert all'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
};
