import React from 'react';
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { Icon } from '@/components/icon/Icon';
import { Input } from '@/components/ui/input';
import { ProviderLogo } from '@/components/ui/ProviderLogo';
import { ScrollableOverlay } from '@/components/ui/ScrollableOverlay';
import { useModelPickerSectionsStore } from '@/stores/useModelPickerSectionsStore';
import type { ModelMetadata } from '@/types';
import {
  ModelPickerRowItem,
  SortableFavoriteModelRow,
  type ModelPickerEntry,
  type ModelPickerProvider,
  type SortableFavoriteHandleProps,
} from './ModelPickerRowItem';
import { createIndexSelectionStore, type IndexSelectionStore } from './indexSelectionStore';
import {
  useModelPickerFilter,
  type HiddenModel,
} from './useModelPickerFilter';

export type {
  HiddenModel,
  ModelPickerEntry,
  ModelPickerProvider,
};

const STICKY_HEADER_OFFSET = 32;

const scrollIntoView = (container: HTMLElement | null, node: HTMLElement | null) => {
  if (!node) return;
  if (!container) {
    node.scrollIntoView({ block: 'nearest' });
    return;
  }

  const containerRect = container.getBoundingClientRect();
  const nodeRect = node.getBoundingClientRect();
  const top = nodeRect.top - containerRect.top + container.scrollTop;
  const bottom = top + nodeRect.height;
  const viewTop = container.scrollTop;
  const viewBottom = viewTop + container.clientHeight;
  const viewTopWithHeader = viewTop + STICKY_HEADER_OFFSET;
  const target = top < viewTopWithHeader
    ? top - STICKY_HEADER_OFFSET
    : bottom > viewBottom
      ? bottom - container.clientHeight
      : viewTop;
  const max = Math.max(0, container.scrollHeight - container.clientHeight);
  container.scrollTop = Math.max(0, Math.min(target, max));
};

export interface ModelPickerListProps {
  providers: ModelPickerProvider[];
  favoriteModels: ModelPickerEntry[];
  recentModels: ModelPickerEntry[];
  modelsMetadata: Map<string, ModelMetadata>;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  onSelect: (entry: ModelPickerEntry) => void;
  selectedModel?: { providerID: string; modelID: string } | null;
  hiddenModels?: HiddenModel[];
  /** Adds a first row that clears the choice, under this label. */
  noneLabel?: string;
  onSelectNone?: () => void;
  onEscape?: () => void;
  isFavorite?: (entry: ModelPickerEntry) => boolean;
  onToggleFavorite?: (entry: ModelPickerEntry) => void;
  renderRowEnd?: (entry: ModelPickerEntry, state: { isHighlighted: boolean; isSelected: boolean }) => React.ReactNode;
  onVariantKey?: (event: React.KeyboardEvent, entry: ModelPickerEntry) => boolean;
  onReorderFavorite?: (active: ModelPickerEntry, over: ModelPickerEntry) => void;
  tooltipsEnabled?: boolean;
}

