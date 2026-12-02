// The block vocabulary cards, panels and tool views share.
//
// A block is `{ component, props }`. The card components keep their card
// props; `section`, `items` and `actions` add structure for panels. This
// module checks structure only: which components exist, how deep and how
// many blocks there are, item ids, and actions. It does not check the props
// of the card components; the browser does
// (packages/ui/src/lib/pi/extension-ui.ts) and draws what it cannot read as
// a "Needs a newer PiChamber" row.
//
// Every check returns `{ <value> }` or `{ error }`, where `error` names the
// problem in a phrase the caller puts after `pichamber.<fn>: `.

import { normalizeExtensionCommandArgs, parseExtensionCommandName } from './extension-commands.js';

export const CARD_COMPONENTS = Object.freeze(['markdown', 'kv', 'list', 'table', 'progress', 'badges', 'code', 'steps']);
export const BLOCK_COMPONENTS = Object.freeze([...CARD_COMPONENTS, 'section', 'items', 'actions']);
const CARD_COMPONENT_SET = new Set(CARD_COMPONENTS);
const BLOCK_COMPONENT_SET = new Set(BLOCK_COMPONENTS);

export const PANEL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ITEM_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const MAX_BODY_BLOCKS = 200;
const MAX_BLOCK_DEPTH = 4;
const MAX_ITEMS_PER_BLOCK = 200;
// Items in one body, counted through sections and details: a body of many
// `items` blocks must not reach tens of thousands of rows.
export const MAX_BODY_ITEMS = 500;
export const MAX_ACTIONS_PER_BLOCK = 8;

const TONES = new Set(['info', 'success', 'warning', 'error', 'neutral']);
// An item's `status.state`: the browser draws its icon (the working mark
// for `working`) and, when no label or tone is given, its word and tone.
const STATUS_STATES = new Set(['done', 'failed', 'working', 'waiting', 'stopped']);
export const ICON_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_ITEM_NUMBER = 9999;
const VARIANTS = new Set(['default', 'outline', 'ghost']);
const LAYOUTS = new Set(['list', 'cards']);

export const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** One line: control characters and runs of space become one space, trimmed, cut to `max`. */
export const cleanLine = (value, max) => (typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
  : '');

/**
 * A button on a card or in an `actions` block: it runs one of the session's
 * registered commands, or opens a panel (`open: { panel, item? }`). Returns
 * the cleaned action. Unknown `variant` values are dropped, not refused, as
 * the browser does.
 */
export const normalizeBlockAction = (raw) => {
  if (!isRecord(raw) || typeof raw.label !== 'string' || raw.label.trim() === '') return { error: 'every action has a `label`' };
  const label = cleanLine(raw.label, 128);
  const base = {
    label,
    ...(VARIANTS.has(raw.variant) ? { variant: raw.variant } : {}),
    ...(typeof raw.icon === 'string' && raw.icon ? { icon: raw.icon.slice(0, 64) } : {}),
    ...(raw.disabled === true ? { disabled: true } : {}),
  };
  if (raw.open !== undefined) {
    if (!isRecord(raw.open) || typeof raw.open.panel !== 'string' || !PANEL_ID_PATTERN.test(raw.open.panel)) {
      return { error: `action "${label}" opens no valid panel id` };
    }
    if (raw.open.item !== undefined && (typeof raw.open.item !== 'string' || !ITEM_ID_PATTERN.test(raw.open.item))) {
      return { error: `action "${label}" opens no valid item id` };
    }
    return { action: { ...base, open: { panel: raw.open.panel, ...(raw.open.item !== undefined ? { item: raw.open.item } : {}) } } };
  }
  const command = parseExtensionCommandName(raw.command);
  if (!command) return { error: `action "${label}" names no valid command` };
  if (raw.args !== undefined && typeof raw.args !== 'string') return { error: `action "${label}" has \`args\` that is not a string` };
  const prompt = isRecord(raw.promptForArgs) ? raw.promptForArgs : undefined;
  return {
    action: {
      ...base,
      command,
      ...(typeof raw.args === 'string' ? { args: normalizeExtensionCommandArgs(raw.args) } : {}),
      ...(raw.loading === true ? { loading: true } : {}),
      ...(typeof raw.confirm === 'string' ? { confirm: raw.confirm.slice(0, 500) } : {}),
      ...(prompt
        ? {
            promptForArgs: {
              ...(typeof prompt.label === 'string' ? { label: prompt.label.slice(0, 256) } : {}),
              ...(typeof prompt.placeholder === 'string' ? { placeholder: prompt.placeholder.slice(0, 256) } : {}),
            },
          }
        : {}),
    },
  };
};

/** Up to 8 actions; `where` names the list in the error. */
const normalizeBlockActions = (raw, where = '`actions`') => {
  if (!Array.isArray(raw) || raw.length > MAX_ACTIONS_PER_BLOCK) return { error: `${where} is a list of up to ${MAX_ACTIONS_PER_BLOCK}` };
  const actions = [];
  for (const entry of raw) {
    const checked = normalizeBlockAction(entry);
    if (checked.error) return checked;
    actions.push(checked.action);
  }
  return { actions };
};

