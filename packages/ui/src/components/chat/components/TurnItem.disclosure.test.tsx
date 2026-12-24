import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, expect, mock, test } from 'bun:test';
import type { Message, Part } from '@/lib/chat/types';

type CapturedHeader = {
    isActivityExpanded: boolean;
    hasActivity: boolean;
    onToggleActivity: () => void;
};

type CapturedRail = {
    isExpanded: boolean;
    activityIds: string[];
};

type CapturedBody = {
    activityPartIds: ReadonlySet<string>;
};

const captured: {
    header: CapturedHeader | null;
    rail: CapturedRail | null;
    body: CapturedBody | null;
} = {
    header: null,
    rail: null,
    body: null,
};

const resetCaptured = () => {
    captured.header = null;
    captured.rail = null;
    captured.body = null;
};

mock.module('./TurnWorkingHeader', () => ({
    default: (props: { isActivityExpanded: boolean; hasActivity: boolean; onToggleActivity: () => void }) => {
        captured.header = {
            isActivityExpanded: props.isActivityExpanded,
            hasActivity: props.hasActivity,
            onToggleActivity: props.onToggleActivity,
        };
        return null;
    },
}));

mock.module('./TurnActivityRail', () => ({
    default: (props: { isExpanded: boolean; turn: { activityParts: Array<{ id: string }> } }) => {
        captured.rail = {
            isExpanded: props.isExpanded,
            activityIds: props.turn.activityParts.map((activity) => activity.id),
        };
        return null;
    },
}));

mock.module('./TurnPluginArtifacts', () => ({
    default: () => null,
}));

mock.module('./TurnAssistantBlock', () => ({
    default: (props: { activityPartIds: ReadonlySet<string> }) => {
        captured.body = { activityPartIds: props.activityPartIds };
        return null;
    },
}));

const { default: TurnItem } = await import('./TurnItem');
const { projectTurnRecords } = await import('../lib/turns/projectTurnRecords');

type FakeNode = {
    nodeType: number;
    nodeName: string;
    tagName: string;
    ownerDocument: unknown;
    parentNode: FakeNode | null;
    childNodes: FakeNode[];
    style: Record<string, unknown>;
    setAttribute: () => void;
    removeAttribute: () => void;
    hasAttribute: () => boolean;
    getAttribute: () => null;
    addEventListener: () => void;
    removeEventListener: () => void;
    appendChild: (child: FakeNode) => FakeNode;
    insertBefore: (child: FakeNode, ref: FakeNode) => FakeNode;
    removeChild: (child: FakeNode) => FakeNode;
    contains: () => boolean;
    textContent: string;
    innerHTML: string;
};

const makeNode = (tag: string, owner: Record<string, unknown>): FakeNode => {
    const node: FakeNode = {
        nodeType: 1,
        nodeName: tag.toUpperCase(),
        tagName: tag.toUpperCase(),
        ownerDocument: owner,
        parentNode: null,
        childNodes: [],
        style: { setProperty() {}, getPropertyValue: () => '' },
        setAttribute() {},
        removeAttribute() {},
        hasAttribute: () => false,
        getAttribute: () => null,
        addEventListener() {},
        removeEventListener() {},
        appendChild(child: FakeNode) {
            node.childNodes.push(child);
            child.parentNode = node;
            return child;
        },
        insertBefore(child: FakeNode, ref: FakeNode) {
            const index = node.childNodes.indexOf(ref);
            if (index < 0) node.childNodes.push(child);
            else node.childNodes.splice(index, 0, child);
            child.parentNode = node;
            return child;
        },
        removeChild(child: FakeNode) {
            const index = node.childNodes.indexOf(child);
            if (index >= 0) node.childNodes.splice(index, 1);
            child.parentNode = null;
            return child;
        },
        contains: () => false,
        textContent: '',
        innerHTML: '',
    };
    return node;
};

const installMinimalDom = () => {
    const descriptors = new Map<string, PropertyDescriptor | undefined>();
    const setGlobal = (name: string, value: unknown) => {
        descriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
        Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    };
    const documentStub: Record<string, unknown> = {
        nodeType: 9,
        nodeName: '#document',
        defaultView: globalThis,
        activeElement: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        createElement: (tag: string) => makeNode(tag, documentStub),
        createElementNS: (_ns: string, tag: string) => makeNode(tag, documentStub),
        createTextNode: (text: string) => ({ nodeType: 3, nodeName: '#text', textContent: text, parentNode: null }),
        getElementById: () => null,
    };
    const rootElement = makeNode('div', documentStub);
    documentStub.body = rootElement;
    documentStub.documentElement = rootElement;
    documentStub.ownerDocument = documentStub;
    class ElementStub {}
    setGlobal('document', documentStub);
    setGlobal('window', globalThis);
    setGlobal('Element', ElementStub);
    setGlobal('HTMLElement', ElementStub);
    setGlobal('HTMLIFrameElement', ElementStub);
    setGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = makeNode('div', documentStub);
    return {
        container: container as unknown as Element,
        restore: () => {
            for (const [name, descriptor] of descriptors) {
                if (descriptor) Object.defineProperty(globalThis, name, descriptor);
                else Reflect.deleteProperty(globalThis, name);
            }
        },
    };
};

const userEntry = (id = 'u1') => ({
    info: { id, role: 'user', sessionID: 'ses_1', time: { created: 100 } } as Message,
    parts: [{ id: `${id}-text`, type: 'text', text: 'Audit the page' }] as Part[],
});

