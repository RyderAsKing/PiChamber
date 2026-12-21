import { describe, expect, test } from 'bun:test';
import type { Message, Part } from '@/lib/chat/types';
import { applyCompactionOverlay } from './applyCompactionOverlay';
import { EXTENSION_NOTICE_CUSTOM_TYPE } from './applyExtensionNoticeOverlay';
import { applyRetryOverlay } from './applyRetryOverlay';
import { projectTurnRecords } from './projectTurnRecords';
import type { ChatMessageEntry } from './types';

function createMessageEntry({
    id,
    role,
    parentID,
    createdAt,
}: {
    id: string;
    role: 'user' | 'assistant' | 'system';
    parentID?: string;
    createdAt: number;
}): ChatMessageEntry {
    return {
        info: {
            id,
            role,
            ...(parentID ? { parentID } : {}),
            time: { created: createdAt },
        } as Message,
        parts: [] as Part[],
    };
}

describe('applyRetryOverlay', () => {
    test('replaces a terminal assistant error with live retry information', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = {
            ...createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 }),
            info: {
                ...createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 }).info,
                error: { name: 'ASSISTANT_ERROR', message: 'provider failed' },
            } as Message,
        };

        const overlaid = applyRetryOverlay([user, assistant], {
            sessionId: 'ses_1',
            message: 'Retrying provider request',
            fallbackTimestamp: 3,
        });

        expect((overlaid[1]?.info.error as { name?: string; message?: string }).name).toBe('SessionRetry');
        expect((overlaid[1]?.info.error as { name?: string; message?: string }).message).toBe('Retrying provider request');
    });

    test('attaches a synthetic retry notice to the latest user turn', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const overlaid = applyRetryOverlay([user], {
            sessionId: 'ses_1',
            message: 'Retrying provider request',
            fallbackTimestamp: 3,
        });

        expect((overlaid[1]?.info as Message).parentID).toBe('u1');
        expect(projectTurnRecords(overlaid).turns[0]?.assistantMessageIds).toEqual(['synthetic_retry_notice_ses_1']);
    });
});

describe('applyCompactionOverlay', () => {
    test('attaches active automatic compaction feedback to the latest turn', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });
        const overlaid = applyCompactionOverlay([user, assistant], 'ses_1', {
            phase: 'running',
            reason: 'threshold',
            startedAt: 3,
        });

        const error = overlaid[1]?.info.error as { name?: string; data?: { phase?: string; reason?: string } };
        expect(error.name).toBe('SessionCompaction');
        expect(error.data).toEqual({ phase: 'running', reason: 'threshold', startedAt: 3 });
    });

    test('keeps completed feedback on the turn that was compacted', () => {
        const user1 = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant1 = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });
        const user2 = createMessageEntry({ id: 'u2', role: 'user', createdAt: 4 });
        const assistant2 = createMessageEntry({ id: 'a2', role: 'assistant', parentID: 'u2', createdAt: 5 });
        const overlaid = applyCompactionOverlay([user1, assistant1, user2, assistant2], 'ses_1', {
            phase: 'completed',
            completedAt: 3,
        });

        expect((overlaid[1]?.info.error as { name?: string }).name).toBe('SessionCompaction');
        expect(overlaid[3]?.info.error).toBe(undefined);
    });

    test('creates a notice when compaction starts before an assistant exists', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const overlaid = applyCompactionOverlay([user], 'ses_1', {
            phase: 'completed',
            reason: 'manual',
            completedAt: 3,
        });

        expect(overlaid[1]?.info.id).toBe('synthetic_compaction_notice_ses_1');
        expect(projectTurnRecords(overlaid).turns[0]?.assistantMessageIds).toEqual(['synthetic_compaction_notice_ses_1']);
    });
});

