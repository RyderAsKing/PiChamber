import { describe, expect, test } from 'bun:test';

import type { Message, Part } from '@/lib/chat/types';
import { piProjectedToRecords } from '@/lib/chat/pi-to-renderable';
import { applyPiEvent, createReducerState, projectSession, type PiProjectedSession, type PiReducerSessionState } from '@/lib/pi/event-reducer';
import type { PiBashExecution, PiSessionEvent } from '@/lib/pi/protocol';
import type { PiExtensionNotice } from '@/lib/pi/reducers/reducerTypes';
import { selectStreamingAssistantMessageId, shouldReuseSuspendedRecords } from '@/sync/suspend-live-tail-records';
import { dedupeMessagesById, turnContainsMessageId } from '../messageListHelpers';
import { getMessagePreview } from '../messagePreview';
import { applyBashExecutionOverlay } from './applyBashExecutionOverlay';
import { applyCompactionOverlay } from './applyCompactionOverlay';
import { applyExtensionNoticeOverlay } from './applyExtensionNoticeOverlay';
import { applyRetryOverlay } from './applyRetryOverlay';
import {
    isSessionAssistantWorking,
    isTurnAssistantWorking,
    resolveSessionWorkingPresentation,
    resolveTurnStreamingAssistantId,
    shouldShowTurnWorkingStatus,
} from './assistantWorkingState';
import { nextRevealedOlderCount, revealedCountForTurn, shouldFoldHistoryTurn } from './foldHistoryTurns';
import { partitionTurnNotices, splitNoticesByAnchors } from './placeTurnNotices';
import { projectTurnRecords } from './projectTurnRecords';
import { buildStaticRenderEntries } from './staticRenderEntries';
import { buildLiveStreamingEntry, type StreamingTailEntry } from './streamingTailEntry';
import { formatTurnActivityClauses, formatTurnActivityFailures, summarizeTurnActivity } from './summarizeTurnActivity';
import { revealTurnAssistantMessage, subscribeToTurnAssistantRevealRequests } from './turnAssistantReveal';
import { buildProjectionCacheKey } from './turnProjectionCache';
import type { ChatMessageEntry, TurnActivityRecord } from './types';
import { buildTurnWindowModel, canReuseTurnWindowModel } from './windowTurns';

// A session is written as its messages in display order. Times are in the ids'
// order unless given: `user('u1', 100)`, `reply('a1', 'u1', 200, 300)`.
const text = (id: string, value = id): Part => ({ id, type: 'text', text: value });
const thinking = (id: string, value = id): Part => ({ id, type: 'reasoning', text: value });
const tool = (id: string, name = 'read', input: unknown = {}, status = 'completed'): Part =>
    ({ id, type: 'tool', tool: name, state: { status, input } });

const entry = (info: Message, parts: Part[] = []): ChatMessageEntry => ({ info: { sessionID: 's1', ...info }, parts });
const user = (id: string, created = 0, parts: Part[] = [text(`${id}-text`)]) =>
    entry({ id, role: 'user', time: { created } }, parts);
const reply = (id: string, parentID: string | undefined, created = 0, completed?: number, parts: Part[] = [], info = {}) =>
    entry({ id, role: 'assistant', parentID, time: { created, completed }, ...info }, parts);
const card = (id: string, created = 0) => entry({ id, role: 'extension', time: { created } });
const notice = (id: string, createdAt: number, level: PiExtensionNotice['level'] = 'info'): PiExtensionNotice =>
    ({ id, message: `body-${id}`, level, createdAt } as PiExtensionNotice);
const noticeRow = (id: string, createdAt: number) => applyExtensionNoticeOverlay([], [notice(id, createdAt)], 's1')[0]!;

const ids = (entries: readonly ChatMessageEntry[]) => entries.map(({ info }) => info.id);
/** `u1: a1 a2 | u2:` */
const shape = (messages: ChatMessageEntry[]) => projectTurnRecords(messages).turns
    .map((turn) => [`${turn.turnId}:`, ...ids(turn.assistantMessages)].join(' ')).join(' | ');

