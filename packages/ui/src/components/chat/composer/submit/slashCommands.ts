/**
 * The slash commands PiChamber runs itself: they change the session or open
 * something instead of producing a message. Every other command goes to Pi.
 */

import { toast } from '@/components/ui/toast';
import { errorMessage } from '@/lib/errorMessage';
import type { CatalogCommand } from '@/stores/useCommandCatalogStore';
import { useUIStore } from '@/stores/useUIStore';
import { compactSession, waitForConnectionOrThrow } from '@/sync/session-actions';
import { useSessionUIStore } from '@/sync/session-ui-store';

const LOCAL_COMMANDS = {
    undo: (sessionId: string) => useSessionUIStore.getState().handleSlashUndo(sessionId),
    redo: (sessionId: string) => useSessionUIStore.getState().handleSlashRedo(sessionId),
    timeline: () => useUIStore.getState().setTimelineDialogOpen(true),
    compact: async (sessionId: string, argument: string) => {
        await waitForConnectionOrThrow();
        await compactSession(sessionId, argument || undefined);
    },
};

export type LocalCommandName = keyof typeof LOCAL_COMMANDS;

/** The leading command of a message, in lower case, or null. Only the first word counts. */
export const slashCommandName = (text: string): string | null =>
    /^\s*\/(\S+)/.exec(text)?.[1].toLowerCase() ?? null;

/**
 * Whether `text` invokes a registered Pi extension command. Matches the
 * daemon's detection rule (`session-input.js`): leading `/` after outer
 * newlines are stripped, with the first space-delimited token matching an
 * `extension` catalog entry's exact `invocationName`. Prompt templates,
 * skills, system commands, and unknown `/names` return false.
 */
export const isRegisteredExtensionCommand = (text: string, commands: readonly CatalogCommand[]): boolean => {
    const trimmed = text.replace(/^\n+|\n+$/g, '');
    if (!trimmed.startsWith('/')) return false;
    const name = trimmed.slice(1).split(' ', 1)[0];
    if (!name) return false;
    return commands.some((command) => command.source === 'extension' && command.invocationName === name);
};

/** The command of a message that PiChamber runs itself, or null when the message goes to Pi. */
export const localCommandName = (text: string): LocalCommandName | null => {
    const name = slashCommandName(text);
    return name !== null && Object.hasOwn(LOCAL_COMMANDS, name) ? name as LocalCommandName : null;
};

/** Runs the local command a message holds. False when it failed, which it also says. A new session has nothing to act on yet. */
export async function runLocalCommand(name: LocalCommandName, text: string, sessionId: string | null): Promise<boolean> {
    if (!sessionId) {
        toast.error(`Open a session to use /${name}.`);
        return false;
    }
    try {
        await LOCAL_COMMANDS[name](sessionId, text.replace(/^\s*\/\S+/, '').trim());
        return true;
    } catch (error) {
        toast.error(errorMessage(error, `/${name} failed.`));
        return false;
    }
}