const normalizeItem = (raw, index, state, depth) => {
  if (!isRecord(raw)) return { error: `item ${index + 1} is an object` };
  if (typeof raw.id !== 'string' || !ITEM_ID_PATTERN.test(raw.id)) {
    return { error: `item ${index + 1} needs an \`id\` of lowercase letters, digits, \`.\`, \`_\` or \`-\` (up to 64)` };
  }
  const title = cleanLine(raw.title, 80);
  if (!title) return { error: `item "${raw.id}" needs a \`title\`` };
  const item = { id: raw.id, title };
  const description = cleanLine(raw.description, 200);
  if (description) item.description = description;
  const meta = cleanLine(raw.meta, 40);
  if (meta) item.meta = meta;
  if (raw.status !== undefined) {
    const label = isRecord(raw.status) ? cleanLine(raw.status.label, 24) : '';
    const statusState = isRecord(raw.status) && STATUS_STATES.has(raw.status.state) ? raw.status.state : undefined;
    if (!label && !statusState) return { error: `item "${raw.id}" has a \`status\` without a \`label\` or \`state\`` };
    item.status = {
      ...(label ? { label } : {}),
      ...(statusState ? { state: statusState } : {}),
      ...(TONES.has(raw.status.tone) ? { tone: raw.status.tone } : {}),
    };
  }
  if (raw.icon !== undefined) {
    if (typeof raw.icon === 'string' && ICON_PATTERN.test(raw.icon)) item.icon = raw.icon;
    else if (isRecord(raw.icon) && typeof raw.icon.provider === 'string' && PROVIDER_PATTERN.test(raw.icon.provider)) item.icon = { provider: raw.icon.provider };
    else return { error: `item "${raw.id}" has an \`icon\` that is not an icon name or \`{ provider }\`` };
  }
  if (raw.number !== undefined) {
    if (!Number.isInteger(raw.number) || raw.number < 0 || raw.number > MAX_ITEM_NUMBER) return { error: `item "${raw.id}" has a \`number\` that is not a whole number from 0 to ${MAX_ITEM_NUMBER}` };
    item.number = raw.number;
  }
  if (raw.progress !== undefined) {
    if (typeof raw.progress !== 'number' || !Number.isFinite(raw.progress)) return { error: `item "${raw.id}" has a \`progress\` that is not a number from 0 to 1` };
    item.progress = Math.min(1, Math.max(0, raw.progress));
  }
  const step = cleanLine(raw.step, 120);
  if (step) item.step = step;
  if (raw.detail !== undefined) {
    const detail = normalizeBlockList(raw.detail, state, depth + 1, `item "${raw.id}" \`detail\``);
    if (detail.error) return detail;
    item.detail = detail.blocks;
  }
  return { item };
};

const normalizeBlock = (raw, state, depth) => {
  if (!isRecord(raw)) return { error: 'every block is an object' };
  if (typeof raw.component !== 'string' || !BLOCK_COMPONENT_SET.has(raw.component)) {
    return { error: `a block's \`component\` is one of ${BLOCK_COMPONENTS.join(', ')}` };
  }
  if (raw.props !== undefined && !isRecord(raw.props)) return { error: `the \`${raw.component}\` block's \`props\` is an object` };
  state.count += 1;
  if (state.count > state.max) return { error: `a body holds up to ${state.max} blocks, counted through sections and item details` };
  const props = raw.props ?? {};
  if (CARD_COMPONENT_SET.has(raw.component)) return { block: { component: raw.component, props } };

  if (raw.component === 'section') {
    const title = cleanLine(props.title, 80);
    if (!title) return { error: 'a `section` needs a `title`' };
    if (props.count !== undefined && (!Number.isSafeInteger(props.count) || props.count < 0)) {
      return { error: `section "${title}" has a \`count\` that is not a whole number from 0` };
    }
    const children = normalizeBlockList(props.blocks, state, depth + 1, `section "${title}" \`blocks\``);
    if (children.error) return children;
    return {
      block: {
        component: 'section',
        props: {
          title,
          ...(props.count !== undefined ? { count: props.count } : {}),
          ...(props.collapsed === true ? { collapsed: true } : {}),
          blocks: children.blocks,
        },
      },
    };
  }

  if (raw.component === 'items') {
    if (!Array.isArray(props.items) || props.items.length > MAX_ITEMS_PER_BLOCK) {
      return { error: `an \`items\` block's \`items\` is a list of up to ${MAX_ITEMS_PER_BLOCK}` };
    }
    state.items += props.items.length;
    if (state.items > MAX_BODY_ITEMS) return { error: `a body holds up to ${MAX_BODY_ITEMS} items, counted through sections and item details` };
    const seen = new Set();
    const items = [];
    for (const [index, entry] of props.items.entries()) {
      const checked = normalizeItem(entry, index, state, depth);
      if (checked.error) return checked;
      if (seen.has(checked.item.id)) return { error: `item id "${checked.item.id}" is used twice in one \`items\` block` };
      seen.add(checked.item.id);
      items.push(checked.item);
    }
    return { block: { component: 'items', props: { ...(LAYOUTS.has(props.layout) ? { layout: props.layout } : {}), items } } };
  }

  const checked = normalizeBlockActions(props.actions, 'an `actions` block\'s `actions`');
  if (checked.error) return checked;
  return { block: { component: 'actions', props: { actions: checked.actions } } };
};

function normalizeBlockList(raw, state, depth, where) {
  if (!Array.isArray(raw)) return { error: `${where} is a list of blocks` };
  if (depth > MAX_BLOCK_DEPTH) return { error: `blocks nest at most ${MAX_BLOCK_DEPTH} deep` };
  const blocks = [];
  for (const entry of raw) {
    const checked = normalizeBlock(entry, state, depth);
    if (checked.error) return checked;
    blocks.push(checked.block);
  }
  return { blocks };
}

/**
 * Check and clean a list of blocks: at most `maxBlocks` (200) blocks and 500
 * items in all, counted through `section.blocks` and `items[].detail`,
 * nested at most 4 deep.
 */
export const normalizeBlocks = (raw, { maxBlocks = MAX_BODY_BLOCKS, where = '`blocks`' } = {}) => (
  normalizeBlockList(raw, { count: 0, max: maxBlocks, items: 0 }, 1, where)
);
