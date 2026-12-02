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

import { parseAnsiSegments, stripAnsi } from './ansi';
import { normalizeCommandArgs } from './command-triggers';
import { parseExtensionCommandName } from './extension-command';
import type { PiExtensionMessageRender } from './types';

/** What `pichamber.card()` saves. */
export const PI_EXTENSION_CARD_TYPE = 'pichamber.card';

/** Every custom type with this prefix reads as a card, `pichamber.ui` (1.0.6) included. */
const PI_EXTENSION_UI_NAMESPACE = 'pichamber.';

/** Versioned protocol marker for the declarative UI surface. */
export const PI_EXTENSION_UI_PROTOCOL = 'pichamber-extension-ui';
export const PI_EXTENSION_UI_VERSION = 1;

export type ExtensionUiTone = 'info' | 'success' | 'warning' | 'error' | 'neutral';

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

interface ExtensionUiComponentBase {
  title?: string;
}

export type ExtensionUiComponent =
  | ({ component: 'markdown'; body: string } & ExtensionUiComponentBase)
  | ({ component: 'kv'; rows: ExtensionUiRow[] } & ExtensionUiComponentBase)
  | ({ component: 'table'; columns: string[]; rows: string[][] } & ExtensionUiComponentBase)
  | ({ component: 'progress'; label?: string; value: number; max?: number } & ExtensionUiComponentBase)
  | ({ component: 'badges'; items: Array<{ label: string; tone?: ExtensionUiTone }> } & ExtensionUiComponentBase)
  | ({ component: 'list'; items: ExtensionUiRow[] } & ExtensionUiComponentBase)
  | ({ component: 'code'; language?: string; code: string } & ExtensionUiComponentBase)
  | ({ component: 'steps'; steps: ExtensionUiStep[] } & ExtensionUiComponentBase);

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

const MAX_STEPS = 200;
const MAX_STEP_TEXT = 2_000;