describe('grouping messages into turns', () => {
    test.each<[string, ChatMessageEntry[], string, string[]]>([
        ['replies go to the user message they answer', [user('u1'), reply('a1', 'u1'), reply('a2', 'u1'), user('u2')], 'u1: a1 a2 | u2:', []],
        ['even when they arrive before it', [user('u1'), reply('a1', 'u1'), reply('a2', 'u2'), user('u2')], 'u1: a1 | u2: a2', []],
        ['a reply whose user message is missing is not shown', [user('u1'), reply('a1', 'u1'), reply('a2', 'gone'), reply('a3', undefined)], 'u1: a1', []],
        ['extension cards stand on their own', [card('x1'), user('u1'), card('x2')], 'u1:', ['x1', 'x2']],
        ['an empty user message continues the turn before it', [user('u1'), reply('a1', 'u1'), user('h1', 0, []), reply('a2', 'h1'), user('h2', 0, []), reply('a3', 'h2'), user('u2')], 'u1: a1 a2 a3 | u2:', []],
        ['but opens one when nothing is before it', [user('h1', 0, []), reply('a1', 'h1')], 'h1: a1', []],
    ])('%s', (_name, messages, expected, ungrouped) => {
        expect(shape(messages)).toBe(expected);
        const { ungroupedMessageIds, messageToTurnId, turns, lastTurnId } = projectTurnRecords(messages);
        expect([...ungroupedMessageIds]).toEqual(ungrouped);
        expect(lastTurnId).toBe(turns.at(-1)!.turnId);
        for (const turn of turns) {
            for (const id of [turn.turnId, ...ids(turn.assistantMessages)]) expect(messageToTurnId.get(id)).toBe(turn.turnId);
        }
        expect(messageToTurnId.has('a3')).toBe(expected.includes('a3'));
    });

    test('an empty session has no turns', () => {
        expect(projectTurnRecords([])).toMatchObject({ turns: [], lastTurnId: null });
    });

    test('a turn runs from its user message to the last completed reply', () => {
        const [done, live] = projectTurnRecords([
            user('u1', 100), reply('a1', 'u1', 150, 400), reply('a2', 'u1', 200, 300),
            user('u2', 500), reply('a3', 'u2', 550, 600), reply('a4', 'u2', 650),
        ]).turns;
        expect(done).toMatchObject({ startedAt: 100, completedAt: 400, durationMs: 300, isStreaming: false });
        expect(live).toMatchObject({ completedAt: 600, isStreaming: true, wasSteered: false, isSteering: false });
    });

    test('a user message sent during a reply ends that turn and is marked as steering', () => {
        const [first, second] = projectTurnRecords([user('u1', 1_000), reply('a1', 'u1', 2_000), user('u2', 3_000)]).turns;
        expect(first).toMatchObject({ isStreaming: false, wasSteered: true, isSteering: false, completedAt: 3_000, durationMs: 2_000 });
        expect(second).toMatchObject({ isSteering: true, wasSteered: false, isStreaming: false });
    });

    test('turns that did not change keep their identity', () => {
        const messages = [user('u1'), reply('a1', 'u1', 0, 1), user('u2'), reply('a2', 'u2')];
        const first = projectTurnRecords(messages);
        expect(projectTurnRecords([...messages], { previousProjection: first }).turns).toBe(first.turns);

        const streamed = projectTurnRecords(
            [...messages.slice(0, 3), { ...messages[3]!, parts: [tool('t1')] }],
            { previousProjection: first },
        );
        expect(streamed.turns[0]).toBe(first.turns[0]);
        expect(streamed.turns[1]!.activityParts).toHaveLength(1);

        const shortened = projectTurnRecords(messages.slice(2), { previousProjection: first });
        expect(shortened.turns).toEqual([first.turns[1]!]);
        expect(shortened.turns[0]).toBe(first.turns[1]);
    });

    test('the cache key follows the content and the show-all setting', () => {
        const message = reply('a1', 'u1', 0, 1, [text('p1', 'hel')]);
        const key = (parts = message.parts, revealAll = false, session = 's1') =>
            buildProjectionCacheKey(session, [{ info: message.info, parts }], revealAll);
        expect(key()).toBe(key());
        expect(new Set([key(), key([text('p1', 'hello')]), key(message.parts, true), key(message.parts, false, 's2')]).size).toBe(4);
    });

    test('a repeated message keeps its first place and its latest value', () => {
        const [stale, other, fresh] = [reply('a1', 'u1'), user('u2'), reply('a1', 'u1', 0, 9)];
        expect(dedupeMessagesById([stale, other, fresh])).toEqual([fresh, other]);
        const unique = [stale, other];
        expect(dedupeMessagesById(unique)).toBe(unique);
    });
});

