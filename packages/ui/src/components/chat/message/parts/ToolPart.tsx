import React from 'react';
import { cn } from '@/lib/utils';
import {
    buildNewFilePatch,
    countPatchLines,
    describeTool,
    describeToolCall,
    getToolInput,
    getToolPatch,
    isFileEditTool,
    isShellTool,
    normalizeToolName,
} from '@/lib/chat/tools';
import { AnsiText } from '@/components/chat/AnsiText';
import { useContentChange } from '@/components/chat/contentChangeContext';
import { useExtensionTextClass } from '@/components/chat/extension/custom/extensionPalette';
import type { ToolPart as ToolPartType } from '@/lib/chat/types';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSessionReducerPart } from '@/sync/sync-context';
import { sessionEvents } from '@/lib/sessionEvents';
import { Icon } from '@/components/icon/Icon';
import { Text } from '@/components/ui/text';
import { MinDurationShineText } from './MinDurationShineText';
import { ToolExpandedContent } from './ToolExpandedContent';
import { ToolDuration, ToolErrorBoundary, ToolPath } from './ToolPartChrome';
import { useDeferredExpandedContent } from './useDeferredExpandedContent';
import {
    TOOL_ERROR_ICON_STYLE,
    TOOL_ERROR_TITLE_STYLE,
    TOOL_NORMAL_ICON_STYLE,
    TOOL_NORMAL_TITLE_STYLE,
    TOOL_ROW_DESCRIPTION_CLASS,
    TOOL_ROW_TITLE_CLASS,
} from './toolPartStyles';

interface ToolPartProps {
    part: ToolPartType;
    isExpanded: boolean;
    onToggle: () => void;
    /** The row arrives while the reader watches, so its details fade in. */
    animate: boolean;
}

const ExtensionLines: React.FC<{ lines: string[] }> = ({ lines }) => (
    <div
        className={cn(
            'my-1 ml-5 max-h-80 overflow-auto whitespace-pre rounded-md border border-[var(--interactive-border)] bg-[var(--surface-elevated)] p-2 font-mono typography-code',
            useExtensionTextClass(),
        )}
    >
        {lines.map((line, index) => (
            <div key={index} className="min-h-[1.25em] leading-relaxed"><AnsiText text={line} /></div>
        ))}
    </div>
);

/** Asks for fresh Git state when a call this row saw running has changed files, or may have. */
const useGitRefreshAfterTool = (part: ToolPartType, toolName: string, directory: string) => {
    const isRunning = part.state?.status === 'running';
    const wasRunning = React.useRef(isRunning);
    React.useEffect(() => {
        const finished = wasRunning.current && part.state?.status === 'completed';
        wasRunning.current = isRunning;
        if (!finished || !directory || !(isShellTool(toolName) || isFileEditTool(toolName))) return;
        const { path } = describeToolCall(part, directory);
        sessionEvents.requestGitRefresh({ directory, ...(path ? { paths: [path] } : {}) });
    }, [directory, isRunning, part, toolName]);
};

const ToolCallDetails: React.FC<{ part: ToolPartType; toolName: string; directory: string; animate: boolean }> = ({
    part, toolName, directory, animate,
}) => {
    const { path, text } = describeToolCall(part, directory);
    const lines = React.useMemo(() => {
        const { content } = getToolInput(part);
        if (toolName === 'edit') return countPatchLines(getToolPatch(part));
        if (toolName === 'write' && typeof content === 'string' && content) return countPatchLines(buildNewFilePatch('', content));
        return { added: 0, removed: 0 };
    }, [part, toolName]);
    const hasLines = lines.added + lines.removed > 0;
    if (!path && !text && !hasLines) return null;

    return (
        <div className={cn('flex min-w-0 flex-1 items-center text-[var(--tools-description)]', TOOL_ROW_DESCRIPTION_CLASS)}>
            <span className="inline-flex min-w-0 max-w-full items-center gap-1 overflow-hidden rounded-md bg-[var(--surface-subtle)] px-1.5 py-0.5">
                {path ? <ToolPath path={path} animate={animate} /> : null}
                {text ? <Text variant={animate ? 'generate-effect' : 'static'} className="min-w-0 truncate" title={text}>{text}</Text> : null}
                {hasLines ? (
                    <span className="inline-flex flex-shrink-0 items-center typography-meta" style={{ fontSize: '0.8rem', lineHeight: '1' }}>
                        <span style={{ color: 'var(--status-success)' }}>+{lines.added}</span>
                        {toolName === 'edit' ? <>/<span style={{ color: 'var(--status-error)' }}>-{lines.removed}</span></> : null}
                    </span>
                ) : null}
            </span>
        </div>
    );
};

