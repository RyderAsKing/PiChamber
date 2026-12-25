import { create } from "zustand";
import { devtools } from "zustand/middleware";

import { piClient } from "@/lib/pi/client";
import type { PiSnippetListResponse, PiSnippetUpdateInput } from "@/lib/pi/protocol";
import { getRuntimeKey } from "@/lib/runtime-switch";
import type { Snippet } from "@/types/snippet";
import { createDirectoryListCache, directoryListKey } from "./utils/directoryListCache";

export type SnippetScope = "global" | "project";

interface SnippetDraft {
  name: string;
  scope: SnippetScope;
  content?: string;
  description?: string;
}

interface SnippetsStore {
  snippets: Snippet[];
  /** Server path of the snippets file, from the last list response; null until known. */
  snippetsFile: string | null;
  isLoading: boolean;
  selectedSnippetId: string | null;
  activeCacheKey: string;
  snippetDraft: SnippetDraft | null;
  setSelectedSnippet: (id: string | null) => void;
  setSnippetDraft: (draft: SnippetDraft | null) => void;
  resetForRuntimeSwitch: () => void;
  loadSnippets: (directory?: string) => Promise<boolean>;
  createSnippet: (
    name: string,
    content: string,
    options: {
      description?: string;
      aliases?: string[];
      scope: SnippetScope;
      directory?: string;
    },
  ) => Promise<boolean>;
  updateSnippet: (id: string, updates: PiSnippetUpdateInput, directory?: string) => Promise<boolean>;
  deleteSnippet: (id: string, directory?: string) => Promise<boolean>;
  /**
   * Replaces `#snippet` tokens with their content before sending. `#` is the only trigger for snippets.
   * Loads the folder's snippets when nothing has yet; the text stays as written when that fails.
   */
  expandText: (text: string, directory?: string) => Promise<string>;
}

const SNIPPET_TOKEN = /(^|\s)#([A-Za-z0-9][A-Za-z0-9_-]*)/g;

const cache = createDirectoryListCache<Snippet>();
export const invalidateSnippetsLoadCache = cache.invalidate;

const toSnippets = (response: PiSnippetListResponse): Snippet[] =>
  response.snippets.map((snippet) => ({
    id: snippet.id,
    name: snippet.name,
    content: snippet.content,
    aliases: snippet.aliases ?? [],
    ...(snippet.description ? { description: snippet.description } : {}),
    source: snippet.scope === "project" ? "project" : "global",
    ...(snippet.directory ? { directory: snippet.directory } : {}),
  }));

export const useSnippetsStore = create<SnippetsStore>()(
  devtools(
    (set, get) => {
      /** Sends one change and shows the list the server answers with, unless another folder is open by then. */
      const save = async (
        directory: string | undefined,
        send: (scope: { runtimeKey: string }) => Promise<PiSnippetListResponse>,
        changes: (snippets: Snippet[], state: SnippetsStore) => Partial<SnippetsStore>,
      ): Promise<boolean> => {
        const runtimeKey = getRuntimeKey();
        try {
          const snippets = toSnippets(await send({ runtimeKey }));
          if (getRuntimeKey() !== runtimeKey) return false;
          const cacheKey = directoryListKey(runtimeKey, directory);
          cache.replace(cacheKey, snippets);
          set((state) => state.activeCacheKey === cacheKey
            ? { snippets, isLoading: false, ...changes(snippets, state) }
            : state);
          return true;
        } catch {
          return false;
        }
      };

      /** The folder a saved snippet belongs to when the caller names none; undefined for an unknown snippet's id. */
      const findSaved = (id: string, directory?: string) => {
        const snippet = get().snippets.find((item) => item.id === id);
        return snippet && {
          directory: directory?.trim() || (snippet.source === "project" ? snippet.directory : undefined),
        };
      };

      /** Loads a folder's list, and shows it when that folder is the open one. */
      const load = (directory: string | undefined): Promise<boolean> => {
        const runtimeKey = getRuntimeKey();
        const cacheKey = directoryListKey(runtimeKey, directory);
        return cache.load(cacheKey, async () => {
          const response = await piClient.listSnippets(directory, { runtimeKey });
          if (getRuntimeKey() === runtimeKey) set({ snippetsFile: response.file || null });
          return toSnippets(response);
        }, (snippets) => set((state) => {
          if (state.activeCacheKey !== cacheKey) return state;
          if (!snippets) return { isLoading: false };
          const selected = snippets.find((snippet) => snippet.id === state.selectedSnippetId);
          return { snippets, isLoading: false, selectedSnippetId: selected?.id ?? null };
        }));
      };

      return {
        snippets: [],
        snippetsFile: null,
        isLoading: false,
        selectedSnippetId: null,
        activeCacheKey: "",
        snippetDraft: null,
        setSelectedSnippet: (id) => set({ selectedSnippetId: id }),
        setSnippetDraft: (draft) => set({ snippetDraft: draft }),
        resetForRuntimeSwitch: () => {
          cache.clear();
          set({ snippets: [], snippetsFile: null, isLoading: false, selectedSnippetId: null, activeCacheKey: "", snippetDraft: null });
        },
        loadSnippets: async (directory) => {
          const cacheKey = directoryListKey(getRuntimeKey(), directory);
          set({ activeCacheKey: cacheKey, snippets: cache.get(cacheKey) ?? [], isLoading: true });
          return load(directory);
        },
        createSnippet: (name, content, { description, aliases, scope, directory: rawDirectory }) => {
          const directory = rawDirectory?.trim() || undefined;
          return save(
            directory,
            (client) => piClient.createSnippet({ name, content, description, aliases, scope, directory }, client),
            (snippets) => ({
              snippetDraft: null,
              selectedSnippetId: snippets.find((snippet) => snippet.name === name && snippet.source === scope)?.id ?? null,
            }),
          );
        },
        updateSnippet: async (id, updates, rawDirectory) => {
          const saved = findSaved(id, rawDirectory);
          if (!saved) return false;
          return save(
            saved.directory,
            (client) => piClient.updateSnippet(id, updates, saved.directory, client),
            () => ({}),
          );
        },
        deleteSnippet: async (id, rawDirectory) => {
          const saved = findSaved(id, rawDirectory);
          if (!saved) return false;
          return save(
            saved.directory,
            (client) => piClient.deleteSnippet(id, saved.directory, client),
            (_snippets, state) => (state.selectedSnippetId === id ? { selectedSnippetId: null } : {}),
          );
        },
        expandText: async (text, directory) => {
          if (text.search(SNIPPET_TOKEN) < 0) return text;
          const cacheKey = directoryListKey(getRuntimeKey(), directory);
          if (!cache.get(cacheKey)) await load(directory);
          const snippets = cache.get(cacheKey) ?? [];
          // The first entry for a name wins, so a project's snippet hides a global one.
          const contentByName = new Map<string, string>();
          for (const source of ["project", "global"]) {
            for (const snippet of snippets) {
              if (snippet.source !== source) continue;
              for (const name of [snippet.name, ...snippet.aliases]) {
                const key = name.toLowerCase();
                if (!contentByName.has(key)) contentByName.set(key, snippet.content);
              }
            }
          }
          return text.replace(SNIPPET_TOKEN, (match, prefix: string, name: string) => {
            const content = contentByName.get(name.toLowerCase());
            return content !== undefined ? `${prefix}${content}` : match;
          });
        },
      };
    },
    { name: "snippets-store" },
  ),
);