describe('what a turn did, and what it answered', () => {
    const activity = (messages: ChatMessageEntry[], revealAll = false) => {
        const [turn] = projectTurnRecords([user('u1'), ...messages], { revealAll }).turns;
        return {
            rail: turn!.activityParts.map(({ id, kind }) => `${id}:${kind}`),
            answer: turn!.summary.sourcePartId,
            revealed: [...turn!.revealedPartIds!],
        };
    };
    const stop = { finish: 'stop' };

    test.each<[string, ChatMessageEntry[], string[], string | undefined]>([
        ['a plain answer has no activity', [reply('a1', 'u1', 0, 1, [text('p1')], stop)], [], 'p1'],
        ['text before a tool is progress, the last text is the answer',
            [reply('a1', 'u1', 0, 1, [thinking('r1'), text('p1'), tool('t1'), text('p2')], stop)],
            ['r1:reasoning', 'p1:justification', 't1:tool'], 'p2'],
        ['an earlier reply becomes progress once a later one follows',
            [reply('a1', 'u1', 0, 1, [text('p1')], stop), reply('a2', 'u1', 0, 1, [text('p2')], stop)],
            ['p1:justification'], 'p2'],
        ['the answer is the last message that stopped normally',
            [reply('a1', 'u1', 0, 1, [text('p1')], stop), reply('a2', 'u1', 0, 1, [tool('t1'), text('p2')])],
            ['t1:tool', 'p2:justification'], 'p1'],
        ['a failed reply is not an answer, though it is the last text',
            [reply('a1', 'u1', 0, 1, [text('p1')], { finish: 'error' })], ['p1:justification'], 'p1'],
        ['blank text and blank thinking are left out',
            [reply('a1', 'u1', 0, 1, [thinking('r1', ' '), text('p1', '  '), tool('t1')], stop)], ['t1:tool'], undefined],
        ['files are neither', [reply('a1', 'u1', 0, 1, [{ id: 'f1', type: 'file' }], stop)], [], undefined],
    ])('%s', (_name, messages, rail, answer) => {
        expect(activity(messages)).toEqual({ rail, answer, revealed: [] });
    });

    test('show all agent responses names the progress text and leaves the rail as it was', () => {
        const messages = [reply('a1', 'u1', 0, 1, [text('p1'), tool('t1'), text('p2')], stop), reply('a2', 'u1', 0, 1, [text('p3')], stop)];
        expect(activity(messages, true)).toEqual({ ...activity(messages), revealed: ['p1', 'p2'] });
    });

    const summarize = (...parts: Part[]) => {
        const summary = summarizeTurnActivity(parts.map((part): TurnActivityRecord => (
            { id: part.id, messageId: 'a1', part, kind: part.type === 'tool' ? 'tool' : 'reasoning' }
        )));
        return [...formatTurnActivityClauses(summary), ...(summary.failed ? [formatTurnActivityFailures(summary.failed)] : [])];
    };
    const file = { path: 'src/a.ts' };

    test.each<[string, Part[], string[]]>([
        ['each file once, however often it was touched',
            [thinking('r'), tool('1', 'read', file), tool('2', 'read', file), tool('3', 'read', { path: 'b' }), tool('4', 'edit', file), tool('5', 'edit', file), tool('6', 'write', { path: 'c' })],
            ['2 files read', '2 files edited']],
        ['calls without a path still count', [tool('1', 'read'), tool('2', 'read'), tool('3', 'edit')], ['2 files read', '1 file edited']],
        ['every kind, in reading order',
            [tool('1', 'bash'), tool('2', 'grep'), tool('3', 'find'), tool('4', 'webfetch'), tool('5', 'task'), tool('6', 'todowrite'), tool('7', 'read', file)],
            ['1 file read', '2 searches', '1 page fetched', '1 command', '1 sub-agent', '1 other tool']],
        ['the children a subagent call starts, not its guide, list or failed calls',
            [tool('1', 'subagent', { action: 'guide' }), tool('2', 'subagent', { action: 'list' }), tool('3', 'subagent', { workflow: true }, 'error'),
                tool('4', 'subagent', { agent: 'scout', task: 'Map' }), tool('5', 'subagent', { tasks: [{ agent: 'a', task: 'x' }, { agent: 'b', task: 'y' }] })],
            ['3 sub-agents', '3 other tools', '1 error']],
        ['failures of any kind', [tool('1', 'bash', {}, 'error'), tool('2', 'edit', file, 'failed'), tool('3', 'bash', {}, 'running')], ['1 file edited', '2 commands', '2 errors']],
        ['"tools" when nothing else is named', [tool('1', 'mcp_lookup'), tool('2', 'question')], ['2 tools']],
        ['nothing for a turn that only thought', [thinking('r')], []],
    ])('the one-line summary counts %s', (_name, parts, expected) => {
        expect(summarize(...parts)).toEqual(expected);
    });

    test('a message preview is one line, cut with an ellipsis', () => {
        expect(getMessagePreview([text('1', 'one\ntwo'), tool('t'), text('2', 'three')])).toBe('one two three');
        expect(getMessagePreview([text('1', 'abcdefghijklm')], 10)).toBe('abcdefghij…');
        expect(getMessagePreview([])).toBe('');
    });
});

