import React from 'react';
import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import type { Part } from '@/lib/chat/types';
import { projectTurnActivity } from '../lib/turns/projectTurnActivity';
import type { ChatMessageEntry } from '../lib/turns/types';
import { assistantSlotMembership, assistantSlotPropsEqual } from './assistantSlotMemo';
import TurnAssistantBlock from './TurnAssistantBlock';

const reply = (index: number, part: Part = { id: `p${index}`, type: 'text', text: 'answer' }): ChatMessageEntry =>
    ({ info: { id: `a${index}`, role: 'assistant' }, parts: [part] });
const toolRound = (index: number) => reply(index, { id: `p${index}`, type: 'tool', tool: 'read' });
const many = (count: number, make = reply) => Array.from({ length: count }, (_, index) => make(index));

const shown = (assistantMessages: ChatMessageEntry[], props: { progress?: string[]; live?: boolean } = {}) => {
    const drawn: string[] = [];
    const markup = renderToStaticMarkup(
        <TurnAssistantBlock
            turnId="turn-1"
            assistantMessages={assistantMessages}
            deferEarlierMessages={!props.live}
            activityPartIds={new Set(props.progress)}
            renderMessage={(message) => {
                drawn.push(message.info.id);
                return null;
            }}
        />,
    );
    return { count: drawn.length, first: drawn[0], last: drawn.at(-1), more: markup.includes('Load earlier response') };
};

// The count is of replies: tool rounds and progress text are the rail's.
test.each<[string, ReturnType<typeof shown>, ReturnType<typeof shown>]>([
    ['up to 32 replies', shown(many(32)), { count: 32, first: 'a0', last: 'a31', more: false }],
    ['the first and the newest of more', shown(many(33)), { count: 32, first: 'a0', last: 'a32', more: true }],
    ['every reply while the turn runs', shown(many(300), { live: true }), { count: 300, first: 'a0', last: 'a299', more: false }],
    ['one row for a turn of only tools', shown(many(50, toolRound)), { count: 1, first: 'a0', last: 'a0', more: false }],
    ['one row for progress text, and the answer',
        shown(many(41), { progress: many(40).map(({ parts }) => parts[0]!.id) }), { count: 2, first: 'a0', last: 'a40', more: false }],
    ['replies between tool rounds, by replies',
        shown(many(440, (index) => (index % 11 ? toolRound(index) : reply(index)))), { count: 32, first: 'a0', last: 'a429', more: true }],
])('a turn shows %s', (_name, result, expected) => {
    expect(result).toEqual(expected);
});

test('a mounted reply repaints when it stops being the answer, in the body or in the rail', () => {
    const [earlier, later] = many(2);
    const membership = (messages: ChatMessageEntry[], reveal: boolean) => {
        const { activityParts, revealedPartIds } = projectTurnActivity(messages, reveal);
        // TurnItem: the body leaves rail parts out, except revealed responses.
        const excluded = new Set(activityParts.map(({ id }) => id).filter((id) => !revealedPartIds.has(id)));
        return assistantSlotMembership(earlier!, excluded, revealedPartIds);
    };
    expect([true, false].map((reveal) => membership([earlier!], reveal))).toEqual(['0', '0']);
    expect([true, false].map((reveal) => membership([earlier!, later!], reveal))).toEqual(['2', '1']);

    const slot = { message: earlier!, membership: '0' };
    expect(assistantSlotPropsEqual(slot, { ...slot })).toBe(true);
    expect(assistantSlotPropsEqual(slot, { ...slot, membership: '2' })).toBe(false);
    expect(assistantSlotPropsEqual(slot, { ...slot, message: { ...earlier! } })).toBe(false);
});
