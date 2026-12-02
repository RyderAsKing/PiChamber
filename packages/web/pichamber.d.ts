/**
 * Types for PiChamber's extension API, version 1: everything on
 * `globalThis.pichamber`. This file imports nothing, so an extension can copy
 * it next to its code or read it from `@pi-chamber/web/pichamber`.
 *
 *   const { pichamber } = globalThis;
 *   if (pichamber) await pichamber.card(ctx, { title: 'Done', component: 'markdown', props: { body: 'All green.' } });
 *
 * `pichamber` is undefined in the Pi CLI, so that check is also how an
 * extension detects PiChamber. Every function takes the tool or handler `ctx`
 * first and returns a promise; bad input rejects with a `TypeError`.
 */

/** The `ctx` Pi passes to a tool, command or event handler. */
export interface PiChamberContext {
  ui: object;
}

export interface PiChamberChoice {
  /** Up to 64 characters; returned as the answer. */
  id: string;
  label: string;
  description?: string;
}

export interface PiChamberDialogOptions {
  signal?: AbortSignal;
  /** Milliseconds before the dialog closes without an answer. */
  timeout?: number;
}

export interface PiChamberChooseOptions extends PiChamberDialogOptions {
  /** Text shown under the title. */
  message?: string;
  /** Let the user add a note to the choice. */
  allowNote?: boolean;
  /** The tool call that asks, so the question shows beside it. */
  toolCallId?: string;
}

export interface PiChamberFormField {
  id: string;
  label: string;
  /** Defaults to `text`. */
  type?: 'text' | 'textarea' | 'number' | 'select' | 'checkbox';
  required?: boolean;
  placeholder?: string;
  /** For `select`. */
  options?: string[];
  initial?: string;
  /** For `number`. */
  min?: number;
  max?: number;
}

export type PiChamberTone = 'info' | 'success' | 'warning' | 'error' | 'neutral';

export interface PiChamberRow {
  label: string;
  value: string;
  tone?: PiChamberTone;
}

/** A button on a card. It runs one of the extension's registered commands. */
export interface PiChamberCardAction {
  label: string;
  /** A registered command name, with or without the leading `/`. */
  command: string;
  args?: string;
  variant?: 'default' | 'outline' | 'ghost';
  icon?: string;
  disabled?: boolean;
  loading?: boolean;
  /** Ask this question before running the command. */
  confirm?: string;
  /** Ask for the arguments before running the command. */
  promptForArgs?: { label?: string; placeholder?: string };
}

/** A button that opens one of the session's panels, optionally at one item. */
export interface PiChamberOpenAction {
  label: string;
  /** A panel id, and an item id in that panel's `items` blocks. */
  open: PiChamberOpenTarget;
  variant?: 'default' | 'outline' | 'ghost';
  icon?: string;
  disabled?: boolean;
}

/** A button on a card or in an `actions` block. */
export type PiChamberAction = PiChamberCardAction | PiChamberOpenAction;

type PiChamberCardBody =
  | { component: 'markdown'; props: { body: string } }
  | { component: 'kv'; props: { rows: PiChamberRow[] } }
  | { component: 'list'; props: { items: PiChamberRow[] } }
  | { component: 'table'; props: { columns: string[]; rows: string[][] } }
  | { component: 'progress'; props: { label?: string; value: number; max?: number } }
  | { component: 'badges'; props: { items: Array<{ label: string; tone?: PiChamberTone }> } }
  | { component: 'code'; props: { language?: string; code: string } }
  | { component: 'steps'; props: { steps: PiChamberStep[] } };

/**
 * One step of a run, oldest first; up to 200 are shown, the latest. A `tool`
 * step is a call such as `$ npm test` or `read src/app.ts`, in mono; a `text`
 * step is something the agent said. `state` marks a failed tool or the step
 * in progress.
 */
export interface PiChamberStep {
  kind?: 'tool' | 'text';
  /** Up to 2,000 characters. */
  text: string;
  state?: 'failed' | 'working';
}

/**
 * A card in the chat. Saved in the session, so it is there after a reload.
 * It holds one component, or `blocks` like a tool view's (up to 50): rows
 * with states for work that changes, say. Its `items` draw as rows, and a
 * row opens the panel the card's first open action names, at that row.
 */
