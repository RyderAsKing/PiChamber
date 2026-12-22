import type { ChatMessageEntry } from './types';

/**
 * Shows what the session is doing about a turn (retrying, compacting) on that
 * turn's latest reply, or on an empty reply of its own while there is none.
 * `at` is when it happened: it belongs to the last turn before then, or to the
 * last of all without it.
 */
export const applyStatusOverlay = (
    messages: ChatMessageEntry[],
    name: 'SessionRetry' | 'SessionCompaction',
    status: { message?: string } | null,
    at?: number,
): ChatMessageEntry[] => {
    if (!status) return messages;
    const isLater = ({ info }: ChatMessageEntry) => at !== undefined && (info.time?.created ?? 0) > at;
    let prompt = messages.length - 1;
    while (prompt >= 0 && (isLater(messages[prompt]) || messages[prompt].info.role !== 'user')) prompt -= 1;
    if (prompt < 0) return messages;

    let reply = -1;
    for (let index = prompt + 1; index < messages.length && !isLater(messages[index]); index += 1) {
        if (messages[index].info.role === 'assistant') reply = index;
    }
    const error = { name, message: status.message, data: { ...status } };
    if (reply >= 0) {
        return messages.map((message, index) => (index === reply ? { ...message, info: { ...message.info, error } } : message));
    }
    const { id, sessionID, time } = messages[prompt].info;
    const created = at ?? time?.created ?? 0;
    return [
        ...messages.slice(0, prompt + 1),
        {
            info: { id: `${name}:${id}`, sessionID, role: 'assistant', parentID: id, time: { created, completed: created }, finish: 'stop', error },
            parts: [],
        },
        ...messages.slice(prompt + 1),
    ];
};
