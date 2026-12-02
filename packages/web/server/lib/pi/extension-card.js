// Chat cards: `pichamber.card(ctx, card)`, or a `pichamber.card` entry an
// extension appends itself. Releases up to 1.0.7 used the `pichamber.ui`
// label, which saved sessions still hold, so the browser draws both
// (packages/ui/src/lib/pi/extension-ui.ts, the parser every card goes
// through). This module checks a card's shape before the daemon saves it, so
// `pichamber.card()` rejects what the browser could not take for a card. It
// does not check each component's props: the browser does, and draws props
// it cannot read as the generic card.
//
// A card with an `id` updates in place: the session keeps every entry (it is
// append-only), and the transcript draws each id once, where it first
// appeared, with the latest entry's card (`collapseCardEntries`).

// Cards and panels share their components and actions (extension-blocks.js).
// A card is one component, or `blocks` like a tool view's (rows with states,
// sections), checked here the way a panel body is.
import { CARD_COMPONENTS, MAX_ACTIONS_PER_BLOCK as MAX_ACTIONS, isRecord, normalizeBlockAction, normalizeBlocks } from './extension-blocks.js';

export const CARD_ENTRY_TYPE = 'pichamber.card';

const COMPONENTS = new Set(CARD_COMPONENTS);
// A card is one message in the chat, so it holds fewer blocks than a panel.
const MAX_CARD_BLOCKS = 50;

/** The item id rule: lowercase letters, digits, `.`, `_` and `-`, up to 64. */
const CARD_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * The card to save, or a reason it cannot be one. Fields the browser does not
 * read (`protocol`, `version`) are left out, so a card written through
 * `pichamber.card()` never turns into something else.
 */
export const normalizeExtensionCard = (raw) => {
  if (!isRecord(raw)) return { error: 'a card is an object' };
  if (raw.id !== undefined && (typeof raw.id !== 'string' || !CARD_ID_PATTERN.test(raw.id))) {
    return { error: '`id` is lowercase letters, digits, `.`, `_` or `-`, up to 64 characters' };
  }
  let blocks;
  if (raw.blocks !== undefined) {
    if (raw.component !== undefined || raw.props !== undefined) return { error: 'a card has `blocks` or a `component`, not both' };
    const checked = normalizeBlocks(raw.blocks, { maxBlocks: MAX_CARD_BLOCKS });
    if (checked.error) return { error: checked.error };
    if (checked.blocks.length === 0) return { error: '`blocks` holds at least one block' };
    blocks = checked.blocks;
  } else {
    if (typeof raw.component !== 'string' || !COMPONENTS.has(raw.component)) {
      return { error: `\`component\` is one of ${[...COMPONENTS].join(', ')}, or the card has \`blocks\`` };
    }
    if (raw.props !== undefined && !isRecord(raw.props)) return { error: '`props` is an object' };
  }
  if (raw.title !== undefined && typeof raw.title !== 'string') return { error: '`title` is a string' };
  if (raw.actions !== undefined) {
    if (!Array.isArray(raw.actions) || raw.actions.length > MAX_ACTIONS) return { error: `\`actions\` is a list of up to ${MAX_ACTIONS}` };
    // A command action, or `open: { panel, item? }`. The actions are saved as
    // given; the browser cleans them when it reads the card.
    for (const action of raw.actions) {
      const checked = normalizeBlockAction(action);
      if (checked.error) return { error: checked.error };
    }
  }
  return {
    card: {
      ...(typeof raw.id === 'string' ? { id: raw.id } : {}),
      ...(typeof raw.title === 'string' ? { title: raw.title } : {}),
      ...(blocks ? { blocks } : { component: raw.component, props: raw.props ?? {} }),
      ...(raw.actions ? { actions: raw.actions } : {}),
    },
  };
};

/** The id a saved `pichamber.card` entry updates by, or `undefined`. */
export const cardEntryId = (entry) => {
  if (entry?.type !== 'custom' || entry.customType !== CARD_ENTRY_TYPE || !isRecord(entry.data)) return undefined;
  const { id } = entry.data;
  return typeof id === 'string' && CARD_ID_PATTERN.test(id) ? id : undefined;
};

/**
 * Session entries as the transcript shows them: a card id's later entries
 * are folded into its first, which takes the latest card. The first entry
 * keeps its id and time, so the card stays where it was. Everything else
 * passes through in order.
 */
export const collapseCardEntries = (entries) => {
  const latest = new Map();
  for (const entry of entries) {
    const id = cardEntryId(entry);
    if (id !== undefined) latest.set(id, entry);
  }
  if (latest.size === 0) return entries;
  const shown = new Set();
  const result = [];
  for (const entry of entries) {
    const id = cardEntryId(entry);
    if (id === undefined) {
      result.push(entry);
      continue;
    }
    if (shown.has(id)) continue;
    shown.add(id);
    const last = latest.get(id);
    result.push(last === entry ? entry : { ...entry, data: last.data });
  }
  return result;
};

/**
 * Where a newly appended card shows: the first earlier entry with its id, or
 * the new entry itself. `entries` is the branch including the new entry.
 */
export const cardEntryAnchor = (entries, entry) => {
  const id = cardEntryId(entry);
  if (id === undefined) return entry;
  for (const candidate of entries) {
    if (candidate === entry || candidate?.id === entry.id) break;
    if (cardEntryId(candidate) === id) return candidate;
  }
  return entry;
};
