const isSettingsRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether two settings values are the same once saved, however deep the difference. */
export const areSettingsValuesEqual = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    return (
      left.length === right.length &&
      left.every((entry, index) => areSettingsValuesEqual(entry, right[index]))
    );
  }
  if (isSettingsRecord(left) || isSettingsRecord(right)) {
    if (!isSettingsRecord(left) || !isSettingsRecord(right)) return false;
    // Match the JSON-file merge: keys with `undefined` values serialize away,
    // so treat them as absent on both sides.
    const leftEntries = Object.entries(left).filter(([, value]) => value !== undefined);
    const rightEntries = Object.entries(right).filter(([, value]) => value !== undefined);
    return (
      leftEntries.length === rightEntries.length &&
      leftEntries.every(([key, value]) => {
        if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
        const other = right[key];
        return other !== undefined && areSettingsValuesEqual(value, other);
      })
    );
  }
  return false;
};
