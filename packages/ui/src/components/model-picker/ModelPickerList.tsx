import React from 'react';
import { DndContext, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { createStore } from 'zustand';
import { Icon } from '@/components/icon/Icon';
import { Input } from '@/components/ui/input';
import { ProviderLogo } from '@/components/ui/ProviderLogo';
import { ScrollableOverlay } from '@/components/ui/ScrollableOverlay';
import { useConfigStore } from '@/stores/useConfigStore';
import { useModelPickerSectionsStore } from '@/stores/useModelPickerSectionsStore';
import { useUIStore } from '@/stores/useUIStore';
import { ModelPickerRow, SortableModelPickerRow } from './ModelPickerRow';
import { modelKey, useModelGroups, type ModelPickerEntry, type ModelPickerGroup, type ModelRef } from './useModelGroups';

export interface ModelPickerListProps {
  selectedModel?: ModelRef | null;
  onSelect: (entry: ModelPickerEntry) => void;
  onEscape: () => void;
  /** Adds a first row that clears the choice, under this label. */
  noneLabel?: string;
  onSelectNone?: () => void;
  renderRowEnd?: (entry: ModelPickerEntry, state: { isHighlighted: boolean; isSelected: boolean }) => React.ReactNode;
  /** Left and right on the highlighted row. Returns whether they did something there. */
  onSideKey?: (entry: ModelPickerEntry, direction: 1 | -1) => boolean;
}

const GroupIcon: React.FC<{ group: ModelPickerGroup }> = ({ group }) => {
  if (group.providerID) return <ProviderLogo providerId={group.providerID} className="size-3.5 shrink-0" />;
  return group.key === 'favorites'
    ? <Icon name="star-fill" className="size-3.5 shrink-0 text-primary" />
    : <Icon name="history" className="size-3.5 shrink-0" />;
};

/** A searchable list of models, steered from its search field. It starts afresh each time it is mounted. */
export const ModelPickerList: React.FC<ModelPickerListProps> = ({
  selectedModel, onSelect, onEscape, noneLabel, onSelectNone, renderRowEnd, onSideKey,
}) => {
  const [query, setQuery] = React.useState('');
  const [highlight] = React.useState(() => createStore(() => 0));
  const scrollRef = React.useRef<HTMLElement>(null);
  const groups = useModelGroups(query, selectedModel);
  const collapsed = useModelPickerSectionsStore((state) => state.collapsedSections);
  const toggleSection = useModelPickerSectionsStore((state) => state.toggleSection);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }));
  const rows = groups.flatMap((group) => (collapsed[group.key] ? [] : group.entries));
  const selectedKey = selectedModel ? modelKey(selectedModel) : undefined;

  // Badges fill in as soon as the picker opens, without waiting for the idle load.
  React.useEffect(() => useConfigStore.getState().ensureModelMetadata(), []);

  const move = (direction: 1 | -1) => {
    if (rows.length === 0) return;
    const next = (highlight.getState() + direction + rows.length) % rows.length;
    highlight.setState(next, true);
    scrollRef.current?.querySelector(`[data-model-row="${next}"]`)?.scrollIntoView({ block: 'nearest' });
  };

  const handleKeyDown = (event: React.KeyboardEvent) => {
    event.stopPropagation();
    const entry = rows[highlight.getState()];
    const side = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : null;
    if (side) {
      if (entry && onSideKey?.(entry, side)) event.preventDefault();
      return;
    }
    const run = {
      ArrowDown: () => move(1),
      ArrowUp: () => move(-1),
      Enter: () => entry && onSelect(entry),
      Escape: onEscape,
    }[event.key];
    if (!run) return;
    event.preventDefault();
    run();
  };

  const reorderFavorites = ({ active, over }: DragEndEvent) => {
    const favorites = useUIStore.getState().favoriteModels;
    const [from, to] = [active, over].map((item) => favorites.find((model) => modelKey(model) === item?.id));
    if (from && to && from !== to) useUIStore.getState().reorderFavoriteModel(from.providerID, from.modelID, to.providerID, to.modelID);
  };

  let index = 0;
  const renderRows = (group: ModelPickerGroup) => {
    const sortable = group.key === 'favorites' && query.trim() === '' && group.entries.length > 1;
    const Row = sortable ? SortableModelPickerRow : ModelPickerRow;
    const list = group.entries.map((entry) => (
      <Row
        key={modelKey(entry)}
        entry={entry}
        providerName={groups.find((candidate) => candidate.providerID === entry.providerID)?.label ?? entry.providerID}
        showProviderLogo={!group.providerID}
        index={index++}
        highlight={highlight}
        isSelected={modelKey(entry) === selectedKey}
        onSelect={onSelect}
        renderRowEnd={renderRowEnd}
      />
    ));
    if (!sortable) return list;
    return (
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={reorderFavorites}>
        <SortableContext items={group.entries.map(modelKey)} strategy={verticalListSortingStrategy}>{list}</SortableContext>
      </DndContext>
    );
  };

  return (
    <div className="flex min-h-0 flex-col">
      <div className="border-b p-2">
        <Input
          placeholder="Search models"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            highlight.setState(0, true);
          }}
          onKeyDown={handleKeyDown}
          autoFocus
          className="typography-meta h-8"
        />
      </div>
      <ScrollableOverlay ref={scrollRef} className="max-h-[min(400px,calc(100dvh-12rem))] min-h-0 flex-1 space-y-3 p-2">
        {onSelectNone ? (
          <div className="border-b pb-1">
            <button
              type="button"
              onClick={onSelectNone}
              className="typography-meta flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-interactive-hover/50"
            >
              <span className="font-medium text-muted-foreground">{noneLabel}</span>
              {!selectedModel ? <Icon name="check" className="ml-auto size-4 shrink-0 text-primary" /> : null}
            </button>
          </div>
        ) : null}

        {groups.map((group) => (
          <div key={group.key} className="space-y-0.5">
            <button
              type="button"
              aria-expanded={!collapsed[group.key]}
              className="typography-micro sticky -top-2 z-20 flex w-full items-center gap-2 bg-[var(--surface-elevated)] px-2 py-1.5 text-left font-semibold uppercase tracking-wider text-muted-foreground"
              onClick={() => toggleSection(group.key)}
            >
              <GroupIcon group={group} />
              <span className="min-w-0 truncate">{group.label}</span>
              <Icon name={collapsed[group.key] ? 'arrow-right-s' : 'arrow-down-s'} className="ml-auto size-4 shrink-0" />
            </button>
            {collapsed[group.key] ? null : renderRows(group)}
          </div>
        ))}

        {groups.length === 0 ? <div className="typography-meta p-4 text-center text-muted-foreground">No models found</div> : null}
      </ScrollableOverlay>
    </div>
  );
};
