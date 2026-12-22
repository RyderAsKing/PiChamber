/** Pi's token counts, and the costs that go with them. */
const TOKEN_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'];
const COST_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'total'];

/** The named fields, or null unless every one is a finite, non-negative number. */
const pickAmounts = (source, fields) => {
  if (!source || typeof source !== 'object') return null;
  if (!fields.every((field) => Number.isFinite(source[field]) && source[field] >= 0)) return null;
  return Object.fromEntries(fields.map((field) => [field, source[field]]));
};

/**
 * Pi's `Usage` as the public PiChamber `PiUsage` shape. Omitted (null) unless
 * it is complete; unknown keys are never passed through. Costs are floats, so
 * the renderer is responsible for rounding them to a money locale.
 */
export const projectUsage = (raw) => {
  const tokens = pickAmounts(raw, TOKEN_FIELDS);
  const cost = pickAmounts(raw?.cost, COST_FIELDS);
  return tokens && cost ? { ...tokens, cost } : null;
};
