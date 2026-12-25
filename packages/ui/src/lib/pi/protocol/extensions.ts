/**
 * Pi extensions run inside the session daemon. What they show a person
 * reaches the browser as events; blocking dialogs are answered through
 * `POST /api/pi/extensions/respond`.
 */

/**
 * A composer control a Pi extension declared with `pichamber.control(ctx, ...)`.
 * Each names the extension's own slash commands; the daemon
 * runs one for a click (`piClient.runExtensionControl`) and the extension
 * reports its new value with a new declaration.
 */
interface PiComposerControlBase {
  id: string;
  label: string;
  description?: string;
  /** A sprite icon name; unknown names draw no icon. */
  icon?: string;
}
export interface PiComposerControlOption {
  value: string;
  label: string;
  command: string;
}
/** A menu entry: an item that runs its command, or a separator between groups. */
export type PiComposerControlMenuEntry =
  | { id: string; label: string; command: string; description?: string; disabled?: boolean; separator?: undefined }
  | { separator: true; id?: undefined };
export type PiComposerControl =
  | (PiComposerControlBase & { kind: 'toggle'; value: boolean; command: string })
  | (PiComposerControlBase & { kind: 'cycle'; options: PiComposerControlOption[]; value?: string })
  | (PiComposerControlBase & { kind: 'action'; command: string })
  | (PiComposerControlBase & { kind: 'menu'; items: PiComposerControlMenuEntry[] });

/**
 * A rail panel an extension declared with `pichamber.panel`, as the daemon
 * publishes it: the whole panel after every change, or `removed`. The body's
 * blocks are parsed in the browser (`lib/pi/extension-blocks.ts`).
 */
export interface PiExtensionPanelPayload {
  id: string;
  title: string;
  icon?: string;
  badge?: string;
  count?: number;
  attention?: 'warning' | 'error';
  body?: { blocks?: unknown[]; html?: string; data?: unknown };
}

/** One typed input of a `form` dialog (`pichamber.form`). */
export interface PiExtensionFormField {
  id: string;
  label: string;
  type: 'text' | 'textarea' | 'number' | 'select' | 'checkbox';
  required?: boolean;
  placeholder?: string;
  /** Select choices. */
  options?: string[];
  /** Initial value as a string (checkbox: 'true'/'false'). */
  initial?: string;
  min?: number;
  max?: number;
}

/** One choice of a `choose` dialog (`pichamber.choose`). */
export interface PiExtensionChoice {
  id: string;
  label: string;
  description?: string;
}

export interface PiExtensionDialogPayload {
  requestId: string;
  method: 'select' | 'confirm' | 'input' | 'editor' | 'form' | 'choose';
  title: string;
  /** Confirm/dialog body text. */
  message?: string;
  /** Select choices. */
  options?: string[];
  /** Input placeholder. */
  placeholder?: string;
  /** Editor prefill. */
  prefill?: string;
  /** Form dialog inputs. */
  fields?: PiExtensionFormField[];
  /** `choose` choices; the answer is one of their ids. */
  choices?: PiExtensionChoice[];
  /** `choose`: the answer may carry a free-text note. */
  allowNote?: boolean;
  /** `choose`: the tool call that asks, when a tool does. */
  toolCallId?: string;
  /** When present, the dialog auto-cancels after this many milliseconds. */
  timeoutMs?: number;
}

