/**
 * Extension blocks, parsing side: the one vocabulary cards, rail panels and
 * tool views draw from (see `docs/plans/extension-panels.md`).
 *
 * A block is `{ component, props }`. The card components keep their props
 * (`extension-ui.ts` parses them); three more exist for panels and tool views:
 * `section` (a heading over child blocks), `items` (rows or cards that can
 * open a detail view), and `actions` (a row of buttons). The daemon checks
 * structure and size before anything is published; this side only drops what
 * it cannot draw. A component this build does not know becomes an `unknown`
 * block, drawn as one "Needs a newer PiChamber" line, so the rest of the panel
 * still shows.
 */

import {
  EXTENSION_ITEM_ID_PATTERN,
  EXTENSION_PANEL_ID_PATTERN,
  parseActions,
  parseProps,
  parseTone,
  type ExtensionUiAction,
  type ExtensionUiComponent,
  type ExtensionUiTone,
} from './extension-ui';
import { asFiniteNumber, asList, asRecord, asString, oneOf } from './extension-values';

const MAX_EXTENSION_BLOCKS = 200;
const MAX_EXTENSION_BLOCK_DEPTH = 4;
const MAX_EXTENSION_ITEMS = 200;
/** Items in one body, counted through sections and details (the daemon refuses more). */
const MAX_EXTENSION_BODY_ITEMS = 500;

/** Where an item's status came from: `state` adds its icon (the working mark while working). */
export type ExtensionItemState = 'done' | 'failed' | 'working' | 'waiting' | 'stopped';

/** An item's tile: an icon by name, or a model provider's logo. */
export type ExtensionItemIcon = { name: string } | { provider: string };

export interface ExtensionItem {
  id: string;
  title: string;
  description?: string;
  meta?: string;
  status?: { label: string; tone: ExtensionUiTone; state?: ExtensionItemState };
  icon?: ExtensionItemIcon;
  /** Shown before the title, such as a step in a chain. */
  number?: number;
  /** 0 to 1. */
  progress?: number;
  /** One monospace line, such as the tool a run is on. */
  step?: string;
  /** What the row opens. */
  detail?: ExtensionBlock[];
}

export type ExtensionBlock =
  | ExtensionUiComponent
  | { component: 'section'; title: string; count?: number; collapsed?: boolean; blocks: ExtensionBlock[] }
  | { component: 'items'; layout: 'list' | 'cards'; items: ExtensionItem[] }
  | { component: 'actions'; actions: ExtensionUiAction[] }
  | { component: 'unknown'; name: string };

/** A live rail panel an extension declared with `pichamber.panel`. */
export interface ExtensionPanel {
  id: string;
  title: string;
  icon?: string;
  badge?: string;
  count?: number;
  attention?: 'warning' | 'error';
  /** Empty when the panel draws HTML. */
  blocks: ExtensionBlock[];
  /** The panel's own page, drawn in a sandboxed frame instead of blocks. */
  html?: string;
  /** Handed to the page (`pichamber.data`); updates without reloading it. */
  data?: unknown;
}

/** What a tool's result asks PiChamber to draw (`details.pichamber`). */
interface ExtensionToolView {
  title?: string;
  meta?: string;
  /** Empty when the view draws HTML. */
  blocks: ExtensionBlock[];
  html?: string;
  data?: unknown;
  /** "Open in panel" target. */
  panel?: string;
  item?: string;
}

/** One line of text, at most `max` characters; undefined when there is none. */
const clip = (value: unknown, max: number): string | undefined => {
  const trimmed = asString(value)?.replace(/\s+/g, ' ').trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
};

const clamp = (value: unknown, max: number): number | undefined => {
  const number = asFiniteNumber(value);
  return number === undefined ? undefined : Math.min(max, Math.max(0, number));
};

interface Budget {
  remaining: number;
  items: number;
}

const STATE_DEFAULTS: Record<ExtensionItemState, { label: string; tone: ExtensionUiTone }> = {
  done: { label: 'Done', tone: 'success' },
  failed: { label: 'Failed', tone: 'error' },
  working: { label: 'Working', tone: 'info' },
  waiting: { label: 'Waiting', tone: 'neutral' },
  stopped: { label: 'Stopped', tone: 'neutral' },
};

