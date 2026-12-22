/**
 * Extension cards, parsing side.
 *
 * An extension shows a card in the chat with `pichamber.card(ctx, card)`,
 * which saves a `pichamber.card` entry whose data is a declarative
 * descriptor:
 *
 * ```ts
 * pichamber.card(ctx, {
 *   title: "Explore progress",
 *   component: "progress",
 *   props: { label: "Files indexed", value: 40, max: 100 },
 *   actions: [{ label: "Focus repo", command: "explore:focus", args: "src" }],
 * });
 * ```
 *
 * Sessions saved by 1.0.6 and 1.0.7 hold the same descriptor under
 * `pichamber.ui`; every `pichamber.*` entry reads as a card, so those keep
 * rendering.
 *
 * Everything is display-only JSON: no markup injection, no arbitrary component
 * execution. Unknown components fall back to a generic card so extensions
 * never break the chat. Actions name the extension's own slash commands; a
 * click runs one through `piClient.runExtensionCommand`, which the daemon
 * refuses unless the session's extensions register it.
 */

import { normalizeCommandArgs } from './command-triggers';
import { parseExtensionCommandName } from './extension-command';
import { asFiniteNumber, asList, asRecord, asString, oneOf } from './extension-values';

/** Every custom type with this prefix reads as a card, `pichamber.ui` (1.0.6) included. */
const PI_EXTENSION_UI_NAMESPACE = 'pichamber.';

/** Marks a saved card's format; one from a later format shows as plain data. */
const PI_EXTENSION_UI_PROTOCOL = 'pichamber-extension-ui';
const PI_EXTENSION_UI_VERSION = 1;

const TONES = ['info', 'success', 'warning', 'error', 'neutral'] as const;
export type ExtensionUiTone = typeof TONES[number];

interface ExtensionUiActionBase {
  /** Button label. */
  label: string;
  variant?: 'default' | 'outline' | 'ghost';
  /** Optional icon name rendered before the label (PiChamber sprite name). */
  icon?: string;
  /** Rendered disabled; clicks are ignored. */
  disabled?: boolean;
  /** Show a spinner instead of relying only on transport-level pending state. */
  loading?: boolean;
}

/** A button that runs one of the extension's registered commands. */
export interface ExtensionUiCommandAction extends ExtensionUiActionBase {
  /** Registered extension command name without the leading `/`. */
  command: string;
  /** Optional argument string appended after the command. */
  args?: string;
  /** Ask for explicit confirmation before invoking. */
  confirm?: string;
  /** Collect an argument string through a blocking input before invoking. */
  promptForArgs?: {
    label?: string;
    placeholder?: string;
  };
}

/** A button that opens one of the session's extension panels, at a row when `item` is set. */
export interface ExtensionUiOpenAction extends ExtensionUiActionBase {
  open: { panel: string; item?: string };
}

export type ExtensionUiAction = ExtensionUiCommandAction | ExtensionUiOpenAction;

/** Panel ids follow the composer control id rule; item ids are a little wider. */
export const EXTENSION_PANEL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const EXTENSION_ITEM_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const isOpenAction = (action: ExtensionUiAction): action is ExtensionUiOpenAction => 'open' in action;

/** A stable React key for an action in a row of them. */
export const extensionActionKey = (action: ExtensionUiAction): string => (
  isOpenAction(action)
    ? `open:${action.open.panel}:${action.open.item ?? ''}:${action.label}`
    : `${action.command}:${action.label}`
);

export interface ExtensionUiRow {
  label: string;
  value: string;
  tone?: ExtensionUiTone;
}

/** One block of a card, panel, or tool view. */
export type ExtensionUiComponent =
  | { component: 'markdown'; body: string }
  | { component: 'kv'; rows: ExtensionUiRow[] }
  | { component: 'table'; columns: string[]; rows: string[][] }
  | { component: 'progress'; label?: string; value: number; max?: number }
  | { component: 'badges'; items: Array<{ label: string; tone?: ExtensionUiTone }> }
  | { component: 'list'; items: ExtensionUiRow[] }
  | { component: 'code'; language?: string; code: string }
  | { component: 'steps'; steps: ExtensionUiStep[] };