describe('rows laid over the transcript', () => {
    const messages = [user('u1', 100), reply('a1', 'u1', 200, 300), user('u2', 400), reply('a2', 'u2', 500, 600)];

    test.each<[string, ChatMessageEntry[], PiExtensionNotice[], string[]]>([
        ['after everything', messages, [notice('n', 700)], ['u1', 'a1', 'u2', 'a2', 'notice:n']],
        ['before everything', messages, [notice('n', 50)], ['notice:n', 'u1', 'a1', 'u2', 'a2']],
        ['before the first message as old as it', messages, [notice('n', 400)], ['u1', 'a1', 'notice:n', 'u2', 'a2']],
        ['by time, with ties in the order they arrived', messages.slice(0, 1),
            [notice('late', 300), notice('early', 50), notice('t1', 150, 'warning'), notice('t2', 150)],
            ['notice:early', 'u1', 'notice:t1', 'notice:t2', 'notice:late']],
    ])('notices are placed %s', (_name, input, notices, expected) => {
        expect(ids(applyExtensionNoticeOverlay(input, notices, 's1'))).toEqual(expected);
    });

    test('a notice row carries its text, level and time, and stays the same object while messages stream', () => {
        const notices = [notice('n1', 150, 'warning')];
        const [row] = applyExtensionNoticeOverlay([], notices, 's1');
        expect(row).toEqual({
            info: {
                id: 'notice:n1', sessionID: 's1', role: 'extension', customType: 'pichamber.notice',
                text: 'body-n1', noticeLevel: 'warning', time: { created: 150, completed: 150 },
            },
            parts: [],
        });
        expect(applyExtensionNoticeOverlay(messages, notices, 's1')[1]).toBe(row!);
        expect(applyExtensionNoticeOverlay([], notices, 's2')[0]!.info.sessionID).toBe('s2');
    });

    test('unrecorded shell commands follow the transcript, one stable row each', () => {
        const run: PiBashExecution = { id: 'b1', command: 'ls', phase: 'running', startedAt: 5 };
        const rows = applyBashExecutionOverlay(messages, [run], 's1');
        expect(ids(rows)).toEqual([...ids(messages), 'bash:b1']);
        expect(rows[4]!.info).toMatchObject({ role: 'extension', customType: 'pichamber.bash', bashExecution: run, time: { created: 5 } });
        expect(applyBashExecutionOverlay([], [run], 's1')[0]).toBe(rows[4]!);
        const finished = applyBashExecutionOverlay([], [{ ...run, completedAt: 9 }], 's1')[0]!;
        expect(finished.info.time).toEqual({ created: 5, completed: 9 });
    });

    test('a retry replaces the failed reply\'s error', () => {
        const failed = reply('a2', 'u2', 500, 600, [], { error: { name: 'ASSISTANT_ERROR' } });
        const rows = applyRetryOverlay([...messages.slice(0, 3), failed], { sessionId: 's1', message: 'Retrying', fallbackTimestamp: 3 });
        expect(rows.map(({ info }) => info.error?.name)).toEqual([undefined, undefined, undefined, 'SessionRetry']);
        expect(rows[3]!.info.error).toMatchObject({ message: 'Retrying', data: { message: 'Retrying' } });
    });

    test.each([[undefined, 3], [2, 2]])('a retry before any reply gets its own row (confirmed at %p)', (confirmedAt, time) => {
        const rows = applyRetryOverlay(messages.slice(0, 3), { sessionId: 's1', message: 'Retrying', confirmedAt, fallbackTimestamp: 3 });
        expect(shape(rows)).toBe('u1: a1 | u2: synthetic_retry_notice_s1');
        expect(rows[3]!.info.time).toEqual({ created: time, completed: time });
    });

    const compactedAt = (time: number, phase: 'running' | 'completed' = 'completed') => applyCompactionOverlay(messages, 's1', {
        phase, message: 'Compacted', ...(phase === 'running' ? { startedAt: time } : { startedAt: 1, completedAt: time }),
    });

    test.each<[number, 'running' | 'completed', number]>([[350, 'completed', 1], [700, 'completed', 3], [700, 'running', 3]])(
        'compaction at %p (%s) shows on the turn it happened in', (time, phase, index) => {
            const rows = compactedAt(time, phase);
            expect(rows.findIndex(({ info }) => info.error)).toBe(index);
            expect(rows.filter(({ info }) => info.error)).toHaveLength(1);
            expect(rows[index]!.info.error).toMatchObject({ name: 'SessionCompaction', message: 'Compacted', data: { phase } });
        });

    test('compaction before any reply gets its own row', () => {
        const rows = compactedAt(150);
        expect(rows[1]!.info).toMatchObject({ id: 'synthetic_compaction_notice_s1', parentID: 'u1', time: { created: 150, completed: 150 } });
        expect(shape(rows)).toBe('u1: synthetic_compaction_notice_s1 a1 | u2: a2');
    });

    test('with nothing to add, the messages come back as they are', () => {
        const retry = { message: 'Retrying', fallbackTimestamp: 3 };
        const run: PiBashExecution = { id: 'b1', command: 'ls', phase: 'running', startedAt: 5 };
        const orphan = [card('x1')];
        for (const [result, input] of [
            [applyExtensionNoticeOverlay(messages, [], 's1'), messages],
            [applyExtensionNoticeOverlay(messages, [notice('n', 1)], null), messages],
            [applyBashExecutionOverlay(messages, [], 's1'), messages],
            [applyBashExecutionOverlay(messages, [run], null), messages],
            [applyRetryOverlay(messages, { ...retry, sessionId: null }), messages],
            [applyRetryOverlay(orphan, { ...retry, sessionId: 's1' }), orphan],
            [applyCompactionOverlay(messages, 's1', null), messages],
            [applyCompactionOverlay(messages, null, { phase: 'running' }), messages],
            [applyCompactionOverlay(orphan, 's1', { phase: 'running' }), orphan],
        ] as const) expect(result).toBe(input as ChatMessageEntry[]);
    });
});

