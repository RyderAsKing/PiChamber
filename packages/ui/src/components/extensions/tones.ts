import type { ExtensionUiTone } from '@/lib/pi/extension-ui';

/** Badge fill and text per tone. */
export const toneClasses: Record<ExtensionUiTone, string> = {
    info: 'bg-status-info/15 text-status-info',
    success: 'bg-status-success/15 text-status-success',
    warning: 'bg-status-warning/15 text-status-warning',
    error: 'bg-status-error/15 text-status-error',
    neutral: 'bg-interactive-hover text-muted-foreground',
};

export const toneTextClasses: Record<ExtensionUiTone, string> = {
    info: 'text-status-info',
    success: 'text-status-success',
    warning: 'text-status-warning',
    error: 'text-status-error',
    neutral: 'text-muted-foreground',
};
