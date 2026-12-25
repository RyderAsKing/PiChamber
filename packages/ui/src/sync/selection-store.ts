/**
 * Selection Store — the model last picked for each session, and overall.
 *
 * Opening a chat restores the model from the hydrated Pi session first; this
 * store is the fallback for sessions Pi has not loaded yet. The map is in
 * write order, oldest first, and keeps the newest SELECTION_STORE_SESSION_CAP
 * sessions. Deleting a session calls `forgetSession`; archiving does not.
 */

import { create } from "zustand"
import { persist } from "zustand/middleware"
import { createDeferredSafeJSONStorage } from "@/stores/utils/safeStorage"
import { isRecord } from "@/lib/isRecord"

type ModelSelection = { providerId: string; modelId: string }
type LastUsedProvider = { providerID: string; modelID: string }

export const SELECTION_STORE_KEY = "selection-store"
export const SELECTION_STORE_SESSION_CAP = 500

type SelectionState = {
  sessionModelSelections: Map<string, ModelSelection>
  lastUsedProvider: LastUsedProvider | null
  hasHydrated: boolean
  saveSessionModelSelection: (sessionId: string, providerId: string, modelId: string) => void
  getSessionModelSelection: (sessionId: string) => ModelSelection | null
  forgetSession: (sessionId: string) => void
}

const newest = (entries: Iterable<readonly [string, ModelSelection]>) =>
  new Map([...new Map(entries)].slice(-SELECTION_STORE_SESSION_CAP))

const readSelections = (raw: unknown): Array<[string, ModelSelection]> =>
  (Array.isArray(raw) ? raw : []).filter((entry): entry is [string, ModelSelection] =>
    Array.isArray(entry) && typeof entry[0] === "string" && isRecord(entry[1])
    && typeof entry[1].providerId === "string" && typeof entry[1].modelId === "string")

const readLastUsed = (raw: unknown): LastUsedProvider | null =>
  isRecord(raw) && typeof raw.providerID === "string" && typeof raw.modelID === "string"
    ? { providerID: raw.providerID, modelID: raw.modelID }
    : null

export const useSelectionStore = create<SelectionState>()(
  persist(
    (set, get) => ({
      sessionModelSelections: new Map(),
      lastUsedProvider: null,
      hasHydrated: typeof window === "undefined",

      saveSessionModelSelection: (sessionId, providerId, modelId) => set((state) => {
        const selections = new Map(state.sessionModelSelections)
        selections.delete(sessionId)
        selections.set(sessionId, { providerId, modelId })
        return { sessionModelSelections: newest(selections), lastUsedProvider: { providerID: providerId, modelID: modelId } }
      }),

      getSessionModelSelection: (sessionId) => get().sessionModelSelections.get(sessionId) ?? null,

      forgetSession: (sessionId) => {
        if (!get().sessionModelSelections.has(sessionId)) return
        const sessionModelSelections = new Map(get().sessionModelSelections)
        sessionModelSelections.delete(sessionId)
        set({ sessionModelSelections })
      },
    }),
    {
      name: SELECTION_STORE_KEY,
      version: 4,
      storage: createDeferredSafeJSONStorage(),
      partialize: (state) => ({
        sessionModelSelections: [...state.sessionModelSelections],
        lastUsedProvider: state.lastUsedProvider,
      }),
      // Earlier versions held the same two fields, among others.
      migrate: (persisted) => persisted as { sessionModelSelections: Array<[string, ModelSelection]>; lastUsedProvider: LastUsedProvider | null },
      // A model picked before the stored ones were read is newer than them.
      merge: (persisted, current) => {
        const stored = isRecord(persisted) ? persisted : {}
        return {
          ...current,
          sessionModelSelections: newest([
            ...readSelections(stored.sessionModelSelections).filter(([id]) => !current.sessionModelSelections.has(id)),
            ...current.sessionModelSelections,
          ]),
          lastUsedProvider: current.lastUsedProvider ?? readLastUsed(stored.lastUsedProvider),
          hasHydrated: true,
        }
      },
    }
  )
)
