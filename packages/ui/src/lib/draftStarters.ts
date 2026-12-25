import type { IconName } from '@/components/icon/icons';

/**
 * Starters shown on the new-session screen. They put text in the composer and
 * never send it: a pinned prompt template puts its `/name `, which Pi expands;
 * a built-in one puts its own words, and cannot be pinned again once removed.
 * Skills and snippets are never starters. Whether a starter is global or the
 * project's follows from the list it is in.
 */
export type DraftStarterRef =
  | { type: 'prompt'; name: string }
  | { type: 'text'; key: BuiltinStarterKey };

export const BUILTIN_TEXT_STARTERS = {
  explore: {
    label: 'Explore the codebase',
    icon: 'compass-3',
    text: 'Explore this codebase and explain how it works. Start with an overview, then key files and data flow.',
  },
  plan: {
    label: 'Plan the work',
    icon: 'list-check-2',
    text: 'Plan this work before coding. Break it into small steps, list files to change, and call out risks.',
  },
  review: {
    label: 'Review my changes',
    icon: 'file-search',
    text: 'Review my current changes for bugs, edge cases, and regressions. Suggest specific fixes.',
  },
  'find-bugs': {
    label: 'Find bugs',
    icon: 'bug',
    text: 'Find bugs in the current selection. List each issue with what is wrong and a minimal fix.',
  },
  'write-tests': {
    label: 'Write tests',
    icon: 'flask',
    text: 'Write tests for the current selection. Cover the happy path, edge cases, and failure modes.',
  },
} satisfies Record<string, { label: string; icon: IconName; text: string }>;

type BuiltinStarterKey = keyof typeof BUILTIN_TEXT_STARTERS;

/** The global list until it is first changed. */
export const DEFAULT_GLOBAL_STARTERS: readonly DraftStarterRef[] =
  (Object.keys(BUILTIN_TEXT_STARTERS) as BuiltinStarterKey[]).map((key) => ({ type: 'text', key }));

export const starterKey = (ref: DraftStarterRef): string =>
  ref.type === 'prompt' ? `prompt:${ref.name}` : `text:${ref.key}`;

/** "review-code" reads "Review code". */
export const starterLabel = (name: string): string => {
  const words = name.replace(/[-_\s]+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : name;
};

/**
 * The starters in a saved list. Kinds of starter that no longer exist are left
 * out, never turned into a prompt that happens to share their name. Pi takes a
 * prompt's name from its file, so `review.v2` is one.
 */
export const sanitizeStarterRefs = (value: unknown): DraftStarterRef[] => {
  const starters = new Map<string, DraftStarterRef>();
  for (const entry of Array.isArray(value) ? value : []) {
    let ref: DraftStarterRef | null = null;
    if (entry?.type === 'text' && typeof entry.key === 'string' && Object.hasOwn(BUILTIN_TEXT_STARTERS, entry.key)) {
      ref = { type: 'text', key: entry.key };
    } else if (entry?.type === 'prompt' && typeof entry.name === 'string' && /^[^\s/]+$/.test(entry.name.trim())) {
      ref = { type: 'prompt', name: entry.name.trim() };
    }
    if (ref && !starters.has(starterKey(ref))) starters.set(starterKey(ref), ref);
  }
  return [...starters.values()];
};