/** Answer for a blocking extension dialog. Omit all answer fields to cancel. */
export interface PiExtensionDialogResponseInput {
  requestId: string;
  /** The session that asks: the server answers in the daemon running it. */
  sessionId?: string;
  directory?: string;
  /** Explicit cancellation (Escape). */
  cancelled?: boolean;
  /** Confirm-dialog acceptance; absent/`false` declines. */
  confirmed?: boolean;
  /** Select choice, input text, editor content, or the id of a `choose` choice. */
  value?: string;
  /** A note with a `choose` answer, when the dialog allows one. */
  note?: string;
  /** Form dialog answers keyed by field id. */
  values?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Pi extension configuration (`/api/pi/extensions/config`)
//
// What `pi config`, `pi list`, and `pi remove` do, for a directory: which
// extensions and packages Pi knows, whether each loads globally and in this
// project, and removing a package. IDs are opaque; server paths never cross
// the API.
// ---------------------------------------------------------------------------

/** A project's own choice for an extension: follow the global setting, or load / leave it out here. */
export type PiExtensionOverrideState = 'inherit' | 'load' | 'unload';

export interface PiExtensionConfigPackage {
  id: string;
  /** As written in settings for npm and git sources; the folder name for a local one. */
  source: string;
  scope: 'user' | 'project';
  kind: 'npm' | 'git' | 'local';
  installed: boolean;
  /** The settings entry narrows what the package loads. */
  filtered: boolean;
  /** From the installed package's own package.json; absent when unreadable. */
  name?: string;
  version?: string;
  /** The package has a `pichamber` block: it supports PiChamber's own UI. */
  pichamber?: boolean;
  /** An npm source that names a version; Pi never updates it. */
  pinned?: boolean;
}

export interface PiExtensionConfigItem {
  id: string;
  /** Display name; never a path. */
  name: string;
  /** `package`: from an installed package. `auto`: found in an extensions folder. `settings`: listed in settings. `builtin`: ships with Pi. */
  group: 'package' | 'auto' | 'settings' | 'builtin';
  /** Set when `group` is `package`. */
  packageId?: string;
  /** Where it is declared. */
  scope: 'user' | 'project';
  /** On or off in global settings. Absent for an extension a project declares. */
  global?: boolean;
  /** Present only when a trusted project directory was given. */
  project?: {
    /** The project's own override. */
    state: PiExtensionOverrideState;
    /** What it would be with `inherit`. */
    inherited: boolean;
    /** Whether it loads in this project. */
    enabled: boolean;
  };
}

/**
 * A plugin or built-in that is on but that Pi left out of a live session,
 * because another extension registers the same tool, command, or flag.
 */
export interface PiExtensionReplacement {
  kind: 'plugin' | 'builtin';
  /** The plugin id, or the built-in's id in `extensions`. */
  id: string;
  /** The name both register, without `/` or `--`. */
  registers?: { kind: 'tool' | 'command' | 'flag'; name: string };
  /** The extension Pi loaded instead; `id` when `extensions` lists it. */
  by?: { id?: string; name: string };
}

export interface PiExtensionConfigResponse {
  directory?: string;
  /** `available`: a directory was given. `trusted`: its project scope can be read and written. */
  project: { available: boolean; trusted: boolean };
  packages: PiExtensionConfigPackage[];
  extensions: PiExtensionConfigItem[];
  /** Packages Pi could not resolve; the rest of the list is still complete. */
  installFailures: Array<{ source: string; message: string }>;
  /**
   * What a live session in this folder left out. Absent when no session is
   * running there, which means unknown, not none.
   */
  replaced?: PiExtensionReplacement[];
  /** On a write: the change waits for a busy session before it applies. */
  deferred?: boolean;
}

export type PiExtensionConfigWrite =
  | { scope: 'global'; enabled: boolean }
  | { scope: 'project'; state: PiExtensionOverrideState; directory: string }
  /** On or off in this project; the server keeps no override when the project would get that anyway. */
  | { scope: 'project'; enabled: boolean; directory: string };

// ---------------------------------------------------------------------------
// ctx.ui.custom() surfaces
//
// Pi components render on the daemon; these events carry the rendered lines.
// Inline surfaces replace the composer; overlays are laid out by Pi's own
// rules on the chat pane ("screen"). Frames are live-only: a client that
// reconnects gets full frames from the snapshot or a keyframe.

/** Pi `custom({ blocked })`: what the session is blocked on. */
export interface PiExtensionSurfaceBlocked {
  kind: 'permission' | 'question' | 'auth';
  message: string;
}

/** Surface metadata (`extension.custom`); latest wins per surfaceId. */
export interface PiExtensionSurfaceMeta {
  surfaceId: string;
  /** Set for overlays a component opened itself (`tui.showOverlay`). */
  parentId?: string;
  /** What opened it: the running tool or command, else "Extension". */
  title: string;
  mode: 'inline' | 'overlay';
  /** False for `nonCapturing` overlays: no focus, no dim, no pending input. */
  capturing: boolean;
  /** Hidden by the extension (`handle.setHidden`). */
  hidden: boolean;
  /**
   * The user asked to see an overlay its own `visible()` rule keeps off
   * this screen size. The daemon then shows it and lets it take input.
   */
  revealed?: boolean;
  /** Holds the session's key focus. */
  focused: boolean;
  /** Stacking order; higher draws in front. */
  z: number;
  blocked?: PiExtensionSurfaceBlocked;
}

/** Overlay box on the screen, in cells. */
export interface PiExtensionSurfaceLayout {
  row: number;
  col: number;
  width: number;
  height: number;
}

interface PiExtensionSurfaceFrameCommon {
  surfaceId: string;
  version: number;
  /** Line count after this frame. */
  length: number;
  cursor: { row: number; col: number } | null;
  /** Overlay placement; `null` for inline surfaces. */
  layout: PiExtensionSurfaceLayout | null;
  /** False when the overlay's `visible()` rejects the current size. */
  visible: boolean;
  /** Width the component rendered at. */
  columns: number;
  /** Screen the overlay layout used. */
  screenColumns: number;
  rows: number;
}

/** Pi cell width of every grapheme that is not one cell wide, by grapheme index. */
export type PiExtensionSurfaceLineCells = Record<number, number>;

export interface PiExtensionSurfaceFullFrame extends PiExtensionSurfaceFrameCommon {
  lines: string[];
  /** Line index -> wide cells, only for lines that have any. */
  cells?: Record<number, PiExtensionSurfaceLineCells>;
}

interface PiExtensionSurfacePatchFrame extends PiExtensionSurfaceFrameCommon {
  /** The version this patch applies to. */
  base: number;
  changes: Array<{ index: number; line: string; cells?: PiExtensionSurfaceLineCells }>;
}

export type PiExtensionSurfaceFrame = PiExtensionSurfaceFullFrame | PiExtensionSurfacePatchFrame;

/** Snapshot entry: metadata plus the current full frame. */
export interface PiExtensionSurfaceSnapshot extends PiExtensionSurfaceMeta {
  frame?: PiExtensionSurfaceFullFrame;
}

/** Terminal size a client reports for custom() surfaces. */
export interface PiExtensionSurfaceViewport {
  /** Composer column width, for inline surfaces. */
  columns: number;
  /** Chat pane width, the overlay "screen". */
  screenColumns: number;
  rows: number;
}
