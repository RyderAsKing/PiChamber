/**
 * Cached snapshot selection, matching `useSyncExternalStoreWithSelector`.
 * If the store snapshot identity is unchanged, return the previous selection
 * without re-running the selector. Re-running an allocating selector on the
 * same snapshot makes `useSyncExternalStore` loop and freeze the tab.
 */
export const createSnapshotSelectorCache = <TSnapshot, TSelection>() => {
  let hasValue = false;
  let snapshot: TSnapshot;
  let selection: TSelection;

  return (
    nextSnapshot: TSnapshot,
    selector: (snapshot: TSnapshot) => TSelection,
    isEqual: (a: TSelection, b: TSelection) => boolean = Object.is,
  ): TSelection => {
    if (hasValue && Object.is(snapshot, nextSnapshot)) return selection;
    const nextSelection = selector(nextSnapshot);
    snapshot = nextSnapshot;
    if (!hasValue || !isEqual(selection, nextSelection)) selection = nextSelection;
    hasValue = true;
    return selection;
  };
};
