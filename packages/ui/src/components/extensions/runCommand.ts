import { piClient } from '@/lib/pi/client';
import { normalizeCommandArgs } from '@/lib/pi/command-triggers';
import { getTabClientId } from '@/lib/pi/tab-client-id';
import { getRuntimeKey } from '@/lib/runtime-switch';

/**
 * Run one of the session's registered extension commands, like a composer
 * control: at once, without a transcript row. The folder routes a session
 * the server has not written yet (a draft) to the daemon that runs its
 * project. The daemon refuses a command the session's extensions do not
 * register.
 */
export const runSessionCommand = ({ sessionId, directory, command, args }: {
    sessionId: string;
    directory: string | null | undefined;
    command: string;
    args?: string;
}): Promise<{ ran: boolean }> => {
    const normalizedArgs = normalizeCommandArgs(args);
    return piClient.runExtensionCommand(
        {
            sessionId,
            command,
            ...(normalizedArgs ? { args: normalizedArgs } : {}),
            clientId: getTabClientId(),
        },
        { ...(directory ? { directory } : {}), runtimeKey: getRuntimeKey() },
    );
};
