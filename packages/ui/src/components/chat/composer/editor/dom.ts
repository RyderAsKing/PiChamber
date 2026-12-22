const CHAT_INPUT_EDITOR_SELECTOR = '[data-chat-input="true"] .cm-content';

export function focusChatInput(): void {
    document.querySelector<HTMLElement>(CHAT_INPUT_EDITOR_SELECTOR)?.focus();
}

/**
 * Hands focus back to the message box, or the extension surface that has the
 * keys instead, when it went nowhere: what held it was removed, or is on its way out
 * (`aria-hidden` while it animates).
 */
export function focusChatInputIfOrphaned(): void {
    requestAnimationFrame(() => {
        const active = document.activeElement;
        if (active && active !== document.body && !active.closest('[aria-hidden="true"]')) return;
        const surface = document.querySelector<HTMLElement>('[data-extension-surface][data-has-keys]');
        if (surface) surface.focus({ preventScroll: true });
        else focusChatInput();
    });
}
