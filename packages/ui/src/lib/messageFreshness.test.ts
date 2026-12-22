import { describe, expect, test } from 'bun:test';
import type { Message } from '@/lib/chat/types';
import { recordSessionStart, shouldAnimateMessage } from './messageFreshness';

let sessions = 0;
/** A session, opened now unless told otherwise, and what it says about messages of a given age. */
const session = ({ opened = true } = {}) => {
    const id = `session-${(sessions += 1)}`;
    if (opened) recordSessionStart(id);
    return {
        open: () => recordSessionStart(id),
        animates: (name: string, { age = 0, role = 'assistant' } = {}) => shouldAnimateMessage(
            { id: `${id}-${name}`, role, sessionID: id, time: { created: Date.now() - age } } as unknown as Message, id),
    };
};

describe('shouldAnimateMessage', () => {
    test('each fresh reply animates once, also when the chat is mounted again', () => {
        const { animates } = session();
        expect([animates('a'), animates('a'), animates('b'), animates('b')]).toEqual([true, false, true, false]);
    });

    test('older replies and sent messages never animate', () => {
        const { animates } = session();
        expect([animates('old', { age: 60_000 }), animates('sent', { role: 'user' })]).toEqual([false, false]);
    });

    test('a reply seen before the session was opened does not animate later', () => {
        const { open, animates } = session({ opened: false });
        expect(animates('a')).toBe(false);
        open();
        expect(animates('a')).toBe(false);
    });
});
