import type { PiEvent } from '@/lib/pi/protocol';
import { normalizePath } from '@/lib/pathNormalization';
import { invalidateCommandCatalog } from '@/stores/useCommandCatalogStore';
import { useConfigStore } from '@/stores/useConfigStore';
import { invalidateSkillsLoadCache, useSkillsStore } from '@/stores/useSkillsStore';
import { oneAtATime } from './listeners';

/** Loads providers, commands and skills again after an extension changed them. */
export class ExtensionCatalogs {
  private readonly providerLoads = new Map<string, () => void>();

  clear(): void {
    this.providerLoads.clear();
  }

  reload({ directory, payload }: PiEvent<'extension.catalog'>, focusedDirectory: string | null): void {
    if (payload.providers === true) this.loadProviders(directory);
    if (payload.commands === true) invalidateCommandCatalog(directory);
    if (payload.resources !== true) return;
    invalidateSkillsLoadCache();
    if (normalizePath(directory) === normalizePath(focusedDirectory)) void useSkillsStore.getState().loadSkills();
  }

  /** One load per folder at a time. A failed one keeps the providers and is not repeated by itself. */
  private loadProviders(directory: string): void {
    let load = this.providerLoads.get(directory);
    if (!load) {
      load = oneAtATime(
        () => useConfigStore.getState().loadProviders({ directory }),
        () => this.providerLoads.get(directory) === load,
      );
      this.providerLoads.set(directory, load);
    }
    load();
  }
}