export interface ExtensionUiDescriptor {
  /** Stable identity; later entries with the same id may replace this card. */
  id?: string;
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

const TONES: ReadonlySet<string> = new Set(['info', 'success', 'warning', 'error', 'neutral']);

export const asRecord = (value: unknown): Record<string, unknown> | null => (
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
);

export const asString = (value: unknown): string | undefined => (
  typeof value === 'string' ? value : undefined
);

const asFiniteNumber = (value: unknown): number | undefined => (
  typeof value === 'number' && Number.isFinite(value) ? value : undefined
);

export const parseTone = (value: unknown): ExtensionUiTone => {
  const candidate = asString(value);
  return candidate && TONES.has(candidate) ? candidate as ExtensionUiTone : 'neutral';
};

const parseRows = (value: unknown): ExtensionUiRow[] | null => {
  if (!Array.isArray(value)) return null;
  const rows: ExtensionUiRow[] = [];
  for (const raw of value) {
    const record = asRecord(raw);
    if (!record) continue;
    const label = asString(record.label);
    if (label === undefined) continue;
    rows.push({
      label,
      value: asString(record.value) ?? '',
      ...(record.tone !== undefined ? { tone: parseTone(record.tone) } : {}),
    });
  }
  return rows;
};

const MAX_ACTION_LABEL = 128;

const truncateActionText = (value: string, maxLength: number): string => (
  value.length > maxLength ? value.slice(0, maxLength) : value
);

export const normalizeExtensionCommandArgs = (value: string | undefined): string => normalizeCommandArgs(value);

export const parseActions = (value: unknown): ExtensionUiAction[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const actions: ExtensionUiAction[] = [];
  for (const raw of value.slice(0, 8)) {
    const record = asRecord(raw);
    if (!record) continue;
    const label = asString(record.label);
    if (!label) continue;
    const base = {
      label: truncateActionText(label, MAX_ACTION_LABEL),
      ...(record.variant === 'outline' || record.variant === 'ghost' ? { variant: record.variant as 'outline' | 'ghost' } : {}),
      ...(asString(record.icon) !== undefined ? { icon: truncateActionText(asString(record.icon) ?? '', 64) } : {}),
      ...(record.disabled === true ? { disabled: true } : {}),
    };
    const open = asRecord(record.open);
    if (open) {
      const panel = asString(open.panel);
      const item = asString(open.item);
      if (!panel || !EXTENSION_PANEL_ID_PATTERN.test(panel)) continue;
      if (item !== undefined && !EXTENSION_ITEM_ID_PATTERN.test(item)) continue;
      actions.push({ ...base, open: { panel, ...(item !== undefined ? { item } : {}) } });
      continue;
    }
    // The rule every extension surface shares: `review` or `/review`.
    const command = parseExtensionCommandName(record.command);
    if (!command) continue;
    const promptForArgsSource = asRecord(record.promptForArgs);
    const promptLabel = promptForArgsSource ? asString(promptForArgsSource.label) : undefined;
    const promptPlaceholder = promptForArgsSource ? asString(promptForArgsSource.placeholder) : undefined;
    actions.push({
      ...base,
      command,
      ...(asString(record.args) !== undefined ? { args: normalizeExtensionCommandArgs(asString(record.args)) } : {}),
      ...(record.loading === true ? { loading: true } : {}),
      ...(asString(record.confirm) !== undefined ? { confirm: truncateActionText(asString(record.confirm) ?? '', 500) } : {}),
      ...(promptForArgsSource
        ? {
            promptForArgs: {
              ...(promptLabel !== undefined ? { label: truncateActionText(promptLabel, 256) } : {}),
              ...(promptPlaceholder !== undefined ? { placeholder: truncateActionText(promptPlaceholder, 256) } : {}),
            },
          }
        : {}),
    });
  }
  return actions.length > 0 ? actions : undefined;
};

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

/** A card component without its title: one block of a card, panel, or tool view. */
export type ExtensionUiComponentBody = DistributiveOmit<ExtensionUiComponent, 'title'>;

export const parseProps = (
  component: string,
  props: Record<string, unknown>,
): ExtensionUiComponentBody | null => {
  switch (component) {
    case 'markdown': {
      const body = asString(props.body) ?? asString(props.text);
      return body !== undefined ? { component: 'markdown', body } : null;
    }
    case 'kv': {
      const rows = parseRows(props.rows);
      return rows && rows.length > 0 ? { component: 'kv', rows } : null;
    }
    case 'list': {
      const items = parseRows(props.items ?? props.rows);
      return items && items.length > 0 ? { component: 'list', items } : null;
    }
    case 'table': {
      if (!Array.isArray(props.columns) || !Array.isArray(props.rows)) return null;
      const columns = props.columns.map((column) => asString(column) ?? '').filter((column) => column.length > 0);
      if (columns.length === 0) return null;
      const rows: string[][] = [];
      for (const raw of props.rows.slice(0, 200)) {
        if (!Array.isArray(raw)) continue;
        rows.push(raw.map((cell) => asString(cell) ?? '').slice(0, columns.length));
      }
      return rows.length > 0 ? { component: 'table', columns, rows } : null;
    }
    case 'progress': {
      const value = asFiniteNumber(props.value);
      if (value === undefined) return null;
      const max = asFiniteNumber(props.max) ?? 100;
      return {
        component: 'progress',
        value,
        max: max > 0 ? max : 100,
        ...(asString(props.label) !== undefined ? { label: asString(props.label) } : {}),
      };
    }
    case 'badges': {
      if (!Array.isArray(props.items)) return null;
      const items = props.items
        .map((raw) => {
          const record = asRecord(raw);
          if (record) {
            const label = asString(record.label);
            if (label) return { label, tone: parseTone(record.tone) };
            return null;
          }
          const label = asString(raw);
          return label ? { label, tone: 'neutral' as const } : null;
        })
        .filter((item): item is { label: string; tone: ExtensionUiTone } => item !== null)
        .slice(0, 24);
      return items.length > 0 ? { component: 'badges', items } : null;
    }
    case 'steps': {
      if (!Array.isArray(props.steps)) return null;
      const steps: ExtensionUiStep[] = [];
      // The latest steps matter most: a long run keeps its last 200.
      for (const raw of props.steps.slice(-MAX_STEPS)) {
        const record = asRecord(raw);
        const text = asString(record?.text) ?? asString(raw);
        if (!text?.trim()) continue;
        const state = record?.state === 'failed' || record?.state === 'working' ? record.state : undefined;
        steps.push({
          kind: record?.kind === 'tool' ? 'tool' : 'text',
          text: text.length > MAX_STEP_TEXT ? `${text.slice(0, MAX_STEP_TEXT)}…` : text,
          ...(state ? { state } : {}),
        });
      }
      return steps.length > 0 ? { component: 'steps', steps } : null;
    }
    case 'code': {
      const code = asString(props.code);
      return code !== undefined
        ? { component: 'code', code, ...(asString(props.language) !== undefined ? { language: asString(props.language) } : {}) }
        : null;
    }
    default:
      return null;
  }
};

const truncateForFallback = (value: string, maxLength = 2_000): string => (
  value.length > maxLength ? `${value.slice(0, maxLength)}…` : value
);

const asStringLines = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const lines: string[] = [];
  for (const line of value) {
    if (typeof line !== 'string') return undefined;
    lines.push(line);
  }
  return lines;
};

/**
 * Accept a daemon-supplied message render (`registerMessageRenderer`
 * output). The daemon sanitizes, redacts, and caps these lines; this only
 * drops malformed shapes so a corrupt payload degrades to the raw fallback
 * instead of breaking the transcript. A valid `message` with an invalid
 * `messageExpanded` keeps the collapsed lines and drops the expanded view.
 */