describe('projectTurnRecords', () => {
    test('groups assistant replies under their parent user turn', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });

        const projection = projectTurnRecords([user, assistant]);

        expect(projection.turns).toHaveLength(1);
        expect(projection.turns[0]?.turnId).toBe('u1');
        expect(projection.turns[0]?.assistantMessageIds).toEqual(['a1']);
        expect(projection.ungroupedMessageIds.size).toBe(0);
    });

    test('settles the prior turn when a steer starts a new user turn', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1_000 });
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2_000 });
        const steer = createMessageEntry({ id: 'u2', role: 'user', createdAt: 3_000 });

        const projection = projectTurnRecords([user, assistant, steer]);

        expect(projection.turns).toHaveLength(2);
        expect(projection.turns[0]?.stream).toEqual({
            isStreaming: false,
            isRetrying: false,
            startedAt: 1_000,
            completedAt: 3_000,
            durationMs: 2_000,
            settledReason: 'steered',
        });
        expect(projection.turns[0]?.isSteering).toBe(false);
        expect(projection.turns[1]?.turnId).toBe('u2');
        expect(projection.turns[1]?.isSteering).toBe(true);
    });

    test('keeps out-of-order assistant replies attached to their parent user turn', () => {
        const user1 = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant1 = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });
        const assistant2 = createMessageEntry({ id: 'a2', role: 'assistant', parentID: 'u2', createdAt: 4 });
        const user2 = createMessageEntry({ id: 'u2', role: 'user', createdAt: 3 });

        const projection = projectTurnRecords([user1, assistant1, assistant2, user2]);

        expect(projection.turns).toHaveLength(2);
        expect(projection.turns[0]?.turnId).toBe('u1');
        expect(projection.turns[0]?.assistantMessageIds).toEqual(['a1']);
        expect(projection.turns[1]?.turnId).toBe('u2');
        expect(projection.turns[1]?.assistantMessageIds).toEqual(['a2']);
        expect(projection.ungroupedMessageIds.size).toBe(0);
    });

    test('does not render assistant replies while their parent user turn is missing', () => {
        const user1 = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant1 = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });
        const assistant2 = createMessageEntry({ id: 'a2', role: 'assistant', parentID: 'u2', createdAt: 4 });

        const projection = projectTurnRecords([user1, assistant1, assistant2]);

        expect(projection.turns).toHaveLength(1);
        expect(projection.turns[0]?.turnId).toBe('u1');
        expect(projection.turns[0]?.assistantMessageIds).toEqual(['a1']);
        expect(projection.ungroupedMessageIds.has('a2')).toBe(false);
        expect(projection.indexes.messageToTurnId.has('a2')).toBe(false);
    });

    test('does not render orphan assistant messages as standalone ungrouped entries', () => {
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'missing-user', createdAt: 1 });

        const projection = projectTurnRecords([assistant]);

        expect(projection.turns).toHaveLength(0);
        expect(projection.ungroupedMessageIds.has('a1')).toBe(false);
        expect(projection.indexes.messageToTurnId.has('a1')).toBe(false);
    });

    test('keeps non-assistant orphan messages available as ungrouped entries', () => {
        const system = createMessageEntry({ id: 's1', role: 'system', createdAt: 1 });

        const projection = projectTurnRecords([system]);

        expect(projection.turns).toHaveLength(0);
        expect(projection.ungroupedMessageIds.has('s1')).toBe(true);
    });

    test('reuses unchanged turn records from the previous projection', () => {
        const user1 = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant1 = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });
        const user2 = createMessageEntry({ id: 'u2', role: 'user', createdAt: 3 });
        const assistant2 = createMessageEntry({ id: 'a2', role: 'assistant', parentID: 'u2', createdAt: 4 });
        const initial = projectTurnRecords([user1, assistant1, user2, assistant2]);
        const updatedAssistant2 = {
            ...assistant2,
            parts: [{ type: 'text', text: 'stream update' } as Part],
        };

        const next = projectTurnRecords([user1, assistant1, user2, updatedAssistant2], {
            previousProjection: initial,
        });

        expect(next.turns[0]).toBe(initial.turns[0]);
        expect(next.turns[1]).not.toBe(initial.turns[1]);
    });

    test('hydrates updated turns when a previous projection exists but no turn is reusable', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });
        const initial = projectTurnRecords([user, assistant]);
        const updatedAssistant = {
            ...assistant,
            parts: [{ id: 'tool_1', type: 'tool', tool: 'bash', state: { status: 'completed' } } as Part],
        };

        const next = projectTurnRecords([user, updatedAssistant], {
            previousProjection: initial,
        });

        expect(next.turns).toHaveLength(1);
        expect(next.turns[0]).not.toBe(initial.turns[0]);
        expect(next.turns[0]?.hasTools).toBe(true);
        expect(next.turns[0]?.activityParts).toHaveLength(1);
        expect(next.turns[0]?.stream.isStreaming).toBe(true);
        expect(next.turns[0]?.stream.isRetrying).toBe(false);
    });

    test('reuses the whole turns array when every turn is unchanged', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });
        const initial = projectTurnRecords([user, assistant]);

        const next = projectTurnRecords([user, assistant], {
            previousProjection: initial,
        });

        expect(next.turns).toBe(initial.turns);
        expect(next.turns[0]).toBe(initial.turns[0]);
    });

    test('merges turns started by hidden user messages when merging is enabled', () => {
        const user1 = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        user1.parts = [{ id: 'p1', type: 'text', text: 'visible prompt' } as Part];
        const assistant1 = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });
        const hiddenUser = createMessageEntry({ id: 'u2', role: 'user', createdAt: 3 });
        const assistant2 = createMessageEntry({ id: 'a2', role: 'assistant', parentID: 'u2', createdAt: 4 });

        const projection = projectTurnRecords([user1, assistant1, hiddenUser, assistant2], {
            mergeHiddenUserTurns: true,
        });

        expect(projection.turns).toHaveLength(1);
        expect(projection.turns[0]?.turnId).toBe('u1');
        expect(projection.turns[0]?.assistantMessageIds).toEqual(['a1', 'a2']);
        expect(projection.ungroupedMessageIds.has('u2')).toBe(false);
    });

    test('keeps hidden user messages as separate turns when merging is disabled', () => {
        const user1 = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant1 = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });
        const hiddenUser = createMessageEntry({ id: 'u2', role: 'user', createdAt: 3 });
        const assistant2 = createMessageEntry({ id: 'a2', role: 'assistant', parentID: 'u2', createdAt: 4 });

        const projection = projectTurnRecords([user1, assistant1, hiddenUser, assistant2], {
            mergeHiddenUserTurns: false,
        });

        expect(projection.turns).toHaveLength(2);
        expect(projection.turns[1]?.turnId).toBe('u2');
    });

    test('does not merge a hidden user message when there is no previous turn', () => {
        const hiddenUser = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });

        const projection = projectTurnRecords([hiddenUser, assistant], {
            mergeHiddenUserTurns: true,
        });

        expect(projection.turns).toHaveLength(1);
        expect(projection.turns[0]?.turnId).toBe('u1');
        expect(projection.turns[0]?.assistantMessageIds).toEqual(['a1']);
    });

    test('chains merges across consecutive hidden user messages', () => {
        const user1 = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        user1.parts = [{ id: 'p1', type: 'text', text: 'visible prompt' } as Part];
        const assistant1 = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });
        const hidden1 = createMessageEntry({ id: 'u2', role: 'user', createdAt: 3 });
        const assistant2 = createMessageEntry({ id: 'a2', role: 'assistant', parentID: 'u2', createdAt: 4 });
        const hidden2 = createMessageEntry({ id: 'u3', role: 'user', createdAt: 5 });
        const assistant3 = createMessageEntry({ id: 'a3', role: 'assistant', parentID: 'u3', createdAt: 6 });

        const projection = projectTurnRecords([user1, assistant1, hidden1, assistant2, hidden2, assistant3], {
            mergeHiddenUserTurns: true,
        });

        expect(projection.turns).toHaveLength(1);
        expect(projection.turns[0]?.assistantMessageIds).toEqual(['a1', 'a2', 'a3']);
    });

    test('keeps compaction summary text out of activity for live turn projection', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        user.parts = [{ id: 'p1', type: 'text', text: 'prompt' } as Part];
        const compaction = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });
        (compaction.info as { summary?: boolean; finish?: string }).summary = true;
        (compaction.info as { summary?: boolean; finish?: string }).finish = 'stop';
        compaction.parts = [{ id: 'cp1', type: 'text', text: 'compacted context summary' } as Part];
        const assistant = createMessageEntry({ id: 'a2', role: 'assistant', parentID: 'u1', createdAt: 3 });
        (assistant.info as { finish?: string }).finish = 'stop';
        assistant.parts = [{ id: 'ap1', type: 'text', text: 'final answer' } as Part];

        const projection = projectTurnRecords([user, compaction, assistant]);

        const turn = projection.turns[0];
        expect(turn?.summaryText).toBe('final answer');
        expect(turn?.activityParts.find((activity) => activity.messageId === 'a1')).toBe(undefined);
        expect(turn?.activityParts.find((activity) => activity.messageId === 'a2')).toBe(undefined);
    });

    test('preserves model answer as turn summary without folding assistant text into activity', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        user.parts = [{ id: 'p1', type: 'text', text: 'run tool and answer' } as Part];
        const assistantWithTool = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });
        assistantWithTool.parts = [
            { id: 'tp1', type: 'tool', tool: 'read', state: { status: 'completed' } } as Part,
            { id: 'jp1', type: 'text', text: 'reading file' } as Part,
        ];
        const finalAssistant = createMessageEntry({ id: 'a2', role: 'assistant', parentID: 'u1', createdAt: 3 });
        finalAssistant.parts = [{ id: 'ap1', type: 'text', text: 'actual answer of the model' } as Part];

        const projection = projectTurnRecords([user, assistantWithTool, finalAssistant]);

        const turn = projection.turns[0];
        expect(turn?.summaryText).toBe('actual answer of the model');
        expect(turn?.activityParts.some((activity) => activity.kind === 'tool')).toBe(true);
        expect(turn?.activityParts.find((activity) => activity.kind === 'justification')).toBe(undefined);
        expect(turn?.activityParts.find((activity) => activity.messageId === 'a2')).toBe(undefined);
    });

    test('folds in-flight prose before a running tool into justification activity', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        user.parts = [{ id: 'p1', type: 'text', text: 'verify the page' } as Part];
        const streamingAssistant = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });
        streamingAssistant.parts = [
            { id: 'jp1', type: 'text', text: 'Converting snapshots to real functions.' } as Part,
            { id: 'tp1', type: 'tool', tool: 'bash', state: { status: 'running' } } as Part,
        ];

        const projection = projectTurnRecords([user, streamingAssistant], {
            showTextJustificationActivity: true,
        });

        const turn = projection.turns[0];
        expect(turn?.summary.sourcePartId).toBe('jp1');
        expect(turn?.activityParts.map((activity) => [activity.id, activity.kind])).toEqual([
            ['jp1', 'justification'],
            ['tp1', 'tool'],
        ]);
    });

    test('prefers a streaming final reply over an earlier stopped tool-calling message', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        user.parts = [{ id: 'p1', type: 'text', text: 'run checks and summarize' } as Part];
        const toolRound = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });
        (toolRound.info as { finish?: string }).finish = 'stop';
        toolRound.parts = [
            { id: 'jp1', type: 'text', text: 'Running the checks now.' } as Part,
            { id: 'tp1', type: 'tool', tool: 'bash', state: { status: 'completed' } } as Part,
        ];
        const streamingFinal = createMessageEntry({ id: 'a2', role: 'assistant', parentID: 'u1', createdAt: 3 });
        streamingFinal.parts = [
            { id: 'ap1', type: 'text', text: 'All checks passed.' } as Part,
        ];

        const projection = projectTurnRecords([user, toolRound, streamingFinal], {
            showTextJustificationActivity: true,
        });

        const turn = projection.turns[0];
        expect(turn?.summary).toEqual({
            text: 'All checks passed.',
            sourceMessageId: 'a2',
            sourcePartId: 'ap1',
        });
        expect(turn?.activityParts.map((activity) => [activity.id, activity.kind])).toEqual([
            ['jp1', 'justification'],
            ['tp1', 'tool'],
        ]);
    });
});