export const ModelPickerList: React.FC<ModelPickerListProps> = ({
  providers,
  favoriteModels,
  recentModels,
  modelsMetadata,
  searchQuery,
  onSearchQueryChange,
  onSelect,
  selectedModel,
  hiddenModels = [],
  noneLabel,
  onSelectNone,
  onEscape,
  isFavorite,
  onToggleFavorite,
  renderRowEnd,
  onVariantKey,
  onReorderFavorite,
  tooltipsEnabled = true,
}) => {
  const selectionStoreRef = React.useRef<IndexSelectionStore | null>(null);
  if (!selectionStoreRef.current) selectionStoreRef.current = createIndexSelectionStore();
  const selectionStore = selectionStoreRef.current;
  const itemRefs = React.useRef<(HTMLDivElement | null)[]>([]);
  const scrollRef = React.useRef<HTMLElement | null>(null);
  const keyboardOwnsSelectionRef = React.useRef(false);
  const lastMousePositionRef = React.useRef<{ x: number; y: number } | null>(null);
  const collapsedRecord = useModelPickerSectionsStore((state) => state.collapsedSections);
  const toggleSection = useModelPickerSectionsStore((state) => state.toggleSection);
  const collapsedSections = React.useMemo(
    () => new Set(Object.keys(collapsedRecord).filter((key) => collapsedRecord[key])),
    [collapsedRecord],
  );
  const favoriteRowSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
  );

  const {
    filteredFavorites,
    filteredRecents,
    filteredProviders,
    flatModelList,
    favoriteLookup,
    syncStickyFade,
    blockStickyFadeInteraction,
  } = useModelPickerFilter({
    providers,
    favoriteModels,
    recentModels,
    searchQuery,
    hiddenModels,
    scrollRef,
    collapsedSections,
  });

  const hasResults = flatModelList.length > 0;
  const favoriteSortingEnabled = Boolean(onReorderFavorite) && searchQuery.trim().length === 0 && filteredFavorites.length > 1;

  React.useEffect(() => {
    selectionStore.set(0);
  }, [searchQuery, selectionStore]);

  const moveSelection = React.useCallback((direction: 1 | -1) => {
    const total = flatModelList.length;
    if (total === 0) return;
    keyboardOwnsSelectionRef.current = true;
    lastMousePositionRef.current = null;
    const currentIndex = selectionStore.getSnapshot();
    const nextIndex = (currentIndex + direction + total) % total;
    selectionStore.set(nextIndex);
    requestAnimationFrame(() => scrollIntoView(scrollRef.current, itemRefs.current[nextIndex]));
  }, [flatModelList, selectionStore]);

  const handleKeyDown = React.useCallback((event: React.KeyboardEvent) => {
    if (event.defaultPrevented) return;
    event.stopPropagation();
    if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      const selected = flatModelList[selectionStore.getSnapshot()];
      if (selected && onVariantKey?.(event, selected)) return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveSelection(1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveSelection(-1);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const selected = flatModelList[selectionStore.getSnapshot()];
      if (selected) onSelect(selected);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      onEscape?.();
    }
  }, [flatModelList, moveSelection, onEscape, onSelect, onVariantKey, selectionStore]);

  let currentFlatIndex = 0;

  const renderRow = (
    entry: ModelPickerEntry,
    keyPrefix: string,
    showProviderLogo: boolean,
    rowIndex: number,
    dragHandleProps?: SortableFavoriteHandleProps | null,
  ) => (
    <ModelPickerRowItem
      key={`${keyPrefix}-${entry.providerID}-${entry.modelID}`}
      entry={entry}
      showProviderLogo={showProviderLogo}
      rowIndex={rowIndex}
      dragHandleProps={dragHandleProps}
      selectionStore={selectionStore}
      modelsMetadata={modelsMetadata}
      selectedModel={selectedModel}
      tooltipsEnabled={tooltipsEnabled}
      isFavorite={isFavorite}
      onToggleFavorite={onToggleFavorite}
      onSelect={onSelect}
      selectIndex={selectionStore.set}
      itemRefs={itemRefs}
      lastMousePositionRef={lastMousePositionRef}
      keyboardOwnsSelectionRef={keyboardOwnsSelectionRef}
      renderRowEnd={renderRowEnd}
    />
  );

  const handleFavoriteDragEnd = (event: DragEndEvent) => {
    if (!onReorderFavorite) return;
    const { active, over } = event;
    if (!over || active.id === over.id) return;

    const activeFavorite = favoriteLookup.get(String(active.id));
    const overFavorite = favoriteLookup.get(String(over.id));
    if (!activeFavorite || !overFavorite) return;

    onReorderFavorite(activeFavorite, overFavorite);
  };

  /** One collapsible group; `rows` only runs, and only takes row numbers, while it is open. */
  const renderSection = (key: string, icon: React.ReactNode, label: React.ReactNode, rows: () => React.ReactNode) => {
    const collapsed = collapsedSections.has(key);
    return (
      <div key={key} className="relative overflow-hidden">
        <button
          type="button"
          aria-expanded={!collapsed}
          data-model-picker-sticky-header="true"
          className="typography-micro sticky top-0 z-20 flex w-full items-center gap-2 px-2 py-1.5 text-left font-semibold uppercase tracking-wider text-muted-foreground"
          onClick={() => toggleSection(key)}
        >
          {icon}
          <span className="min-w-0 truncate">{label}</span>
          <span className="ml-auto flex size-4 flex-shrink-0 items-center justify-center text-muted-foreground">
            <Icon name={collapsed ? 'arrow-right-s' : 'arrow-down-s'} className="size-4" />
          </span>
        </button>
        {collapsed ? null : rows()}
      </div>
    );
  };

  const renderRows = (entries: ModelPickerEntry[], keyPrefix: string, showProviderLogo: boolean) => (
    <div className="space-y-0.5 mt-0.5">
      {entries.map((entry) => renderRow(entry, keyPrefix, showProviderLogo, currentFlatIndex++))}
    </div>
  );

  const renderSortableFavorites = () => {
    const favoriteId = (entry: ModelPickerEntry) => `${entry.providerID}:${entry.modelID}`;
    return (
      <DndContext sensors={favoriteRowSensors} collisionDetection={closestCenter} onDragEnd={handleFavoriteDragEnd}>
        <SortableContext items={filteredFavorites.map(favoriteId)} strategy={verticalListSortingStrategy}>
          <div className="space-y-0.5 mt-0.5">
            {filteredFavorites.map((entry) => {
              const rowIndex = currentFlatIndex++;
              return (
                <SortableFavoriteModelRow key={favoriteId(entry)} id={favoriteId(entry)}>
                  {(dragHandleProps) => renderRow(entry, 'favorite', true, rowIndex, dragHandleProps)}
                </SortableFavoriteModelRow>
              );
            })}
          </div>
        </SortableContext>
      </DndContext>
    );
  };

  return (
    <div className="flex flex-col min-h-0">
      <div className="p-2 border-b">
        <Input
          placeholder="Search models"
          value={searchQuery}
          onChange={(event) => onSearchQueryChange(event.target.value)}
          onKeyDown={handleKeyDown}
          autoFocus
          className="h-8 typography-meta"
        />
      </div>

      <div
        className="relative flex flex-col min-h-0"
        onMouseDown={blockStickyFadeInteraction}
        onPointerDown={blockStickyFadeInteraction}
      >
        <ScrollableOverlay
          ref={scrollRef}
          className="max-h-[min(400px,calc(100dvh-12rem))] flex-1 p-2 space-y-3 min-h-0"
          onScroll={(event) => syncStickyFade(event.currentTarget)}
        >
          {onSelectNone ? (
            <div className="pb-1 border-b mb-1">
              <button
                type="button"
                onClick={onSelectNone}
                className="w-full text-left px-2 py-1.5 rounded-md typography-meta flex items-center gap-2 cursor-pointer hover:bg-interactive-hover/50"
              >
                <span className="font-medium text-muted-foreground">{noneLabel}</span>
                {!selectedModel ? <Icon name="check" className="h-4 w-4 text-primary ml-auto flex-shrink-0" /> : null}
              </button>
            </div>
          ) : null}

          {filteredFavorites.length > 0 ? renderSection(
            'favorites',
            <Icon name="star-fill" className="h-3.5 w-3.5 text-primary flex-shrink-0" />,
            'Favorites',
            () => (favoriteSortingEnabled ? renderSortableFavorites() : renderRows(filteredFavorites, 'favorite', true)),
          ) : null}

          {filteredRecents.length > 0 ? renderSection(
            'recent',
            <Icon name="history" className="h-3.5 w-3.5 flex-shrink-0" />,
            'Recent',
            () => renderRows(filteredRecents, 'recent', true),
          ) : null}

          {filteredProviders.map((provider) => renderSection(
            `provider:${provider.id}`,
            <ProviderLogo providerId={provider.id} className="h-3.5 w-3.5 flex-shrink-0" />,
            provider.name || provider.id,
            () => renderRows(
              provider.models.map((model) => ({ model, providerID: provider.id, modelID: model.id as string })),
              provider.id,
              false,
            ),
          ))}

          {!hasResults ? (
            <div className="p-4 text-center typography-meta text-muted-foreground">
              No models found
            </div>
          ) : null}
        </ScrollableOverlay>
      </div>
    </div>
  );
};