const assistantEntry = (
    id: string,
    parts: Part[],
    extras: Record<string, unknown> = {},
) => ({
    info: {
        id,
        role: 'assistant',
        sessionID: 'ses_1',
        parentID: 'u1',
        time: { created: 200 },
        ...extras,
    } as Message,
    parts,
});

const toolPart = (id: string, tool: string, status: 'running' | 'completed', output?: string): Part => ({
    id,
    type: 'tool',
    tool,
    state: { status, ...(output !== undefined ? { output } : {}) },
} as Part);

const textPart = (id: string, text: string): Part => ({
    id,
    type: 'text',
    text,
} as Part);

const projectLiveTurn = (assistants: ReturnType<typeof assistantEntry>[]) => (
    projectTurnRecords([userEntry(), ...assistants], {
        showTextJustificationActivity: true,
    }).turns[0]!
);

const renderTurnItem = async (root: Root, turn: ReturnType<typeof projectLiveTurn>, showWorkingStatus = true) => {
    await act(async () => {
        root.render(
            <TurnItem
                turn={turn}
                renderMessage={() => null}
                deferEarlierAssistantMessages={false}
                showWorkingStatus={showWorkingStatus}
                artifacts={[]}
            />,
        );
    });
};

describe('TurnItem live activity disclosure', () => {
    test('reopens and stays open when in-flight prose is followed by a running tool, then collapses for the final reply', async () => {
        resetCaptured();
        const dom = installMinimalDom();
        const root: Root = createRoot(dom.container);

        try {
            // Round 1: initial tool activity keeps the rail expanded.
            const round1 = assistantEntry('a1', [toolPart('t1', 'read', 'completed')], { finish: 'stop' });
            await renderTurnItem(root, projectLiveTurn([round1]));
            expect(captured.rail?.isExpanded).toBe(true);

            // Round 2 begins with a mid-turn progress note before calling bash.
            const round2Prose = assistantEntry('a2', [textPart('p2', 'Runner harness bug — fixing snapshots.')]);
            await renderTurnItem(root, projectLiveTurn([round1, round2Prose]));
            expect(captured.rail?.isExpanded).toBe(false);
            expect(captured.body?.activityPartIds.has('p2')).toBe(false);

            // Round 2 starts bash on the same streaming message: the rail must
            // reopen and move the pre-tool prose into activityParts.
            const round2Running = assistantEntry('a2', [
                textPart('p2', 'Runner harness bug — fixing snapshots.'),
                toolPart('t2', 'bash', 'running'),
            ]);
            await renderTurnItem(root, projectLiveTurn([round1, round2Running]));
            expect(captured.rail?.isExpanded).toBe(true);
            expect(captured.rail?.activityIds).toEqual(['t1', 'p2', 't2']);
            expect(captured.body?.activityPartIds.has('p2')).toBe(true);

            // Subsequent tool output renders must keep the rail open rather than
            // snapping shut on the next layout pass.
            const round2Streaming = assistantEntry('a2', [
                textPart('p2', 'Runner harness bug — fixing snapshots.'),
                toolPart('t2', 'bash', 'running', 'capturing viewport 1/4...'),
            ]);
            await renderTurnItem(root, projectLiveTurn([round1, round2Streaming]));
            expect(captured.rail?.isExpanded).toBe(true);

            // Round 2 completes (Pi stamps finish: 'stop') and Round 3 streams
            // the actual final reply: the rail must auto-collapse for the answer.
            const round2Done = assistantEntry(
                'a2',
                [
                    textPart('p2', 'Runner harness bug — fixing snapshots.'),
                    toolPart('t2', 'bash', 'completed', 'done'),
                ],
                { finish: 'stop' },
            );
            const round3Final = assistantEntry('a3', [textPart('p3', 'All viewports are now clean.')]);
            await renderTurnItem(root, projectLiveTurn([round1, round2Done, round3Final]));
            expect(captured.rail?.isExpanded).toBe(false);
            expect(captured.body?.activityPartIds.has('p3')).toBe(false);
            expect(captured.body?.activityPartIds.has('p2')).toBe(true);
        } finally {
            await act(async () => {
                root.unmount();
            });
            dom.restore();
        }
    });

    test('mounts expanded when opening a live session mid-tool-call after prose', async () => {
        resetCaptured();
        const dom = installMinimalDom();
        const root: Root = createRoot(dom.container);

        try {
            const turn = projectLiveTurn([
                assistantEntry('a1', [
                    textPart('p1', 'Runner harness bug — fixing snapshots.'),
                    toolPart('t1', 'bash', 'running'),
                ]),
            ]);
            await renderTurnItem(root, turn);
            expect(captured.rail?.isExpanded).toBe(true);
            expect(captured.header?.isActivityExpanded).toBe(true);
            expect(captured.body?.activityPartIds.has('p1')).toBe(true);

            // A manual collapse while bash runs must still be respected.
            await act(async () => {
                captured.header?.onToggleActivity();
            });
            expect(captured.rail?.isExpanded).toBe(false);

            const updated = projectLiveTurn([
                assistantEntry('a1', [
                    textPart('p1', 'Runner harness bug — fixing snapshots.'),
                    toolPart('t1', 'bash', 'running', 'still running...'),
                ]),
            ]);
            await renderTurnItem(root, updated);
            expect(captured.rail?.isExpanded).toBe(false);
        } finally {
            await act(async () => {
                root.unmount();
            });
            dom.restore();
        }
    });
});