describe('projectTurnRecords extension notices', () => {
    const noticeEntry = (id: string, createdAt: number): ChatMessageEntry => ({
        info: {
            id,
            role: 'extension',
            customType: EXTENSION_NOTICE_CUSTOM_TYPE,
            text: `body-${id}`,
            noticeLevel: 'info',
            time: { created: createdAt, completed: createdAt },
        } as unknown as Message,
        parts: [] as Part[],
    });

    const completedAssistant = (id: string, parentID: string, createdAt: number, completedAt: number): ChatMessageEntry => {
        const entry = createMessageEntry({ id, role: 'assistant', parentID, createdAt });
        (entry.info as { time?: { created?: number; completed?: number } }).time = { created: createdAt, completed: completedAt };
        return entry;
    };

    test('a notice created while the turn runs attaches to that turn', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 100 });
        const notice = noticeEntry('notice:n1', 150);
        const assistant = completedAssistant('a1', 'u1', 200, 300);

        const projection = projectTurnRecords([user, notice, assistant]);

        expect(projection.turns).toHaveLength(1);
        expect(projection.turns[0]?.notices.map((entry) => entry.info.id)).toEqual(['notice:n1']);
        expect(projection.ungroupedMessageIds.has('notice:n1')).toBe(false);
        expect(projection.indexes.messageToTurnId.get('notice:n1')).toBe('u1');
    });

    test('a notice created after the turn completed stays ungrouped', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 100 });
        const assistant = completedAssistant('a1', 'u1', 200, 300);
        const notice = noticeEntry('notice:n1', 400);
        const user2 = createMessageEntry({ id: 'u2', role: 'user', createdAt: 500 });

        const projection = projectTurnRecords([user, assistant, notice, user2]);

        expect(projection.turns).toHaveLength(2);
        expect(projection.turns[0]?.notices).toHaveLength(0);
        expect(projection.turns[1]?.notices).toHaveLength(0);
        expect(projection.ungroupedMessageIds.has('notice:n1')).toBe(true);
    });

    test('a notice attaches while the turn has no assistant yet', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 100 });
        const notice = noticeEntry('notice:n1', 150);

        const projection = projectTurnRecords([user, notice]);

        expect(projection.turns).toHaveLength(1);
        expect(projection.turns[0]?.notices.map((entry) => entry.info.id)).toEqual(['notice:n1']);
        expect(projection.ungroupedMessageIds.has('notice:n1')).toBe(false);
    });

    test('a notice before any user message stays ungrouped', () => {
        const notice = noticeEntry('notice:n1', 50);
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 100 });

        const projection = projectTurnRecords([notice, user]);

        expect(projection.turns).toHaveLength(1);
        expect(projection.turns[0]?.notices).toHaveLength(0);
        expect(projection.ungroupedMessageIds.has('notice:n1')).toBe(true);
    });

    test('unchanged inputs reuse the same turns array and turn objects', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 100 });
        const notice = noticeEntry('notice:n1', 150);
        const assistant = completedAssistant('a1', 'u1', 200, 300);
        const initial = projectTurnRecords([user, notice, assistant]);

        const next = projectTurnRecords([user, notice, assistant], {
            previousProjection: initial,
        });

        expect(next.turns).toBe(initial.turns);
        expect(next.turns[0]).toBe(initial.turns[0]);
    });

    test('adding a notice to a turn replaces only that turn object', () => {
        const user1 = createMessageEntry({ id: 'u1', role: 'user', createdAt: 100 });
        const assistant1 = completedAssistant('a1', 'u1', 200, 300);
        const user2 = createMessageEntry({ id: 'u2', role: 'user', createdAt: 400 });
        const assistant2 = completedAssistant('a2', 'u2', 500, 600);
        const initial = projectTurnRecords([user1, assistant1, user2, assistant2]);
        expect(initial.turns[1]?.notices).toHaveLength(0);

        const notice = noticeEntry('notice:n2', 450);
        const next = projectTurnRecords([user1, assistant1, user2, notice, assistant2], {
            previousProjection: initial,
        });

        expect(next.turns).toHaveLength(2);
        expect(next.turns[0]).toBe(initial.turns[0]);
        expect(next.turns[1]).not.toBe(initial.turns[1]);
        expect(next.turns[1]?.notices.map((entry) => entry.info.id)).toEqual(['notice:n2']);
        expect(next.ungroupedMessageIds.has('notice:n2')).toBe(false);
    });

    test('a reused turn drops notices that left the feed', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 100 });
        const notice = noticeEntry('notice:n1', 150);
        const assistant = completedAssistant('a1', 'u1', 200, 300);
        const initial = projectTurnRecords([user, notice, assistant]);
        expect(initial.turns[0]?.notices).toHaveLength(1);

        const next = projectTurnRecords([user, assistant], {
            previousProjection: initial,
        });

        expect(next.turns[0]?.notices).toHaveLength(0);
        expect(next.indexes.messageToTurnId.has('notice:n1')).toBe(false);
    });
});
