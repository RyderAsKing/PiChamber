import { describe, expect, test } from 'bun:test';

import type { Part } from '@/lib/chat/types';
import type { ChatMessageEntry } from './types';
import { projectTurnActivity } from './projectTurnActivity';

const assistant = (
    id: string,
    parts: Part[],
    finish?: string,
): ChatMessageEntry => ({
    info: {
        id,
        role: 'assistant',
        ...(finish ? { finish } : {}),
    },
    parts,
});

describe('projectTurnActivity text progress', () => {
    test('classifies earlier text as progress when a later activity and answer exist', () => {
        const result = projectTurnActivity({
            turnId: 'turn-1',
            assistantMessages: [
                assistant('assistant-1', [
                    { id: 'progress', type: 'text', text: 'I will inspect the project first.' } as Part,
                ]),
                assistant('assistant-2', [
                    {
                        id: 'tool-1',
                        type: 'tool',
                        tool: 'read',
                        state: { status: 'completed' },
                    } as Part,
                ]),
                assistant('assistant-3', [
                    { id: 'answer', type: 'text', text: 'The project is ready.' } as Part,
                ], 'stop'),
            ],
            summarySourceMessageId: 'assistant-3',
            summarySourcePartId: 'answer',
            showTextJustificationActivity: true,
        });

        expect(result.activityParts.map((activity) => activity.id)).toEqual(['progress', 'tool-1']);
        expect(result.activityParts[0]?.kind).toBe('justification');
        expect(result.activityParts[1]?.kind).toBe('tool');
    });

    test('reveals every mid-turn response when the toggle is on', () => {
        const input: Parameters<typeof projectTurnActivity>[0] = {
            turnId: 'turn-1',
            assistantMessages: [
                assistant('assistant-1', [
                    { id: 'progress-1', type: 'text', text: 'First I will look.' } as Part,
                ]),
                assistant('assistant-2', [
                    {
                        id: 'task-1',
                        type: 'tool',
                        tool: 'task',
                        state: { status: 'completed' },
                    } as Part,
                    { id: 'progress-2', type: 'text', text: 'Then I will edit.' } as Part,
                ]),
                assistant('assistant-3', [
                    { id: 'answer', type: 'text', text: 'Done.' } as Part,
                ], 'stop'),
            ],
            summarySourceMessageId: 'assistant-3',
            summarySourcePartId: 'answer',
            showTextJustificationActivity: true,
        };

        const revealed = projectTurnActivity({ ...input, revealAllJustification: true });
        expect(revealed.activityParts.map((activity) => activity.id)).toEqual(['task-1']);
        expect(revealed.activitySegments.every((segment) => (
            !segment.parts.some((part) => part.id === 'progress-2')
        ))).toBe(true);

        const none = projectTurnActivity(input);
        expect(none.activityParts.map((activity) => activity.id)).toEqual(['progress-1', 'task-1', 'progress-2']);
        expect(none.activitySegments.some((segment) => (
            segment.parts.some((part) => part.id === 'progress-2')
        ))).toBe(true);
    });

    test('keeps the confirmed summary out of progress activity', () => {
        const result = projectTurnActivity({
            turnId: 'turn-1',
            assistantMessages: [
                assistant('assistant-1', [
                    { id: 'intro', type: 'text', text: 'First I will check the file.' } as Part,
                    {
                        id: 'tool-1',
                        type: 'tool',
                        tool: 'read',
                        state: { status: 'completed' },
                    } as Part,
                    { id: 'answer', type: 'text', text: 'Here is the result.' } as Part,
                ], 'stop'),
            ],
            summarySourceMessageId: 'assistant-1',
            summarySourcePartId: 'answer',
            showTextJustificationActivity: true,
        });

        expect(result.activityParts.map((activity) => activity.id)).toEqual(['intro', 'tool-1']);
    });
});
