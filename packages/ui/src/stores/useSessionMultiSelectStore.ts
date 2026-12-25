import { create } from 'zustand';

interface SessionMultiSelectStore {
  /** Selection mode: a press on a session row selects it instead of opening it. */
  enabled: boolean;
  selectedIds: ReadonlySet<string>;
  /** Where a Shift press starts its range. */
  anchorId: string | null;
  toggleMode: () => void;
  disable: () => void;
  toggle: (id: string) => void;
  /** Adds every row from the anchor to `id`, in the order the rows are listed. */
  selectRangeTo: (id: string, orderedIds: readonly string[]) => void;
  replaceAll: (ids: readonly string[]) => void;
}

const nothing = { selectedIds: new Set<string>(), anchorId: null };

export const useSessionMultiSelectStore = create<SessionMultiSelectStore>()((set) => ({
  enabled: false,
  ...nothing,

  toggleMode: () => set((state) => ({ enabled: !state.enabled, ...nothing })),
  disable: () => set({ enabled: false, ...nothing }),

  toggle: (id) => set((state) => {
    const selectedIds = new Set(state.selectedIds);
    if (selectedIds.delete(id)) return { selectedIds, anchorId: state.anchorId === id ? null : state.anchorId };
    return { selectedIds: selectedIds.add(id), anchorId: id };
  }),

  selectRangeTo: (id, orderedIds) => set((state) => {
    const to = orderedIds.indexOf(id);
    if (to < 0) return state;
    const from = Math.max(0, orderedIds.indexOf(state.anchorId ?? ''));
    return {
      selectedIds: new Set([...state.selectedIds, ...orderedIds.slice(Math.min(from, to), Math.max(from, to) + 1)]),
      anchorId: orderedIds[from],
    };
  }),

  replaceAll: (ids) => set({ selectedIds: new Set(ids), anchorId: ids[0] ?? null }),
}));