export type PiChamberCard = (PiChamberCardBody | { blocks: PiChamberBlock[] }) & {
  /**
   * Lowercase letters, digits, `.`, `_` and `-`, up to 64. A card saved again
   * with the same id replaces the earlier one where it is in the chat.
   */
  id?: string;
  title?: string;
  /** Up to 8. */
  actions?: PiChamberAction[];
};

/** One row of an `items` block. A row with `detail` opens it (list, then detail). */
export interface PiChamberPanelItem {
  /** Lowercase letters, digits, `.`, `_` and `-`, up to 64; unique in its block. */
  id: string;
  /** Up to 80 characters. */
  title: string;
  /** Up to 200 characters. */
  description?: string;
  /** Up to 40 characters, on the right. */
  meta?: string;
  /**
   * A label of up to 24 characters, a `state`, or both. A state draws its
   * icon (a check, a cross, or while working the app's working mark, its word
   * shimmering) and, when no label or
   * tone is given, its word and tone (`done` is a green Done).
   */
  status?: { label?: string; tone?: PiChamberTone; state?: 'done' | 'failed' | 'working' | 'waiting' | 'stopped' };
  /**
   * A tile beside the title: an icon by name, or `{ provider }` for a model
   * provider's logo (`'anthropic'`, `'openai'`), such as the model a run uses.
   */
  icon?: string | { provider: string };
  /** 0 to 9999, before the title, such as a step in a chain. */
  number?: number;
  /** 0 to 1, a thin bar. */
  progress?: number;
  /** Up to 120 characters, one monospace line (the current tool, say). */
  step?: string;
  detail?: PiChamberBlock[];
}

/**
 * One block of a panel body, a card, or a tool view. A body holds up to 200
 * blocks and 500 items, counted through sections and item details, nested at
 * most 4 deep.
 */
export type PiChamberBlock =
  | PiChamberCardBody
  | { component: 'section'; props: { title: string; count?: number; collapsed?: boolean; blocks: PiChamberBlock[] } }
  /** Up to 200 items. */
  | { component: 'items'; props: { layout?: 'list' | 'cards'; items: PiChamberPanelItem[] } }
  /** Up to 8 actions. */
  | { component: 'actions'; props: { actions: PiChamberAction[] } };

/**
 * A panel on the rail. Given top-level fields replace, missing ones stay;
 * `null` clears an optional field. At most 8 per session and 256 KB each.
 * Panels are live: declare them at `session_start`.
 */
export type PiChamberPanel =
  | {
      /** Lowercase letters, digits and dashes, up to 40. Per session, so prefix it. */
      id: string;
      /** Up to 40 characters. Needed when the panel is new. */
      title?: string;
      icon?: string | null;
      /** Up to 24 characters, in the panel header and lists. */
      badge?: string | null;
      /** 0 to 999, on the rail item. */
      count?: number | null;
      /** A dot on the rail item. */
      attention?: 'warning' | 'error' | null;
      /**
       * Blocks, or your own page: `{ html, data? }` draws `html` in a
       * sandboxed frame and hands it `data` (see `PiChamberPage`). `{ data }`
       * alone gives the page new data without reloading it.
       */
      body?: { blocks: PiChamberBlock[] } | { html: string; data?: unknown } | { data: unknown } | null;
    }
  | { id: string; remove: true };

/** Where a PiChamber link goes: one of the session's panels, optionally at one item. */
export interface PiChamberOpenTarget {
  panel: string;
  item?: string;
}

/**
 * What a tool asks PiChamber to draw in the chat for one call. Put it on the
 * result's `details` (and on partial `onUpdate` details, to draw it live):
 *
 *   return { content, details: { ...yours, pichamber: { view, open: { panel: 'acme-crew' } } } };
 *
 * Details are saved in the session, so the view is drawn again after a
 * reload. A `view` of blocks over 64 KB as JSON (a page: 256 KB), or with
 * nothing PiChamber can draw, is ignored and the call keeps its usual look; nothing rejects, since the
 * tool has already returned. With `open`, the view links to that panel while
 * the session has it.
 */
export interface PiChamberToolDetails {
  view: {
    /** Up to 80 characters. */
    title?: string;
    /** Up to 40 characters, beside the title. */
    meta?: string;
  } & (
    | { blocks: PiChamberBlock[] }
    /**
     * Your own page, in a sandboxed frame that grows to fit it (see
     * `PiChamberPage`). Up to 256 KB with its data. A partial update with
     * the same `html` and new `data` updates the page without reloading it.
     */
    | { html: string; data?: unknown }
  );
  open?: PiChamberOpenTarget;
}