/** A label, a `state`, or both; a state fills in the label and tone not given. */
const parseItemStatus = (raw: unknown): ExtensionItem['status'] => {
  const status = asRecord(raw);
  const state = oneOf(status?.state, Object.keys(STATE_DEFAULTS) as ExtensionItemState[]);
  const defaults = state && STATE_DEFAULTS[state];
  const label = clip(status?.label, 24) ?? defaults?.label;
  if (!status || !label) return undefined;
  return { label, tone: status.tone === undefined && defaults ? defaults.tone : parseTone(status.tone), state };
};

const ICON_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const parseItemIcon = (raw: unknown): ExtensionItemIcon | undefined => {
  if (typeof raw === 'string') return ICON_NAME_PATTERN.test(raw) ? { name: raw } : undefined;
  const provider = asString(asRecord(raw)?.provider);
  return provider && PROVIDER_PATTERN.test(provider) ? { provider } : undefined;
};

const parseItem = (raw: unknown, depth: number, budget: Budget, seen: Set<string>): ExtensionItem | null => {
  const record = asRecord(raw);
  if (!record) return null;
  const id = asString(record.id);
  const title = clip(record.title, 80);
  if (!id || !EXTENSION_ITEM_ID_PATTERN.test(id) || seen.has(id) || !title) return null;
  seen.add(id);
  const number = asFiniteNumber(record.number);
  const detail = parseBlockList(asList(record.detail), depth + 1, budget);
  return {
    id,
    title,
    description: clip(record.description, 200),
    meta: clip(record.meta, 40),
    status: parseItemStatus(record.status),
    icon: parseItemIcon(record.icon),
    number: Number.isInteger(number) && number! >= 0 && number! <= 9999 ? number : undefined,
    progress: clamp(record.progress, 1),
    step: clip(record.step, 120),
    detail: detail.length > 0 ? detail : undefined,
  };
};

const parseBlock = (raw: unknown, depth: number, budget: Budget): ExtensionBlock | null => {
  const record = asRecord(raw);
  if (!record) return null;
  const component = asString(record.component);
  if (!component || budget.remaining <= 0) return null;
  budget.remaining -= 1;
  const props = asRecord(record.props) ?? {};
  switch (component) {
    case 'section': {
      const title = clip(props.title, 80);
      if (!title) return null;
      const count = asFiniteNumber(props.count);
      return {
        component,
        title,
        count: count === undefined ? undefined : Math.max(0, Math.round(count)),
        collapsed: props.collapsed === true || undefined,
        blocks: parseBlockList(asList(props.blocks), depth + 1, budget),
      };
    }
    case 'items': {
      if (!Array.isArray(props.items)) return null;
      const seen = new Set<string>();
      const items: ExtensionItem[] = [];
      for (const item of props.items.slice(0, MAX_EXTENSION_ITEMS)) {
        if (budget.items <= 0) break;
        const parsed = parseItem(item, depth, budget, seen);
        if (parsed) {
          budget.items -= 1;
          items.push(parsed);
        }
      }
      return { component: 'items', layout: props.layout === 'cards' ? 'cards' : 'list', items };
    }
    case 'actions': {
      const actions = parseActions(props.actions);
      return actions ? { component: 'actions', actions } : null;
    }
    default:
      return parseProps(component, props) ?? { component: 'unknown', name: component.slice(0, 40) };
  }
};

const parseBlockList = (raw: readonly unknown[], depth: number, budget: Budget): ExtensionBlock[] => {
  if (depth > MAX_EXTENSION_BLOCK_DEPTH) return [];
  const blocks: ExtensionBlock[] = [];
  for (const entry of raw) {
    if (budget.remaining <= 0) break;
    const block = parseBlock(entry, depth, budget);
    if (block) blocks.push(block);
  }
  return blocks;
};

/**
 * Blocks the browser can draw: at most `MAX_EXTENSION_BLOCKS` blocks and 500
 * items, counted through sections and details. Tool views are saved by the
 * tool, not checked by the daemon, so this is their only limit.
 */
export const parseExtensionBlocks = (raw: unknown): ExtensionBlock[] => (
  parseBlockList(asList(raw), 1, { remaining: MAX_EXTENSION_BLOCKS, items: MAX_EXTENSION_BODY_ITEMS })
);

