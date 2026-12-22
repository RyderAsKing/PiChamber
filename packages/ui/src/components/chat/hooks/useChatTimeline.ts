import React from 'react';

import type { ChatMessageEntry } from '../lib/turns/types';
import type { MessageListHandle } from '../MessageList';
import { hasBlockingChatOverlay, isInteractiveTarget } from '../chatContainerNavigation';

/** The turn being read is the last one that starts above this line. */
const READ_LINE_PX = 100;
/** A smooth jump passes other turns on its way, which are not being read. */
const JUMP_MS = 2500;

/** Knows which prompt of the chat is being read, and moves between them. */
export const useChatTimeline = ({ messages, container, isPinned, release, listRef }: {
    messages: ChatMessageEntry[];
    container: HTMLElement | null;
    isPinned: boolean;
    release: () => void;
    listRef: React.RefObject<MessageListHandle | null>;
}) => {
    const turnIds = React.useMemo(
        () => messages.flatMap(({ info }) => (info.role === 'user' ? info.id : [])),
        [messages],
    );
    const [readTurnId, setReadTurnId] = React.useState<string | null>(null);
    const activeTurnId = (isPinned ? turnIds.at(-1) : readTurnId) ?? null;
    const jump = React.useRef<{ turnId: string; until: number } | null>(null);

    React.useEffect(() => {
        if (!container) return;
        let frame = 0;
        const measure = () => {
            frame = 0;
            const turns = [...container.querySelectorAll<HTMLElement>('[data-turn-id]')];
            const { scrollHeight, scrollTop, clientHeight } = container;
            const line = container.getBoundingClientRect().top + READ_LINE_PX;
            let index = turns.length - 1;
            // At the end of the chat the last prompt counts, however far down it starts.
            if (scrollHeight - scrollTop - clientHeight > Math.max(48, clientHeight * 0.1)) {
                while (index > 0 && turns[index].getBoundingClientRect().top > line) index -= 1;
            }
            const turnId = turns[index]?.dataset.turnId;
            if (!turnId || (jump.current && jump.current.turnId !== turnId && Date.now() < jump.current.until)) return;
            jump.current = null;
            setReadTurnId(turnId);
        };
        const schedule = () => { frame ||= requestAnimationFrame(measure); };
        const sizes = new ResizeObserver(schedule);
        sizes.observe(container);
        if (container.firstElementChild) sizes.observe(container.firstElementChild);
        container.addEventListener('scroll', schedule, { passive: true });
        return () => {
            cancelAnimationFrame(frame);
            sizes.disconnect();
            container.removeEventListener('scroll', schedule);
        };
    }, [container]);

    const scrollToTurn = React.useCallback((turnId: string, behavior?: ScrollBehavior): boolean => {
        if (!listRef.current?.scrollToTurn(turnId, behavior)) return false;
        release();
        jump.current = { turnId, until: Date.now() + JUMP_MS };
        setReadTurnId(turnId);
        return true;
    }, [listRef, release]);

    // The arrow keys step through the prompts while the chat itself has the focus.
    React.useEffect(() => {
        if (!container) return;
        const onKeyDown = (event: KeyboardEvent) => {
            const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
            if (step === 0 || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey
                || event.shiftKey || isInteractiveTarget(event.target) || hasBlockingChatOverlay()) return;
            event.preventDefault();
            const from = activeTurnId === null ? -1 : turnIds.indexOf(activeTurnId);
            const target = turnIds[Math.min(Math.max((from < 0 ? turnIds.length - 1 : from) + step, 0), turnIds.length - 1)];
            if (target) scrollToTurn(target);
        };
        container.addEventListener('keydown', onKeyDown);
        return () => container.removeEventListener('keydown', onKeyDown);
    }, [activeTurnId, container, scrollToTurn, turnIds]);

    return { turnIds, activeTurnId, scrollToTurn };
};
