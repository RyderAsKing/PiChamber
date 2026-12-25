import type { PiComposerControl } from '@/lib/pi/protocol';

/**
 * Composer controls a Pi extension declares with `pichamber.control(ctx, ...)`
 * (see the session daemon's `extension-controls.js`). The extension owns the
 * value; a click asks the daemon to run the command for the value the user
 * picked, and the new value arrives as an `extension.control` event. A
 * plugin's switch is drawn as a toggle of the same kind.
 */

/** A toggle's or cycle's value; an action has none; a menu click names its item. */
export type ControlValue = boolean | string | undefined;

/** A toggle or cycle: a control whose value the extension keeps. An action or menu only runs commands. */
type ValuedControl = Extract<PiComposerControl, { kind: 'toggle' | 'cycle' }>;
export const controlHasValue = (control: PiComposerControl): control is ValuedControl => (
  control.kind === 'toggle' || control.kind === 'cycle'
);

/**
 * A cycle with more than 3 options opens its list on desktop too (stepping
 * through 12 one click at a time is slow); a menu always does. These pills
 * show a chevron; a pill that runs or steps at once does not.
 */
export const controlOpensList = (control: PiComposerControl): boolean => (
  control.kind === 'menu' || (control.kind === 'cycle' && control.options.length > 3)
);

/**
 * The value a click asks for: a toggle flips, a cycle moves to the option
 * after the shown one (the first when none is shown, wrapping after the
 * last). An action asks for nothing, and a menu's click names its item.
 */
export const nextControlValue = (control: PiComposerControl, shown: ControlValue): ControlValue => {
  if (control.kind === 'toggle') return shown !== true;
  if (control.kind !== 'cycle') return undefined;
  const index = control.options.findIndex((option) => option.value === shown);
  return control.options[(index + 1) % control.options.length]?.value;
};

/** The label of a cycle's option, or undefined for an unknown value and for other kinds. */
export const optionLabel = (control: PiComposerControl, value: ControlValue): string | undefined => (
  control.kind === 'cycle' ? control.options.find((option) => option.value === value)?.label : undefined
);
