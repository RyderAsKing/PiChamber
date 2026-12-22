import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { modelIcons } from '@/components/model-picker/modelFacts';
import { FavoriteButton } from '@/components/model-picker/ModelPickerRow';
import { modelKey, useModelGroups, type ModelPickerEntry } from '@/components/model-picker/useModelGroups';
import { Input } from '@/components/ui/input';
import { MobileOverlayPanel } from '@/components/ui/MobileOverlayPanel';
import { ProviderLogo } from '@/components/ui/ProviderLogo';
import { formatTokens } from '@/lib/contextUsage';
import { thinkingLevelLabel } from '@/lib/pi/thinking';
import { cn } from '@/lib/utils';
import { useConfigStore } from '@/stores/useConfigStore';
import { ThinkingLevelPicker } from '../ThinkingLevelControl';
import type { ComposerModel } from './useComposerModel';
import { usePickedLevels } from './usePickedLevels';

/** The model picker as a phone sheet. */
export const MobileModelPicker: React.FC<{ composer: ComposerModel; onClose: () => void; onPicked: () => void }> = ({ composer, onClose, onPicked }) => {
  const [query, setQuery] = React.useState('');
  const [openProviders, setOpenProviders] = React.useState<readonly string[]>([`provider:${composer.providerId}`]);
  const [openRow, setOpenRow] = React.useState<string | null>(null);
  const levels = usePickedLevels(composer);
  const groups = useModelGroups(query, { providerID: composer.providerId, modelID: composer.modelId });
  useConfigStore((state) => state.modelsMetadata);
  const { getModelMetadata } = useConfigStore.getState();
  const isSearching = query.trim() !== '';

  React.useEffect(() => useConfigStore.getState().ensureModelMetadata(), []);

  const search = (next: string) => {
    setQuery(next);
    setOpenRow(null);
  };

  const renderRow = (entry: ModelPickerEntry, group: string) => {
    const { providerID, modelID } = entry;
    const rowKey = `${group} ${modelKey(entry)}`;
    const isOpen = openRow === rowKey;
    const isSelected = providerID === composer.providerId && modelID === composer.modelId;
    const metadata = getModelMetadata(providerID, modelID);
    const icons = modelIcons(metadata);
    const options = composer.levelsOf(providerID, modelID);
    return (
      <div key={modelKey(entry)} className={cn('border-b border-border/30 last:border-b-0', isSelected && 'bg-interactive-selection/15')}>
        <div className="flex items-center gap-2 px-2 py-1.5">
          <button
            type="button"
            onClick={() => {
              levels.pick(entry);
              onPicked();
            }}
            className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-lg text-left focus:outline-none focus-visible:ring-1 focus-visible:ring-primary"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              {group.startsWith('provider:') ? null : <ProviderLogo providerId={providerID} className="size-3.5 shrink-0" />}
              <span className="typography-meta truncate font-medium text-foreground">{entry.name}</span>
              {isSelected ? <Icon name="check" className="size-4 shrink-0 text-primary" /> : null}
            </span>
            {metadata?.limit?.context || icons.length > 0 ? (
              <span className="typography-micro flex min-w-0 items-center gap-1.5 overflow-hidden text-muted-foreground">
                {metadata?.limit?.context ? <span className="shrink-0">{formatTokens(metadata.limit.context)} ctx</span> : null}
                {icons.map(({ icon, label }) => (
                  <span key={label} role="img" title={label} aria-label={label} className="shrink-0"><Icon name={icon} className="size-3" /></span>
                ))}
              </span>
            ) : null}
          </button>
          {options.length > 0 ? (
            <button
              type="button"
              onClick={() => setOpenRow(isOpen ? null : rowKey)}
              className="typography-micro flex shrink-0 items-center gap-0.5 whitespace-nowrap font-medium text-muted-foreground hover:text-foreground"
              aria-expanded={isOpen}
              aria-label={isOpen ? 'Hide thinking levels' : 'Show thinking levels'}
            >
              {thinkingLevelLabel(levels.levelOf(entry))}
              <Icon name={isOpen ? 'arrow-down-s' : 'arrow-right-s'} className="size-3.5" />
            </button>
          ) : null}
          <FavoriteButton providerID={providerID} modelID={modelID} className="size-5 p-0.5" />
        </div>
        {isOpen ? (
          <div className="border-t border-border/30 px-1 py-1">
            <ThinkingLevelPicker levels={options} value={levels.levelOf(entry)} onChange={(level) => levels.setLevel(entry, level)} />
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <MobileOverlayPanel open onClose={onClose} title="Select model">
      <div className="flex flex-col gap-2">
        <div className="relative">
          <Icon name="search" className="absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => search(event.target.value)}
            placeholder="Search providers or models"
            className="typography-meta h-9 rounded-xl border-border/40 bg-[var(--surface-elevated)] pl-7"
          />
          {query ? (
            <button
              type="button"
              onClick={() => search('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              aria-label="Clear search"
            >
              <Icon name="close-circle" className="size-4" />
            </button>
          ) : null}
        </div>

        {groups.length === 0 ? (
          <div className="typography-meta px-3 py-8 text-center text-muted-foreground">No providers or models match your search.</div>
        ) : null}

        {groups.map((group) => {
          const isOpen = !group.providerID || isSearching || openProviders.includes(group.key);
          return (
            <div key={group.key} className="overflow-hidden rounded-xl border border-border/40 bg-[var(--surface-elevated)]">
              {group.providerID ? (
                <button
                  type="button"
                  disabled={isSearching}
                  onClick={() => setOpenProviders(isOpen ? openProviders.filter((key) => key !== group.key) : [...openProviders, group.key])}
                  className="flex w-full items-center gap-2 px-2 py-1.5 text-left"
                  aria-expanded={isOpen}
                >
                  <ProviderLogo providerId={group.providerID} className="size-3.5" />
                  <span className="typography-meta font-medium text-foreground">{group.label}</span>
                  {group.providerID === composer.providerId ? <span className="typography-micro text-primary/80">Current</span> : null}
                  <Icon name={isOpen ? 'arrow-down-s' : 'arrow-right-s'} className="ml-auto size-3 text-muted-foreground" />
                </button>
              ) : (
                <div className="flex items-center gap-1.5 px-2 py-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  <Icon name={group.key === 'favorites' ? 'star-fill' : 'history'} className={cn('size-3', group.key === 'favorites' && 'text-primary')} />
                  {group.label}
                </div>
              )}
              {isOpen ? <div className="flex flex-col border-t border-border/30">{group.entries.map((entry) => renderRow(entry, group.key))}</div> : null}
            </div>
          );
        })}
      </div>
    </MobileOverlayPanel>
  );
};
