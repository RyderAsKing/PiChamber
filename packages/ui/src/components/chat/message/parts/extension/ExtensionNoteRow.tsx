import * as React from 'react';

import { AnsiText } from '@/components/chat/AnsiText';
import { useExtensionTextClass } from '@/components/chat/extension/custom/extensionPalette';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { stripAnsi } from '@/lib/pi/ansi';
import { renderRestatesText, tidyMessageRender } from '@/lib/pi/extension-ui';
import { hasColumns, isTerminalReport } from '@/lib/pi/terminal-report';
import type { PiExtensionMessageRender } from '@/lib/pi/types';
import { cn } from '@/lib/utils';
import { MarkdownRenderer } from '../../../MarkdownRenderer';
import { JsonSummaryView } from '../JsonSummaryView';
import { FoldedBody, TerminalReport } from './TerminalReport';
import {
    TOOL_NORMAL_TITLE_STYLE,
    TOOL_ROW_DESCRIPTION_CLASS,
    TOOL_ROW_TITLE_CLASS,
} from '../toolPartStyles';

export interface ExtensionNoteRowProps {
    messageId: string;
    customType?: string;
    text?: string;
    data?: unknown;
    details?: unknown;
    render?: PiExtensionMessageRender;
    className?: string;
}

/**
 * Transcript row for extension-authored messages (`pi.sendMessage`) and
 * unrecognized extension payloads. It reads like the surrounding chat rather
 * than a card: a tool-row style header (plug icon, "Extension", the raw
 * customType in mono), the message text as assistant prose, and the optional
 * `details` payload behind the header's disclosure as a structured summary.
 *
 * Messages with a daemon-rendered message render (`registerMessageRenderer`)
 * instead show the ANSI render lines as the main body (same mono treatment
 * as extension tool renders), with Show more/less for the expanded lines
 * and Raw (the raw text plus `details` payload, closed by default) as small
 * actions on the header line.
 *
 * A render that only redraws the text for the terminal (`renderRestatesText`:
 * no styling of its own, the text hard-wrapped) gives way to the text. Text
 * laid out for the terminal (boxes, lined-up columns) reads as a report
 * (`TerminalReport`) instead of Markdown, which would join its lines; long
 * text folds behind Show all.
 */
const HEADER_ACTION_CLASS = 'h-5 px-1.5 typography-micro font-medium text-muted-foreground hover:bg-interactive-hover hover:text-foreground';

