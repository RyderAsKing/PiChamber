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

    test('shows every mid-turn response in the body too when the toggle is on', () => {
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

        // On: the responses stay in the rail, beside the calls they explain,
        // and are marked for the body as well. The final reply is not marked.
        const revealed = projectTurnActivity({ ...input, revealAllJustification: true });
        expect(revealed.activityParts.map((activity) => activity.id)).toEqual(['progress-1', 'task-1', 'progress-2']);
        expect(revealed.activitySegments.some((segment) => (
            segment.parts.some((part) => part.id === 'progress-2')
        ))).toBe(true);
        expect([...revealed.revealedPartIds]).toEqual(['progress-1', 'progress-2']);

        const none = projectTurnActivity(input);
        expect(none.activityParts.map((activity) => activity.id)).toEqual(['progress-1', 'task-1', 'progress-2']);
        expect(none.revealedPartIds.size).toBe(0);
    });

    test('keeps compaction summaries in the rail only when the toggle is on', () => {
        const result = projectTurnActivity({
            turnId: 'turn-1',
            assistantMessages: [
                {
                    info: { id: 'compaction', role: 'assistant', summary: true },
                    parts: [{ id: 'compaction-text', type: 'text', text: 'Earlier work, summarized.' } as Part],
                } as ChatMessageEntry,
                assistant('assistant-2', [
                    { id: 'tool-1', type: 'tool', tool: 'read', state: { status: 'completed' } } as Part,
                    { id: 'progress', type: 'text', text: 'Reading the file.' } as Part,
                ]),
                assistant('assistant-3', [
                    { id: 'answer', type: 'text', text: 'Done.' } as Part,
                ], 'stop'),
            ],
            summarySourceMessageId: 'assistant-3',
            summarySourcePartId: 'answer',
            showTextJustificationActivity: true,
            revealAllJustification: true,
        });

        expect(result.activityParts.map((activity) => activity.id)).toContain('compaction-text');
        expect([...result.revealedPartIds]).toEqual(['progress']);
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
