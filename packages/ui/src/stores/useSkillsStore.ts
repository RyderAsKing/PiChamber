import { create } from 'zustand';
import { devtools, persist } from 'zustand/middleware';

import { piClient } from '@/lib/pi/client';
import type { PiResourceListResponse } from '@/lib/pi/protocol';
import type { PiResource } from '@/lib/pi/types';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { invalidateCommandCatalog } from './useCommandCatalogStore';
import { createDirectoryListCache, directoryListKey } from './utils/directoryListCache';
import { createDeferredSafeJSONStorage } from './utils/safeStorage';

export interface DiscoveredSkill {
  id: string;
  name: string;
  description?: string;
  location: PiResource['location'];
  /** Markdown body of the SKILL.md file, when the daemon returns it. */
  content?: string;
  editable: boolean;
}

interface SkillsStore {
  selectedSkillName: string | null;
  skills: DiscoveredSkill[];
  isLoading: boolean;
  setSelectedSkill: (name: string | null) => void;
  loadSkills: () => Promise<boolean>;
  updateSkillContent: (name: string, content: string) => Promise<boolean>;
  resetForRuntimeSwitch: () => void;
}

const cache = createDirectoryListCache<DiscoveredSkill>();
export const invalidateSkillsLoadCache = (): void => cache.invalidate();

const toSkills = (response: PiResourceListResponse): DiscoveredSkill[] =>
  response.skills.map((skill) => ({
    id: skill.id,
    name: skill.name,
    description: skill.description || undefined,
    location: skill.location,
    content: skill.content || undefined,
    editable: skill.editable === true,
  }));

export const useSkillsStore = create<SkillsStore>()(
  devtools(
    persist(
      (set, get) => ({
        selectedSkillName: null,
        skills: [],
        isLoading: false,
        setSelectedSkill: (name) => set({ selectedSkillName: name }),
        loadSkills: async () => {
          const runtimeKey = getRuntimeKey();
          return cache.load(directoryListKey(runtimeKey), async () => {
            set({ isLoading: true });
            return toSkills(await piClient.listResources({ runtimeKey }));
          }, (skills) => set((state) => {
            if (!skills) return state.isLoading ? { isLoading: false } : state;
            const selected = skills.find((skill) => skill.name === state.selectedSkillName);
            return { skills, isLoading: false, selectedSkillName: selected?.name ?? null };
          }));
        },
        updateSkillContent: async (name, content) => {
          const skill = get().skills.find((item) => item.name === name);
          if (!skill) return false;
          const runtimeKey = getRuntimeKey();
          try {
            const skills = toSkills(await piClient.updateResource({ resourceId: skill.id, content }, { runtimeKey }));
            if (getRuntimeKey() !== runtimeKey) return true;
            cache.replace(directoryListKey(runtimeKey), skills);
            set({ skills, isLoading: false });
            invalidateCommandCatalog();
            return true;
          } catch {
            return false;
          }
        },
        resetForRuntimeSwitch: () => {
          cache.clear();
          set({ skills: [], isLoading: false, selectedSkillName: null });
        },
      }),
      {
        name: 'skills-store',
        storage: createDeferredSafeJSONStorage(),
        partialize: (state) => ({ selectedSkillName: state.selectedSkillName }),
      },
    ),
    { name: 'skills-store' },
  ),
);