describe('notices inside a turn', () => {
    const turnNotices = (messages: ChatMessageEntry[]) => projectTurnRecords(messages).turns.map((turn) => ids(turn.notices));

    test.each<[string, ChatMessageEntry[], string[][], string[]]>([
        ['belongs to the turn running when it arrived', [user('u1', 100), noticeRow('n', 150), reply('a1', 'u1', 200, 300)], [['notice:n']], []],
        ['has a turn before the first reply', [user('u1', 100), noticeRow('n', 150)], [['notice:n']], []],
        ['stands alone after the turn finished', [user('u1', 100), reply('a1', 'u1', 200, 300), noticeRow('n', 400), user('u2', 500)], [[], []], ['notice:n']],
        ['stands alone before the first turn', [noticeRow('n', 50), user('u1', 100)], [[]], ['notice:n']],
        ['joins the turn an empty user message continues', [user('u1', 100), user('h1', 200, []), noticeRow('n', 250)], [['notice:n']], []],
    ])('a notice %s', (_name, messages, expected, ungrouped) => {
        expect(turnNotices(messages)).toEqual(expected);
        const { ungroupedMessageIds, messageToTurnId } = projectTurnRecords(messages);
        expect([...ungroupedMessageIds]).toEqual(ungrouped);
        expect(messageToTurnId.has('notice:n')).toBe(ungrouped.length === 0);
    });

    test('only the turn whose notices changed is replaced, and they go when the feed drops them', () => {
        const [u1, a1, u2, a2] = [user('u1', 100), reply('a1', 'u1', 200, 300), user('u2', 400), reply('a2', 'u2', 500, 600)];
        const row = noticeRow('n', 450);
        const before = projectTurnRecords([u1, a1, u2, a2]);
        const added = projectTurnRecords([u1, a1, u2, row, a2], { previousProjection: before });
        expect(added.turns[0]).toBe(before.turns[0]);
        expect(ids(added.turns[1]!.notices)).toEqual(['notice:n']);
        expect(projectTurnRecords([u1, a1, u2, row, a2], { previousProjection: added }).turns).toBe(added.turns);

        const removed = projectTurnRecords([u1, a1, u2, a2], { previousProjection: added });
        expect(removed.turns[1]!.notices).toEqual([]);
        expect(removed.messageToTurnId.has('notice:n')).toBe(false);
    });

    test('each goes before the first row as old as it, and rows without a time take none', () => {
        const [n1, n2, n3, n4] = [150, 200, 250, 400].map((time, index) => noticeRow(`n${index + 1}`, time));
        const split = splitNoticesByAnchors([n1!, n2!, n3!, n4!], [
            { id: 'a', createdAt: 100 }, { id: '?', createdAt: undefined }, { id: 'b', createdAt: 200 }, { id: 'c', createdAt: 300 },
        ]);
        expect([...split.beforeById]).toEqual([['b', [n1!, n2!]], ['c', [n3!]]]);
        expect(split.trailing).toEqual([n4!]);
        expect(splitNoticesByAnchors([n1!], []).trailing).toEqual([n1!]);
        expect(splitNoticesByAnchors([], [{ id: 'a', createdAt: 1 }])).toEqual({ beforeById: new Map(), trailing: [] });
    });

    test.each<[string, { railOpen: boolean; tools?: boolean; final?: string }, string[], string[]]>([
        ['a closed rail hides none', { railOpen: false }, [], ['n150', 'n250', 'n350']],
        ['nor does a rail without rows', { railOpen: true, tools: false }, [], ['n150', 'n250', 'n350']],
        ['an open rail takes them all until the answer starts', { railOpen: true }, ['n150', 'n250', 'n350'], []],
        ['later ones follow the answer', { railOpen: true, final: 'a3' }, ['n150', 'n250'], ['n350']],
        ['an answer older than the last tool round keeps those of that round in the rail', { railOpen: true, final: 'a1' }, ['n150'], ['n250', 'n350']],
    ])('rail or reply: %s', (_name, { railOpen, tools = true, final }, rail, response) => {
        const result = partitionTurnNotices({
            notices: [150, 250, 350].map((time) => noticeRow(`n${time}`, time)),
            activityParts: tools ? ['a2', 'a1'].map((messageId): TurnActivityRecord => ({ id: messageId, messageId, kind: 'tool', part: tool(messageId) })) : [],
            assistantMessages: [reply('a1', 'u1', 100), reply('a2', 'u1', 200), reply('a3', 'u1', 300)],
            railOpen,
            finalAnswerMessageId: final,
        });
        expect([result.rail, result.response].map((rows) => ids(rows).map((id) => id.replace('notice:', '')))).toEqual([rail, response]);
    });
});

