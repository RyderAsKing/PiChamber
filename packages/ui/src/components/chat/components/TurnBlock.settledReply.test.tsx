import React from 'react';
import { describe, expect, mock, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Message, Part } from '@/lib/chat/types';
import type { TurnGroupingContext, TurnRecord } from '../lib/turns/types';

// `TurnBlock`, `TurnItem` and `TurnAssistantBlock` stay real. The stubs record
// which text parts each side is handed: the activity rail, and the body, which
// drops the activity parts `revealedPartIds` does not name, as ChatMessage does.
let rail: string[] = [];
let railOpen = false;
let body: string[] = [];
let muted: string[] = [];

mock.module('@/components/chat/components/MessageRow', () => ({
    MessageRow: ({ message, turnGroupingContext }: {
        message: { info: { role: string }; parts: Part[] };
        turnGroupingContext?: TurnGroupingContext;
    }) => {
        if (message.info.role !== 'assistant') return null;
        const revealed = turnGroupingContext?.revealedPartIds;
        const inRail = new Set(turnGroupingContext?.activityParts?.map((activity) => activity.id));
        for (const part of message.parts) {
            if (part.type !== 'text' || !part.id) continue;
            if (inRail.has(part.id) && !revealed?.has(part.id)) continue;
            body.push(part.id);
            if (revealed?.has(part.id)) muted.push(part.id);
        }
        return null;
    },
}));
mock.module('@/components/chat/components/TurnActivityRail', () => ({
    default: ({ turn, isExpanded }: { turn: TurnRecord; isExpanded: boolean }) => {
        railOpen = isExpanded;
        rail = turn.activityParts.map((activity) => activity.id);
        return null;
    },
}));
mock.module('@/components/chat/components/TurnWorkingHeader', () => ({ default: () => null }));
mock.module('@/hooks/useProviderLogo', () => ({
    useProviderLogo: () => ({ src: null, onError: () => {}, hasLogo: false }),
}));

const { TurnBlock } = await import('./TurnBlock');
const { projectTurnRecords } = await import('../lib/turns/projectTurnRecords');

const entry = (id: string, role: 'user' | 'assistant', parts: Part[], finish?: string) => ({
    info: {
        id,
        role,
        sessionID: 'ses_1',
        ...(role === 'assistant' ? { parentID: 'u1' } : {}),
        time: { created: 1, ...(finish ? { completed: 2 } : {}) },
        ...(finish ? { finish } : {}),
    } as Message,
    parts,
});
const text = (id: string): Part => ({ id, type: 'text', text: `Text ${id}` } as Part);
const reasoning = (id: string): Part => ({ id, type: 'reasoning', text: `Thought ${id}` } as Part);
const tool = (id: string, status = 'completed'): Part => ({
    id, type: 'tool', tool: 'bash', state: { status, input: {} },
} as unknown as Part);

const show = (
    assistants: ReturnType<typeof entry>[],
    { working = false, recovering = false, revealAll = false, awaitingPromptEcho = false, streamingId = null as string | null } = {},
) => {
    rail = [];
    body = [];
    muted = [];
    const turn = projectTurnRecords([entry('u1', 'user', [text('prompt')]), ...assistants], {
        showTextJustificationActivity: true,
        revealAllJustification: revealAll,
    }).turns[0]!;
    renderToStaticMarkup(
        <TurnBlock
            turn={turn}
            isLastTurn
            sessionIsWorking={working}
            sessionAwaitingRecovery={recovering}
            awaitingPromptEcho={awaitingPromptEcho}
            onMessageContentChange={() => {}}
            getAnimationHandlers={() => ({}) as never}
            shouldAnimateUserMessage={() => false}
            onUserAnimationConsumed={() => {}}
            activeStreamingMessageId={streamingId}
            activeStreamingPhase={null}
        />,
    );
    return { rail, body, muted };
};

// The model said something, called a tool, and nothing has followed yet.
const endsOnTool = () => [
    entry('a1', 'assistant', [text('intro'), tool('t1')], 'stop'),
    entry('a2', 'assistant', [text('reply'), tool('t2')], 'stop'),
];

describe('TurnBlock reply of a turn that ends on activity', () => {
    test('text before a tool is progress while the turn works', () => {
        expect(show(endsOnTool(), { working: true })).toEqual({
            rail: ['intro', 't1', 'reply', 't2'], body: [], muted: [],
        });
    });

    test('the latest text is the reply once the turn has settled', () => {
        expect(show(endsOnTool())).toEqual({
            rail: ['intro', 't1', 't2'], body: ['reply'], muted: [],
        });
    });

    test('an errored message or reasoning after the tool does not hide the reply', () => {
        expect(show([...endsOnTool(), entry('a3', 'assistant', [], 'error')]).body).toEqual(['reply']);
        expect(show([...endsOnTool(), entry('a3', 'assistant', [reasoning('r1')], 'stop')]).body).toEqual(['reply']);
    });

    test('an outage does not settle the turn', () => {
        expect(show(endsOnTool(), { recovering: true }).body).toEqual([]);
    });

    test('a retry does not settle the turn while the errored message keeps the stream id', () => {
        const retrying = [...endsOnTool(), entry('a3', 'assistant', [], 'error')];
        expect(show(retrying, { working: true, streamingId: 'a3' }).body).toEqual([]);
    });

    test('a turn first shown mid-retry or mid-outage opens the rail that holds its text', () => {
        show([...endsOnTool(), entry('a3', 'assistant', [], 'error')], { working: true, streamingId: 'a3' });
        expect(railOpen).toBe(true);
        show(endsOnTool(), { recovering: true });
        expect(railOpen).toBe(true);
        show(endsOnTool());
        expect(railOpen).toBe(false);
    });

    test('a new prompt waiting for its echo leaves the previous reply in the body', () => {
        expect(show(endsOnTool(), { working: true, awaitingPromptEcho: true }).body).toEqual(['reply']);
    });

    test('with all responses shown, only the settled reply loses the muted colour', () => {
        expect(show(endsOnTool(), { working: true, revealAll: true }).muted).toEqual(['intro', 'reply']);
        expect(show(endsOnTool(), { revealAll: true })).toEqual({
            rail: ['intro', 't1', 't2'], body: ['intro', 'reply'], muted: ['intro'],
        });
    });

    test('a turn with text after its last tool keeps earlier text in the rail', () => {
        expect(show([...endsOnTool(), entry('a3', 'assistant', [text('final')], 'stop')])).toEqual({
            rail: ['intro', 't1', 'reply', 't2'], body: ['final'], muted: [],
        });
    });
});
