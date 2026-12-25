/**
 * Walking back through previously sent messages with the arrow keys.
 *
 * Entering history stashes whatever was typed so leaving it returns the user's
 * own text rather than the last recalled message — the composer is not a
 * terminal, and losing a half-written prompt to an arrow key is worse than not
 * having history at all.
 *
 * Emptying or editing a recalled message leaves history too: the next Up starts
 * at the newest message again, and Down keeps the edit.
 *
 * Index 0 is the most recent message and higher indices are older, matching
 * how the keys read: up goes further back.
 */

import React from 'react';

/** The box holds plain line ends. */
const asShown = (text: string) => text.replace(/\r\n?/g, '\n');
/** A shell command with nothing typed is empty too. */
const isEmpty = (text: string) => /^!{0,2}$/.test(text);

/**
 * `older` and `newer` take the message now in the box, with the `!` of a shell
 * command, and return the one to show, or null when the key has nowhere to go. `reset` leaves history without the
 * stashed draft, after a send.
 */
export function useMessageHistory(history: readonly string[]) {
    /** Null while the user's own draft is showing. */
    const [recalled, setRecalled] = React.useState<{ index: number; text: string; stashedDraft: string } | null>(null);

    const older = React.useCallback((currentText: string): string | null => {
        const isShown = recalled !== null && asShown(currentText) === asShown(recalled.text);
        const index = isShown ? recalled.index + 1 : 0;
        if (index >= history.length) return null;
        // An emptied box holds nothing to come back to, so the earlier draft stays.
        const stashedDraft = recalled && (isShown || isEmpty(currentText)) ? recalled.stashedDraft : currentText;
        setRecalled({ index, text: history[index], stashedDraft });
        return history[index];
    }, [history, recalled]);

    const newer = React.useCallback((currentText: string): string | null => {
        if (!recalled) return null;
        const isShown = asShown(currentText) === asShown(recalled.text);
        if (!isShown && !isEmpty(currentText)) return null;
        const index = isShown ? recalled.index - 1 : -1;
        const text = index < 0 ? recalled.stashedDraft : history[index] ?? null;
        setRecalled(index < 0 || text === null ? null : { ...recalled, index, text });
        return text;
    }, [history, recalled]);

    const reset = React.useCallback(() => setRecalled(null), []);

    return React.useMemo(() => ({ older, newer, reset }), [older, newer, reset]);
}
