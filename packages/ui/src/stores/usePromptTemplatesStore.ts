import { create } from "zustand";
import { devtools } from "zustand/middleware";

import { piClient } from "@/lib/pi/client";
import type { PiPromptTemplateUpdateInput, PiResourceListResponse } from "@/lib/pi/protocol";
import type { PiResource } from "@/lib/pi/types";
import { getRuntimeKey } from "@/lib/runtime-switch";
import { isSessionBusyError } from "@/lib/pi/mutation-status";
import { invalidateCommandCatalogCache } from "@/lib/pi/commandCatalog";
import { createDirectoryListCache, directoryListKey } from "./utils/directoryListCache";

export interface PromptTemplate {
  id: string;
  name: string;
  description?: string;
  content?: string;
  location: PiResource["location"];
  editable: boolean;
}

export type PromptTemplateScopeFilter = "global" | "project";

interface PromptTemplateDraft {
  name: string;
  location: PromptTemplateScopeFilter;
  content?: string;
  description?: string;
}

type PromptMutationResult = boolean | 'deferred' | 'busy';

interface PromptTemplatesStore {
  prompts: PromptTemplate[];
  isLoading: boolean;
  selectedPromptId: string | null;
  activeCacheKey: string;
  promptDraft: PromptTemplateDraft | null;
  setSelectedPrompt: (id: string | null) => void;
  setPromptDraft: (draft: PromptTemplateDraft | null) => void;
  resetForRuntimeSwitch: () => void;
  loadPrompts: (directory?: string) => Promise<boolean>;
  createPrompt: (
    name: string,
    content: string,
    options: {
      description: string;
      location: PromptTemplateScopeFilter;
      directory?: string;
    },
  ) => Promise<PromptMutationResult>;
  updatePrompt: (id: string, updates: PiPromptTemplateUpdateInput, directory?: string) => Promise<PromptMutationResult>;
  deletePrompt: (id: string, directory?: string) => Promise<PromptMutationResult>;
}

const cache = createDirectoryListCache<PromptTemplate>();
export const invalidatePromptTemplatesLoadCache = cache.invalidate;
export const promptTemplatesCacheKey = directoryListKey;

const toPrompts = (response: PiResourceListResponse): PromptTemplate[] =>
  response.prompts.map((prompt) => ({
    id: prompt.id,
    name: prompt.name,
    description: prompt.description,
    content: prompt.content,
    location: prompt.location,
    editable: prompt.editable === true,
  }));

export const usePromptTemplatesStore = create<PromptTemplatesStore>()(
  devtools(
    (set, get) => {
      /** Sends one change and shows the list the server answers with, unless another folder is open by then. */
      const save = async (
        directory: string | undefined,
        locations: Array<PromptTemplate["location"] | undefined>,
        send: (scope: { runtimeKey: string }) => Promise<PiResourceListResponse>,
        changes: (prompts: PromptTemplate[], state: PromptTemplatesStore) => Partial<PromptTemplatesStore>,
      ): Promise<PromptMutationResult> => {
        const runtimeKey = getRuntimeKey();
        try {
          const response = await send({ runtimeKey });
          const result = response.deferred === true ? "deferred" : true;
          if (getRuntimeKey() !== runtimeKey) return result;
          const cacheKey = directoryListKey(runtimeKey, directory);
          const prompts = toPrompts(response);
          cache.replace(cacheKey, prompts);
          set((state) => state.activeCacheKey === cacheKey
            ? { prompts, isLoading: false, ...changes(prompts, state) }
            : state);
          // A global prompt is a command in every folder; a project's only in its own.
          invalidateCommandCatalogCache(locations.includes("global") ? null : directory);
          return result;
        } catch (error) {
          return isSessionBusyError(error) ? 'busy' : false;
        }
      };

      /** The saved prompt when it can be changed: Pi owns the file, and a project's prompt has a folder. */
      const findEditable = (id: string, directory: string | undefined): PromptTemplate | undefined => {
        const prompt = get().prompts.find((item) => item.id === id);
        return prompt?.editable && (prompt.location !== "project" || directory) ? prompt : undefined;
      };

      const selectNamed = (name: string, location: PromptTemplate["location"]) => (prompts: PromptTemplate[]) => ({
        selectedPromptId: prompts.find((prompt) => prompt.name === name && prompt.location === location)?.id ?? null,
      });

      return {
        prompts: [],
        isLoading: false,
        selectedPromptId: null,
        activeCacheKey: "",
        promptDraft: null,
        setSelectedPrompt: (id) => set({ selectedPromptId: id }),
        setPromptDraft: (draft) => set({ promptDraft: draft }),
        resetForRuntimeSwitch: () => {
          cache.clear();
          set({ prompts: [], isLoading: false, selectedPromptId: null, activeCacheKey: "", promptDraft: null });
        },
        loadPrompts: async (rawDirectory) => {
          const directory = rawDirectory?.trim() || undefined;
          const runtimeKey = getRuntimeKey();
          const cacheKey = directoryListKey(runtimeKey, directory);
          set({ activeCacheKey: cacheKey, prompts: cache.get(cacheKey) ?? [], isLoading: true });
          return cache.load(
            cacheKey,
            async () => toPrompts(await piClient.listResources({ directory, runtimeKey })),
            (prompts) => set((state) => {
              if (state.activeCacheKey !== cacheKey) return state;
              if (!prompts) return { isLoading: false };
              const selected = prompts.find((prompt) => prompt.id === state.selectedPromptId);
              return { prompts, isLoading: false, selectedPromptId: selected?.id ?? null };
            }),
          );
        },
        createPrompt: (name, content, { description, location, directory: rawDirectory }) => {
          const directory = rawDirectory?.trim() || undefined;
          return save(
            directory,
            [location],
            (client) => piClient.createPromptTemplate({ name, description, content, location }, directory, client),
            (prompts) => ({ promptDraft: null, ...selectNamed(name, location)(prompts) }),
          );
        },
        updatePrompt: async (id, updates, rawDirectory) => {
          const directory = rawDirectory?.trim() || undefined;
          const prompt = findEditable(id, directory);
          if (!prompt || (updates.location === "project" && !directory)) return false;
          return save(
            directory,
            [prompt.location, updates.location],
            (client) => piClient.updatePromptTemplate(id, updates, directory, client),
            // A rename or move gives the prompt a new id.
            selectNamed(updates.name ?? prompt.name, updates.location ?? prompt.location),
          );
        },
        deletePrompt: async (id, rawDirectory) => {
          const directory = rawDirectory?.trim() || undefined;
          const prompt = findEditable(id, directory);
          if (!prompt) return false;
          return save(
            directory,
            [prompt.location],
            (client) => piClient.deletePromptTemplate(id, directory, client),
            (_prompts, state) => (state.selectedPromptId === id ? { selectedPromptId: null } : {}),
          );
        },
      };
    },
    { name: "prompt-templates-store" },
  ),
);
