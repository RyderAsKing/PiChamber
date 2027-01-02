import React from 'react';

import { FileTypeIcon } from '@/components/icons/FileTypeIcon';
import { ScrollShadow } from '@/components/ui/ScrollShadow';
import { Text } from '@/components/ui/text';
import { useDurationTickerNow } from '@/hooks/useDurationTicker';
import { useMotionPaused } from '@/hooks/useMotionPaused';
import type { ToolPart } from '@/lib/chat/types';
import { cn } from '@/lib/utils';

import { TOOL_ROW_DESCRIPTION_CLASS } from './toolPartStyles';

export const ToolScrollableSection: React.FC<{
    children: React.ReactNode;
    className?: string;
    /** Live text to stay at the end of, until the reader scrolls up. */
    followKey?: string;
}> = ({ children, className, followKey }) => {
    const scrollRef = React.useRef<HTMLElement>(null);
    const isFollowingRef = React.useRef(true);

    React.useLayoutEffect(() => {
        const element = scrollRef.current;
        if (followKey === undefined) isFollowingRef.current = true;
        else if (element && isFollowingRef.current) element.scrollTop = element.scrollHeight;
    }, [followKey]);

    return (
        <div className="w-full min-w-0 flex-none overflow-hidden">
            <ScrollShadow
                ref={scrollRef}
                data-scrollable="true"
                onWheelCapture={(event) => {
                    if (event.deltaY < 0) isFollowingRef.current = false;
                }}
                onScroll={({ currentTarget: element }) => {
                    isFollowingRef.current = element.scrollHeight - element.scrollTop - element.clientHeight <= 2;
                }}
                className={cn('tool-output-surface max-h-[60vh] w-full min-w-0 overflow-auto rounded-xl p-2', className)}
            >
                <div className="w-full min-w-0">{children}</div>
            </ScrollShadow>
        </div>
    );
};

/** A file path that gives up its folders before its name when room runs out. */
export const ToolPath: React.FC<{ path: string; animate?: boolean; className?: string }> = ({ path, animate = false, className }) => {
    const nameStart = path.lastIndexOf('/') + 1;
    const isAbsolute = path.startsWith('/');
    const folders = path.slice(isAbsolute ? 1 : 0, Math.max(0, nameStart - 1));

    return (
        <span className={cn('inline-flex min-w-0 max-w-full items-center gap-1 overflow-hidden', TOOL_ROW_DESCRIPTION_CLASS, className)} title={path}>
            <FileTypeIcon filePath={path} className="h-3.5 w-3.5 flex-shrink-0" />
            <span className="inline-flex min-w-0 items-baseline overflow-hidden text-[var(--tools-description)]">
                {isAbsolute ? <span className="flex-shrink-0">/</span> : null}
                {folders ? (
                    <>
                        <span className="min-w-0 truncate" style={{ direction: 'rtl', textAlign: 'left', unicodeBidi: 'plaintext' }}>
                            {folders}
                        </span>
                        <span className="flex-shrink-0">/</span>
                    </>
                ) : null}
                <Text
                    variant={animate ? 'generate-effect' : 'static'}
                    className={cn('text-[var(--tools-title)]', folders ? 'flex-shrink-0' : 'truncate')}
                >
                    {path.slice(nameStart)}
                </Text>
            </span>
        </span>
    );
};

export const ToolDuration: React.FC<{ part: ToolPart }> = ({ part }) => {
    const { start, end } = part.state?.time ?? {};
    const isRunning = part.state?.status === 'running';
    const paused = useMotionPaused();
    const now = useDurationTickerNow(isRunning && start !== undefined, paused ? 1000 : 250);
    if (start === undefined || (end === undefined && !isRunning)) return null;

    const seconds = Math.max(0, (end ?? now) - start) / 1000;
    return (
        <span className={cn('ml-auto flex-shrink-0 tabular-nums text-subtle-foreground', TOOL_ROW_DESCRIPTION_CLASS)} aria-label="Tool duration">
            {`${(end === undefined ? seconds : Math.max(0.1, seconds)).toFixed(1)}s`}
        </span>
    );
};

/** Shows `fallback` when drawing fails, and tries again once `resetKey` changes. */
export class ToolErrorBoundary extends React.Component<{
    children: React.ReactNode;
    fallback: (error: Error) => React.ReactNode;
    resetKey: unknown;
}, { error: Error | null }> {
    state: { error: Error | null } = { error: null };

    static getDerivedStateFromError(error: Error) {
        return { error };
    }

    componentDidUpdate({ resetKey }: { resetKey: unknown }) {
        if (resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
    }

    render() {
        return this.state.error ? this.props.fallback(this.state.error) : this.props.children;
    }
}