const ToolRow: React.FC<ToolPartProps & { toolName: string }> = ({ part, toolName, isExpanded, onToggle, animate }) => {
    const sessionId = useSessionUIStore((store) => store.currentSessionId);
    const directory = useEffectiveDirectory() ?? '';
    // A settled call with a long body holds only a summary until it is opened.
    const fullPart = useSessionReducerPart(sessionId, part.id, isExpanded && part.state?.deferredBody === true) as ToolPartType | null;
    const shown = fullPart ?? part;
    const { status, render } = shown.state ?? {};
    const isRunning = status === 'running';
    const isError = status === 'error';
    const extensionLines = [...(render?.call ?? []), ...(render?.resultExpanded?.length ? render.resultExpanded : render?.result ?? [])];
    const drawnByExtension = extensionLines.length > 0;
    const showBody = useDeferredExpandedContent(isExpanded && !drawnByExtension);
    const { title, icon } = describeTool(toolName);
    useGitRefreshAfterTool(part, toolName, directory);

    const contentChanged = useContentChange();
    const wasExpanded = React.useRef(false);
    React.useLayoutEffect(() => {
        if (isExpanded || wasExpanded.current) contentChanged('structural');
        wasExpanded.current = isExpanded;
    }, [contentChanged, isExpanded, isRunning, render]);

    return (
        <div>
            <div
                className="group/tool flex w-full min-w-0 cursor-pointer items-center gap-x-1.5 rounded-md py-1 pl-px pr-2 transition-colors hover:bg-[var(--interactive-hover)]"
                data-chat-activity-row="true"
                onClick={onToggle}
                onKeyDown={(event) => {
                    if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
                    event.preventDefault();
                    onToggle();
                }}
                role="button"
                aria-expanded={isExpanded}
                tabIndex={0}
            >
                {/* As tall as ReadToolRow's icon, so both kinds of row match. */}
                <span className="relative flex h-5 w-3.5 flex-shrink-0 items-center">
                    <span className={cn('transition-opacity', isExpanded ? 'opacity-0' : 'group-hover/tool:opacity-0')} style={isError ? TOOL_ERROR_ICON_STYLE : TOOL_NORMAL_ICON_STYLE}>
                        <Icon name={icon} className="h-3.5 w-3.5" />
                    </span>
                    <Icon
                        name={isExpanded ? 'arrow-down-s' : 'arrow-right-s'}
                        className={cn('absolute left-0 h-3.5 w-3.5 transition-opacity', !isExpanded && 'opacity-0 group-hover/tool:opacity-100')}
                    />
                </span>
                <MinDurationShineText
                    active={isRunning}
                    className={cn(TOOL_ROW_TITLE_CLASS, 'flex-shrink-0')}
                    style={isError ? TOOL_ERROR_TITLE_STYLE : TOOL_NORMAL_TITLE_STYLE}
                    title={title}
                >
                    {title}
                </MinDurationShineText>
                <ToolCallDetails part={shown} toolName={toolName} directory={directory} animate={animate} />
                <ToolDuration part={shown} />
            </div>

            {isExpanded && drawnByExtension ? <ExtensionLines lines={extensionLines} /> : null}
            {isExpanded && showBody ? (
                <div className="relative ml-2 border-l border-[var(--tools-border)] pl-3" style={{ overflowAnchor: 'none' }} data-chat-tool-indent="true">
                    <ToolExpandedContent part={shown} toolName={toolName} directory={directory} />
                </div>
            ) : null}
        </div>
    );
};

/** A tool call's row: what was called and with what, opening to its input and output. */
const ToolPart: React.FC<ToolPartProps> = (props) => {
    const toolName = normalizeToolName(props.part.tool);
    const { title, icon } = describeTool(toolName);
    return (
        <ToolErrorBoundary
            resetKey={props.part}
            fallback={({ message }) => (
                <div className="flex min-w-0 items-center gap-1.5 py-1 pl-px pr-2" data-chat-activity-row="true">
                    <span style={TOOL_ERROR_ICON_STYLE}><Icon name={icon} className="h-3.5 w-3.5" /></span>
                    <span className={cn(TOOL_ROW_TITLE_CLASS, 'flex-shrink-0')} style={TOOL_ERROR_TITLE_STYLE}>{title}</span>
                    <span className={cn(TOOL_ROW_DESCRIPTION_CLASS, 'min-w-0 truncate text-[var(--tools-description)]')} title={message}>Error: {message}</span>
                </div>
            )}
        >
            <ToolRow {...props} toolName={toolName} />
        </ToolErrorBoundary>
    );
};

export default ToolPart;