/**
 * `window.pichamber` inside a page you draw (a tool view's or a panel's
 * `html`). The page runs in a sandboxed frame: it cannot reach PiChamber, its
 * storage or cookies, or the network (inline your scripts, styles and
 * images). The theme is there as CSS variables (`--pc-bg`, `--pc-fg`,
 * `--pc-muted`, `--pc-border`, `--pc-surface`, `--pc-accent`, `--pc-good`,
 * `--pc-warn`, `--pc-bad`, `--pc-c1` to `--pc-c5`, `--pc-font`, `--pc-mono`),
 * and plain HTML already looks at home. The frame reloads only when its HTML
 * or the theme changes.
 */
export interface PiChamberPage {
  /** The view's or panel's `data`, current. */
  readonly data: unknown;
  /** The panel row the user opened (from an `open` link or `open()`), or null. */
  readonly item: string | null;
  /** Called now with the data (when there is some) and on every change. Returns an unsubscribe. */
  onData(callback: (data: unknown) => void): () => void;
  /** Called now with the item and on every change. Returns an unsubscribe. */
  onItem(callback: (item: string | null) => void): () => void;
  /**
   * Run one of the session's registered commands, like a card button.
   * Honoured only right after a click in the page; rejects otherwise, or
   * when the command did not run.
   */
  run(command: string, args?: string): Promise<void>;
  /**
   * Open one of the session's panels, at an item. In a panel, opening the
   * same panel sets its `item`. Honoured only right after a click.
   */
  open(panel: string, item?: string): void;
}

interface PiChamberControlBase {
  /** Lowercase letters, digits and dashes, up to 40. Declaring an id again replaces it. */
  id: string;
  /** Up to 40 characters. */
  label: string;
  description?: string;
  icon?: string;
}

/**
 * A control in the composer. The extension keeps the value: a click runs
 * `command`, and the command's handler calls `pichamber.control` again with
 * the new value.
 */
export type PiChamberControl =
  | (PiChamberControlBase & { kind: 'toggle'; value: boolean; command: string })
  | (PiChamberControlBase & {
      kind: 'cycle';
      value?: string;
      /** 2 to 12 options, each with its own command. */
      options: Array<{ value: string; label?: string; command: string }>;
    })
  | (PiChamberControlBase & { kind: 'action'; command: string })
  | (PiChamberControlBase & {
      kind: 'menu';
      /**
       * 1 to 12 items, each running its own command when picked, with
       * separators between groups. One named menu ("Tools") instead of a
       * pill per action.
       */
      items: Array<PiChamberMenuItem | { separator: true }>;
    })
  | { id: string; remove: true };

export interface PiChamberMenuItem {
  /** Lowercase letters, digits and dashes, up to 40; unique in the menu. */
  id: string;
  /** Up to 40 characters. */
  label: string;
  command: string;
  description?: string;
  /** Shown but not pickable, for example while it cannot run. */
  disabled?: boolean;
}

export interface PiChamber {
  /** Raised only by a breaking change. New functions do not raise it; test for them. */
  readonly apiVersion: 1;
  /** One question with up to 12 choices. Resolves the choice, or `undefined` when dismissed. */
  choose(ctx: PiChamberContext, title: string, choices: PiChamberChoice[], options?: PiChamberChooseOptions): Promise<{ id: string; note?: string } | undefined>;
  /** One dialog with up to 12 fields. Resolves the values by field id, or `undefined` when cancelled. */
  form(ctx: PiChamberContext, title: string, fields: PiChamberFormField[], options?: PiChamberDialogOptions): Promise<Record<string, string> | undefined>;
  /** Show an http(s) link to the user. Resolves whether it was shown or opened. */
  openUrl(ctx: PiChamberContext, url: string): Promise<boolean>;
  /** Add a card to the chat, or update the card with the same `id`. */
  card(ctx: PiChamberContext, card: PiChamberCard): Promise<void>;
  /** Add, update or remove a control in the composer. Declare them at `session_start`. */
  control(ctx: PiChamberContext, control: PiChamberControl): Promise<void>;
  /**
   * Add, update or remove a panel on the rail. A session may call it 10 times
   * a second (bursts of 60); calls past that are held, merged, and applied
   * as soon as the limit allows, so the last state always lands.
   */
  panel(ctx: PiChamberContext, panel: PiChamberPanel): Promise<void>;
}

declare global {
  // eslint-disable-next-line no-var
  var pichamber: PiChamber | undefined;
}
