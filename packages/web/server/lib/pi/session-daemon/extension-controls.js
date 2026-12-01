// Composer controls declared by Pi extensions.
//
// An extension puts a control in PiChamber's composer with
// `pichamber.control(ctx, control)`. Each control names the extension's own
// commands; a click in PiChamber runs one of them as if it had been typed,
// and the extension reports its new value by calling again. The extension
// stays the only source of truth for the value.
//
//   pichamber.control(ctx, {
//     id: 'mode', kind: 'cycle', label: 'Mode', value: 'balance',
//     options: [{ value: 'economy', label: 'Economy', command: 'economy' }, ...],
//   });
//   pichamber.control(ctx, { id: 'mode', remove: true });
//
// Kinds: `toggle` (`value: boolean`, `command` flips it), `cycle` (`value`,
// 2 to 12 `options`, each with its own command), `action` (`command` only),
// `menu` (1 to 12 `items`, each with its own command, plus `separator`
// entries; an item can be `disabled`). A menu has no value: picking an item
// runs its command, like an action.

// Command names and arguments follow the rule every extension surface shares.
import { parseExtensionCommandText } from '../extension-commands.js';

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ICON_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const KINDS = new Set(['toggle', 'cycle', 'action', 'menu']);
export const MAX_CONTROLS_PER_SESSION = 16;
const MAX_OPTIONS = 12;
const MAX_MENU_ITEMS = 12;

const cleanText = (value, max) => (typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
  : '');

/**
 * A menu's entries: items (`id`, `label`, `command`, optional `description`
 * and `disabled`) and `{ separator: true }`. Separators only ever sit between
 * items, one at a time. Null when an item is malformed, two share an id,
 * there are more than 12 items, or none.
 */
const parseMenuItems = (raw) => {
  if (!Array.isArray(raw)) return null;
  const items = [];
  let count = 0;
  for (const entry of raw) {
    if (entry?.separator === true) {
      if (items.length > 0 && !items[items.length - 1].separator) items.push({ separator: true });
      continue;
    }
    const id = typeof entry?.id === 'string' && ID_PATTERN.test(entry.id) ? entry.id : null;
    const label = cleanText(entry?.label, 40);
    const command = parseExtensionCommandText(entry?.command);
    if (!id || !label || !command || items.some((item) => item.id === id)) return null;
    count += 1;
    if (count > MAX_MENU_ITEMS) return null;
    const description = cleanText(entry.description, 200);
    items.push({ id, label, command, ...(description ? { description } : {}), ...(entry.disabled === true ? { disabled: true } : {}) });
  }
  if (items.length > 0 && items[items.length - 1].separator) items.pop();
  return count > 0 ? items : null;
};

/**
 * Validate one `pichamber.control` payload. Returns the control,
 * `{ id, remove: true }`, or null when the payload is not usable (it is then
 * ignored, like a malformed status).
 */
export const parseComposerControl = (raw) => {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !ID_PATTERN.test(raw.id)) return null;
  const id = raw.id;
  if (raw.remove === true) return { id, remove: true };
  if (!KINDS.has(raw.kind)) return null;
  const label = cleanText(raw.label, 40);
  if (!label) return null;
  const description = cleanText(raw.description, 200);
  const common = {
    id,
    kind: raw.kind,
    label,
    ...(description ? { description } : {}),
    ...(typeof raw.icon === 'string' && ICON_PATTERN.test(raw.icon) ? { icon: raw.icon } : {}),
  };
  if (raw.kind === 'cycle') {
    if (!Array.isArray(raw.options)) return null;
    const options = [];
    for (const option of raw.options.slice(0, MAX_OPTIONS)) {
      const value = cleanText(option?.value, 40);
      const optionLabel = cleanText(option?.label, 40) || value;
      const command = parseExtensionCommandText(option?.command);
      if (!value || !command || options.some((existing) => existing.value === value)) return null;
      options.push({ value, label: optionLabel, command });
    }
    if (options.length < 2) return null;
    const value = typeof raw.value === 'string' && options.some((option) => option.value === raw.value) ? raw.value : undefined;
    return { ...common, options, ...(value !== undefined ? { value } : {}) };
  }
  if (raw.kind === 'menu') {
    const items = parseMenuItems(raw.items);
    return items ? { ...common, items } : null;
  }
  const command = parseExtensionCommandText(raw.command);
  if (!command) return null;
  if (raw.kind === 'toggle') return { ...common, command, value: raw.value === true };
  return { ...common, command };
};

/**
 * Per-session control state, kept for snapshots and reconnects like extension
 * statuses. `publish(sessionId, payload)` sends `extension.control` live.
 */
export const createComposerControls = ({ publish }) => {
  const bySession = new Map();

  const set = (sessionId, raw) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false;
    const control = parseComposerControl(raw);
    if (!control) return false;
    const controls = bySession.get(sessionId) ?? new Map();
    if (control.remove) {
      if (!controls.delete(control.id)) return false;
      if (controls.size === 0) bySession.delete(sessionId);
      publish(sessionId, { id: control.id, removed: true });
      return true;
    }
    // A session keeps its first 16 controls; another one is ignored.
    if (!controls.has(control.id) && controls.size >= MAX_CONTROLS_PER_SESSION) return false;
    controls.set(control.id, control);
    bySession.set(sessionId, controls);
    publish(sessionId, { control });
    return true;
  };

  /** Drop a session's controls, telling clients each one is gone. */
  const clear = (sessionId) => {
    const controls = bySession.get(sessionId);
    if (!controls) return;
    bySession.delete(sessionId);
    for (const id of controls.keys()) publish(sessionId, { id, removed: true });
  };

  const snapshot = (sessionId) => {
    const controls = bySession.get(sessionId);
    return controls?.size ? [...controls.values()] : undefined;
  };

  /**
   * The command a click asks for. `value` is the value the client wants:
   * `true`/`false` for a toggle, an option value for a cycle, an item id for
   * a menu, nothing for an action. A value the control already has needs no
   * command (`{ command: null }`), so a repeated click cannot flip a toggle
   * twice; neither does a menu item the extension has since disabled.
   */
  const resolve = (sessionId, id, value) => {
    const control = bySession.get(sessionId)?.get(id);
    if (!control) return { error: 'CONTROL_NOT_FOUND' };
    if (control.kind === 'action') return { control, command: control.command };
    if (control.kind === 'menu') {
      const item = control.items.find((candidate) => !candidate.separator && candidate.id === value);
      if (!item) return { error: 'INVALID_ARGUMENT' };
      return { control, command: item.disabled ? null : item.command };
    }
    if (control.kind === 'toggle') {
      if (typeof value !== 'boolean') return { error: 'INVALID_ARGUMENT' };
      return { control, command: value === control.value ? null : control.command };
    }
    const option = control.options.find((candidate) => candidate.value === value);
    if (!option) return { error: 'INVALID_ARGUMENT' };
    return { control, command: value === control.value ? null : option.command };
  };

  const sessionIds = () => [...bySession.keys()];

  return { set, clear, snapshot, resolve, sessionIds };
};
