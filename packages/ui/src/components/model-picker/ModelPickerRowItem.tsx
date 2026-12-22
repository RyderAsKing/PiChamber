import React from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS as DndCSS } from '@dnd-kit/utilities';
import { Icon } from '@/components/icon/Icon';
import { ProviderLogo } from '@/components/ui/ProviderLogo';
import { mergeModelMetadataWithLiveModel } from '@/lib/modelMetadata';
import { cn } from '@/lib/utils';
import type { ModelMetadata } from '@/types';
import type { IndexSelectionStore } from './indexSelectionStore';
import { ModelPickerRowTooltip } from './ModelPickerRowTooltip';
import { formatTokens } from '@/components/chat/modelControlsMetadata';
import { getModelDisplayName } from './modelPickerRowHelpers';

export type ProviderModel = Record<string, unknown> & { id?: string; name?: string };

export type ModelPickerProvider = {
  id: string;
  name?: string;
  models?: ProviderModel[];
};

export type ModelPickerEntry = {
  model: ProviderModel;
  providerID: string;
  modelID: string;
};

export type SortableFavoriteHandleProps = {
  attributes: ReturnType<typeof useSortable>['attributes'];
  listeners: ReturnType<typeof useSortable>['listeners'];
  setActivatorNodeRef: ReturnType<typeof useSortable>['setActivatorNodeRef'];
  isDragging: boolean;
};

export const SortableFavoriteModelRow: React.FC<{
  id: string;
  children: (dragHandleProps: SortableFavoriteHandleProps) => React.ReactNode;
}> = ({ id, children }) => {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });

  return (
    <div
      ref={setNodeRef}
      style={{
        transform: DndCSS.Transform.toString(transform),
        transition,
      }}
      className={cn(isDragging && 'opacity-60')}
    >
      {children({ attributes, listeners, setActivatorNodeRef, isDragging })}
    </div>
  );
};

interface ModelPickerRowItemProps {
  entry: ModelPickerEntry;
  showProviderLogo: boolean;
  rowIndex: number;
  dragHandleProps?: SortableFavoriteHandleProps | null;
  selectionStore: IndexSelectionStore;
  modelsMetadata: Map<string, ModelMetadata>;
  selectedModel?: { providerID: string; modelID: string } | null;
  tooltipsEnabled?: boolean;
  isFavorite?: (entry: ModelPickerEntry) => boolean;
  onToggleFavorite?: (entry: ModelPickerEntry) => void;
  onSelect: (entry: ModelPickerEntry) => void;
  selectIndex: (index: number) => void;
  itemRefs: React.MutableRefObject<(HTMLDivElement | null)[]>;
  lastMousePositionRef: React.MutableRefObject<{ x: number; y: number } | null>;
  keyboardOwnsSelectionRef: React.MutableRefObject<boolean>;
  renderRowEnd?: (entry: ModelPickerEntry, state: { isHighlighted: boolean; isSelected: boolean }) => React.ReactNode;
}

export const ModelPickerRowItem: React.FC<ModelPickerRowItemProps> = ({
  entry,
  showProviderLogo,
  rowIndex,
  dragHandleProps,
  selectionStore,
  modelsMetadata,
  selectedModel,
  tooltipsEnabled = true,
  isFavorite,
  onToggleFavorite,
  onSelect,
  selectIndex,
  itemRefs,
  lastMousePositionRef,
  keyboardOwnsSelectionRef,
  renderRowEnd,
}) => {
  const metadata = mergeModelMetadataWithLiveModel(
    entry.providerID,
    entry.model,
    modelsMetadata.get(`${entry.providerID}/${entry.modelID}`)
  );
  const contextTokens = metadata?.limit?.context === undefined ? '' : formatTokens(metadata.limit.context);
  const isSelected = selectedModel?.providerID === entry.providerID && selectedModel.modelID === entry.modelID;
  const favorite = isFavorite?.(entry) ?? false;
  const favoriteLabel = favorite ? 'Unfavorite' : 'Favorite';

  // Only the two rows the highlight moves between redraw, not the whole list.
  const isHighlighted = React.useSyncExternalStore(
    React.useCallback((notify) => selectionStore.subscribeIndex(rowIndex, notify), [rowIndex, selectionStore]),
    () => selectionStore.getSnapshot() === rowIndex,
  );

  const handleMouseActivity = (event: React.MouseEvent) => {
    const nextPosition = { x: event.clientX, y: event.clientY };
    const previousPosition = lastMousePositionRef.current;
    const pointerMoved = !previousPosition || previousPosition.x !== nextPosition.x || previousPosition.y !== nextPosition.y;
    lastMousePositionRef.current = nextPosition;

    if (keyboardOwnsSelectionRef.current && (!previousPosition || !pointerMoved)) return;
    keyboardOwnsSelectionRef.current = false;
    selectIndex(rowIndex);
  };

  return (
    <ModelPickerRowTooltip metadata={metadata} active={tooltipsEnabled && isHighlighted}>
      <div
        ref={(el) => { itemRefs.current[rowIndex] = el; }}
        role="option"
        aria-selected={isSelected}
        tabIndex={-1}
        onClick={() => onSelect(entry)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onSelect(entry);
          }
        }}
        onMouseEnter={handleMouseActivity}
        onMouseMove={handleMouseActivity}
        className={cn(
          'w-full text-left px-2 py-1.5 rounded-md typography-meta flex items-center gap-2 cursor-pointer',
          isHighlighted ? 'bg-interactive-selection' : 'hover:bg-interactive-hover/50',
        )}
      >
        <div className="flex items-center gap-1.5 flex-1 min-w-0">
          {dragHandleProps ? (
            <button
              type="button"
              ref={dragHandleProps.setActivatorNodeRef}
              {...dragHandleProps.attributes}
              {...dragHandleProps.listeners}
              onClick={(event) => { event.preventDefault(); event.stopPropagation(); }}
              className="model-favorite-drag-handle flex size-4 flex-shrink-0 items-center justify-center text-muted-foreground hover:text-foreground"
              aria-label="Reorder favorite"
              title="Drag to reorder favorite"
            >
              <Icon name="draggable" className="size-3.5" />
            </button>
          ) : null}
          {showProviderLogo ? <ProviderLogo providerId={entry.providerID} className="h-3.5 w-3.5 flex-shrink-0" /> : null}
          <span className="font-medium truncate">{getModelDisplayName(entry.model)}</span>
          {contextTokens ? <span className="typography-micro text-muted-foreground flex-shrink-0">{contextTokens}</span> : null}
        </div>
        {renderRowEnd?.(entry, { isHighlighted, isSelected })}
        {isSelected ? <Icon name="check" className="h-4 w-4 text-primary flex-shrink-0" /> : null}
        {onToggleFavorite ? (
          <button
            type="button"
            onClick={(event) => { event.preventDefault(); event.stopPropagation(); onToggleFavorite(entry); }}
            className={cn('model-favorite-button flex h-4 w-4 items-center justify-center hover:text-primary/80 flex-shrink-0', favorite ? 'text-primary' : 'text-muted-foreground')}
            aria-label={favoriteLabel}
            title={favoriteLabel}
          >
            <Icon name={favorite ? 'star-fill' : 'star'} className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </div>
    </ModelPickerRowTooltip>
  );
};
