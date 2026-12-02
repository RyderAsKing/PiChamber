import { hasOnlyKeys } from '../ownership';

/**
 * Visuals' results from before it stamped them (`ownership.ts`): exactly the
 * keys it wrote then. Kept apart from `document.ts` and `choices.ts` so the
 * check adds nothing to the startup bundle.
 */
export const isLegacyVisualsResult = (toolName: string, metadata: unknown): boolean => {
  if (toolName === 'render_html') {
    return hasOnlyKeys(metadata, ['title', 'html', 'height']) && typeof metadata.html === 'string' && metadata.html.length > 0;
  }
  if (toolName === 'render_choices') {
    return hasOnlyKeys(metadata, ['title', 'options', 'answer']) && Array.isArray(metadata.options) && metadata.options.length > 0;
  }
  return false;
};
