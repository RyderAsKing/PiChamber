import React from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { useStore, type StoreApi } from 'zustand';
import { Icon } from '@/components/icon/Icon';
import { ProviderLogo } from '@/components/ui/ProviderLogo';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { formatTokens } from '@/lib/contextUsage';
import { cn } from '@/lib/utils';
import { useConfigStore } from '@/stores/useConfigStore';
import { useUIStore } from '@/stores/useUIStore';
import { ModelDetails } from './ModelDetails';
import { modelKey, type ModelPickerEntry, type ModelRef } from './useModelGroups';

const TOOLTIP_DELAY_MS = 450;

export const FavoriteButton: React.FC<ModelRef & { className?: string }> = ({ providerID, modelID, className }) => {
  const favorite = useUIStore((state) => state.isFavoriteModel(providerID, modelID));
  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        useUIStore.getState().toggleFavoriteModel(providerID, modelID);
      }}
      className={cn('model-favorite-button flex shrink-0 items-center justify-center hover:text-primary/80', favorite ? 'text-primary' : 'text-muted-foreground', className)}
      aria-label={favorite ? 'Unfavorite' : 'Favorite'}
      title={favorite ? 'Remove from favorites' : 'Add to favorites'}
    >
      <Icon name={favorite ? 'star-fill' : 'star'} className="size-full" />
    </button>
  );
};

interface ModelPickerRowProps {
  entry: ModelPickerEntry;
  providerName: string;
  showProviderLogo: boolean;
  index: number;
  /** Which row the keyboard or pointer is on. */
  highlight: StoreApi<number>;
  isSelected: boolean;
  onSelect: (entry: ModelPickerEntry) => void;
  renderRowEnd?: (entry: ModelPickerEntry, state: { isHighlighted: boolean; isSelected: boolean }) => React.ReactNode;
  dragHandle?: React.ReactNode;
}

export const ModelPickerRow: React.FC<ModelPickerRowProps> = ({
  entry, providerName, showProviderLogo, index, highlight, isSelected, onSelect, renderRowEnd, dragHandle,
}) => {
  useConfigStore((state) => state.modelsMetadata);
  const metadata = useConfigStore.getState().getModelMetadata(entry.providerID, entry.modelID);
  // Only the two rows the highlight moves between redraw, not the whole list.
  const isHighlighted = useStore(highlight, (highlighted) => highlighted === index);
  const [showsDetails, setShowsDetails] = React.useState(false);

  React.useEffect(() => {
    if (!isHighlighted) return;
    const timer = window.setTimeout(() => setShowsDetails(true), TOOLTIP_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      setShowsDetails(false);
    };
  }, [isHighlighted]);

  return (
    <Tooltip open={showsDetails && Boolean(metadata)} onOpenChange={() => {}}>
      <TooltipTrigger asChild>
        <div
          role="option"
          aria-selected={isSelected}
          data-model-row={index}
          tabIndex={-1}
          onClick={() => onSelect(entry)}
          // Rows scrolling under a pointer at rest report no movement, and leave the highlight to the keyboard.
          onMouseMove={(event) => { if (event.movementX || event.movementY) highlight.setState(index, true); }}
          className={cn(
            'typography-meta flex w-full scroll-mt-8 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left',
            isHighlighted && 'bg-interactive-selection',
          )}
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            {dragHandle}
            {showProviderLogo ? <ProviderLogo providerId={entry.providerID} className="size-3.5 shrink-0" /> : null}
            <span className="truncate font-medium">{entry.name}</span>
            {metadata?.limit?.context ? <span className="typography-micro shrink-0 text-muted-foreground">{formatTokens(metadata.limit.context)}</span> : null}
          </div>
          {renderRowEnd?.(entry, { isHighlighted, isSelected })}
          {isSelected ? <Icon name="check" className="size-4 shrink-0 text-primary" /> : null}
          <FavoriteButton providerID={entry.providerID} modelID={entry.modelID} className="size-3.5" />
        </div>
      </TooltipTrigger>
      {showsDetails ? (
        <TooltipContent side="right" align="center" sideOffset={8} className="pointer-events-none z-[999]">
          <ModelDetails name={entry.name} providerName={providerName} metadata={metadata} />
        </TooltipContent>
      ) : null}
    </Tooltip>
  );
};

export const SortableModelPickerRow: React.FC<Omit<ModelPickerRowProps, 'dragHandle'>> = (props) => {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: modelKey(props.entry) });
  return (
    <div ref={setNodeRef} style={{ transform: CSS.Translate.toString(transform), transition }} className={cn(isDragging && 'opacity-60')}>
      <ModelPickerRow
        {...props}
        dragHandle={(
          <button
            type="button"
            ref={setActivatorNodeRef}
            {...attributes}
            {...listeners}
            onClick={(event) => event.stopPropagation()}
            className="model-favorite-drag-handle flex size-4 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground"
            aria-label="Reorder favorite"
            title="Drag to reorder favorite"
          >
            <Icon name="draggable" className="size-3.5" />
          </button>
        )}
      />
    </div>
  );
};
