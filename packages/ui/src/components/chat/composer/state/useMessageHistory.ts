/**
 * Walking back through previously sent messages with the arrow keys.
 *
 * Entering history stashes whatever was typed so leaving it returns the user's
 * own text rather than the last recalled message — the composer is not a
 * terminal, and losing a half-written prompt to an arrow key is worse than not
 * having history at all.
 *
 * Index 0 is the most recent message and higher indices are older, matching
 * how the keys read: up goes further back.
 */

import React from 'react';

/**
 * `older` and `newer` return the text to show, or null when the key has nowhere
 * to go. `reset` leaves history without the stashed draft, after a send.
 */
export function useMessageHistory(history: readonly string[]) {
    /** Null while the user's own draft is showing. */
    const [recalled, setRecalled] = React.useState<{ index: number; stashedDraft: string } | null>(null);

    const older = React.useCallback((currentText: string): string | null => {
        const index = recalled ? recalled.index + 1 : 0;
        if (index >= history.length) return null;
        setRecalled({ index, stashedDraft: recalled ? recalled.stashedDraft : currentText });
        return history[index];
    }, [history, recalled]);

    const newer = React.useCallback((): string | null => {
        if (!recalled) return null;
        const index = recalled.index - 1;
        setRecalled(index < 0 ? null : { ...recalled, index });
        return index < 0 ? recalled.stashedDraft : history[index] ?? null;
    }, [history, recalled]);

    const reset = React.useCallback(() => setRecalled(null), []);

    return React.useMemo(() => ({ older, newer, reset }), [older, newer, reset]);
}