/**
 * One step of a run, oldest first: a tool call (`$ npm test`, `read
 * src/app.ts`) or something the agent said. `failed` marks a failed tool;
 * `working` the step in progress.
 */
export interface ExtensionUiStep {
  kind: 'tool' | 'text';
  text: string;
  state?: 'failed' | 'working';
}

export interface ExtensionUiDescriptor {
  title?: string;
  /** Validated, render-ready component description; an empty markdown body when the card has `blocks`. */
  component: ExtensionUiComponent;
  /**
   * A card made of blocks, like a tool view's, as saved. The card parses
   * them with `parseExtensionBlocks` (extension-blocks.ts), which builds on
   * this module.
   */
  blocks?: readonly unknown[];
  actions?: ExtensionUiAction[];
}

/** What an extension-authored chat item renders as in PiChamber. */
export type ParsedExtensionItem =
  | { kind: 'ui'; descriptor: ExtensionUiDescriptor }
  | { kind: 'fallback'; title: string; body: string };

const MAX_ACTIONS = 8;
const MAX_TABLE_ROWS = 200;
const MAX_BADGES = 24;
const MAX_STEPS = 200;
const MAX_STEP_TEXT = 2_000;
const MAX_FALLBACK_JSON = 2_000;

const clipped = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max)}…` : value);

export const parseTone = (value: unknown): ExtensionUiTone => oneOf(value, TONES) ?? 'neutral';

const parseRows = (value: unknown): ExtensionUiRow[] => asList(value).flatMap((raw) => {
  const record = asRecord(raw);
  const label = asString(record?.label);
  if (!record || label === undefined) return [];
  const tone = record.tone === undefined ? undefined : parseTone(record.tone);
  return [{ label, value: asString(record.value) ?? '', tone }];
});

const parseAction = (raw: unknown): ExtensionUiAction | undefined => {
  const record = asRecord(raw);
  const label = asString(record?.label);
  if (!record || !label) return undefined;
  const base = {
    label: label.slice(0, 128),
    variant: oneOf(record.variant, ['outline', 'ghost']),
    icon: asString(record.icon)?.slice(0, 64),
    disabled: record.disabled === true || undefined,
  };
  const open = asRecord(record.open);
  if (open) {
    const panel = asString(open.panel);
    const item = asString(open.item);
    if (!panel || !EXTENSION_PANEL_ID_PATTERN.test(panel)) return undefined;
    if (item !== undefined && !EXTENSION_ITEM_ID_PATTERN.test(item)) return undefined;
    return { ...base, open: { panel, item } };
  }
  // The rule every extension surface shares: `review` or `/review`.
  const command = parseExtensionCommandName(record.command);
  if (!command) return undefined;
  const args = asString(record.args);
  const prompt = asRecord(record.promptForArgs);
  return {
    ...base,
    command,
    args: args === undefined ? undefined : normalizeCommandArgs(args),
    loading: record.loading === true || undefined,
    confirm: asString(record.confirm)?.slice(0, 500),
    promptForArgs: prompt && {
      label: asString(prompt.label)?.slice(0, 256),
      placeholder: asString(prompt.placeholder)?.slice(0, 256),
    },
  };
};

export const parseActions = (value: unknown): ExtensionUiAction[] | undefined => {
  const actions = asList(value).slice(0, MAX_ACTIONS).flatMap((raw) => parseAction(raw) ?? []);
  return actions.length > 0 ? actions : undefined;
};

const parseBadges = (value: unknown) => asList(value).flatMap((raw) => {
  const record = asRecord(raw);
  const label = asString(record ? record.label : raw);
  return label ? [{ label, tone: parseTone(record?.tone) }] : [];
}).slice(0, MAX_BADGES);

/** The latest steps matter most: a long run keeps its last ones. */
const parseSteps = (value: unknown): ExtensionUiStep[] => asList(value).slice(-MAX_STEPS).flatMap((raw) => {
  const record = asRecord(raw);
  const text = asString(record?.text) ?? asString(raw);
  if (!text?.trim()) return [];
  return [{
    kind: record?.kind === 'tool' ? 'tool' : 'text',
    text: clipped(text, MAX_STEP_TEXT),
    state: oneOf(record?.state, ['failed', 'working']),
  }];
});

/** A component from its saved props; null when it is unknown or has nothing to draw. */
export const parseProps = (component: string, props: Record<string, unknown>): ExtensionUiComponent | null => {
  switch (component) {
    case 'markdown': {
      const body = asString(props.body) ?? asString(props.text);
      return body === undefined ? null : { component, body };
    }
    case 'kv': {
      const rows = parseRows(props.rows);
      return rows.length > 0 ? { component, rows } : null;
    }
    case 'list': {
      const items = parseRows(props.items ?? props.rows);
      return items.length > 0 ? { component, items } : null;
    }
    case 'table': {
      const columns = asList(props.columns).flatMap((column) => asString(column) || []);
      const rows = asList(props.rows)
        .slice(0, MAX_TABLE_ROWS)
        .filter(Array.isArray)
        .map((row: unknown[]) => row.slice(0, columns.length).map((cell) => asString(cell) ?? ''));
      return columns.length > 0 && rows.length > 0 ? { component, columns, rows } : null;
    }
    case 'progress': {
      const value = asFiniteNumber(props.value);
      const max = asFiniteNumber(props.max) ?? 100;
      return value === undefined ? null : { component, value, max: max > 0 ? max : 100, label: asString(props.label) };
    }
    case 'badges': {
      const items = parseBadges(props.items);
      return items.length > 0 ? { component, items } : null;
    }
    case 'steps': {
      const steps = parseSteps(props.steps);
      return steps.length > 0 ? { component, steps } : null;
    }
    case 'code': {
      const code = asString(props.code);
      return code === undefined ? null : { component, code, language: asString(props.language) };
    }
    default:
      return null;
  }
};

/** The card a `pichamber.*` entry holds, or undefined when this build cannot read it. */
const parseCard = (source: Record<string, unknown>): ExtensionUiDescriptor | undefined => {
  if ((asString(source.protocol) || PI_EXTENSION_UI_PROTOCOL) !== PI_EXTENSION_UI_PROTOCOL) return undefined;
  if ((asFiniteNumber(source.version) ?? PI_EXTENSION_UI_VERSION) !== PI_EXTENSION_UI_VERSION) return undefined;
  const actions = parseActions(source.actions);
  const card = { title: asString(source.title)?.slice(0, 256), actions };
  const empty: ExtensionUiComponent = { component: 'markdown', body: '' };

  const blocks = asList(source.blocks);
  if (blocks.length > 0) return { ...card, component: empty, blocks };

  const name = asString(source.component) ?? asString(source.type);
  const component = name ? parseProps(name, asRecord(source.props) ?? {}) : null;
  // A component this build does not know still shows its buttons.
  if (component || (name && actions)) return { ...card, component: component ?? empty };

  const body = asString(source.text) ?? asString(source.body);
  return body ? { ...card, component: { component: 'markdown', body: body.slice(0, 5_000) } } : undefined;
};

/** What a chat item an extension wrote renders as: its card, or its text and data. */
export const parseExtensionChatItem = ({ customType, data, details, text }: {
  customType?: string;
  data?: unknown;
  details?: unknown;
  text?: string;
}): ParsedExtensionItem => {
  if (customType?.startsWith(PI_EXTENSION_UI_NAMESPACE)) {
    const source = asRecord(asRecord(data)?.ui) ?? asRecord(data) ?? asRecord(details);
    const descriptor = source && parseCard(source);
    if (descriptor) return { kind: 'ui', descriptor };
  }
  const payload = data ?? details;
  const body = [
    text?.trim(),
    payload === undefined ? undefined : clipped(JSON.stringify(payload, null, 2), MAX_FALLBACK_JSON),
  ].filter(Boolean).join('\n\n');
  return { kind: 'fallback', title: customType ?? 'Extension', body };
};
