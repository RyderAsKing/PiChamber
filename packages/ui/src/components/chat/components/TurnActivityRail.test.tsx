import React from 'react';
import { expect, mock, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import type { Message, Part } from '@/lib/chat/types';
import type { TurnRecord } from '../lib/turns/types';

mock.module('@/components/chat/markdown/markdown-worker', () => ({
    highlightCodeInWorker: async () => null,
    highlightLinesInWorker: async () => [],
    highlightTokensInWorker: async () => null,
}));

const { default: TurnActivityRail } = await import('./TurnActivityRail');
const { EXTENSION_NOTICE_CUSTOM_TYPE } = await import('../lib/turns/applyExtensionNoticeOverlay');

const makeTurn = (activityParts: TurnRecord['activityParts']): TurnRecord => ({
    turnId: 'turn-1',
    isSteering: false,
    wasSteered: false,
    userMessage: { info: { id: 'user-1', role: 'user' }, parts: [] },
    notices: [],
    assistantMessages: [],
    activityParts,
    summary: {},
    isStreaming: false,
});

const toolCall = (index: number, tool = 'read'): TurnRecord['activityParts'][number] => ({
    id: `tool-${index}`,
    messageId: `a${index}`,
    kind: 'tool',
    part: { id: `tool-${index}`, type: 'tool', tool, state: { status: 'completed', time: { start: 1000, end: 1100 } } } as Part,
});
const render = (turn: TurnRecord, isExpanded: boolean, notices?: TurnRecord['notices']) =>
    renderToStaticMarkup(<TurnActivityRail turn={turn} notices={notices} isExpanded={isExpanded} isLiveTurn={false} />);

const calls = Array.from({ length: 45 }, (_, index) => toolCall(index, index < 5 ? 'skill' : 'read'));
const thought = { ...toolCall(5), id: 'r', kind: 'reasoning' as const, part: { id: 'r', type: 'reasoning', text: 'Earlier thought' } };

test('a closed rail mounts no rows; an open one shows the newest forty tool calls and offers the rest', () => {
    const turn = makeTurn([...calls.slice(0, 5), thought, ...calls.slice(5)]);
    const closed = render(turn, false);
    expect(closed).toContain('data-turn-activity-expanded="false"');
    expect(closed).not.toMatch(/data-turn-activity-panel="true"|title="Read file"|Load earlier activity/);

    const open = render(turn, true);
    expect(open).toContain('data-turn-activity-panel="true"');
    expect(open).toContain('Load earlier activity');
    expect(open.match(/title="Read file"/g)).toHaveLength(40);
    expect(open).not.toContain('title="Skill"');
    expect(render(makeTurn(calls.slice(4, 44)), true)).not.toContain('Load earlier activity');
});

test('a notice sits between the tool rounds it arrived between', () => {
    const turn = {
        ...makeTurn([toolCall(0, 'skill'), toolCall(1)]),
        assistantMessages: [100, 200].map((created, index) => ({
            info: { id: `a${index}`, role: 'assistant', time: { created } } as Message, parts: [],
        })),
    };
    const markup = render(turn, true, [{
        info: {
            id: 'notice:n1', role: 'extension', customType: EXTENSION_NOTICE_CUSTOM_TYPE,
            text: 'Mode balance active', noticeLevel: 'info', time: { created: 150, completed: 150 },
        },
        parts: [],
    }]);
    expect(markup).toMatch(/title="Skill".*Mode balance active.*title="Read file"/s);
});
