import React from 'react';
import {
  closestCenter,
  DndContext,
  MeasuringStrategy,
  MouseSensor,
  TouchSensor,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import { rectSortingStrategy, SortableContext, useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Icon } from '@/components/icon/Icon';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { useDeviceInfo } from '@/lib/device';
import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';
import { useDraftStarters, type PinnablePrompt, type Starter } from './useDraftStarters';

const TRASH_ID = '__draft-starter-trash__';

// The add button and the trash that takes its place are the same size, so
// starting a drag never shifts the row.
const ROUND_BUTTON =
  'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[var(--interactive-border)] bg-[var(--surface-elevated)] text-muted-foreground transition-colors';

/** `onRemove` is left out on phones, which drag a chip to the trash instead. */
const SortableChip = ({ starter, onInsert, onRemove }: { starter: Starter; onInsert: () => void; onRemove?: () => void }) => {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: starter.id });
  return (
    <div
      ref={setNodeRef}
      // Moved, never scaled, so the lifted chip keeps its own width.
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn('group/chip relative', isDragging && 'z-10 opacity-60')}
    >
      <button
        type="button"
        {...attributes}
        {...listeners}
        onClick={onInsert}
        // Starters stay quiet under the composer: no fill or border until hovered.
        className="group inline-flex touch-none select-none items-center gap-1.5 rounded-full border border-transparent px-2.5 py-1.5 typography-meta text-muted-foreground transition-colors hover:bg-[var(--interactive-hover)] hover:text-foreground"
      >
        <Icon name={starter.icon} className="h-3.5 w-3.5 shrink-0 opacity-70 transition-opacity group-hover:opacity-100" />
        <span className="whitespace-nowrap">{starter.label}</span>
      </button>
      {onRemove ? (
        <button
          type="button"
          onClick={onRemove}
          aria-label={`Remove ${starter.label}`}
          title="Remove"
          className="absolute -right-1.5 -top-1.5 flex h-4 w-4 items-center justify-center rounded-full border border-[var(--interactive-border)] bg-[var(--surface-elevated)] text-muted-foreground opacity-0 pointer-events-none hover:text-foreground focus-visible:opacity-100 group-hover/chip:pointer-events-auto group-hover/chip:opacity-100"
        >
          <Icon name="close" className="h-2.5 w-2.5" />
        </button>
      ) : null}
    </div>
  );
};

const Trash = () => {
  const { setNodeRef, isOver } = useDroppable({ id: TRASH_ID });
  return (
    <div ref={setNodeRef} className={cn(ROUND_BUTTON, isOver && 'border-destructive text-destructive')}>
      <Icon name="delete-bin" className="h-4 w-4" />
    </div>
  );
};

const AddStarter = ({ pinnable, onOpen, onPin }: { pinnable: PinnablePrompt[]; onOpen: () => void; onPin: (prompt: PinnablePrompt) => void }) => {
  const [open, setOpen] = React.useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) onOpen();
      }}
    >
      <DialogTrigger asChild>
        <button
          type="button"
          aria-label="Add a starter"
          title="Add a starter"
          className={cn(ROUND_BUTTON, 'hover:bg-[var(--interactive-hover)] hover:text-foreground')}
        >
          <Icon name="add" className="h-4 w-4" />
        </button>
      </DialogTrigger>
      <DialogContent className="gap-0 overflow-hidden p-0 sm:max-w-sm">
        <DialogHeader className="px-4 pb-2 pt-4 text-left">
          <DialogTitle>Add a starter</DialogTitle>
        </DialogHeader>
        <Command className="flex max-h-[60vh] min-h-0 flex-col">
          <CommandInput placeholder="Search prompts…" />
          <CommandList>
            <CommandEmpty>Nothing to add</CommandEmpty>
            <CommandGroup heading="Prompts">
              {pinnable.map((prompt) => (
                <CommandItem
                  key={prompt.name}
                  value={`${prompt.label} ${prompt.name}`}
                  onSelect={() => {
                    onPin(prompt);
                    setOpen(false);
                  }}
                >
                  <span className="truncate">{prompt.label}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
};

type DraftPresetChipsProps = {
  /** Gets the text of the starter that was clicked, to edit before sending. */
  onInsert: (text: string) => void;
  className?: string;
};

/**
 * The starters on the new-session screen: the global ones, then the project's.
 * Each group is reordered within itself. Both share one drag area, so the
 * phone's trash takes a chip from either.
 */
const Chips = ({ onInsert, className }: DraftPresetChipsProps) => {
  const { global, project, pinnable, refreshPrompts, pin, remove, move } = useDraftStarters();
  const { isMobile } = useDeviceInfo();
  const [isDragging, setIsDragging] = React.useState(false);
  const sensors = useSensors(
    // A small move starts a drag, so that a click still inserts.
    useSensor(MouseSensor, { activationConstraint: { distance: 8 } }),
    // A long press starts one: a tap inserts, a swipe scrolls.
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 6 } }),
  );

  const drop = ({ active, over }: DragEndEvent) => {
    setIsDragging(false);
    const starters = [...global, ...project];
    const starter = starters.find(({ id }) => id === active.id);
    if (!starter || !over || over.id === starter.id) return;
    if (over.id === TRASH_ID) remove(starter);
    else if (starters.some(({ id, scope }) => id === over.id && scope === starter.scope)) move(starter, String(over.id));
  };

  if (global.length + project.length + pinnable.length === 0) return null;
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      // The trash appears once a drag starts, so its place is measured then.
      measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
      onDragStart={() => setIsDragging(true)}
      onDragCancel={() => setIsDragging(false)}
      onDragEnd={drop}
    >
      <div className={cn('flex flex-wrap items-center justify-center gap-1', className)}>
        {[global, project].map((starters, group) => (
          <SortableContext key={group} items={starters} strategy={rectSortingStrategy}>
            {starters.map((starter) => (
              <SortableChip
                key={starter.id}
                starter={starter}
                onInsert={() => onInsert(starter.text)}
                onRemove={isMobile ? undefined : () => remove(starter)}
              />
            ))}
          </SortableContext>
        ))}
        {isMobile && isDragging ? <Trash /> : pinnable.length > 0 ? (
          <AddStarter pinnable={pinnable} onOpen={() => void refreshPrompts()} onPin={pin} />
        ) : null}
      </div>
    </DndContext>
  );
};

export const DraftPresetChips = (props: DraftPresetChipsProps) =>
  (useUIStore((state) => state.draftStartersVisible) ? <Chips {...props} /> : null);