export const sanitizeExtensionMessageRender = (value: unknown): PiExtensionMessageRender | undefined => {
  const record = asRecord(value);
  if (!record) return undefined;
  const message = asStringLines(record.message);
  if (!message) return undefined;
  if (record.messageExpanded === undefined) return { message };
  const messageExpanded = asStringLines(record.messageExpanded);
  return messageExpanded ? { message, messageExpanded } : { message };
};

// eslint-disable-next-line no-control-regex
const SGR = /\u001b\[([\d;]*)m/g;

/** The line without background colours: SGR 40–49, 100–107, and 48;5;n / 48;2;r;g;b. */
const withoutBackground = (line: string): string => line.replace(SGR, (whole, params: string) => {
  if (!params) return whole;
  const codes = params.split(';');
  const kept: string[] = [];
  for (let i = 0; i < codes.length; i += 1) {
    const code = Number(codes[i]);
    if (code === 48) {
      i += codes[i + 1] === '5' ? 2 : codes[i + 1] === '2' ? 4 : 0;
      continue;
    }
    if ((code >= 40 && code <= 49) || (code >= 100 && code <= 107)) continue;
    kept.push(codes[i]);
  }
  return kept.length ? `\u001b[${kept.join(';')}m` : '';
});

/** Cut `count` leading spaces, stepping over escapes so styling stays. */
const withoutLeadingSpaces = (line: string, count: number): string => {
  let at = 0;
  let kept = '';
  let cut = 0;
  while (cut < count && at < line.length) {
    // eslint-disable-next-line no-control-regex
    const escape = /^\u001b\[[\d;]*m/.exec(line.slice(at));
    if (escape) {
      kept += escape[0];
      at += escape[0].length;
    } else if (line[at] === ' ') {
      cut += 1;
      at += 1;
    } else break;
  }
  return kept + line.slice(at);
};

// `Press the expand key for full output`, `ctrl+o to expand`: keys of Pi's terminal.
const TERMINAL_KEY_HINT = /^\s*(?:press\s+(?:the\s+[\w-]+\s+key|\S+)\s+(?:for|to)\s.+|[\w-]+\+[\w-]+\s+to\s+(?:expand|collapse)\b.*)$/i;

/**
 * A message render as the chat's frame shows it. A terminal box fills its
 * lines with one background and pads them to the terminal's width, which in
 * the chat reads as stripes with gaps and scrolls sideways; so one fill over
 * every line goes (the frame is the box), and so do the padding rows, the
 * common indent, and trailing spaces. With `dropKeyHints` (the chat has its
 * own Show more), lines that name a terminal key to expand go too.
 */
export const tidyMessageRender = (lines: readonly string[], options: { dropKeyHints?: boolean } = {}): string[] => {
  const fills = new Set<string | undefined>();
  for (const line of lines) {
    for (const segment of parseAnsiSegments(line)) if (segment.text) fills.add(segment.bg);
  }
  const fill = fills.size === 1 && !fills.has(undefined);
  let tidy = lines
    .map((line) => (fill ? withoutBackground(line) : line))
    // Spaces under a background are drawn (a bar), not padding.
    // eslint-disable-next-line no-control-regex
    .map((line) => (parseAnsiSegments(line).at(-1)?.bg ? line : line.replace(/(?:[ \t]|\u001b\[[\d;]*m)+$/, '')))
    .filter((line) => !(options.dropKeyHints && TERMINAL_KEY_HINT.test(stripAnsi(line))));
  const first = tidy.findIndex((line) => stripAnsi(line).trim());
  if (first < 0) return [];
  let last = tidy.length - 1;
  while (!stripAnsi(tidy[last]).trim()) last -= 1;
  tidy = tidy.slice(first, last + 1);
  const indent = Math.min(...tidy.filter((line) => stripAnsi(line).trim()).map((line) => {
    let spaces = 0;
    for (const segment of parseAnsiSegments(line)) {
      const lead = segment.text.length - segment.text.trimStart().length;
      if (segment.bg) return spaces;
      spaces += lead;
      if (lead < segment.text.length) return spaces;
    }
    return spaces;
  }));
  return indent > 0 ? tidy.map((line) => withoutLeadingSpaces(line, indent)) : tidy;
};

/**
 * Whether a message render only redraws the message's own text for the
 * terminal: no colour or weight of its own (one background fill at most, the
 * terminal box's), and its characters are the text's, hard-wrapped. The chat
 * then shows the text, which can wrap and read as a report or Markdown,
 * instead of a fixed-width copy with key hints that only work in a terminal.
 * The full view (`messageExpanded`) is the one compared.
 */
export const renderRestatesText = (render: PiExtensionMessageRender | undefined, text: string | undefined): boolean => {
  const lines = render?.messageExpanded ?? render?.message;
  if (!lines?.length || !text?.trim()) return false;
  const fills = new Set<string | undefined>();
  for (const line of lines) {
    for (const segment of parseAnsiSegments(line)) {
      if (!segment.text) continue;
      if (segment.fg || segment.bold || segment.dim || segment.italic || segment.underline
        || segment.strikethrough || segment.inverse || segment.href) return false;
      fills.add(segment.bg);
    }
  }
  if (fills.size > 1) return false;
  const squash = (value: string) => stripAnsi(value).replace(/\s+/g, '');
  const drawn = squash(lines.join(''));
  const said = squash(text);
  // Mostly the text, not a summary of it: a heading or two may be left out.
  return drawn.length > 0 && said.includes(drawn) && drawn.length >= said.length * 0.8;
};

/**
 * Parse one extension-authored chat item into its renderable form.
 * `payload` prefers the entry `data`; message details/text feed the fallback.
 */
export const parseExtensionChatItem = (input: {
  customType?: string;
  data?: unknown;
  details?: unknown;
  text?: string;
}): ParsedExtensionItem => {
  const namespaced = input.customType?.startsWith(PI_EXTENSION_UI_NAMESPACE) ?? false;

  const source = namespaced
    ? (asRecord((asRecord(input.data)?.ui) ?? null) ?? asRecord(input.data) ?? asRecord(input.details))
    : null;

  if (source) {
    // Version gate: unknown major versions degrade to fallback so a future
    // breaking schema does not crash older clients. Minor forward-compat will
    // be handled by lenient parsing below.
    const protocol = asString(source.protocol);
    const version = asFiniteNumber(source.version);
    if (protocol && protocol !== PI_EXTENSION_UI_PROTOCOL) {
      // Unknown protocol -> fallback
    } else if (version !== undefined && version !== PI_EXTENSION_UI_VERSION) {
      // Future version -> fallback (payload remains visible as JSON)
    } else {
      if (Array.isArray(source.blocks) && source.blocks.length > 0) {
        const title = asString(source.title);
        const actions = parseActions(source.actions);
        return {
          kind: 'ui',
          descriptor: {
            ...(asString(source.id) !== undefined ? { id: asString(source.id)?.slice(0, 128) } : {}),
            ...(title !== undefined ? { title: title.slice(0, 256) } : {}),
            component: { component: 'markdown', body: '' },
            blocks: source.blocks,
            ...(actions ? { actions } : {}),
          },
        };
      }
      const componentName = asString(source.component) ?? asString(source.type);
      if (componentName) {
        const rawProps = asRecord(source.props) ?? {};
        const parsedComponent = parseProps(componentName, rawProps);
        const actions = parseActions(source.actions);
        if (parsedComponent || actions) {
          const title = asString(source.title);
          return {
            kind: 'ui',
            descriptor: {
              ...(asString(source.id) !== undefined ? { id: asString(source.id)?.slice(0, 128) } : {}),
              ...(title !== undefined ? { title: title.slice(0, 256) } : {}),
              // (title fallback handled by callers via component.title when present)
              // Unrecognized component names still render their actions through
              // a generic card body instead of being dropped.
              component: parsedComponent ?? { component: 'markdown', body: '' },
              ...(actions ? { actions } : {}),
            },
          };
        }
      }
      // If customType is namespaced but contains no renderable component,
      // treat the whole payload (or its `ui` sub-object) as a potential
      // title-bearing fallback rather than dropping it silently.
      if (asString(source.title) || asString(source.text) || asString(source.body)) {
        const fallbackBody = asString(source.text) ?? asString(source.body) ?? '';
        if (fallbackBody) {
          const actions = parseActions(source.actions);
          return {
            kind: 'ui',
            descriptor: {
              ...(asString(source.id) !== undefined ? { id: asString(source.id)?.slice(0, 128) } : {}),
              ...(asString(source.title) !== undefined ? { title: asString(source.title)?.slice(0, 256) } : {}),
              component: { component: 'markdown', body: fallbackBody.slice(0, 5000) },
              ...(actions ? { actions } : {}),
            },
          };
        }
      }
    }
  }

  const bodyParts: string[] = [];
  if (typeof input.text === 'string' && input.text.trim().length > 0) bodyParts.push(input.text.trim());
  if (input.data !== undefined) {
    try {
      bodyParts.push(truncateForFallback(JSON.stringify(input.data, null, 2)));
    } catch {
      bodyParts.push('[unserializable data]');
    }
  } else if (input.details !== undefined) {
    try {
      bodyParts.push(truncateForFallback(JSON.stringify(input.details, null, 2)));
    } catch {
      bodyParts.push('[unserializable details]');
    }
  }

  return {
    kind: 'fallback',
    title: input.customType ?? 'Extension',
    body: bodyParts.join('\n\n'),
  };
};