export const ExtensionNoteRow: React.FC<ExtensionNoteRowProps> = ({
    messageId,
    customType,
    text,
    data,
    details,
    render,
    className,
}) => {
    const [isDetailsOpen, setIsDetailsOpen] = React.useState(false);
    const [isRenderExpanded, setIsRenderExpanded] = React.useState(false);
    const [isRawOpen, setIsRawOpen] = React.useState(false);

    const payload = details !== undefined ? details : data;
    const hasPayload = payload !== undefined && payload !== null;
    const hasText = typeof text === 'string' && text.trim().length > 0;
    const typeLabel = customType || 'extension';

    // A render that only redraws the text for the terminal gives way to the text.
    const restated = React.useMemo(() => renderRestatesText(render, text), [render, text]);
    const renderLines = Array.isArray(render?.message) && render.message.length > 0 && !restated
        ? render.message
        : undefined;
    const expandedLines = renderLines && Array.isArray(render?.messageExpanded) && render.messageExpanded.length > 0
        ? render.messageExpanded
        : undefined;
    const shownLines = isRenderExpanded && expandedLines ? expandedLines : renderLines;
    // The chat's frame is the box, and its Show more the expand key.
    const visibleRenderLines = React.useMemo(
        () => (shownLines ? tidyMessageRender(shownLines, { dropKeyHints: Boolean(expandedLines) }) : undefined),
        [shownLines, expandedLines],
    );
    const textClass = useExtensionTextClass(Boolean(visibleRenderLines));

    const header = (
        <>
            <span className="inline-flex h-5 shrink-0 items-center" style={{ color: 'var(--tools-icon)' }}>
                <Icon name="plug-2" className="size-3.5" aria-hidden="true" />
            </span>
            <span className={cn(TOOL_ROW_TITLE_CLASS, 'shrink-0')} style={TOOL_NORMAL_TITLE_STYLE}>
                Extension
            </span>
            <span
                className={cn(TOOL_ROW_DESCRIPTION_CLASS, 'min-w-0 truncate')}
                style={{ color: 'var(--tools-description)' }}
                title={typeLabel}
            >
                {typeLabel}
            </span>
        </>
    );

    return (
        <div className={cn('py-1', className)} data-extension-ui={messageId}>
            {hasPayload && !renderLines ? (
                <button
                    type="button"
                    onClick={() => setIsDetailsOpen((open) => !open)}
                    aria-expanded={isDetailsOpen}
                    aria-label={isDetailsOpen ? `Hide ${typeLabel} details` : `Show ${typeLabel} details`}
                    className="group/extension-note flex w-full min-w-0 items-center gap-x-1.5 py-1 pl-px pr-2 text-left"
                >
                    {header}
                    <Icon
                        name="arrow-right-s"
                        aria-hidden="true"
                        className={cn(
                            'size-3.5 shrink-0 text-muted-foreground opacity-0 transition-[opacity,transform] duration-150 group-hover/extension-note:opacity-100 group-focus-visible/extension-note:opacity-100',
                            isDetailsOpen && 'rotate-90 opacity-100',
                        )}
                    />
                </button>
            ) : (
                <div className="flex w-full min-w-0 items-center gap-x-1.5 py-1 pl-px">
                    {header}
                    {renderLines && (expandedLines || hasText || hasPayload) && (
                        // The render's own actions sit on its header line, not in rows under it.
                        <div className="ml-auto flex shrink-0 items-center gap-0.5">
                            {expandedLines && (
                                <Button
                                    type="button"
                                    variant="ghost"
                                    size="xs"
                                    onClick={() => setIsRenderExpanded((expanded) => !expanded)}
                                    aria-expanded={isRenderExpanded}
                                    className={HEADER_ACTION_CLASS}
                                >
                                    {isRenderExpanded ? 'Show less' : 'Show more'}
                                </Button>
                            )}
                            {(hasText || hasPayload) && (
                                <Button
                                    type="button"
                                    variant="ghost"
                                    size="xs"
                                    onClick={() => setIsRawOpen((open) => !open)}
                                    aria-expanded={isRawOpen}
                                    aria-label="Raw message"
                                    className={cn(HEADER_ACTION_CLASS, isRawOpen && 'text-foreground')}
                                >
                                    Raw
                                </Button>
                            )}
                        </div>
                    )}
                </div>
            )}

            {hasPayload && isDetailsOpen && !renderLines && (
                <div className="relative mb-1 ml-2 pl-3">
                    <span aria-hidden="true" className="pointer-events-none absolute bottom-0 left-0 top-0 w-px bg-[var(--tools-border)]" />
                    <div className="max-h-80 overflow-auto">
                        <JsonSummaryView data={payload} />
                    </div>
                </div>
            )}

            {visibleRenderLines && (
                <div
                    className={cn('my-1 max-h-80 overflow-x-auto overflow-y-auto rounded-md border border-[var(--interactive-border)] bg-[var(--surface-elevated)] px-3 py-2 font-mono typography-code', textClass)}
                    data-extension-message-render="true"
                >
                    {visibleRenderLines.map((line, index) => (
                        // Lined-up lines keep their spacing; prose wraps instead of scrolling sideways.
                        <div key={index} className={cn('min-h-[1.25em] leading-relaxed', hasColumns(stripAnsi(line)) ? 'whitespace-pre' : 'whitespace-pre-wrap break-words')}>
                            <AnsiText text={line} />
                        </div>
                    ))}
                </div>
            )}

            {renderLines && (hasText || hasPayload) && isRawOpen && (
                <div className="relative mb-1 ml-2 pl-3">
                    <span aria-hidden="true" className="pointer-events-none absolute bottom-0 left-0 top-0 w-px bg-[var(--tools-border)]" />
                    {hasText && (
                        <div className="w-full min-w-0 break-words pb-1 pt-1">
                            <MarkdownRenderer messageId={messageId} content={text} variant="assistant" />
                        </div>
                    )}
                    {hasPayload && (
                        <div className="max-h-80 overflow-auto">
                            <JsonSummaryView data={payload} />
                        </div>
                    )}
                </div>
            )}

            {!renderLines && hasText && (isTerminalReport(text) ? (
                // Laid out for the terminal: Markdown would fold it into one paragraph.
                <TerminalReport text={text} />
            ) : (
                <FoldedBody lineCount={text.split('\n').filter((line) => line.trim()).length} className="w-full min-w-0 break-words pb-1 pt-1">
                    <MarkdownRenderer messageId={messageId} content={text} variant="assistant" />
                </FoldedBody>
            ))}
        </div>
    );
};