/** A panel from an `extension.panel` event or a snapshot, or null when it has no id or title. */
export const parseExtensionPanel = (raw: unknown): ExtensionPanel | null => {
  const record = asRecord(raw);
  if (!record) return null;
  const id = asString(record.id);
  const title = clip(record.title, 40);
  if (!id || !EXTENSION_PANEL_ID_PATTERN.test(id) || !title) return null;
  const count = clamp(record.count, 999);
  const body = asRecord(record.body);
  const html = asString(body?.html) || undefined;
  return {
    id,
    title,
    icon: asString(record.icon) || undefined,
    badge: clip(record.badge, 24),
    count: count === undefined ? undefined : Math.round(count),
    attention: oneOf(record.attention, ['warning', 'error']),
    // An HTML body draws its page; blocks beside it are not read.
    blocks: html ? [] : parseExtensionBlocks(body?.blocks),
    html,
    data: body?.data,
  };
};

// Tool details are replaced on every partial update of a running call. The
// parse is cached per details object, so a re-render that hands the same
// object does not walk the blocks again.
const toolViewCache = new WeakMap<object, ExtensionToolView | null>();

/**
 * A tool view's `view` is at most this many bytes as JSON; a bigger one is
 * ignored. A page gets more room than blocks: its HTML carries its own
 * styles and script.
 */
const MAX_TOOL_VIEW_BYTES = 64 * 1024;
const MAX_TOOL_PAGE_BYTES = 256 * 1024;

const jsonBytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

/**
 * The tool view a call's result details ask for, or null. Details are saved
 * in the session file, so this shape is read for as long as old sessions are:
 *
 *   details.pichamber = { view: { title?, meta?, blocks }, open?: { panel, item? } }
 *   details.pichamber = { view: { title?, meta?, html, data? }, open?: ... }
 *
 * `open` is the target every PiChamber link uses (card and panel actions
 * too). A `view` that is missing, empty, or over 64 KB draws nothing, and
 * the call's usual rendering stays; `open` without a `view` draws nothing. A
 * page (`html`) may be up to 256 KB with its data; it draws in a sandboxed
 * frame, and `blocks` beside it are not read.
 */
export const parseExtensionToolView = (metadata: unknown): ExtensionToolView | null => {
  const details = asRecord(metadata);
  if (!details) return null;
  const cached = toolViewCache.get(details);
  if (cached !== undefined) return cached;
  const result = readToolView(asRecord(details.pichamber));
  toolViewCache.set(details, result);
  return result;
};

const readToolView = (pichamber?: Record<string, unknown>): ExtensionToolView | null => {
  const view = asRecord(pichamber?.view);
  if (!view) return null;
  const html = asString(view.html)?.trim() ? asString(view.html) : undefined;
  if (jsonBytes(view) > (html ? MAX_TOOL_PAGE_BYTES : MAX_TOOL_VIEW_BYTES)) return null;
  const blocks = html ? [] : parseExtensionBlocks(view.blocks);
  if (!html && blocks.length === 0) return null;
  const open = asRecord(pichamber?.open);
  const panel = asString(open?.panel);
  const item = asString(open?.item);
  const isLink = panel !== undefined && EXTENSION_PANEL_ID_PATTERN.test(panel);
  return {
    title: clip(view.title, 80),
    meta: clip(view.meta, 40),
    blocks,
    html,
    data: html ? view.data : undefined,
    panel: isLink ? panel : undefined,
    item: isLink && item && EXTENSION_ITEM_ID_PATTERN.test(item) ? item : undefined,
  };
};

/**
 * Whether a tool call's details carry a tool view that draws. The same
 * (cached) parse as the view itself, so an invalid view never hides the
 * call's usual rendering.
 */
export const hasExtensionToolView = (metadata: unknown): boolean => parseExtensionToolView(metadata) !== null;

/** Find an item by id anywhere in a block tree (sections included), for list-then-detail. */
export const findExtensionItem = (blocks: readonly ExtensionBlock[], itemId: string): ExtensionItem | null => {
  for (const block of blocks) {
    if (block.component === 'items') {
      const match = block.items.find((item) => item.id === itemId);
      if (match) return match;
    } else if (block.component === 'section') {
      const match = findExtensionItem(block.blocks, itemId);
      if (match) return match;
    }
  }
  return null;
};
