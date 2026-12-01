import * as React from 'react';

import { Button } from '@/components/ui/button';
import type { ToolPart } from '@/lib/chat/types';
import { useUIStore } from '@/stores/useUIStore';
import { parseExtensionToolView } from '@/lib/pi/extension-blocks';
import { ExtensionBlocks } from './ExtensionBlocks';
import { ExtensionPanelOpenerProvider } from './ExtensionPanelOpener';
import { useExtensionPanelOpener } from './panelOpenerContext';
import { useSessionExtensionPanels } from './panelState';
import { ExtensionFrame } from './ExtensionFrame';

interface ExtensionToolViewProps {
    part: ToolPart;
    sessionId: string | undefined;
    directory: string | null;
}

const ToolViewBody: React.FC<ExtensionToolViewProps & { view: NonNullable<ReturnType<typeof parseExtensionToolView>> }> = ({ part, sessionId, view }) => {
    const open = useExtensionPanelOpener();
    const panel = view.panel;
    // Saved tool views outlive panels: link only while the session has it.
    const panels = useSessionExtensionPanels(sessionId);
    const live = panel ? panels.has(panel) : false;
    const openPanel = open && panel && live ? open : null;
    // Phones have no side panel: like Sub-agents, the header has no link
    // there, and the view's rows (or the page's own links) open the sheet.
    const isMobile = useUIStore((state) => state.isMobile);
    const headerOpen = isMobile ? null : openPanel;
    return (
        <section
            className="my-3 flex flex-col gap-2"
            data-extension-tool-view={part.tool ?? ''}
            aria-label={view.title ?? part.tool ?? 'Tool'}
        >
            {view.title || view.meta || headerOpen ? (
                <header className="flex min-h-7 items-center gap-2">
                    {view.title ? <h3 className="min-w-0 truncate typography-meta font-medium text-foreground">{view.title}</h3> : null}
                    {view.meta ? <span className="shrink-0 typography-micro text-subtle-foreground">{view.meta}</span> : null}
                    {headerOpen && panel ? (
                        <Button
                            variant="ghost"
                            size="xs"
                            className="ml-auto text-muted-foreground"
                            onClick={() => headerOpen(panel, view.item)}
                        >
                            Open in panel
                        </Button>
                    ) : null}
                </header>
            ) : null}
            {view.html ? (
                <ExtensionFrame
                    title={view.title ?? part.tool ?? 'Tool view'}
                    html={view.html}
                    data={view.data}
                    sessionId={sessionId}
                    layout="inline"
                    // The page may open any panel its session has running.
                    onOpenPanel={open ? (target, item) => {
                        if (panels.has(target)) open(target, item);
                    } : undefined}
                />
            ) : (
                <ExtensionBlocks
                    blocks={view.blocks}
                    sessionId={sessionId}
                    messageId={`tool-view:${part.id}`}
                    // A row opens the panel at that row, when the view names a panel.
                    onOpenItem={openPanel && panel ? (item) => openPanel(panel, item.id) : undefined}
                    canOpenItem={() => true}
                />
            )}
        </section>
    );
};

/**
 * What a tool's result asks PiChamber to draw (`details.pichamber.view`),
 * between the turn's activity and its reply: blocks, or the extension's own
 * page in a sandboxed frame. Live while the call runs, from
 * its partial updates, and from the saved details after a reload.
 */
export const ExtensionToolView: React.FC<ExtensionToolViewProps> = (props) => {
    const view = parseExtensionToolView(props.part.state?.metadata);
    if (!view) return null;
    return (
        <ExtensionPanelOpenerProvider sessionId={props.sessionId} directory={props.directory}>
            <ToolViewBody {...props} view={view} />
        </ExtensionPanelOpenerProvider>
    );
};
