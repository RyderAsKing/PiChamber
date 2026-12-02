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
  asRecord,
  asString,
  parseActions,
  parseProps,
  parseTone,
  type ExtensionUiAction,
  type ExtensionUiComponentBody,
  type ExtensionUiTone,
} from './extension-ui';

export const MAX_EXTENSION_BLOCKS = 200;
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
  | ExtensionUiComponentBody
  | { component: 'section'; title: string; count?: number; collapsed?: boolean; blocks: ExtensionBlock[] }
  | { component: 'items'; layout: 'list' | 'cards'; items: ExtensionItem[] }
  | { component: 'actions'; actions: ExtensionUiAction[] }
  | { component: 'unknown'; name: string };

export type ExtensionPanelAttention = 'warning' | 'error';

/** A live rail panel an extension declared with `pichamber.panel`. */
export interface ExtensionPanel {
  id: string;
  title: string;
  icon?: string;
  badge?: string;
  count?: number;
  attention?: ExtensionPanelAttention;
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

const clip = (value: string | undefined, max: number): string | undefined => {
  if (value === undefined) return undefined;
  const trimmed = value.replace(/\s+/g, ' ').trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
};

const finite = (value: unknown): number | undefined => (
  typeof value === 'number' && Number.isFinite(value) ? value : undefined
);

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

const isItemState = (value: unknown): value is ExtensionItemState => (
  typeof value === 'string' && Object.hasOwn(STATE_DEFAULTS, value)
);

/** A label, a `state`, or both; a state fills in the label and tone not given. */
const parseItemStatus = (raw: unknown): ExtensionItem['status'] | undefined => {
  const status = asRecord(raw);
  if (!status) return undefined;
  const label = clip(asString(status.label), 24);
  const state = isItemState(status.state) ? status.state : undefined;
  if (!label && !state) return undefined;
  const fallback = state ? STATE_DEFAULTS[state] : undefined;
  const tone = status.tone === undefined && fallback ? fallback.tone : parseTone(status.tone);
  return {
    label: label ?? fallback?.label ?? '',
    tone,
    ...(state ? { state } : {}),
  };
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
  const title = clip(asString(record.title), 80);
  if (!id || !EXTENSION_ITEM_ID_PATTERN.test(id) || seen.has(id) || !title) return null;
  seen.add(id);
  const status = parseItemStatus(record.status);
  const icon = parseItemIcon(record.icon);
  const number = finite(record.number);
  const progress = finite(record.progress);
  const detail = Array.isArray(record.detail) ? parseBlockList(record.detail, depth + 1, budget) : undefined;
  return {
    id,
    title,
    ...(clip(asString(record.description), 200) ? { description: clip(asString(record.description), 200) } : {}),
    ...(clip(asString(record.meta), 40) ? { meta: clip(asString(record.meta), 40) } : {}),
    ...(status ? { status } : {}),
    ...(icon ? { icon } : {}),
    ...(number !== undefined && Number.isInteger(number) && number >= 0 && number <= 9999 ? { number } : {}),
    ...(progress !== undefined ? { progress: Math.min(1, Math.max(0, progress)) } : {}),
    ...(clip(asString(record.step), 120) ? { step: clip(asString(record.step), 120) } : {}),
    ...(detail && detail.length > 0 ? { detail } : {}),
  };
};

const parseBlock = (raw: unknown, depth: number, budget: Budget): ExtensionBlock | null => {
  const record = asRecord(raw);
  if (!record) return null;
  const component = asString(record.component);
  if (!component) return null;
  if (budget.remaining <= 0) return null;
  budget.remaining -= 1;
  const props = asRecord(record.props) ?? {};
  switch (component) {
    case 'section': {
      const title = clip(asString(props.title), 80);
      if (!title) return null;
      const blocks = Array.isArray(props.blocks) ? parseBlockList(props.blocks, depth + 1, budget) : [];
      const count = finite(props.count);
      return {
        component: 'section',
        title,
        ...(count !== undefined ? { count: Math.max(0, Math.round(count)) } : {}),
        ...(props.collapsed === true ? { collapsed: true } : {}),
        blocks,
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
    default: {
      const body = parseProps(component, props);
      if (body) return body;
      return { component: 'unknown', name: component.slice(0, 40) };
    }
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
  Array.isArray(raw) ? parseBlockList(raw, 1, { remaining: MAX_EXTENSION_BLOCKS, items: MAX_EXTENSION_BODY_ITEMS }) : []
);

/** A panel from an `extension.panel` event or a snapshot, or null when it has no id or title. */
export const parseExtensionPanel = (raw: unknown): ExtensionPanel | null => {
  const record = asRecord(raw);
  if (!record) return null;
  const id = asString(record.id);
  const title = clip(asString(record.title), 40);
  if (!id || !EXTENSION_PANEL_ID_PATTERN.test(id) || !title) return null;
  const count = finite(record.count);
  const body = asRecord(record.body);
  const html = asString(body?.html);
  return {
    id,
    title,
    ...(asString(record.icon) ? { icon: asString(record.icon) } : {}),
    ...(clip(asString(record.badge), 24) ? { badge: clip(asString(record.badge), 24) } : {}),
    ...(count !== undefined ? { count: Math.min(999, Math.max(0, Math.round(count))) } : {}),
    ...(record.attention === 'warning' || record.attention === 'error' ? { attention: record.attention } : {}),
    // An HTML body draws its page; blocks beside it are not read.
    blocks: html ? [] : parseExtensionBlocks(body?.blocks),
    ...(html ? { html } : {}),
    ...(body && body.data !== undefined ? { data: body.data } : {}),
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

const jsonBytes = (value: unknown): number => {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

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
  const pichamber = asRecord(details.pichamber);
  const view = pichamber ? asRecord(pichamber.view) : null;
  let result: ExtensionToolView | null = null;
  const rawHtml = view ? asString(view.html) : undefined;
  const html = rawHtml?.trim() ? rawHtml : undefined;
  const fits = view !== null && jsonBytes(view) <= (html ? MAX_TOOL_PAGE_BYTES : MAX_TOOL_VIEW_BYTES);
  if (pichamber && view && fits && (html || Array.isArray(view.blocks))) {
    const blocks = html ? [] : parseExtensionBlocks(view.blocks);
    const open = asRecord(pichamber.open);
    const panel = asString(open?.panel);
    const item = asString(open?.item);
    const validPanel = panel && EXTENSION_PANEL_ID_PATTERN.test(panel) ? panel : undefined;
    if (html || blocks.length > 0) {
      result = {
        ...(clip(asString(view.title), 80) ? { title: clip(asString(view.title), 80) } : {}),
        ...(clip(asString(view.meta), 40) ? { meta: clip(asString(view.meta), 40) } : {}),
        blocks,
        ...(html ? { html } : {}),
        ...(html && view.data !== undefined ? { data: view.data } : {}),
        ...(validPanel ? { panel: validPanel } : {}),
        ...(validPanel && item && EXTENSION_ITEM_ID_PATTERN.test(item) ? { item } : {}),
      };
    }
  }
  toolViewCache.set(details, result);
  return result;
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
