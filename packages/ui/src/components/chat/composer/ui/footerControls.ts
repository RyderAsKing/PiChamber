import { cn } from '@/lib/utils';

/** The round controls of the message box: attach, plugins, dictation, send and stop. */
export const composerControlClass = (isMobile: boolean) => cn(
  'flex cursor-pointer items-center justify-center text-foreground transition-none outline-none focus:outline-none flex-shrink-0 disabled:cursor-not-allowed',
  isMobile ? 'h-8 w-8' : 'h-6 w-6',
);

export const COMPOSER_ICON_CLASS = 'h-[18px] w-[18px] text-current';