describe('the list around the live turn', () => {
    // Every turn but the last is static; the last one renders as the tail.
    const layout = (messages: ChatMessageEntry[]) => {
        const { turns, ungroupedMessageIds, lastTurnId } = projectTurnRecords(messages);
        const { entries, trailing } = buildStaticRenderEntries({
            staticTurns: turns.slice(0, -1), messages, ungroupedMessageIds, lastTurnId, tailUserMessageId: turns.at(-1)?.turnId,
        });
        return [entries, trailing].map((rows) => rows.map(({ key }) => key));
    };

    test.each<[string, ChatMessageEntry[], string[], string[]]>([
        ['cards keep their place, and those after the last turn follow it',
            [user('u1'), reply('a1', 'u1'), card('x1'), user('u2'), reply('a2', 'u2'), card('x2')], ['turn:u1', 'msg:x1'], ['msg:x2']],
        ['a card after the only turn does not jump above it', [user('u1'), card('x1')], [], ['msg:x1']],
        ['without turns the last card is the tail and is not listed twice', [card('x1'), card('x2')], ['msg:x1'], []],
        ['turns alone', [user('u1'), user('u2'), user('u3')], ['turn:u1', 'turn:u2'], []],
    ])('%s', (_name, messages, entries, trailing) => {
        expect(layout(messages)).toEqual([entries, trailing]);
    });

    test('a card row knows its neighbours', () => {
        const messages = [user('u1'), card('x1'), user('u2'), card('x2')];
        const { turns, ungroupedMessageIds } = projectTurnRecords(messages);
        const { entries, trailing } = buildStaticRenderEntries({
            staticTurns: [turns[0]!], messages, ungroupedMessageIds, lastTurnId: 'u2', tailUserMessageId: 'u2',
        });
        expect(entries[1]).toMatchObject({ previousMessage: messages[0], nextMessage: messages[2] });
        expect(trailing[0]).toEqual({ kind: 'ungrouped', key: 'msg:x2', message: messages[3], previousMessage: messages[2], nextMessage: undefined });
    });

    test('the window model places messages, and is kept while a reply streams', () => {
        const messages = [card('x0'), user('u1'), reply('a1', 'u1'), reply('a0', undefined), card('x1'), user('u2'), reply('a2', 'u1')];
        const model = buildTurnWindowModel(messages);
        expect(model.turnIds).toEqual(['u1', 'u2']);
        expect([...model.turnIndexById]).toEqual([['u1', 0], ['u2', 1]]);
        expect([...model.messageToTurnIndex]).toEqual([['u1', 0], ['a1', 0], ['x1', 0], ['u2', 1], ['a2', 0]]);

        const change = (next: ChatMessageEntry) => canReuseTurnWindowModel(messages, [...messages.slice(0, -1), next]);
        expect(change(reply('a2', 'u1', 0, 9, [text('p')]))).toBe(true);
        expect(change(reply('a2', 'u2'))).toBe(false);
        expect(change(reply('a3', 'u1'))).toBe(false);
        expect(change(user('a2'))).toBe(false);
        expect(canReuseTurnWindowModel(messages, [...messages, user('u3')])).toBe(false);
    });

    test('long histories fold all but the last two turns, revealed two at a time or up to a turn', () => {
        const folded = (count: number, revealed: number) =>
            Array.from({ length: count }, (_, index) => index).filter((index) => shouldFoldHistoryTurn(index, count, revealed));
        expect(folded(2, 0)).toEqual([]);
        expect(folded(6, 0)).toEqual([0, 1, 2, 3]);
        expect(folded(6, nextRevealedOlderCount(0, 4))).toEqual([0, 1]);
        expect(nextRevealedOlderCount(6, 1)).toBe(7);
        expect(folded(6, revealedCountForTurn(1, 6))).toEqual([0]);
        expect(revealedCountForTurn(5, 6)).toBe(0);
    });

    test('a jump to a message asks the mounted turns that hold it', () => {
        const asked: string[] = [];
        const listen = (handled: boolean) => subscribeToTurnAssistantRevealRequests('t1', (id) => { asked.push(id); return handled; });
        const stop = [listen(true), listen(false)];
        expect(revealTurnAssistantMessage('t1', 'a4')).toBe(true);
        expect(revealTurnAssistantMessage('t2', 'a4')).toBe(false);
        expect(asked).toEqual(['a4', 'a4']);
        stop[0]!();
        expect(revealTurnAssistantMessage('t1', 'a5')).toBe(false);
        stop[1]!();
        expect(revealTurnAssistantMessage('t1', 'a6')).toBe(false);
        expect(asked).toEqual(['a4', 'a4', 'a5']);
    });
});

