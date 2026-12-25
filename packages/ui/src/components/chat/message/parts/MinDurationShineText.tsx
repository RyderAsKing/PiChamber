import React from 'react';
import { cn } from '@/lib/utils';
import { ShimmerGlint } from '@/components/chat/ShimmerGlint';

const MAX_BUSY_MS = 5 * 60 * 1000;

interface MinDurationShineTextProps {
    active: boolean;
    minDurationMs?: number;
    className?: string;
    children: string;
    style?: React.CSSProperties;
    title?: string;
}

/** A row's title, which shimmers while its work runs: long enough to be seen, and five minutes at most. */
export const MinDurationShineText: React.FC<MinDurationShineTextProps> = ({
    active,
    minDurationMs = 300,
    className,
    children,
    style,
    title,
}) => {
    const [isBusy, setIsBusy] = React.useState(active);
    const startedAt = React.useRef(0);

    React.useEffect(() => {
        if (active) {
            startedAt.current = Date.now();
            setIsBusy(true);
        }
        const wait = active ? MAX_BUSY_MS : startedAt.current + minDurationMs - Date.now();
        const timer = setTimeout(() => setIsBusy(false), Math.max(0, wait));
        return () => clearTimeout(timer);
    }, [active, minDurationMs]);

    return (
        <span
            className={cn('transition-opacity duration-200', isBusy && 'oc-shimmer-verb', className)}
            // The shimmer sets the text colour, and a static one for reduced motion.
            style={isBusy ? { ...style, color: undefined } : style}
            title={title}
        >
            {children}
            {isBusy ? <ShimmerGlint text={children} /> : null}
        </span>
    );
};
