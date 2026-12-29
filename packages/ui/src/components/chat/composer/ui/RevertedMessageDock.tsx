/**
 * The reverted-messages dock.
 *
 * After a revert the messages that were undone are not thrown away: they stay
 * listed here so the user can put one back, or fork a new session from it.
 * Restoring the newest reverted message is an un-revert of everything, which
 * is why it routes through handleSlashRedo rather than reverting forward.
 */

import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui';
import { cn } from '@/lib/utils';
import { describeSandboxSendError } from '@/lib/pi/sandboxText';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useRevertNavigation } from '@/sync/revert-navigation-store';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { errorMessage } from '@/lib/errorMessage';

type RevertedMessageDockProps = {
    sessionId: string | null;
    directory?: string;
};

export const RevertedMessageDock: React.FC<RevertedMessageDockProps> = React.memo(({ sessionId }) => {
    
    const restoreToMessage = useSessionUIStore((s) => s.restoreToMessage);
    const forkFromMessage = useSessionUIStore((s) => s.forkFromMessage);
    const handleSlashRedo = useSessionUIStore((s) => s.handleSlashRedo);
    const [restoringId, setRestoringId] = React.useState<string | null>(null);
    const [forkingId, setForkingId] = React.useState<string | null>(null);
    const [collapsed, setCollapsed] = React.useState(true);
    const navigation = useRevertNavigation(sessionId);
    const revertMessageID = navigation?.targetEntryId;
    const abandonedUser = React.useMemo(() => {
        if (!navigation) return [];
        return navigation.abandoned.filter((entry) => entry.role === 'user');
    }, [navigation]);
    const noTextContent = "No text content";
    const items = React.useMemo(() => {
        if (!navigation || abandonedUser.length === 0) return [];
        return abandonedUser.map((entry) => ({
            id: entry.id,
            text: entry.preview?.replace(/\s+/g, ' ').trim() || noTextContent,
        }));
    }, [abandonedUser, navigation, noTextContent]);
    const firstRevertedMessageId = items[0]?.id;

    React.useEffect(() => {
        setCollapsed(true);
    }, [revertMessageID, firstRevertedMessageId]);

    const handleRestore = React.useCallback(async (messageId: string) => {
        if (!sessionId || restoringId) return;
        setRestoringId(messageId);
        try {
            // Use branch order (array position), not lexical ID comparison.
            const index = abandonedUser.findIndex((entry) => entry.id === messageId);
            const next = index >= 0 ? abandonedUser[index + 1] : undefined;
            if (next) {
                await restoreToMessage(sessionId, next.id);
                toast.success('Restored messages through this point');
            } else {
                await handleSlashRedo(sessionId);
            }
        } catch (error) {
            toast.error(errorMessage(error, 'Failed to restore messages'));
        } finally {
            setRestoringId(null);
        }
    }, [abandonedUser, handleSlashRedo, restoreToMessage, restoringId, sessionId]);

    const handleFork = React.useCallback(async (messageId: string) => {
        if (!sessionId || forkingId) return;
        setForkingId(messageId);
        try {
            await forkFromMessage(sessionId, messageId);
        } catch (error) {
            toast.error(describeSandboxSendError(error) ?? errorMessage(error, 'Failed to fork session'));
        } finally {
            setForkingId(null);
        }
    }, [forkFromMessage, forkingId, sessionId]);

    if (!sessionId || items.length === 0) return null;

    return (
        <div className="py-1">
            <button
                type="button"
                className="flex h-7 w-full cursor-pointer items-center gap-2 px-3 text-left typography-micro text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:text-foreground"
                onClick={() => setCollapsed((value) => !value)}
                aria-expanded={!collapsed}
            >
                <span className="shrink-0">{items.length === 1 ? '1 reverted message' : `${items.length} reverted messages`}</span>
                <Icon
                    name="arrow-down-s"
                    className={cn("ml-auto size-3.5 transition-transform", !collapsed && "rotate-180")}
                    aria-hidden="true"
                />
            </button>
            {!collapsed && (
                <div className="flex max-h-[9rem] flex-col overflow-y-auto pb-0.5 pl-3 pr-1.5">
                    {items.map((item) => (
                        <div key={item.id} className="flex min-h-7 min-w-0 items-center gap-1">
                            <span className="min-w-0 flex-1 truncate typography-ui-label text-foreground">
                                {item.text}
                            </span>
                            <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                className="shrink-0 text-muted-foreground focus-visible:bg-interactive-active focus-visible:text-foreground"
                                disabled={Boolean(restoringId || forkingId)}
                                onClick={() => { void handleFork(item.id); }}
                            >
                                {forkingId === item.id ? <WorkingMark size="sm" className="h-3 w-3" /> : null}
                                {"Fork"}
                            </Button>
                            <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                className="shrink-0 text-muted-foreground focus-visible:bg-interactive-active focus-visible:text-foreground"
                                disabled={Boolean(restoringId || forkingId)}
                                onClick={() => { void handleRestore(item.id); }}
                            >
                                {restoringId === item.id ? <WorkingMark size="sm" className="h-3 w-3" /> : null}
                                {"Restore"}
                            </Button>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
});

RevertedMessageDock.displayName = 'RevertedMessageDock';