describe('live parts in the tail', () => {
    const tail = (messages: ChatMessageEntry[]) => {
        const turn = projectTurnRecords(messages).turns.at(-1)!;
        return { kind: 'turn', key: 'turn', turn, isLastTurn: true } satisfies StreamingTailEntry;
    };
    const live = <T extends StreamingTailEntry>(value: T, id: string | null, liveParts: Part[], revealAll = false) =>
        buildLiveStreamingEntry(value, { activeStreamingMessageId: id, liveParts, revealAll });
    const done = reply('a1', 'u1', 0, 1, [tool('t0'), text('p0')]);

    test('text keeps everything but the streaming message', () => {
        const before = tail([user('u1'), done, reply('a2', 'u1', 2, undefined, [text('p1', 'hel')])]);
        const { turn } = live(before, 'a2', [text('p1', 'hello')]);
        expect(turn.assistantMessages[1]!.parts).toEqual([text('p1', 'hello')]);
        expect(turn.assistantMessages[0]).toBe(done);
        expect(turn.userMessage).toBe(before.turn.userMessage);
        expect(turn.activityParts).toBe(before.turn.activityParts);
    });

    test.each<[string, Part[], string[]]>([
        ['a tool that changes state', [tool('t1', 'bash', {}, 'completed'), text('p1')], ['t0', 'p0', 't1']],
        ['a tool that arrives', [tool('t1', 'bash', {}, 'running'), text('p1'), tool('t2')], ['t0', 'p0', 't1', 't2']],
        ['text replaced by thinking', [tool('t1', 'bash', {}, 'running'), thinking('r1')], ['t0', 't1', 'r1']],
        ['text with another id', [tool('t1', 'bash', {}, 'running'), text('p9')], ['t0', 'p0', 't1']],
    ])('%s is read again', (_name, liveParts, rail) => {
        const before = tail([user('u1'), done, reply('a2', 'u1', 2, undefined, [tool('t1', 'bash', {}, 'running'), text('p1')])]);
        const { turn } = live({ ...before, turn: { ...before.turn, isSteering: true, notices: [noticeRow('n', 1)] } }, 'a2', liveParts, true);
        expect(turn.activityParts).not.toBe(before.turn.activityParts);
        expect(turn.activityParts.map(({ id }) => id)).toEqual(rail);
        expect(turn.revealedPartIds!.has('p0')).toBe(rail.includes('p0'));
        expect(turn).toMatchObject({ isStreaming: true, isSteering: true });
        expect(turn.notices).toHaveLength(1);
    });

    test('nothing is rebuilt for a message that is not here or did not change', () => {
        const before = tail([user('u1'), done]);
        expect(live(before, null, [text('x')])).toBe(before);
        expect(live(before, 'other', [text('x')])).toBe(before);
        expect(live(before, 'a1', done.parts)).toBe(before);
    });

    test('a message outside any turn gets its live parts too', () => {
        const before: StreamingTailEntry = { kind: 'ungrouped', key: 'msg:a1', message: done };
        const parts = [text('p1')];
        expect(live(before, 'a1', parts)).toEqual({ ...before, message: { ...done, parts } });
        expect(live(before, 'a2', parts)).toBe(before);
    });
});

describe('whether a turn is working', () => {
    test.each<[string, Parameters<typeof resolveTurnStreamingAssistantId>[0], string | null]>([
        ['the live message, when it is in the turn', { activeStreamingMessageId: 'a1', assistantMessages: [reply('a1', 'u1'), reply('a2', 'u1')] }, 'a1'],
        ['else the last unfinished reply', { activeStreamingMessageId: 'other', assistantMessages: [reply('a1', 'u1'), reply('a2', 'u1'), reply('a3', 'u1', 1, 2)] }, 'a2'],
        ['none when all are complete', { activeStreamingMessageId: null, assistantMessages: [reply('a1', 'u1', 1, 2)] }, null],
        ['a stopped or failed reply is complete without a time', { activeStreamingMessageId: null, assistantMessages: [reply('a1', 'u1', 1, undefined, [], { finish: 'stop' }), reply('a2', 'u1', 1, undefined, [], { finish: 'error' })] }, null],
    ])('streaming reply: %s', (_name, options, expected) => {
        expect(resolveTurnStreamingAssistantId(options)).toBe(expected);
    });

    const last = { isLastTurn: true, sessionIsWorking: true, turnIsInActiveStream: false, activeStreamingMessageId: null };
    test.each<[string, Parameters<typeof shouldShowTurnWorkingStatus>[0], boolean]>([
        ['the last turn of a working session', last, true],
        ['not an earlier one', { ...last, isLastTurn: false }, false],
        ['not an idle session', { ...last, sessionIsWorking: false }, false],
        ['not while another turn holds the stream', { ...last, activeStreamingMessageId: 'a1' }, false],
        ['unless this turn is steering that one', { ...last, activeStreamingMessageId: 'a1', isSteering: true }, true],
        ['the turn that holds the stream, wherever it is', { ...last, isLastTurn: false, turnIsInActiveStream: true }, true],
        ['not the old last turn while a prompt waits for its echo', { ...last, awaitingPromptEcho: true }, false],
        ['though the stream still counts then', { ...last, awaitingPromptEcho: true, turnIsInActiveStream: true }, true],
    ])('working status: %s', (_name, options, expected) => {
        expect(shouldShowTurnWorkingStatus(options)).toBe(expected);
    });

    test('a reply keeps its footer back while it streams, retries or waits for recovery', () => {
        const message = { messageId: 'a1', activeStreamingMessageId: null };
        expect(isTurnAssistantWorking(message)).toBe(false);
        expect(isTurnAssistantWorking({ ...message, activeStreamingMessageId: 'a2' })).toBe(false);
        expect(isTurnAssistantWorking({ ...message, activeStreamingMessageId: 'a1' })).toBe(true);
        expect(isTurnAssistantWorking({ ...message, isRetrying: true })).toBe(true);
        expect(isTurnAssistantWorking({ ...message, isAwaitingRecovery: true })).toBe(true);
    });

    const idle = { connection: 'ready' as const, transportUncertain: false, authoritativeWorking: false, hasPendingAssistant: false, hasRetainedStream: false };
    test.each<[string, Partial<Parameters<typeof resolveSessionWorkingPresentation>[0]>, string]>([
        ['busy', { authoritativeWorking: true }, 'working'],
        ['an unfinished reply', { hasPendingAssistant: true }, 'working'],
        ['a retained stream alone', { hasRetainedStream: true }, 'idle'],
        ['busy, disconnected', { authoritativeWorking: true, connection: 'error' }, 'recovering'],
        ['busy, loading', { authoritativeWorking: true, connection: 'loading' }, 'recovering'],
        ['busy, not verified after a resume', { authoritativeWorking: true, transportUncertain: true }, 'recovering'],
        ['a retained stream, disconnected', { hasRetainedStream: true, connection: 'unavailable' }, 'recovering'],
        ['idle, disconnected', { connection: 'error', transportUncertain: true }, 'idle'],
    ])('session: %s', (_name, change, expected) => {
        const options = { ...idle, ...change };
        expect(resolveSessionWorkingPresentation(options)).toEqual({ isWorking: expected === 'working', isAwaitingRecovery: expected === 'recovering' });
        expect(isSessionAssistantWorking(options))
            .toBe(options.connection === 'ready' && (options.authoritativeWorking || options.hasPendingAssistant));
    });
});

