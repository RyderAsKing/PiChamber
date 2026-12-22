type Undo = (() => void) | { remove: () => unknown };

/** Collects what to undo at the end. Native listeners arrive late: one that arrives after the end is undone at once. */
export const createUndoList = () => {
  const undos: Undo[] = [];
  let hasEnded = false;
  const undo = (entry: Undo) => { void (typeof entry === 'function' ? entry() : entry.remove()); };
  return {
    add: (entry: Undo) => {
      if (hasEnded) undo(entry);
      else undos.push(entry);
    },
    run: () => {
      hasEnded = true;
      undos.splice(0).forEach(undo);
    },
  };
};

export type UndoList = ReturnType<typeof createUndoList>;
