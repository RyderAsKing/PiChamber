import React from 'react';
import { getModelDisplayName } from '@/lib/modelDisplay';
import type { ProviderModel } from '@/stores/config/selection';
import { useConfigStore } from '@/stores/useConfigStore';
import { useUIStore } from '@/stores/useUIStore';

export type ModelRef = { providerID: string; modelID: string };
export type ModelPickerEntry = ModelRef & { model: ProviderModel; name: string };
export type ModelPickerGroup = {
  /** Also the key its collapsed state is saved under. */
  key: 'favorites' | 'recent' | `provider:${string}`;
  label: string;
  providerID?: string;
  entries: ModelPickerEntry[];
};

export const modelKey = ({ providerID, modelID }: ModelRef) => `${providerID}/${modelID}`;

const letters = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Finds "gpt5" in "GPT 5 mini", and "mini openai" in a model and its provider. */
const matches = (query: string, fields: string[]) => {
  const wanted = query.trim().toLowerCase();
  const compact = letters(wanted);
  if (fields.some((field) => field.toLowerCase().includes(wanted) || (compact.length > 1 && letters(field).includes(compact)))) return true;
  const words = wanted.split(/[^a-z0-9]+/).filter(Boolean);
  return words.length > 0 && words.every((word) => fields.some((field) => field.toLowerCase().includes(word)));
};

/** The models a picker lists for this search. Hidden ones are left out, except the selected one. */
export const useModelGroups = (query: string, selected?: ModelRef | null): ModelPickerGroup[] => {
  const providers = useConfigStore((state) => state.providers);
  const favoriteModels = useUIStore((state) => state.favoriteModels);
  const recentModels = useUIStore((state) => state.recentModels);
  const hiddenModels = useUIStore((state) => state.hiddenModels);
  const selectedKey = selected ? modelKey(selected) : undefined;

  return React.useMemo(() => {
    const hidden = new Set(hiddenModels.map(modelKey).filter((key) => key !== selectedKey));
    const favorites = new Set(favoriteModels.map(modelKey));
    const listed = new Map<string, ModelPickerEntry>();
    const byProvider = providers.map((provider): ModelPickerGroup => {
      const label = provider.name || provider.id;
      const entries = (provider.models ?? []).flatMap((model) => {
        const entry = { providerID: provider.id, modelID: model.id, model, name: getModelDisplayName(model, model.id, { maxLength: 40 }) };
        const key = modelKey(entry);
        if (!model.id || hidden.has(key) || !matches(query, [entry.name, model.id, label, provider.id])) return [];
        listed.set(key, entry);
        return entry;
      });
      return { key: `provider:${provider.id}`, label, providerID: provider.id, entries };
    });
    const pick = (models: ModelRef[]) => models.flatMap((model) => listed.get(modelKey(model)) ?? []);
    const groups: ModelPickerGroup[] = [
      { key: 'favorites', label: 'Favorites', entries: pick(favoriteModels) },
      { key: 'recent', label: 'Recent', entries: pick(recentModels.filter((model) => !favorites.has(modelKey(model)))) },
      ...byProvider,
    ];
    return groups.filter((group) => group.entries.length > 0);
  }, [favoriteModels, hiddenModels, providers, query, recentModels, selectedKey]);
};