// Pi ends an assistant message before each tool round and says it will go on.
// The list freezes its records while a reply streams, so what it kept and what
// a fresh open would show must agree at every step.
test('a turn stays live across tool rounds and settles when the session is idle', () => {
    let state = createReducerState();
    let sequence = 0;
    let kept: { session: PiReducerSessionState; projection: PiProjectedSession } | null = null;
    const step = <T extends PiSessionEvent['name']>(name: T, payload: Extract<PiSessionEvent, { name: T }>['payload']) => {
        sequence += 1;
        state = applyPiEvent(state, {
            protocolVersion: 1, kind: 'event', name, sequence, sessionId: 's1', directory: '/work', payload,
        } as Extract<PiSessionEvent, { name: T }>).state;
        const session = state.bySession.get('s1')!;
        const activeId = selectStreamingAssistantMessageId(session);
        const suspended = activeId ?? (kept && selectStreamingAssistantMessageId(kept.session));
        const reused = Boolean(kept && suspended && shouldReuseSuspendedRecords(kept.session, session, suspended));
        if (!reused) kept = { session, projection: projectSession(session, kept ?? undefined) };

        const isWorking = (projection: PiProjectedSession) => {
            const records = piProjectedToRecords(projection);
            const turn = projectTurnRecords(records).turns[0]!;
            const lastInfo = records.at(-1)!.info;
            return shouldShowTurnWorkingStatus({
                isLastTurn: true,
                sessionIsWorking: isSessionAssistantWorking({
                    connection: 'ready',
                    authoritativeWorking: session.lifecycle === 'busy',
                    hasPendingAssistant: lastInfo.role === 'assistant' && lastInfo.time?.completed === undefined,
                }),
                turnIsInActiveStream: turn.isStreaming && turnContainsMessageId(turn, activeId),
                activeStreamingMessageId: activeId,
            });
        };
        return { fresh: isWorking(projectSession(session)), kept: isWorking(kept!.projection), activeId, reused };
    };
    const run = { toolCallId: 't1', partId: 'm1:tool:t1', messageId: 'm1', name: 'bash' };
    const live = { fresh: true, kept: true, activeId: 'm1' };

    step('assistant.message.start', { messageId: 'u1', role: 'user', text: 'do thing', startedAt: 1_000 });
    expect(step('assistant.message.start', { messageId: 'm1', role: 'assistant', parentId: 'u1', startedAt: 1_100 })).toMatchObject(live);
    expect(step('assistant.message.delta', { messageId: 'm1', contentIndex: 0, delta: 'first' })).toMatchObject(live);
    expect(step('assistant.message.end', { messageId: 'm1', text: 'first', continuing: true })).toMatchObject(live);
    expect(step('session.tool.start', { ...run, state: 'running', input: { cmd: 'pwd' }, startedAt: 1_200 })).toEqual({ ...live, reused: true });
    expect(step('session.tool.end', { ...run, state: 'completed', output: '/work', endedAt: 1_300 })).toMatchObject(live);
    step('assistant.message.end', { messageId: 'm1', text: 'first' });
    expect(step('session.lifecycle', { state: 'idle' })).toMatchObject({ fresh: false, kept: false, activeId: null });
});
