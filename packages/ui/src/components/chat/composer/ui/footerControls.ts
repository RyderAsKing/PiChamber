import { cn } from '@/lib/utils';

/** Fills under the pointer, while its list is open, and, stronger, with the keyboard on it. `design-system.css` takes focus rings away. */
const FILL_CLASS = 'hover:bg-interactive-hover aria-expanded:bg-interactive-hover focus-visible:bg-interactive-active';

/** The round controls of the message box: attach, plugins, dictation, send and stop. */
export const composerControlClass = (isMobile: boolean) => cn(
  'flex shrink-0 cursor-pointer items-center justify-center rounded-full outline-none transition-colors disabled:cursor-not-allowed',
  isMobile ? 'h-8 w-8' : 'h-7 w-7',
);

/** A round control that only shows its disc under the pointer. */
export const composerIconButtonClass = (isMobile: boolean) => cn(
  composerControlClass(isMobile),
  FILL_CLASS,
  'text-foreground',
);

/** A labelled control beside them: the model and the thinking level. */
export const composerLabelButtonClass = (isPhone: boolean) => cn(
  FILL_CLASS,
  'flex min-w-0 cursor-pointer items-center gap-1.5 rounded-full outline-none transition-colors disabled:cursor-not-allowed',
  isPhone ? 'h-9 px-1.5' : 'h-7 px-2',
);

export const COMPOSER_ICON_CLASS = 'h-[18px] w-[18px] text-current';

/** The filled disc of the action that finishes the message. */
export const COMPOSER_PRIMARY_CLASS = 'bg-[var(--primary-base)] text-[var(--primary-foreground)] hover:bg-[var(--primary-hover)] hover:text-[var(--primary-foreground)] focus-visible:bg-[var(--primary-hover)]';
