import * as React from 'react';

import { ExtensionActionButton } from '@/components/extensions/ExtensionActionButton';
import { ExtensionBlocks, ExtensionComponentBody } from '@/components/extensions/ExtensionBlocks';
import { ExtensionPanelOpenerProvider } from '@/components/extensions/ExtensionPanelOpener';
import { useExtensionPanelOpener } from '@/components/extensions/panelOpenerContext';
import { useSessionExtensionPanels } from '@/components/extensions/panelState';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { parseExtensionBlocks } from '@/lib/pi/extension-blocks';
import { extensionActionKey, isOpenAction, parseExtensionChatItem, type ExtensionUiAction } from '@/lib/pi/extension-ui';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import { MarkdownRenderer } from '../../../MarkdownRenderer';

interface ExtensionMessageCardProps {
    sessionId?: string;
    messageId: string;
    customType?: string;
    text?: string;
    data?: unknown;
    details?: unknown;
    className?: string;
}

const FallbackBody: React.FC<{ body: string; messageId: string; text?: string }> = ({ body, messageId, text }) => {
    const [isOpen, setIsOpen] = React.useState(false);
    const hasText = typeof text === 'string' && text.trim().length > 0;

    return (
        <div className="flex flex-col gap-1.5">
            {hasText && (
                <MarkdownRenderer
                    messageId={messageId}
                    content={text}
                    className="text-sm text-foreground"
                />
            )}
            {body && body !== text && (
                <div>
                    <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => setIsOpen((prev) => !prev)}
                        aria-expanded={isOpen}
                        className="h-5 gap-1 px-1.5 typography-micro font-medium text-muted-foreground hover:bg-interactive-hover hover:text-foreground"
                    >
                        <Icon name={isOpen ? 'arrow-down-s' : 'arrow-right-s'} className="size-3" />
                        <span>Details</span>
                    </Button>
                    {isOpen && (
                        <pre className="mt-1.5 max-h-64 overflow-auto rounded-md border border-border/40 bg-muted/40 p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
                            <code>{body}</code>
                        </pre>
                    )}
                </div>
            )}
        </div>
    );
};

/**
 * A card made of blocks. Its rows open the panel the card's first open
 * action names, at that row, while the session has the panel; rows draw as
 * a list, never as cards inside the card.
 */
const CardBlocks: React.FC<{
    blocks: readonly unknown[];
    actions?: readonly ExtensionUiAction[];
    sessionId?: string;
    messageId: string;
}> = ({ blocks: raw, actions, sessionId, messageId }) => {
    const blocks = React.useMemo(() => parseExtensionBlocks(raw), [raw]);
    const open = useExtensionPanelOpener();
    const panels = useSessionExtensionPanels(sessionId);
    const panel = actions?.find(isOpenAction)?.open.panel;
    const openPanel = open && panel && panels.has(panel) ? open : null;
    return (
        <ExtensionBlocks
            blocks={blocks}
            sessionId={sessionId}
            messageId={messageId}
            itemLayout="list"
            onOpenItem={openPanel && panel ? (item) => openPanel(panel, item.id) : undefined}
            canOpenItem={() => true}
        />
    );
};

export const ExtensionMessageCard: React.FC<ExtensionMessageCardProps> = ({
    sessionId,
    messageId,
    customType,
    text,
    data,
    details,
    className,
}) => {
    const parsed = React.useMemo(
        () => parseExtensionChatItem({ customType, data, details, text }),
        [customType, data, details, text],
    );

    const title = parsed.kind === 'ui' ? parsed.descriptor.title : parsed.title;
    const actions = parsed.kind === 'ui' ? parsed.descriptor.actions : undefined;
    const component = parsed.kind === 'ui' ? parsed.descriptor.component : undefined;
    const blocks = parsed.kind === 'ui' ? parsed.descriptor.blocks : undefined;

    const directory = useEffectiveDirectory() ?? null;

    const body = () => {
        if (blocks) return <CardBlocks blocks={blocks} actions={actions} sessionId={sessionId} messageId={messageId} />;
        if (!component) {
            return (
                <FallbackBody
                    body={parsed.kind === 'fallback' ? parsed.body : ''}
                    messageId={messageId}
                    text={text}
                />
            );
        }
        return <ExtensionComponentBody component={component} messageId={messageId} />;
    };

    const card = (
        <div
            className={cn(
                'my-1 flex flex-col gap-2 rounded-xl border border-border/60 bg-card p-3 text-card-foreground shadow-sm',
                className,
            )}
            data-extension-ui={messageId}
        >
            {(title !== undefined || actions !== undefined) && (
                <div className="flex min-h-6 items-center justify-between gap-2">
                    {title !== undefined && (
                        <h3 className="min-w-0 truncate typography-meta font-medium text-foreground">{title}</h3>
                    )}
                    {actions !== undefined && (
                        <div className="ml-auto flex shrink-0 flex-wrap gap-1.5">
                            {actions.map((action) => (
                                <ExtensionActionButton
                                    key={extensionActionKey(action)}
                                    action={action}
                                    sessionId={sessionId}
                                />
                            ))}
                        </div>
                    )}
                </div>
            )}
            {body()}
        </div>
    );

    // Only a card with an `open` action needs to open panels (its rows open the same panel).
    if (!actions?.some(isOpenAction)) return card;
    return (
        <ExtensionPanelOpenerProvider sessionId={sessionId} directory={directory}>
            {card}
        </ExtensionPanelOpenerProvider>
    );
};
