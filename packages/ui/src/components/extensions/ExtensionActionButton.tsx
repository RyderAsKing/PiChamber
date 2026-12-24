import * as React from 'react';

import { Icon } from '@/components/icon/Icon';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { isIMECompositionEvent } from '@/lib/ime';
import { extensionActionKey, isOpenAction, type ExtensionUiAction, type ExtensionUiCommandAction, type ExtensionUiOpenAction } from '@/lib/pi/extension-ui';
import { useSessionDirectory } from '@/sync/sync-context';
import { isKnownIcon } from './knownIcon';
import { useExtensionPanelOpener } from './panelOpenerContext';
import { useExtensionPanel, useSessionLoaded } from './panelState';
import { runSessionCommand } from './runCommand';

interface ActionButtonProps {
    action: ExtensionUiAction;
    sessionId?: string | null;
}

const ActionIcon: React.FC<{ action: ExtensionUiAction; busy: boolean }> = ({ action, busy }) => {
    if (busy) {
        return <WorkingMark size="sm" className="size-3.5" />;
    }
    return isKnownIcon(action.icon) ? <Icon name={action.icon} className="size-3.5" /> : null;
};

/**
 * A button that opens one of the session's panels. Absent where panels
 * cannot open. Cards are saved and outlive panels, so a button whose panel
 * the session does not have says so instead of opening an empty tab.
 */
const OpenActionButton: React.FC<{ action: ExtensionUiOpenAction; sessionId?: string | null }> = ({ action, sessionId }) => {
    const open = useExtensionPanelOpener();
    const panel = useExtensionPanel(sessionId, action.open.panel);
    const loaded = useSessionLoaded(sessionId);
    if (!open) return null;
    const notRunning = loaded && !panel;
    return (
        <Button
            size="xs"
            variant={action.variant ?? 'outline'}
            onClick={() => open(action.open.panel, action.open.item)}
            disabled={action.disabled || notRunning}
            aria-label={notRunning ? `${action.label}: panel not running` : action.label}
        >
            <ActionIcon action={action} busy={action.loading === true} />
            {notRunning ? 'Panel not running' : action.label}
        </Button>
    );
};

/**
 * A button that runs one of the extension's registered commands, like a
 * composer control: at once, without a transcript row. The daemon refuses a
 * command the session's extensions do not register.
 */
const CommandActionButton: React.FC<{ action: ExtensionUiCommandAction; sessionId: string }> = ({ action, sessionId }) => {
    const [pending, setPending] = React.useState(false);
    const [confirming, setConfirming] = React.useState(false);
    const [prompting, setPrompting] = React.useState(false);
    const [promptValue, setPromptValue] = React.useState('');
    // A draft session's folder routes the command to its project's daemon.
    const directory = useSessionDirectory(sessionId);
    // A ref, not state, so two clicks in one frame still run the command once.
    const pendingRef = React.useRef(false);

    const runCommand = React.useCallback(async (args?: string) => {
        if (pendingRef.current) return;
        pendingRef.current = true;
        setPending(true);
        try {
            await runSessionCommand({ sessionId, directory, command: action.command, args });
        } catch {
            toast.error(`Could not run ${action.label}`);
        } finally {
            pendingRef.current = false;
            setPending(false);
        }
    }, [sessionId, action.command, action.label, directory]);

    const runAction = React.useCallback(async () => {
        if (action.promptForArgs) {
            setPrompting(true);
            setPromptValue('');
            return;
        }
        await runCommand(action.args);
    }, [action, runCommand]);

    const handleClick = React.useCallback(async () => {
        if (pendingRef.current || action.disabled) return;
        if (action.confirm) {
            setConfirming(true);
            return;
        }
        await runAction();
    }, [action, runAction]);

    const busy = pending || action.loading === true;

    if (confirming) {
        return (
            <div role="alertdialog" aria-label={action.confirm} className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="min-w-0 flex-1 text-xs text-muted-foreground">{action.confirm}</span>
                <Button
                    type="button"
                    size="xs"
                    variant="default"
                    onClick={() => {
                        setConfirming(false);
                        void runAction();
                    }}
                >
                    Continue
                </Button>
                <Button type="button" size="xs" variant="ghost" onClick={() => setConfirming(false)}>Cancel</Button>
            </div>
        );
    }

    if (prompting) {
        return (
            <form
                className="flex min-w-0 flex-wrap items-center gap-1.5"
                onSubmit={(event) => {
                    event.preventDefault();
                    setPrompting(false);
                    void runCommand(promptValue);
                }}
            >
                <input
                    autoFocus
                    value={promptValue}
                    onChange={(event) => setPromptValue(event.target.value)}
                    placeholder={action.promptForArgs?.placeholder ?? ''}
                    aria-label={action.promptForArgs?.label ?? action.label}
                    className="h-6 min-w-0 flex-1 rounded-md border bg-transparent px-2 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-interactive-focus sm:w-40 sm:flex-none"
                    onKeyDown={(event) => {
                        if (event.key === 'Escape' && !isIMECompositionEvent(event)) {
                            event.stopPropagation();
                            setPrompting(false);
                        }
                    }}
                />
                <Button type="submit" size="xs" variant="default" disabled={pending}>Run</Button>
                <Button type="button" size="xs" variant="ghost" onClick={() => setPrompting(false)}>Cancel</Button>
            </form>
        );
    }

    return (
        <Button
            size="xs"
            variant={action.variant ?? 'outline'}
            onClick={() => void handleClick()}
            disabled={busy || action.disabled}
            aria-label={action.label}
        >
            <ActionIcon action={action} busy={busy} />
            {action.label}
        </Button>
    );
};

/** A card, panel or tool view button: runs a command or opens a panel. */
export const ExtensionActionButton: React.FC<ActionButtonProps> = ({ action, sessionId }) => {
    if (isOpenAction(action)) return <OpenActionButton action={action} sessionId={sessionId} />;
    if (!sessionId) return null;
    return <CommandActionButton action={action} sessionId={sessionId} />;
};

/** A row of buttons. */
export const ExtensionActionRow: React.FC<{ actions: readonly ExtensionUiAction[]; sessionId?: string | null }> = ({ actions, sessionId }) => (
    <div className="flex min-w-0 flex-wrap gap-1.5">
        {actions.map((action) => (
            <ExtensionActionButton key={extensionActionKey(action)} action={action} sessionId={sessionId} />
        ))}
    </div>
);
